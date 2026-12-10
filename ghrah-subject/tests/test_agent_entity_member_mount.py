# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""运行期挂载/卸载成员的实体操作：Subject 只校验与转发，事实在 Core。

挂载的权威是 Core 的授权关系库与实例快照。Subject 负责：确认 Agent 属于
本项目、在项目生命周期锁内调用、把 Core 的原因码翻译成稳定领域码。
"""

from __future__ import annotations

from typing import Any

from ghrah.subject.project.manager import ProjectManager
from ghrah.subject.project.models import AgentRecord, make_project_record

AGENT_ID = "a" * 32
MEMBER = "wylam.dev_tools.clean_text"


class _ProjectStore:
    """内存 ProjectStore：只实现实体操作路径用到的 get / update。"""

    def __init__(self, record: Any) -> None:
        self.record = record

    async def get(self, project_id: str, include_archived: bool = False) -> Any:
        return self.record if project_id == self.record.project_id else None

    async def update(self, project_id: str, expected_version: int, mutator: Any) -> Any:
        assert expected_version == self.record.version
        updated = mutator(self.record)
        self.record = updated.model_copy(update={"version": updated.version + 1})
        return self.record


class _Handle:
    """假 Core 句柄：记录挂载/卸载调用并回答运行态。"""

    def __init__(self) -> None:
        self.project_id = ""
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.mount_reply: dict[str, Any] = {"success": True, "data": {"status": "mounted"}}
        self.unmount_reply: dict[str, Any] = {"success": True, "data": {"status": "unmounted"}}

    @property
    def is_connected(self) -> bool:
        return True

    async def get_entity_runtime(self, agent_id: str) -> dict[str, Any]:
        return {"availability": "online", "incarnation_id": "inc-1", "agent_id": agent_id}

    async def mount_member(
        self,
        agent_id: str,
        member: str,
        version: str,
        bind: bool = True,
    ) -> dict[str, Any]:
        """签名与真实的 CoreUnitHandle / PortClusterHandle 一致。"""
        self.calls.append(
            ("mount", {"agent_id": agent_id, "member": member, "version": version, "bind": bind})
        )
        return self.mount_reply

    async def unmount_member(self, agent_id: str, member: str, version: str) -> dict[str, Any]:
        self.calls.append(("unmount", {"agent_id": agent_id, "member": member, "version": version}))
        return self.unmount_reply


class _Transport:
    def __init__(self, handle: _Handle) -> None:
        self._handle = handle

    def has_cluster(self, cluster_id: str) -> bool:
        return True

    def get_handle(self, cluster_id: str) -> _Handle:
        return self._handle

    async def ensure_cluster(self, *_args: Any, **_kwargs: Any) -> _Handle:
        return self._handle


def _wired() -> tuple[ProjectManager, _ProjectStore, _Handle]:
    project = make_project_record(name="demo", project_root_locator="file:///tmp/demo").model_copy(
        update={
            "agents": [
                AgentRecord(
                    name="weekly",
                    agent_id=AGENT_ID,
                    desired_state="running",
                    runtime_status="running",
                )
            ]
        }
    )
    store = _ProjectStore(project)
    handle = _Handle()
    handle.project_id = project.project_id
    manager = ProjectManager(
        store=store,  # type: ignore[arg-type]
        workspace_mgr=None,  # type: ignore[arg-type]
        task_mgr=None,  # type: ignore[arg-type]
        cluster_registry=_Transport(handle),  # type: ignore[arg-type]
    )
    return manager, store, handle


async def _entity(
    manager: ProjectManager, store: _ProjectStore, operation: dict[str, Any]
) -> dict[str, Any]:
    return await manager.handle_command(
        "agent_entity",
        {
            "project_id": store.record.project_id,
            "agent_id": AGENT_ID,
            "operation": operation,
        },
    )


async def test_member_mount_is_forwarded_to_core() -> None:
    manager, store, handle = _wired()

    result = await _entity(
        manager, store, {"type": "member.mount", "member": MEMBER, "version": "0.2.0"}
    )

    assert result["success"] is True, result
    assert handle.calls == [
        (
            "mount",
            {
                "agent_id": AGENT_ID,
                "member": MEMBER,
                "version": "0.2.0",
                "bind": True,
            },
        )
    ]


async def test_member_mount_forwards_bind_false() -> None:
    manager, store, handle = _wired()

    result = await _entity(
        manager,
        store,
        {"type": "member.mount", "member": MEMBER, "version": "0.2.0", "bind": False},
    )

    assert result["success"] is True, result
    assert handle.calls[0][1]["bind"] is False


async def test_member_mount_reports_the_status_core_returned() -> None:
    manager, store, handle = _wired()
    handle.mount_reply = {"success": True, "data": {"status": "already_mounted"}}

    result = await _entity(
        manager, store, {"type": "member.mount", "member": MEMBER, "version": "0.2.0"}
    )

    assert result["success"] is True, result
    assert result["data"]["status"] == "already_mounted"


async def test_member_unmount_is_forwarded_to_core() -> None:
    manager, store, handle = _wired()

    result = await _entity(
        manager, store, {"type": "member.unmount", "member": MEMBER, "version": "0.2.0"}
    )

    assert result["success"] is True, result
    assert handle.calls == [
        ("unmount", {"agent_id": AGENT_ID, "member": MEMBER, "version": "0.2.0"})
    ]


async def test_member_mount_requires_member_and_version() -> None:
    """缺 member 或缺 version 在协议层就被拒，不会落到 Core。"""
    manager, store, handle = _wired()

    no_member = await _entity(manager, store, {"type": "member.mount", "version": "0.2.0"})
    no_version = await _entity(manager, store, {"type": "member.mount", "member": MEMBER})

    assert no_member["success"] is False
    assert no_version["success"] is False
    assert handle.calls == []


async def test_member_mount_leaves_a_non_boolean_bind_to_core() -> None:
    """协议层对 bind 是宽松校验，非布尔值由 Core 的命令处理器拒绝。"""
    manager, store, handle = _wired()
    handle.mount_reply = {"success": False, "error": "bind must be a boolean"}

    result = await _entity(
        manager,
        store,
        {"type": "member.mount", "member": MEMBER, "version": "0.2.0", "bind": "yes"},
    )

    assert result["success"] is False
    assert result["error"] == "agent_member_mount_failed"
    assert "bind must be a boolean" in str(result.get("error_detail"))


async def test_member_mount_rejects_unknown_agent() -> None:
    manager, store, handle = _wired()

    result = await manager.handle_command(
        "agent_entity",
        {
            "project_id": store.record.project_id,
            "agent_id": "f" * 32,
            "operation": {"type": "member.mount", "member": MEMBER, "version": "0.2.0"},
        },
    )

    assert result["success"] is False
    assert result["error"] == "agent_not_found"
    assert handle.calls == []


async def test_member_mount_translates_busy() -> None:
    manager, store, handle = _wired()
    handle.mount_reply = {"success": False, "error": "agent_busy"}

    result = await _entity(
        manager, store, {"type": "member.mount", "member": MEMBER, "version": "0.2.0"}
    )

    assert result["success"] is False
    assert result["error"] == "agent_busy"


async def test_member_mount_translates_member_not_found() -> None:
    manager, store, handle = _wired()
    handle.mount_reply = {"success": False, "error": "member_not_found"}

    result = await _entity(
        manager, store, {"type": "member.mount", "member": MEMBER, "version": "0.2.0"}
    )

    assert result["success"] is False
    assert result["error"] == "member_not_found"


async def test_member_mount_reports_other_core_failures() -> None:
    manager, store, handle = _wired()
    handle.mount_reply = {"success": False, "error": "attach_failed"}

    result = await _entity(
        manager, store, {"type": "member.mount", "member": MEMBER, "version": "0.2.0"}
    )

    assert result["success"] is False
    assert result["error"] == "agent_member_mount_failed"
    assert "attach_failed" in str(result.get("error_detail"))


async def test_member_unmount_reports_other_core_failures() -> None:
    manager, store, handle = _wired()
    handle.unmount_reply = {"success": False, "error": "snapshot_write_failed"}

    result = await _entity(
        manager, store, {"type": "member.unmount", "member": MEMBER, "version": "0.2.0"}
    )

    assert result["success"] is False
    assert result["error"] == "agent_member_unmount_failed"
    assert "snapshot_write_failed" in str(result.get("error_detail"))


async def test_member_mount_does_not_change_the_project_record() -> None:
    """挂载不改 Subject 的项目记录：成员事实只在 Core 的快照与授权库里。"""
    manager, store, handle = _wired()
    before = store.record.model_dump(mode="json")

    await _entity(manager, store, {"type": "member.mount", "member": MEMBER, "version": "0.2.0"})

    assert store.record.model_dump(mode="json") == before


async def test_member_mount_rejects_an_empty_member_before_reaching_core() -> None:
    """空成员名在协议层就被拒，不会落到 Core。"""
    manager, store, handle = _wired()

    result = await _entity(
        manager, store, {"type": "member.mount", "member": "", "version": "0.2.0"}
    )

    assert result["success"] is False
    # handle_command 把协议校验失败统一包成这个前缀，是既有行为。
    assert str(result["error"]).startswith("invalid payload")
    assert handle.calls == []


async def test_member_mount_leaves_member_name_format_to_core() -> None:
    """成员全名合不合法由 Core 的挂载逻辑判定，Subject 不另立一套格式规则。"""
    manager, store, handle = _wired()
    handle.mount_reply = {"success": False, "error": "invalid_member"}

    result = await _entity(
        manager, store, {"type": "member.mount", "member": "no-dots", "version": "0.2.0"}
    )

    assert result["success"] is False
    assert result["error"] == "agent_member_mount_failed"
    assert "invalid_member" in str(result.get("error_detail"))
    assert handle.calls[0][1]["member"] == "no-dots"
