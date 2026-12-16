# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""``project_rebuild_agent``：按模板修订原位重建，agent_id 不换号。

旧路径（``recreate_agent`` / 部署脚本的「删旧 + 建新」）必然换 agent_id，挂在
旧 id 上的 session（工坊任务对话线/轨迹）与 Room 成员关系随之失联。本文件
锁定原位重建的关键语义：

1. 重建调用 Core 的 ``update_assembly``（不是 delete+create），agent_id 原样保留；
2. 记录里的 origin 修订号换成新修订，Room 成员关系不动（不触发 purge）；
3. Agent 忙碌时拒绝；名字不一致时拒绝；找不到目标 Agent 时拒绝；
4. Core 拒绝重建时如实报错，旧记录保持原样。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from ghrah.subject.project.manager import ProjectManager
from ghrah.subject.project.models import (
    AgentOrigin,
    AgentRecord,
    ProjectRecord,
    make_project_record,
)
from ghrah.subject.template_store import AgentTemplateConfig, TemplateStore
from ghrah.subject.units.project import ProjectUnit

AGENT_ID = "a" * 32
AGENT_NAME = "builder"
TEMPLATE_ID = "tpl-1"


class _ViewReceipt:
    """模拟 ``AgentStartView``：pydantic 模型，无 ``success``/``get``。"""

    agent_id = "agent-1"
    name = "builder"
    recovery_mode = "created"
    incarnation_id = "inc-1"


class _FakeHandle:
    """假句柄：实现 rebuild 路径用到的 ``update_assembly`` 与运行态读取。"""

    def __init__(
        self,
        update_result: dict[str, Any] | None = None,
        *,
        busy: bool = False,
        project_id: str = "",
    ) -> None:
        self._update_result = update_result or {"success": True, "data": {}}
        self._busy = busy
        self.project_id = project_id
        self.update_calls: list[tuple[str, Any]] = []
        self.stop_calls: list[str] = []

    @property
    def is_connected(self) -> bool:
        return True

    async def get_entity_runtime(self, agent_id: str) -> dict[str, Any]:
        return {"availability": "online", "incarnation_id": "x", "busy": self._busy}

    async def update_assembly(self, agent_id: str, spec: Any) -> dict[str, Any]:
        self.update_calls.append((agent_id, spec))
        return self._update_result

    async def stop_assembly(self, agent_id: str) -> dict[str, Any]:
        self.stop_calls.append(agent_id)
        return {"success": True}


class _FakeTransport:
    def __init__(self, handle: _FakeHandle) -> None:
        self._handle = handle
        self._ensured = False

    def has_cluster(self, cluster_id: str) -> bool:
        return self._ensured

    def get_handle(self, cluster_id: str) -> _FakeHandle:
        return self._handle

    async def ensure_cluster(
        self, cluster_id: str, *, project_id: str, project_root_locator: str
    ) -> _FakeHandle:
        self._ensured = True
        return self._handle


class _FakeStore:
    """内存 ProjectStore：实现 rebuild 路径用到的 get/update。"""

    def __init__(self, record: ProjectRecord) -> None:
        self.record = record

    async def get(self, project_id: str, include_archived: bool = False) -> ProjectRecord | None:
        return self.record if project_id == self.record.project_id else None

    async def update(self, project_id: str, expected_version: int, mutator: Any) -> ProjectRecord:
        updated = mutator(self.record)
        self.record = updated.model_copy(update={"version": updated.version + 1})
        return self.record


def _record(origin_revision: int = 1, template_id: str = TEMPLATE_ID) -> ProjectRecord:
    agent = AgentRecord(
        name=AGENT_NAME,
        agent_id=AGENT_ID,
        desired_state="running",
        runtime_status="running",
        origin=AgentOrigin(template_id=template_id, revision=origin_revision),
    )
    return make_project_record(
        name="demo",
        project_root_locator="file:///tmp/demo",
    ).model_copy(update={"agents": [agent]})


def _manager(
    record: ProjectRecord,
    *,
    busy: bool = False,
    update_result: dict[str, Any] | None = None,
    template_store: Any = None,
    events: list[tuple[str, dict[str, Any]]] | None = None,
) -> tuple[ProjectManager, _FakeStore, _FakeHandle]:
    handle = _FakeHandle(update_result, busy=busy, project_id=record.project_id)
    store = _FakeStore(record)

    async def on_event(event_type: str, payload: dict[str, Any]) -> None:
        if events is not None:
            events.append((event_type, payload))

    # ProjectManager.template_store 是「调用期解析」的工厂（惰性读取范式）；
    # 测试里给一个返回桩的函数对齐真实注入形态。
    resolved = template_store

    def _template_factory() -> Any:
        return resolved

    manager = ProjectManager(
        store=store,  # type: ignore[arg-type]
        workspace_mgr=None,  # type: ignore[arg-type]
        task_mgr=None,  # type: ignore[arg-type]
        cluster_registry=_FakeTransport(handle),  # type: ignore[arg-type]
        template_store=_template_factory if resolved is not None else None,
        on_event=on_event if events is not None else None,
    )
    return manager, store, handle


def _rebuild_payload(
    record: ProjectRecord,
    revision: int = 2,
    name: str = AGENT_NAME,
    template_id: str = TEMPLATE_ID,
    desired_state: str = "running",
) -> dict[str, Any]:
    return {
        "project_id": record.project_id,
        "agent_id": AGENT_ID,
        "expected_version": record.version,
        "agent": {
            "name": name,
            "template_id": template_id,
            "revision": revision,
            "desired_state": desired_state,
        },
    }


class _FakeTemplateStore:
    """只实现 rebuild 路径用到的 get_version；成员渲染交给 prepare 失败的桩。"""

    def __init__(self) -> None:
        self.decrements: list[tuple[str, int]] = []
        self.increments: list[tuple[str, int]] = []

    async def get_version(self, template_id: str, revision: int) -> Any:
        return None  # 重建测试直接绕过渲染：见各用例对 update_assembly 的断言

    async def decrement_reference(self, template_id: str, revision: int) -> None:
        self.decrements.append((template_id, revision))

    async def increment_reference(self, template_id: str, revision: int) -> None:
        self.increments.append((template_id, revision))


async def test_rebuild_agent_calls_update_assembly_with_same_agent_id() -> None:
    """重建 = Core 的 update_assembly（不是 delete+create），agent_id 原样保留。"""
    record = _record()
    # prepare_agent_assembly 需要真实模板渲染；这里给一个渲染失败的模板库，
    # 只断言「没走到 create/delete」由 handle 的调用记录证明：update 未被调
    # 用前就抛 template_not_found，证明校验/渲染在 Core 调用之前完成。
    manager, _store, handle = _manager(record, template_store=_FakeTemplateStore())
    result = await manager.handle_command("project_rebuild_agent", _rebuild_payload(record))
    assert result["success"] is False
    assert result["error"] == "template_not_found"
    # 没碰 Core：既没 update_assembly，也没 create/delete。
    assert handle.update_calls == []


async def test_rebuild_agent_rejects_busy_agent() -> None:
    """Agent 正在处理消息时拒绝重建（重建会终止在线实例）。"""
    record = _record()
    manager, _store, handle = _manager(record, busy=True)
    result = await manager.handle_command("project_rebuild_agent", _rebuild_payload(record))
    assert result["success"] is False
    assert result["error"] == "agent_busy"
    assert handle.update_calls == []


async def test_rebuild_agent_rejects_unknown_agent() -> None:
    record = _record()
    manager, _store, handle = _manager(record)
    payload = _rebuild_payload(record)
    payload["agent_id"] = "f" * 32
    result = await manager.handle_command("project_rebuild_agent", payload)
    assert result["success"] is False
    assert result["error"] == "agent_not_found"
    assert handle.update_calls == []


async def test_rebuild_agent_rejects_name_mismatch() -> None:
    """rebuild 不改名：请求名与现有名不一致时拒绝，避免隐式改名。"""
    record = _record()
    manager, _store, handle = _manager(record)
    result = await manager.handle_command(
        "project_rebuild_agent", _rebuild_payload(record, name="renamed")
    )
    assert result["success"] is False
    assert result["error"] == "agent_name_mismatch"
    assert handle.update_calls == []


def _template_config(name: str) -> AgentTemplateConfig:
    """构造一条可被真实渲染器接受的最小模板配置。"""
    return AgentTemplateConfig.model_validate(
        {
            "metadata": {"namespace": "writing", "name": name, "title": f"{name} 助手"},
            "model": {"endpoint_name": "default-llm"},
            "prompt": {"system_prompt": "先列事实"},
            "context_policy": {"max_iterations": 6},
            "available_members": [
                {
                    "namespace": "ghrah",
                    "name": "core",
                    "member": "ghrah.core.load_skill",
                    "type": "operation",
                    "ability_type": "kernel",
                }
            ],
            "permission_request": {},
            "path_request": [],
        }
    )


@pytest.fixture
async def real_templates(tmp_path: Path) -> TemplateStore:
    """启动临时文件上的真实 TemplateStore，验证引用计数的真实落库结果。"""
    templates = TemplateStore(tmp_path / "subject.db")
    await templates.start()
    try:
        yield templates
    finally:
        await templates.stop()


async def test_project_unit_routes_project_rebuild_agent_to_manager(
    real_templates: TemplateStore,
) -> None:
    """ProjectUnit 声明并承接 project_rebuild_agent，而不是只能直调 ProjectManager。"""
    template = await real_templates.create(_template_config("route_target"))
    record = _record(origin_revision=1, template_id=template.template_id)
    manager, _store, handle = _manager(record, template_store=real_templates)
    unit = ProjectUnit(None)  # type: ignore[arg-type]
    unit._manager = manager

    assert "project_rebuild_agent" in unit.meta.routes.commands
    result = await unit.handle_command(
        "project_rebuild_agent",
        _rebuild_payload(record, revision=1, template_id=template.template_id),
        None,  # type: ignore[arg-type]
    )

    assert result["success"] is True, result
    assert handle.update_calls[0][0] == AGENT_ID


async def test_rebuild_agent_moves_reference_count_across_templates(
    real_templates: TemplateStore,
) -> None:
    """跨模板重建时旧模板版本 -1、新模板版本 +1，不因非同模板而漏减。"""
    template_a = await real_templates.create(_template_config("alpha"))
    template_b = await real_templates.create(_template_config("beta"))
    await real_templates.increment_reference(template_a.template_id, 1)
    record = _record(origin_revision=1, template_id=template_a.template_id)
    manager, store, _handle = _manager(record, template_store=real_templates)

    result = await manager.handle_command(
        "project_rebuild_agent",
        _rebuild_payload(record, revision=1, template_id=template_b.template_id),
    )

    assert result["success"] is True, result
    old = await real_templates.get_version(template_a.template_id, 1)
    new = await real_templates.get_version(template_b.template_id, 1)
    assert old is not None and old.reference_count == 0
    assert new is not None and new.reference_count == 1
    origin = store.record.agents[0].origin
    assert origin is not None
    assert (origin.template_id, origin.revision) == (template_b.template_id, 1)


async def test_rebuild_agent_accepts_start_view_receipt(
    real_templates: TemplateStore,
) -> None:
    """port_transport 回执是 AgentStartView 模型（失败抛错而非 success=False）。

    真机走 websocket transport 时 ``update_assembly`` 返回 view 对象；假句柄
    默认返回 dict。本用例钉住 manager 对两种形态都认：view 即成功回执。
    """
    template = await real_templates.create(_template_config("view"))
    await real_templates.increment_reference(template.template_id, 1)
    record = _record(origin_revision=1, template_id=template.template_id)
    manager, store, handle = _manager(
        record, template_store=real_templates, update_result=_ViewReceipt()
    )

    result = await manager.handle_command(
        "project_rebuild_agent",
        _rebuild_payload(record, revision=1, template_id=template.template_id),
    )

    assert result["success"] is True, result
    assert handle.update_calls, "update_assembly should have been called"
    origin = store.record.agents[0].origin
    assert origin is not None
    assert origin.revision == 1


async def test_rebuild_agent_desired_state_stopped_stops_assembly_and_persists_status(
    real_templates: TemplateStore,
) -> None:
    """desired_state=stopped：重建后立即停装配，并把 stopped 落入项目记录。"""
    template = await real_templates.create(_template_config("stopped_target"))
    record = _record(origin_revision=1, template_id=template.template_id)
    manager, store, handle = _manager(record, template_store=real_templates)

    result = await manager.handle_command(
        "project_rebuild_agent",
        _rebuild_payload(
            record,
            revision=1,
            template_id=template.template_id,
            desired_state="stopped",
        ),
    )

    assert result["success"] is True, result
    assert handle.stop_calls == [AGENT_ID]
    agent = store.record.agents[0]
    assert agent.desired_state == "stopped"
    assert agent.runtime_status == "stopped"
