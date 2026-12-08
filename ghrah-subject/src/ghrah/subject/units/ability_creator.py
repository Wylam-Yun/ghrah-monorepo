# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""AbilityCreatorUnit：接 ``ability_creator_*`` 与 ``agent_template_create`` 命令。

能力包 ``local.ability_creator`` 里的 Operation 只做参数转发，真正的生成、校验、
构建与安装由本单元承接（Operation 文件被安装进实例后拿不到 Subject 的服务对象，
只能经宿主命令回来）。本单元不挂 HTTP 路由。
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from agentconf import AgentsConfig
from ghrah.protocol.agent_control import AgentTemplateCreateRequest
from pydantic import ValidationError

from ghrah.subject.ability_creator.service import CreatorError, CreatorService
from ghrah.subject.runtime.service_keys import (
    CORE_CATALOG_SERVICE,
    CORE_PORT_SERVICE,
    TEMPLATE_STORE,
)
from ghrah.subject.template_store.service import AgentTemplateService
from ghrah.subject.unit.base import CommandContext, RouteSpec, SubjectUnit, UnitMeta

logger = logging.getLogger(__name__)

__all__ = ["ABILITY_CREATOR_COMMANDS", "AbilityCreatorUnit"]

#: 本单元处理的全部命令名。``agent_template_create`` 供 ``save_template`` 调用。
ABILITY_CREATOR_COMMANDS: frozenset[str] = frozenset(
    {
        "ability_creator_draft_create",
        "ability_creator_skill_write",
        "ability_creator_operation_write",
        "ability_creator_template_render",
        "ability_creator_validate",
        "ability_creator_package_build",
        "ability_creator_package_install",
        "agent_template_create",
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
    }
)


def _ok(data: dict[str, Any]) -> dict[str, Any]:
    return {"success": True, "data": data, "error": None}


def _fail(message: str, code: str) -> dict[str, Any]:
    """失败回执；``code`` 必填，保证调用方拿到的失败形状一致。"""
    return {"success": False, "data": None, "error": message, "code": code}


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
        install_root = getattr(getattr(config, "ability", None), "install_root", None)
        data_dir = Path(getattr(getattr(config, "persistence", None), "db_path", "")).parent
        self._draft_root = data_dir / "ability-creator" if data_dir.name else Path()
        self._install_root = Path(install_root) if install_root else None
        self._meta = UnitMeta(
            name="ability_creator",
            requires=frozenset({TEMPLATE_STORE, CORE_CATALOG_SERVICE, CORE_PORT_SERVICE}),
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
        self._service = CreatorService(draft_root=self._draft_root, install_root=self._install_root)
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
        self._ctx = None

    async def _endpoint_of(self, project_id: str, agent_id: str) -> str | None:
        """读某个 Agent 生效的模型端点名；读不到返回 ``None``。

        配置权威在 Core 的实例快照，Subject 不持有模型配置，只能回读。走的是按项目的
        Core 端口上的 ``get_agent_config`` 命令——``core.catalog`` 那个服务只有能力包
        相关的读面，没有 Agent 配置。
        """
        if not agent_id or not project_id or self._core_ports is None:
            return None
        try:
            port = self._core_ports.for_project(project_id)
            receipt = await port.dispatch("get_agent_config", {"agent_id": agent_id})
        except Exception:  # noqa: BLE001 - 回读失败按「不知道」处理，由调用方决定怎么兜底
            logger.warning("ability creator: 读取 Agent %s 的模型端点失败", agent_id, exc_info=True)
            return None
        if not isinstance(receipt, dict) or not receipt.get("success"):
            return None
        data = receipt.get("data") or {}
        model = data.get("model") if isinstance(data, dict) else None
        name = model.get("endpoint_name") if isinstance(model, dict) else None
        return name or None

    async def handle_command(
        self,
        command: str,
        payload: dict[str, Any],
        cmd_ctx: CommandContext,
    ) -> dict[str, Any]:
        if command == "agent_template_create":
            return await self._create_template(payload)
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
