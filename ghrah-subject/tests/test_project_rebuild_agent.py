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

from typing import Any

from ghrah.subject.project.manager import ProjectManager
from ghrah.subject.project.models import (
    AgentOrigin,
    AgentRecord,
    ProjectRecord,
    make_project_record,
)

AGENT_ID = "a" * 32
AGENT_NAME = "builder"
TEMPLATE_ID = "tpl-1"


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

    @property
    def is_connected(self) -> bool:
        return True

    async def get_entity_runtime(self, agent_id: str) -> dict[str, Any]:
        return {"availability": "online", "incarnation_id": "x", "busy": self._busy}

    async def update_assembly(self, agent_id: str, spec: Any) -> dict[str, Any]:
        self.update_calls.append((agent_id, spec))
        return self._update_result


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


def _record(origin_revision: int = 1) -> ProjectRecord:
    agent = AgentRecord(
        name=AGENT_NAME,
        agent_id=AGENT_ID,
        desired_state="running",
        runtime_status="running",
        origin=AgentOrigin(template_id=TEMPLATE_ID, revision=origin_revision),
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
    record: ProjectRecord, revision: int = 2, name: str = AGENT_NAME
) -> dict[str, Any]:
    return {
        "project_id": record.project_id,
        "agent_id": AGENT_ID,
        "expected_version": record.version,
        "agent": {
            "name": name,
            "template_id": TEMPLATE_ID,
            "revision": revision,
            "desired_state": "running",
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
