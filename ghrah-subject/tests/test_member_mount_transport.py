# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""挂载/卸载成员在 Subject 传输层的转发。

传输层只做三件事：发对命令名、带对参数、把 Core 的回执原样交回
（调用方要靠回执里的 ``status`` 区分 mounted / offline / already_mounted）。
"""

from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace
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


async def test_port_dispatch_does_not_double_wrap_the_receipt() -> None:
    """按命令名派发时，回执只能有一层。

    PortClusterHandle.dispatch() 会把 _dispatch_command 的返回值统一包成
    {"success", "data", "error"}。里面的分支如果返回已经包好的回执，就会被套成
    data.success / data.data，调用方从 data 里读不到 status。
    2026-12-10 真机上构造 Agent 调 mount_member 拿到的 status 就是空串。
    """
    port = _Port()
    handle = _port_handle(port)

    mounted = await handle.dispatch(
        "agent_mount_member",
        {"agent_id": AGENT_ID, "member": MEMBER, "version": "0.2.0", "bind": False},
    )
    unmounted = await handle.dispatch(
        "agent_unmount_member", {"agent_id": AGENT_ID, "member": MEMBER, "version": "0.2.0"}
    )

    assert mounted["success"] is True and "error" in mounted
    assert mounted["data"] == {
        "agent_id": AGENT_ID,
        "member": MEMBER,
        "status": "mounted",
        "changed": True,
    }
    assert "success" not in mounted["data"], "回执被套了两层"
    assert unmounted["data"]["status"] == "unmounted"


async def test_tool_sees_the_status_through_the_real_dispatch_wrapper() -> None:
    """构造 Agent 的工具经 PortClusterHandle.dispatch 拿到的 status 必须可读。

    工具走的是「宿主命令端口 → ctx.serial → 命令单元 → handle.dispatch(命令名)」。
    这里把真实的工具模块、真实的 PortClusterHandle.dispatch 包装、真实的
    Core API 面串起来，中间不替身——之前端到端测试直接喂 CoreUnit 的回执，
    绕过了 dispatch 包装，所以没发现回执被套了两层。
    """
    import importlib.util

    from ghrah.protocol.views.core import AgentMemberView

    repo = next(
        parent
        for parent in Path(__file__).resolve().parents
        if (parent / "ghrah-subject" / "pyproject.toml").exists()
    )
    operations = (
        repo / "ghrah-subject/src/ghrah/subject/shipped_abilities/ability_creator/operations"
    )
    sys.path.insert(0, str(operations))
    try:
        spec = importlib.util.spec_from_file_location(
            "_op_mount_e2e", operations / "mount_member.py"
        )
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
    finally:
        sys.path.remove(str(operations))

    class _Agents:
        """协议端口的 agents：模拟 Core API 面，返回视图。"""

        async def mount_member(
            self, *, agent_id: str, member: str, version: str, bind: bool = True
        ):
            return AgentMemberView(agent_id=agent_id, member=member, status="mounted")

    class _Port:
        agents = _Agents()

    handle = _port_handle(_Port())  # type: ignore[arg-type]

    class _HostPort:
        async def dispatch(self, command: str, payload: dict[str, Any]) -> dict[str, Any]:
            return await handle.dispatch(
                command,
                {
                    "agent_id": payload["agent_id"],
                    "member": payload["member"],
                    "version": payload["version"],
                    "bind": payload["bind"],
                },
            )

    call = SimpleNamespace(
        arguments={"agent_id": AGENT_ID, "member": MEMBER, "version": "0.2.0"},
        identity=SimpleNamespace(project_id="p1", agent="builder"),
    )
    from ghrah.ability.execution.execution_services import HOST_COMMAND_PORT

    result = await module.execute(call, {HOST_COMMAND_PORT: _HostPort()})

    assert result.outcome.value == "success", result.data
    assert result.data == {"status": "mounted", "member": MEMBER}
