# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""AbilityCreatorUnit：接 ``ability_creator_*`` 与 ``agent_template_*`` 命令。

能力包 ``ghrah.ability_creator`` 里的 Operation 只做参数转发，真正的生成、校验、
构建与安装由本单元承接（Operation 文件被安装进实例后拿不到 Subject 的服务对象，
只能经宿主命令回来）。本单元同时挂能力工坊的 HTTP 薄路由：草稿文件读写与
交付物导出（zip），路由只做参数校验与鉴权，实现都在服务层。
"""

from __future__ import annotations

import logging
import re
from pathlib import Path
from typing import Any

from agentconf import AgentsConfig
from fastapi import APIRouter, Query, Request
from fastapi.responses import Response
from ghrah.protocol.agent_control import AgentTemplateCreateRequest
from ghrah.protocol.errors import ApiError
from pydantic import ValidationError

from ghrah.subject.ability_creator.hub_upload import publish_to_hub
from ghrah.subject.ability_creator.service import (
    CreatorError,
    CreatorService,
    build_agent_app_bundle,
    build_agent_bundle,
    creator_draft_root,
)
from ghrah.subject.project.paths import ProjectPaths
from ghrah.subject.runtime.service_keys import (
    CORE_CATALOG_SERVICE,
    CORE_PORT_SERVICE,
    OBSERVER_ENDPOINT,
    PROJECT_MANAGER,
    ROOM_MANAGER,
    TEMPLATE_STORE,
    WORKSPACE_MANAGER,
)
from ghrah.subject.template_store.service import AgentTemplateService
from ghrah.subject.template_store.store import TemplateConflictError, TemplateNotFoundError
from ghrah.subject.unit.base import CommandContext, RouteSpec, SubjectUnit, UnitMeta
from ghrah.subject.units.ability_control import AbilityApiError, _authorized

logger = logging.getLogger(__name__)

__all__ = ["ABILITY_CREATOR_COMMANDS", "AbilityCreatorUnit", "build_ability_creator_router"]

#: 本单元处理的全部命令名。``agent_template_create``/``agent_template_update``
#: 供 ``save_template``/``update_template`` 调用。
ABILITY_CREATOR_COMMANDS: frozenset[str] = frozenset(
    {
        "ability_creator_draft_create",
        "ability_creator_skill_write",
        "ability_creator_operation_write",
        "ability_creator_template_render",
        "ability_creator_validate",
        "ability_creator_package_build",
        "ability_creator_package_install",
        "ability_creator_trace_read",
        "ability_creator_room_inspect",
        "ability_creator_test_target_register",
        "agent_template_create",
        "agent_template_update",
    }
)

_DRAFT_COMMANDS: frozenset[str] = frozenset(
    {
        "ability_creator_draft_create",
        "ability_creator_skill_write",
        "ability_creator_operation_write",
        "ability_creator_template_render",
        "ability_creator_validate",
        "ability_creator_package_build",
        "ability_creator_package_install",
        "ability_creator_test_target_register",
    }
)


def _ok(data: dict[str, Any]) -> dict[str, Any]:
    return {"success": True, "data": data, "error": None}


def _fail(message: str, code: str) -> dict[str, Any]:
    """失败回执；``code`` 必填，保证调用方拿到的失败形状一致。"""
    return {"success": False, "data": None, "error": message, "code": code}


#: 稳定 agent_id 的形状：32 位十六进制。名字（testagent、test-google-url）
#: 一律不匹配，走按名字解析。
_AGENT_ID_PATTERN = re.compile(r"[0-9a-f]{32}")


def _endpoint_names(config: Any) -> list[str]:
    """实例里已登记的模型端点名（原样，区分大小写）。"""
    path = getattr(config, "agentconf_db_path", None)
    try:
        cfg = AgentsConfig(path) if path else AgentsConfig()
        return [item.name for item in cfg.list_model_endpoints()]
    except Exception:  # noqa: BLE001 - 目录读不到时按「无法核实」处理，不中断命令
        logger.warning("ability creator: 读取模型端点目录失败", exc_info=True)
        return []


class AbilityCreatorUnit(SubjectUnit):
    """构造工作流的宿主侧命令面。"""

    def __init__(self, config: Any) -> None:
        self._config = config
        self._ctx: Any | None = None
        self._templates: AgentTemplateService | None = None
        self._service: CreatorService | None = None
        self._catalog: Any | None = None
        self._core_ports: Any | None = None
        self._projects: Any | None = None
        self._workspaces: Any | None = None
        self._rooms: Any | None = None
        install_root = getattr(getattr(config, "ability", None), "install_root", None)
        db_path = getattr(getattr(config, "persistence", None), "db_path", "")
        self._draft_root = creator_draft_root(db_path)
        self._install_root = Path(install_root) if install_root else None
        self._meta = UnitMeta(
            name="ability_creator",
            requires=frozenset(
                {
                    TEMPLATE_STORE,
                    CORE_CATALOG_SERVICE,
                    CORE_PORT_SERVICE,
                    OBSERVER_ENDPOINT,
                    PROJECT_MANAGER,
                    WORKSPACE_MANAGER,
                }
            ),
            routes=RouteSpec(commands=ABILITY_CREATOR_COMMANDS),
        )

    @property
    def meta(self) -> UnitMeta:
        return self._meta

    @property
    def service(self) -> CreatorService:
        if self._service is None:
            raise RuntimeError("AbilityCreatorUnit has not been initialized.")
        return self._service

    async def init(self, ctx: Any) -> None:
        self._ctx = ctx
        store = ctx.get(TEMPLATE_STORE.name)
        if store is None:
            raise RuntimeError("AbilityCreatorUnit requires the agent template store")
        self._templates = AgentTemplateService(store)
        self._catalog = ctx.get(CORE_CATALOG_SERVICE.name)
        self._core_ports = ctx.get(CORE_PORT_SERVICE.name)
        self._projects = ctx.get(PROJECT_MANAGER.name)
        self._workspaces = ctx.get(WORKSPACE_MANAGER.name)
        # ROOM_MANAGER 不进 requires（自组装流水线里本单元排在 room 单元之前，
        # 硬依赖会卡住整条装配线）：初始化时顺手取，取不到留 None，用的时候
        # 再从上下文取一次。
        self._rooms = ctx.get(ROOM_MANAGER.name)
        self._service = CreatorService(draft_root=self._draft_root, install_root=self._install_root)
        endpoint = ctx.get(OBSERVER_ENDPOINT.name)
        if endpoint is not None:
            endpoint.app.include_router(
                build_ability_creator_router(config=self._config, unit=self)
            )
        logger.info(
            "ability creator commands mounted (draft_root=%s, install_root=%s)",
            self._draft_root,
            self._install_root or "<unset>",
        )

    async def stop(self) -> None:
        self._service = None
        self._templates = None
        self._catalog = None
        self._core_ports = None
        self._rooms = None
        self._workspaces = None
        self._projects = None
        self._ctx = None

    async def _endpoint_of(self, project_id: str, agent_id: str) -> str | None:
        """读某个 Agent 生效的模型端点名；读不到返回 ``None``。

        配置权威在 Core 的实例快照，Subject 不持有模型配置，只能回读。按项目取到的
        Core 端口就是 ``CoreFacade``，``agents.config`` 是它上面读 Agent 配置事实的
        入口。注意两处容易走错的地方（都实际踩过）：``core.catalog`` 那个服务只有
        能力包读面，没有 ``agents``；``dispatch`` 是「工具调宿主」那个方向的端口，
        不在这个方向上。
        """
        if not agent_id or not project_id or self._core_ports is None:
            return None
        try:
            facade = self._core_ports.for_project(project_id)
            view = await facade.agents.config(agent_id=agent_id)
        except Exception:  # noqa: BLE001 - 回读失败按「不知道」处理，由调用方决定怎么兜底
            logger.warning("ability creator: 读取 Agent %s 的模型端点失败", agent_id, exc_info=True)
            return None
        return getattr(getattr(view, "model", None), "endpoint_name", None) or None

    async def _project_workspace_root(self, project_id: str) -> Path:
        """返回项目默认工作区根，用于读取应用型工坊任务的真实构建文件。"""
        if self._projects is None:
            raise RuntimeError("project manager is unavailable")
        result = await self._projects.handle_command("project_get", {"project_id": project_id})
        project = (result.get("data") or {}).get("project", {})
        workspaces = project.get("workspaces") or []
        default = next(
            (
                item
                for item in workspaces
                if isinstance(item, dict) and item.get("default_for_agents") is True
            ),
            workspaces[0] if workspaces else None,
        )
        workspace_id = default.get("workspace_id") if isinstance(default, dict) else None
        if not workspace_id or self._workspaces is None:
            raise AbilityApiError("workspace_unavailable", "项目没有可用工作区", status=404)
        record = self._workspaces.get_record(workspace_id)
        if record is None or record.deleted_at is not None:
            raise AbilityApiError("workspace_unavailable", "工作区不存在或已删除", status=404)
        return ProjectPaths.from_locator(record.locator).root

    async def handle_command(
        self,
        command: str,
        payload: dict[str, Any],
        cmd_ctx: CommandContext,
    ) -> dict[str, Any]:
        if command == "agent_template_create":
            return await self._create_template(payload)
        if command == "agent_template_update":
            return await self._update_template(payload)
        if command == "ability_creator_trace_read":
            return await self._read_trace(payload)
        if command == "ability_creator_room_inspect":
            return await self._room_inspect(payload)
        if command not in _DRAFT_COMMANDS:
            return _fail(f"unknown command: {command}", "unknown_command")
        handlers: dict[str, Any] = {
            "ability_creator_draft_create": self.service.create_draft,
            "ability_creator_skill_write": self.service.write_skill,
            "ability_creator_operation_write": self.service.write_operation,
            "ability_creator_template_render": self.service.validate_template,
            "ability_creator_package_build": self.service.write_manifest,
            "ability_creator_package_install": self.service.install,
            "ability_creator_validate": self.service.validate,
            "ability_creator_test_target_register": self.service.register_test_target,
        }
        if command == "ability_creator_template_render":
            settled = await self._settle_endpoint(payload)
            if isinstance(settled, dict):
                return settled
        try:
            data = dict(await handlers[command](payload))
        except CreatorError as error:
            return _fail(error.message, error.code)
        if command == "ability_creator_template_render":
            # 继承是本单元做的，服务层不知道；把结果带回给调用方。
            data["endpoint_inherited"] = bool(payload.get("endpoint_inherited"))
        return _ok(data)

    async def _settle_endpoint(self, payload: dict[str, Any]) -> dict[str, Any] | None:
        """确定模板要用的模型端点名，写回 ``payload``；有问题时返回失败回执。

        规则（用户 2026-12-08 决定）：

        - 没给 ``endpoint_name``：继承调用方 Agent 自己在用的端点。构造 Agent 用什么，
          它造出来的业务 Agent 就用什么，不必让用户报一个名字。
        - 给了：必须是实例里已登记的名字（区分大小写）。不对就拦在渲染之前，并列出
          可用的名字——否则会建出一个「显示在线、但一条消息都收不了」的 Agent。
        """
        template = payload.get("template")
        model = template.get("model") if isinstance(template, dict) else None
        if not isinstance(template, dict) or not isinstance(model, dict):
            return None  # 形状问题交给服务层的 Spec 校验去报
        given = model.get("endpoint_name")
        known = _endpoint_names(self._config)
        if given is None or (isinstance(given, str) and not given.strip()):
            caller = str(payload.get("caller_agent_id") or "")
            project = str(payload.get("caller_project_id") or "")
            inherited = await self._endpoint_of(project, caller)
            if inherited is None:
                return _fail(
                    "模板没有指定模型端点，也没能读到当前 Agent 使用的端点。"
                    f"请在 model.endpoint_name 里指定一个；可用的有：{known or '（读不到）'}",
                    "endpoint_unresolved",
                )
            model["endpoint_name"] = inherited
            payload["endpoint_inherited"] = True
            return None
        if known and given not in known:
            return _fail(
                f"模型端点 {given!r} 不存在（端点名区分大小写）。可用的端点：{known}。"
                "请改成其中一个；或者不填，直接沿用当前 Agent 的端点。",
                "unknown_endpoint",
            )
        return None

    async def _create_template(self, payload: dict[str, Any]) -> dict[str, Any]:
        """登记模板：形状由协议模型校验，落库走现成的模板服务。"""
        if self._templates is None:
            return _fail("ability creator has not been initialized", "not_initialized")
        try:
            change = AgentTemplateCreateRequest.model_validate(payload.get("template") or {})
        except ValidationError as error:
            first = error.errors(include_url=False)[0]
            return _fail(
                f"{'.'.join(str(part) for part in first['loc'])}: {first['msg']}",
                "invalid_request",
            )
        try:
            record = await self._templates.create(
                change.model_dump(mode="json", exclude_unset=True)
            )
        except ValidationError as error:
            first = error.errors(include_url=False)[0]
            return _fail(
                f"{'.'.join(str(part) for part in first['loc'])}: {first['msg']}",
                "invalid_request",
            )
        except Exception as error:  # noqa: BLE001 - 模板库的领域错误原样回传
            return _fail(str(error), "template_create_failed")
        return _ok(
            {
                "template_id": record.template_id,
                "revision": record.revision,
                "is_latest": record.latest,
                "metadata": record.metadata.model_dump(mode="json"),
            }
        )

    async def _update_template(self, payload: dict[str, Any]) -> dict[str, Any]:
        """按 CAS 改模板存新修订：只把 payload 里出现的可选组交给模板服务。

        省略与显式 null 的区分在 Operation 转发层已经做好（出现了才进 payload），
        这里原样透传，不自行补 keys——模板服务的语义是「出现的键整组替换/按字段
        patch，缺省的键保持原值」。
        """
        if self._templates is None:
            return _fail("ability creator has not been initialized", "not_initialized")
        template_id = str(payload.get("template_id") or "")
        if not template_id:
            return _fail("template_id 必填", "invalid_request")
        try:
            expected_revision = int(payload.get("expected_revision") or 0)
        except TypeError, ValueError:
            return _fail("expected_revision 必须是整数", "invalid_request")
        if expected_revision < 1:
            return _fail("expected_revision 必须 ≥1", "invalid_request")
        update_payload = {
            key: payload[key]
            for key in (
                "title",
                "description",
                "tags",
                "icon",
                "deprecated",
                "model",
                "prompt",
                "context_policy",
                "available_members",
                "permission_request",
                "path_request",
            )
            if key in payload
        }
        if not update_payload:
            return _fail("没有要修改的字段", "invalid_request")
        try:
            record = await self._templates.update(template_id, expected_revision, update_payload)
        except TemplateNotFoundError:
            return _fail(f"模板不存在: {template_id}", "not_found")
        except TemplateConflictError as error:
            return _fail(
                f"{error}。模板已被别人改过：重读模板拿最新 revision 后再改（409 语义）。",
                "revision_conflict",
            )
        except ValidationError as error:
            first = error.errors(include_url=False)[0]
            return _fail(
                f"{'.'.join(str(part) for part in first['loc'])}: {first['msg']}",
                "invalid_request",
            )
        except Exception as error:  # noqa: BLE001 - 模板库的领域错误原样回传
            return _fail(str(error), "template_update_failed")
        return _ok(
            {
                "template_id": record.template_id,
                "revision": record.revision,
                "is_latest": record.latest,
            }
        )

    async def _read_trace(self, payload: dict[str, Any]) -> dict[str, Any]:
        """读调用方项目里某个 Agent 的执行轨迹（只读）。

        项目身份取 payload 里的 ``caller_project_id``——Operation 转发时从受信
        身份填入，不接受工具参数里的项目 id。端口构造需要项目根定位符，先经
        项目管理器核对项目存在并登记定位符（与 turn_control 的 ``_port`` 同一
        模式），再按项目取 CorePort。

        回包控制体量：节点 JSON 里单条字符串超过 4000 字符截断，节点上加
        ``truncated: true`` 标记。读不到项目/轮次一律 ``trace_read_failed``，
        不区分「不存在」与「越权」——调用方只需要知道这次没读到。
        """
        if self._core_ports is None or self._projects is None:
            return _fail("ability creator has not been initialized", "not_initialized")
        project_id = str(payload.get("caller_project_id") or "")
        agent_ref = str(payload.get("agent_id") or "")
        if not project_id:
            return _fail("agent_id 必填", "trace_read_failed")
        # agent_id 不填：用本草稿/最近草稿登记的被测对象（前端创建测试 Agent
        # 时登记）。构造 Agent 只管「读我当前任务的被测对象」，不猜名字。
        if not agent_ref:
            registered = self.service.latest_test_target()
            if registered is None:
                return _fail(
                    "agent_id 未填且没有已登记的被测对象。Skill/Operation 任务先在环境测试页"
                    "创建测试 Agent（前端会自动登记）；Agent Template 任务用 instantiate_agent"
                    " 回执里的 agent_id。",
                    "trace_read_failed",
                )
            agent_ref = registered["test_agent_id"]
        try:
            limit = int(payload.get("limit") or 5)
        except TypeError, ValueError:
            limit = 5
        limit = min(max(limit, 1), 20)
        try:
            result = await self._projects.handle_command("project_get", {"project_id": project_id})
        except Exception as error:  # noqa: BLE001
            return _fail(f"读取项目失败: {error}", "trace_read_failed")
        if not isinstance(result, dict) or not result.get("success"):
            return _fail(f"项目不存在: {project_id}", "trace_read_failed")
        project = (result.get("data") or {}).get("project", {})
        locator = str(project.get("project_root_locator") or "")
        if not locator:
            return _fail("项目根定位符不可用", "trace_read_failed")
        try:
            remember = getattr(self._core_ports, "remember_locator", None)
            if callable(remember):
                remember(project_id, locator)
            port = self._core_ports.for_project(project_id)
            # 名字（非 32 位 id）先解析成稳定 id；换不到如实报错——空列表会把
            # 「Agent 不存在」伪装成「没有轨迹」（2026-12-14 真机教训）。
            # 解析放在端口构造之后：按名字换 id 走同一个项目端口。
            try:
                agent_id = await self._resolve_agent_id(project_id, agent_ref)
            except CreatorError as error:
                return _fail(error.message, "trace_read_failed")
            turn_id = payload.get("turn_id")
            if turn_id is None:
                view = await port.turns.list(agent_id=agent_id, limit=limit)
                return _ok({"turns": [item.model_dump(mode="json") for item in view.items]})
            detail = await port.turns.detail(agent_id=agent_id, turn_id=str(turn_id))
            page = await port.turns.nodes_page(agent_id=agent_id, turn_id=str(turn_id), limit=limit)
            nodes = [_truncate_node_texts(node.model_dump(mode="json")) for node in page.nodes]
            return _ok({"turn": detail.turn.model_dump(mode="json"), "nodes": nodes})
        except ApiError as error:
            return _fail(str(error.problem.detail or error), "trace_read_failed")
        except Exception as error:  # noqa: BLE001 - 读轨迹是诊断面，任何失败都如实回报
            logger.warning("ability creator: 读取轨迹失败", exc_info=True)
            return _fail(str(error), "trace_read_failed")

    async def _resolve_agent_id(self, project_id: str, agent_ref: str) -> str:
        """把调用方给的 Agent 标识解析成轨迹库认的稳定 agent_id。

        轨迹库按 32 位 agent_id 存储；构造 Agent 手里通常只有名字（如
        ``test-google-url`` 或 ``testagent``）。名字不是 32 位十六进制时，
        经 Core 的 agents 列表按名字换 id；换不到时如实抛错——返回空列表
        会把「Agent 不存在」伪装成「没有轨迹」，构造 Agent 就被骗了
        （2026-12-14 真机：拿 ``testagent`` 名字当 id 查，turns 为空还全绿）。

        Raises:
            CreatorError: 名字在项目里找不到对应 Agent。
        """
        ref = agent_ref.strip()
        if _AGENT_ID_PATTERN.fullmatch(ref):
            return ref
        if self._core_ports is None:
            raise CreatorError("agent_not_found", f"项目里没有名为 {ref!r} 的 Agent")
        try:
            facade = self._core_ports.for_project(project_id)
            listing = await facade.agents.list()
        except Exception as error:  # noqa: BLE001 - 解析失败按找不到处理
            logger.warning("ability creator: 列项目 Agent 失败", exc_info=True)
            raise CreatorError(
                "agent_not_found", f"按名字 {ref!r} 解析 Agent 失败: {error}"
            ) from error
        for item in getattr(listing, "items", []) or []:
            if getattr(item, "name", "") == ref:
                agent_id = getattr(item, "agent_id", "")
                if agent_id:
                    return str(agent_id)
        raise CreatorError(
            "agent_not_found",
            f"项目里没有名为 {ref!r} 的 Agent。先核对名字（大小写、前缀），或用 32 位 agent_id。",
        )

    async def _room_inspect(self, payload: dict[str, Any]) -> dict[str, Any]:
        """给构造 Agent 的「看房间」读面：列房间成员，把名字换成 agent_id。

        构造 Agent 此前没有任何工具能看见 Room（12-14 真机：用户说「room
        成员下不是有 testagent 吗」，它既进不了房也没有成员名单可查）。
        这里转发 RoomManager 现成的 ``room_get_members``，再把每个 agent
        成员补上项目里的 agent_id——构造 Agent 拿到的是「名字 + id」对，
        read_trace 直接可用，不用再猜。

        只读；``room_id`` 必填，项目身份仍取受信的 ``caller_project_id``。
        """
        if self._core_ports is None:
            return _fail("ability creator has not been initialized", "not_initialized")
        # room_manager 是软依赖：本单元启动早于 room 单元，init 时可能还没就位。
        rooms = self._rooms
        if rooms is None and self._ctx is not None:
            rooms = self._ctx.get(ROOM_MANAGER.name)
            self._rooms = rooms
        if rooms is None:
            return _fail("房间服务尚未就位，请稍后重试", "room_inspect_failed")
        project_id = str(payload.get("caller_project_id") or "")
        room_id = str(payload.get("room_id") or "")
        if not project_id:
            return _fail("room_id 必填", "room_inspect_failed")
        # room_id 不填：用最近登记被测对象时记下的工坊房间（前端创建测试
        # Agent 时登记）。构造 Agent 只管「查我的房间」。
        if not room_id:
            registered = self.service.latest_test_target()
            room_id = str((registered or {}).get("room_id") or "")
        if not room_id:
            return _fail(
                "room_id 未填且没有已登记的工坊房间（先在环境测试页创建测试 Agent）。",
                "room_inspect_failed",
            )
        receipt = await rooms.handle_command(
            "room_get_members", {"room_id": room_id, "project_id": project_id}
        )
        if not isinstance(receipt, dict) or not receipt.get("success"):
            error = receipt.get("error") if isinstance(receipt, dict) else None
            return _fail(f"读取房间成员失败: {error or room_id}", "room_inspect_failed")
        members = (receipt.get("data") or {}).get("members") or []
        # 名字 → agent_id 对照表：一次拉齐，供下面补 id。
        id_by_name: dict[str, str] = {}
        try:
            facade = self._core_ports.for_project(project_id)
            listing = await facade.agents.list()
            for item in getattr(listing, "items", []) or []:
                name = getattr(item, "name", "")
                agent_id = getattr(item, "agent_id", "")
                if name and agent_id:
                    id_by_name[str(name)] = str(agent_id)
        except Exception:  # noqa: BLE001 - 名单换不到 id 时只回名字，不整单失败
            logger.warning("ability creator: 列项目 Agent 失败（room_inspect）", exc_info=True)
        resolved: list[dict[str, Any]] = []
        for member in members:
            row = dict(member)
            if row.get("subject_type") == "agent":
                subject = str(row.get("subject") or "")
                if _AGENT_ID_PATTERN.fullmatch(subject):
                    row["agent_id"] = subject
                else:
                    row["agent_id"] = id_by_name.get(subject, "")
            resolved.append(row)
        return _ok({"room_id": room_id, "members": resolved, "count": len(resolved)})


#: 节点文本截断阈值（字符数）；超过即截断并在节点上打 ``truncated`` 标记。
_TRACE_TEXT_LIMIT = 4000


def _truncate_node_texts(node: dict[str, Any]) -> dict[str, Any]:
    """就地截断节点 JSON 里的超长字符串，发生过截断就打 ``truncated: true``。

    轨迹是给构造 Agent 做判定用的：工具入参/回包原文可能非常大（长文档、
    代码块），全量回传会把构造 Agent 的上下文撑爆。截断只影响展示副本，
    权威数据仍在 ActionChain 里。
    """
    truncated = False

    def walk(value: Any) -> Any:
        nonlocal truncated
        if isinstance(value, str):
            if len(value) > _TRACE_TEXT_LIMIT:
                truncated = True
                return value[:_TRACE_TEXT_LIMIT] + "…[truncated]"
            return value
        if isinstance(value, dict):
            return {key: walk(item) for key, item in value.items()}
        if isinstance(value, list):
            return [walk(item) for item in value]
        return value

    result = walk(node)
    if truncated:
        result["truncated"] = True
    return result


# ───────────────────────── 能力工坊 HTTP 薄路由 ─────────────────────────

#: CreatorError.code → HTTP 状态码（没列到的按 500）。
_CREATOR_ERROR_STATUS: dict[str, int] = {
    "invalid_request": 400,
    "invalid_path": 400,
    "app_manifest_missing": 404,
    "app_manifest_invalid": 400,
    "app_kind_mismatch": 400,
    "app_contract_missing": 400,
    "app_entry_missing": 404,
    "app_template_missing": 404,
    "draft_not_found": 404,
    "file_not_found": 404,
    "package_not_found": 404,
    "binary_file": 415,
    "install_root_unavailable": 503,
    "hub_unconfigured": 400,
    "hub_unreachable": 502,
    "hub_conflict": 409,
    "hub_error": 502,
}


def _guard(request: Request, config: Any) -> None:
    """能力工坊 HTTP 面鉴权：与 turn_control 同一套（开关 + 回环/Bearer）。"""
    if not getattr(config, "observer_http_api_enabled", False):
        raise AbilityApiError("capability_unavailable", "观测端 HTTP API 未启用")
    if not _authorized(request, config):
        raise AbilityApiError("access_denied", "非回环请求需要有效 Bearer token")


def _creator_error(error: CreatorError) -> AbilityApiError:
    """服务层错误折成 HTTP 错误；状态码按错误码映射。"""
    return AbilityApiError(
        error.code if error.code in _CREATOR_ERROR_STATUS else "internal",
        error.message,
        status=_CREATOR_ERROR_STATUS.get(error.code, 500),
    )


def _safe_workspace_path(root: Path, relative: str) -> Path:
    """把请求中的相对包路径限制在项目工作区内。"""
    value = (relative or "").strip()
    if not value or value.startswith("/") or "\x00" in value:
        raise AbilityApiError("invalid_request", "package_root 必须是工作区内相对路径")
    target = (root / value).resolve()
    if target != root and root not in target.parents:
        raise AbilityApiError("invalid_request", "package_root 不得越出工作区")
    return target


def build_ability_creator_router(*, config: Any, unit: AbilityCreatorUnit) -> APIRouter:
    """构造能力工坊的草稿读写与交付物导出路由（前缀 ``/api/v1/ability-creator``）。

    路由保持薄：参数校验、鉴权、错误映射在这里；路径安全、备份与 zip 组装
    全部在 :class:`CreatorService` / :func:`build_agent_bundle`。
    """
    router = APIRouter(prefix="/api/v1/ability-creator")

    @router.get("/drafts/{draft_id}/files")
    async def _read_file(request: Request, draft_id: str, path: str = Query(min_length=1)) -> dict:
        _guard(request, config)
        try:
            content = await unit.service.read_draft_file(draft_id, path)
        except CreatorError as error:
            raise _creator_error(error) from error
        return {"path": path, "content": content}

    @router.put("/drafts/{draft_id}/files")
    async def _write_file(request: Request, draft_id: str) -> dict:
        _guard(request, config)
        body = await request.json()
        if not isinstance(body, dict) or not isinstance(body.get("path"), str):
            raise AbilityApiError("invalid_request", "body 需要 path 与 content")
        path = body["path"]
        content = body.get("content")
        if not isinstance(content, str):
            raise AbilityApiError("invalid_request", "content 必须是字符串")
        try:
            backed_up = await unit.service.write_draft_file(draft_id, path, content)
        except CreatorError as error:
            raise _creator_error(error) from error
        return {"path": path, "backed_up": backed_up}

    @router.put("/drafts/{draft_id}/test-target")
    async def _register_test_target(request: Request, draft_id: str) -> dict:
        """前端创建测试 Agent 后登记被测对象（构造 Agent 读轨迹的默认目标）。"""
        _guard(request, config)
        body = await request.json()
        if not isinstance(body, dict):
            raise AbilityApiError("invalid_request", "body 必须是对象")
        payload = {
            "draft_id": draft_id,
            "test_agent_id": body.get("test_agent_id"),
            "test_agent_name": body.get("test_agent_name"),
            "room_id": body.get("room_id"),
        }
        try:
            record = await unit.service.register_test_target(payload)
        except CreatorError as error:
            raise _creator_error(error) from error
        return record

    @router.get("/drafts/{draft_id}/test-target")
    async def _read_test_target(request: Request, draft_id: str) -> dict:
        _guard(request, config)
        record = unit.service.test_target_of_draft(draft_id)
        if record is None:
            raise AbilityApiError("not_found", "该草稿还没有登记被测对象")
        return record

    @router.get("/export/package/{namespace}/{name}/{version}")
    async def _export_package(
        request: Request, namespace: str, name: str, version: str
    ) -> Response:
        _guard(request, config)
        try:
            blob = unit.service.build_package_archive(namespace, name, version)
        except CreatorError as error:
            raise _creator_error(error) from error
        filename = f"{namespace}.{name}-{version}.zip"
        return Response(
            content=blob,
            media_type="application/zip",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )

    @router.get("/hub/status")
    async def _hub_status(request: Request) -> dict:
        """交付页查询本实例配没配 Hub：未配置时上传入口禁用，不会出现点了报错。"""
        _guard(request, config)
        base_url = getattr(config, "hub_base_url", "") or ""
        return {
            "configured": bool(base_url),
            "base_url": base_url or None,
            "uploaded_by": getattr(config, "hub_uploaded_by", "ghrah"),
        }

    @router.post("/hub/publish")
    async def _hub_publish(request: Request) -> dict:
        """把已安装版本的包代理上传登记到 Hub。

        打包复用导出通道（``build_package_archive``，与「下载 zip」同字节），
        上传/幂等/冲突语义见 ``ability_creator/hub_upload.py``。
        """
        _guard(request, config)
        base_url = getattr(config, "hub_base_url", "") or ""
        if not base_url:
            raise _creator_error(CreatorError("hub_unconfigured", "本实例未配置 Hub 地址"))
        body = await request.json()
        if not isinstance(body, dict):
            raise AbilityApiError("invalid_request", "body 必须是对象")
        namespace = body.get("namespace")
        name = body.get("name")
        version = body.get("version")
        if not all(isinstance(v, str) and v for v in (namespace, name, version)):
            raise AbilityApiError("invalid_request", "body 需要 namespace/name/version")
        try:
            blob = unit.service.build_package_archive(namespace, name, version)
        except CreatorError as error:
            raise _creator_error(error) from error
        try:
            return await publish_to_hub(
                base_url=base_url,
                uploaded_by=getattr(config, "hub_uploaded_by", "ghrah"),
                namespace=namespace,
                name=name,
                version=version,
                blob=blob,
            )
        except CreatorError as error:
            raise _creator_error(error) from error

    @router.get("/export/agent-bundle/{template_id}")
    async def _export_agent_bundle(request: Request, template_id: str) -> Response:
        _guard(request, config)
        if unit._templates is None:
            raise AbilityApiError("capability_unavailable", "模板库未初始化")
        try:
            record = await unit._templates.get(template_id)
        except TemplateNotFoundError as error:
            raise AbilityApiError("not_found", f"模板不存在: {template_id}") from error
        document = record.config().document()
        try:
            blob = build_agent_bundle(document, record.revision)
        except CreatorError as error:
            raise _creator_error(error) from error
        metadata = document.get("metadata") or {}
        filename = f"{metadata.get('namespace')}.{metadata.get('name')}-agent.zip"
        return Response(
            content=blob,
            media_type="application/zip",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )

    @router.get("/projects/{project_id}/export/agent-app/{template_id}")
    async def _export_agent_app_bundle(
        request: Request, project_id: str, template_id: str, package_root: str = Query()
    ) -> Response:
        _guard(request, config)
        if unit._templates is None:
            raise AbilityApiError("capability_unavailable", "模板库未初始化")
        try:
            workspace_root = await unit._project_workspace_root(project_id)
            package_path = _safe_workspace_path(workspace_root, package_root)
        except AbilityApiError:
            raise
        except Exception as error:  # noqa: BLE001 - project manager 错误统一折成 workspace 错
            raise AbilityApiError("workspace_unavailable", str(error)) from error
        try:
            record = await unit._templates.get(template_id)
            blob = build_agent_app_bundle(record.config().document(), record.revision, package_path)
        except TemplateNotFoundError as error:
            raise AbilityApiError("not_found", f"模板不存在: {template_id}") from error
        except CreatorError as error:
            raise _creator_error(error) from error
        metadata = record.config().document().get("metadata") or {}
        filename = f"{metadata.get('namespace')}.{metadata.get('name')}-app.zip"
        return Response(
            content=blob,
            media_type="application/zip",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )

    return router
