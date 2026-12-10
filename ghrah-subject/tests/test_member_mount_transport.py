# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""挂载/卸载成员在 Subject 传输层的转发。

传输层只做三件事：发对命令名、带对参数、把 Core 的回执原样交回
（调用方要靠回执里的 ``status`` 区分 mounted / offline / already_mounted）。
"""

from __future__ import annotations

from typing import Any

from ghrah.protocol.types import CommandType
from ghrah.protocol.views.core import AgentMemberView

from ghrah.subject.core_cluster.registry import CoreUnitHandle
from ghrah.subject.runtime.port_transport import PortClusterHandle
from ghrah.subject.units.core_cluster import (
    _PROJECT_AGENT_COMMANDS,
    _RUNTIME_REVIVING_COMMANDS,
    _TARGET_FIELDS,
)

AGENT_ID = "a" * 32
MEMBER = "wylam.dev_tools.clean_text"


class _RecordingUnit:
    """假 CoreUnit：记录收到的命令与参数，按预设回执。"""

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.replies: dict[str, dict[str, Any]] = {
            "agent_mount_member": {"success": True, "data": {"status": "mounted"}},
            "agent_unmount_member": {"success": True, "data": {"status": "unmounted"}},
        }

    async def handle_command(
        self, command: str, payload: dict[str, Any], cmd_ctx: Any
    ) -> dict[str, Any]:
        self.calls.append((command, payload))
        return self.replies.get(command, {"success": False, "error": f"unknown: {command}"})


def _unit_handle(unit: _RecordingUnit) -> CoreUnitHandle:
    """进程内直达的 handle：直接把命令交给 CoreUnit。"""
    return CoreUnitHandle(
        registry=None,  # type: ignore[arg-type]
        cluster_id="cluster-1",
        project_id="project-1",
        project_root_locator="file:///tmp/demo",
        unit=unit,
    )


async def test_handle_forwards_mount_with_the_expected_command() -> None:
    unit = _RecordingUnit()

    result = await _unit_handle(unit).mount_member(AGENT_ID, MEMBER, "0.2.0")

    assert result == {"success": True, "data": {"status": "mounted"}}
    assert unit.calls == [
        (
            "agent_mount_member",
            {"agent_id": AGENT_ID, "member": MEMBER, "version": "0.2.0", "bind": True},
        )
    ]


async def test_handle_forwards_mount_unbound() -> None:
    unit = _RecordingUnit()

    await _unit_handle(unit).mount_member(AGENT_ID, MEMBER, "0.2.0", bind=False)

    assert unit.calls[0][1]["bind"] is False


async def test_handle_forwards_unmount() -> None:
    unit = _RecordingUnit()

    result = await _unit_handle(unit).unmount_member(AGENT_ID, MEMBER, "0.2.0")

    assert result == {"success": True, "data": {"status": "unmounted"}}
    assert unit.calls == [
        (
            "agent_unmount_member",
            {"agent_id": AGENT_ID, "member": MEMBER, "version": "0.2.0"},
        )
    ]


async def test_handle_returns_core_failure_unchanged() -> None:
    unit = _RecordingUnit()
    unit.replies["agent_mount_member"] = {"success": False, "error": "agent_busy"}

    result = await _unit_handle(unit).mount_member(AGENT_ID, MEMBER, "0.2.0")

    assert result == {"success": False, "error": "agent_busy"}


async def test_handle_reports_shutdown_cluster() -> None:
    unit = _RecordingUnit()
    handle = _unit_handle(unit)
    handle._alive = False

    result = await handle.mount_member(AGENT_ID, MEMBER, "0.2.0")

    assert result["success"] is False
    assert unit.calls == []


class _Port:
    """假协议端口：记录 agents.mount_member / unmount_member 的调用。"""

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []

    @property
    def agents(self) -> _Port:
        return self

    async def mount_member(
        self, *, agent_id: str, member: str, version: str, bind: bool = True
    ) -> dict[str, Any]:
        self.calls.append(
            ("mount", {"agent_id": agent_id, "member": member, "version": version, "bind": bind})
        )
        return AgentMemberView(agent_id=agent_id, member=member, status="mounted")

    async def unmount_member(self, *, agent_id: str, member: str, version: str) -> AgentMemberView:
        self.calls.append(("unmount", {"agent_id": agent_id, "member": member, "version": version}))
        return AgentMemberView(agent_id=agent_id, member=member, status="unmounted")


class _FakeTransport:
    """PortClusterHandle 只从 transport 读三样：条目、按项目取端口、是否仍注册。"""

    def __init__(self, port: _Port) -> None:
        self._port = port
        self.connected = True

    def _entry(self, cluster_id: str) -> Any:
        from types import SimpleNamespace

        return SimpleNamespace(project_id="project-1")

    def port_for(self, project_id: str) -> _Port:
        return self._port

    def has_cluster(self, cluster_id: str) -> bool:
        return self.connected


def _port_handle(port: _Port) -> PortClusterHandle:
    return PortClusterHandle(_FakeTransport(port), "cluster-1")  # type: ignore[arg-type]


async def test_port_handle_mount_carries_the_status_back() -> None:
    port = _Port()

    result = await _port_handle(port).mount_member(AGENT_ID, MEMBER, "0.2.0", bind=False)

    assert result == {
        "success": True,
        "data": {"agent_id": AGENT_ID, "member": MEMBER, "status": "mounted", "changed": True},
    }
    assert port.calls == [
        (
            "mount",
            {"agent_id": AGENT_ID, "member": MEMBER, "version": "0.2.0", "bind": False},
        )
    ]


async def test_port_handle_mount_defaults_to_bound() -> None:
    port = _Port()

    await _port_handle(port).mount_member(AGENT_ID, MEMBER, "0.2.0")

    assert port.calls[0][1]["bind"] is True


async def test_port_handle_unmount_carries_the_status_back() -> None:
    port = _Port()

    result = await _port_handle(port).unmount_member(AGENT_ID, MEMBER, "0.2.0")

    assert result == {
        "success": True,
        "data": {"agent_id": AGENT_ID, "member": MEMBER, "status": "unmounted", "changed": True},
    }
    assert port.calls == [("unmount", {"agent_id": AGENT_ID, "member": MEMBER, "version": "0.2.0"})]


async def test_port_handle_reports_shutdown_cluster() -> None:
    port = _Port()
    handle = _port_handle(port)
    handle._transport.connected = False

    mounting = await handle.mount_member(AGENT_ID, MEMBER, "0.2.0")
    unmounting = await handle.unmount_member(AGENT_ID, MEMBER, "0.2.0")

    assert mounting["success"] is False
    assert unmounting["success"] is False
    assert port.calls == []


def test_subject_unit_declares_the_two_commands() -> None:
    """Subject 的命令单元对外声明这两个命令，宿主命令才派发得进去。"""
    assert "agent_mount_member" in _PROJECT_AGENT_COMMANDS
    assert "agent_unmount_member" in _PROJECT_AGENT_COMMANDS


def test_subject_unit_refuses_the_two_commands_for_inactive_projects() -> None:
    """挂载/卸载会改授权并改动运行中的 Agent：项目非 ACTIVE 时必须拒绝，
    不能让一条命令把已停止或归档的项目惰性复活。"""
    assert CommandType.AGENT_MOUNT_MEMBER.value in _RUNTIME_REVIVING_COMMANDS
    assert CommandType.AGENT_UNMOUNT_MEMBER.value in _RUNTIME_REVIVING_COMMANDS


def test_subject_unit_addresses_the_agent_by_id() -> None:
    """按 project_id + agent_id 稳定寻址，不按可重名的 name 解析。"""
    assert _TARGET_FIELDS[CommandType.AGENT_MOUNT_MEMBER.value] == ""
    assert _TARGET_FIELDS[CommandType.AGENT_UNMOUNT_MEMBER.value] == ""
