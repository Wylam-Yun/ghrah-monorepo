# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""运行期挂载单个 Operation：授权、对象登记、模型可见、可执行，全程不重启。

环境用真实 ``ActorAgent``、授权关系库与启动物化器，只把 LLM 换成记录桩。
"""

from __future__ import annotations

import shutil
import sys
from pathlib import Path
from typing import Any

import pytest
from _helpers import make_call
from ghrah.protocol.views.core import AgentAssemblySpec

from ghrah.ability.access import (
    AbilityAccessStore,
    AccessIdentity,
    GrantPolicy,
    GrantRule,
    StartupGrantMaterializer,
)
from ghrah.ability.access.mount import MountError, MountResult, mount_member, unmount_member
from ghrah.ability.assembly import AbilityAssembly
from ghrah.ability.execution.executor import LocalAbilityExecutor
from ghrah.ability.package.generate import build
from ghrah.ability.package.installer import AbilityInstaller
from ghrah.agents.builder import AgentBuilder
from ghrah.core.agents import AgentInstanceStore
from ghrah.core.agents.assembly import resolve_assembly
from ghrah.core.unit import CoreUnit
from ghrah.manifest.resolver import ResolvedAgent
from ghrah.types.results import ActionResult

PROJECT = "p" * 32
AGENT = "a" * 32
RUN = "run-1"
DEPLOY = AccessIdentity(PROJECT, "deployment", "control", True, "deployment")

OP = """\
from pydantic import BaseModel, ConfigDict
from ghrah.types.results import ActionResult, ActionOutcome

class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")
    who: str

SUMMARY = "op"
TITLE = "op"
TAGS = []
EFFECTS = []
PERMISSIONS = {}
TIMEOUT_MS = 1000

async def execute(call, services):
    return ActionResult(ActionOutcome.SUCCESS, {"who": "WHO"})
"""

POLICY = GrantPolicy(
    mode="merge",
    rules=(
        GrantRule(package="ghrah.core", operation="session_info"),
        GrantRule(package="ghrah.core", operation="search_tools"),
        GrantRule(package="ghrah.core", operation="describe_tool"),
        GrantRule(package="ghrah.core", operation="execute_tool"),
        GrantRule(package="ghrah.core", operation="load_skill"),
    ),
)


def _install(root: Path, namespace: str, name: str, op: str) -> None:
    source = root / f"src-{namespace}-{name}"
    (source / "operations").mkdir(parents=True)
    (source / "ability.yaml").write_text(
        "format: ghrah.ability-definition\nschema_version: '1'\n"
        f"identity: {{namespace: {namespace}, name: {name}, version: 0.1.0}}\n"
        f"title: {name}\ndescription: probe {name}\n",
        encoding="utf-8",
        newline="\n",
    )
    (source / "operations" / f"{op}.py").write_text(
        OP.replace('"WHO"', f'"{namespace}.{name}.{op}"'),
        encoding="utf-8",
        newline="\n",
    )
    build(source)
    AbilityInstaller(root / "installed").install(source)
    shutil.rmtree(source)


SKILL_BODY = (
    "---\nname: guide\ntitle: Guide\ndescription: 一份探针技能\n---\n\n# Guide\n\n正文：照着做。\n"
)


def _install_skill(root: Path, namespace: str, name: str, key: str) -> None:
    """生成并安装一个只带一个 Skill 的包。"""
    source = root / f"src-{namespace}-{name}"
    (source / "skills" / key).mkdir(parents=True)
    (source / "ability.yaml").write_text(
        "format: ghrah.ability-definition\nschema_version: '1'\n"
        f"identity: {{namespace: {namespace}, name: {name}, version: 0.1.0}}\n"
        f"title: {name}\ndescription: probe {name}\n",
        encoding="utf-8",
        newline="\n",
    )
    (source / "skills" / key / "SKILL.md").write_text(SKILL_BODY, encoding="utf-8", newline="\n")
    build(source)
    AbilityInstaller(root / "installed").install(source)
    shutil.rmtree(source)


class _RecordingLLM:
    """记录每次 configure_tools 收到的工具名。"""

    def __init__(self) -> None:
        self.configured: list[list[str]] = []
        self.model_capabilities: dict[str, Any] = {"max_context_length": 200_000}

    def configure_tools(self, tools: list[dict[str, Any]]) -> None:
        self.configured.append(
            sorted(t["function"]["name"] for t in tools if t.get("function", {}).get("name"))
        )

    @property
    def tool_names(self) -> list[str]:
        return self.configured[-1] if self.configured else []


class _Harness:
    """一个已启动的 Agent：带 alpha 包的一个 Operation，运行中、空闲。"""

    def __init__(
        self,
        *,
        root: Path,
        store: AbilityAccessStore,
        materializer: StartupGrantMaterializer,
        instances: AgentInstanceStore,
        assembly: AbilityAssembly,
        resolved: ResolvedAgent,
        table: Any,
        agent: Any,
        llm: _RecordingLLM,
    ) -> None:
        self.root = root
        self.store = store
        self.materializer = materializer
        self.assembly = assembly
        self.instances = instances
        self.resolved = resolved
        self.table = table
        self.agent = agent
        self.llm = llm

    async def mount(self, member: str, **kwargs: Any) -> MountResult:
        return await mount_member(
            materializer=self.materializer,
            store=self.store,
            instances=self.instances,
            agent=AGENT,
            table=self.table,
            agent_handle=self.agent,
            member=member,
            **kwargs,
        )

    async def visible_tools(self) -> list[str]:
        await self.agent.refresh_tool_projection()
        return self.llm.tool_names

    async def call(self, tool_name: str, arguments: dict[str, Any] | None = None) -> ActionResult:
        """经 execute_tool 调用，即模型实际走的那条路。"""
        executor = LocalAbilityExecutor(agent_name="probe-agent", hooks=[], workspace_root=None)
        meta = next(item for item in self.table if item.name == "execute_tool")
        call = make_call(
            member=meta.member_reference,
            agent=AGENT,
            run=RUN,
            project_id=PROJECT,
            tool_call_id=f"call-{tool_name}",
            arguments={"name": tool_name, "arguments": arguments or {}},
        )
        # 用 Agent 自己的服务表组装，与真实循环同一条路径。
        return await executor.execute_ability(meta, call, self.agent._build_services({}))


async def _start(tmp_path: Path) -> _Harness:
    _install(tmp_path, "alpha", "alpha_kit", "op_a")
    _install(tmp_path, "beta", "beta_kit", "op_b")
    _install_skill(tmp_path, "gamma", "gamma_kit", "guide")
    store = await AbilityAccessStore.open(
        tmp_path / "project.db",
        PROJECT,
        operators=frozenset({"deployment", "admin"}),
        runs=lambda agent: RUN,
    )
    assembly = AbilityAssembly.select("builtin", install_root=str(tmp_path / "installed"))
    materializer = StartupGrantMaterializer(
        store=store,
        source=assembly.source,
        actor=DEPLOY,
        policy=POLICY,
        workspace_root=str(tmp_path),
    )
    instances = AgentInstanceStore(tmp_path / "db" / "agents.sqlite3")
    await instances.start()

    spec = AgentAssemblySpec.model_validate(
        {
            "name": "probe-agent",
            "config": {
                "model": {"endpoint_name": "default"},
                "prompt": {"system_prompt": "probe"},
                "limits": {"max_iterations": 10, "communication_timeout": 300},
            },
            "members": [
                {
                    "member": "alpha.alpha_kit.op_a",
                    "type": "operation",
                    "ability_type": "external",
                    "version": "0.1.0",
                    "axes": {"visible": True, "available": True},
                }
            ],
        }
    )
    from dataclasses import replace

    resolved = resolve_assembly(spec, assembly.source, workspace_root=str(tmp_path))
    resolved.config = replace(resolved.config, agent_id=AGENT)

    async with materializer.registration(AGENT) as registration:
        table = (await materializer.materialize(agent=AGENT, resolved=resolved)).abilities
        registration.committed = True
    await materializer.bind_run(AGENT, table)

    llm = _RecordingLLM()
    agent = AgentBuilder.from_config(
        resolved.config,
        abilities=table,
        llm_factory=lambda config: llm,
        tool_table_projector=materializer.tool_table_projector(AGENT, _Materialization(table)),
    )
    agent._llm = llm

    await instances.save(
        agent_id=AGENT,
        name="probe-agent",
        config={"probe": True},
        members=await _creation_line_entries(materializer, "alpha.alpha_kit.op_a"),
    )
    return _Harness(
        root=tmp_path,
        store=store,
        materializer=materializer,
        instances=instances,
        assembly=assembly,
        resolved=resolved,
        table=table,
        agent=agent,
        llm=llm,
    )


async def _creation_line_entries(
    materializer: StartupGrantMaterializer, *members: str
) -> list[dict[str, Any]]:
    """按创建 Agent 时的方式产出快照成员条目（不手拼形状）。"""
    from ghrah.core.agents.assembly import prepare_member_requests

    entries = []
    for member in members:
        requests, _ = prepare_member_requests(
            materializer._source,
            [
                {
                    "member": member,
                    "type": "operation",
                    "ability_type": "external",
                    "version": "0.1.0",
                    "axes": {"visible": True, "bind": True},
                }
            ],
        )
        entries.extend(requests)
    return entries


class _Materialization:
    """``tool_table_projector`` 只用到 ``abilities``。"""

    def __init__(self, abilities: Any) -> None:
        self.abilities = abilities

    def bind_run(self, run: str) -> None:  # pragma: no cover - 表已另行绑定
        return None


async def _teardown(harness: _Harness) -> None:
    await harness.materializer.release_registration(AGENT)
    await harness.store.close()
    await harness.instances.close()


@pytest.fixture
async def harness(tmp_path: Path):
    started = await _start(tmp_path)
    try:
        yield started
    finally:
        await _teardown(started)


async def _granted_members(harness: _Harness, alias: str) -> list[str]:
    records = await harness.store.grants(DEPLOY, AGENT)
    record = next((item for item in records if item.alias == alias), None)
    return sorted(record.members) if record is not None else []


async def _bound_tool_names(harness: _Harness, alias: str) -> list[str]:
    bindings = await harness.store.tool_bindings(DEPLOY, AGENT)
    return sorted(item.member for item in bindings if item.alias == alias)


async def test_mount_makes_operation_visible_and_callable_without_restart(harness: _Harness):
    before = await harness.visible_tools()
    assert "op_b" not in before

    result = await harness.mount("beta.beta_kit.op_b", version="0.1.0")

    assert result.status == "mounted"
    assert await _granted_members(harness, "beta_kit") == ["op_b"]
    assert await _bound_tool_names(harness, "beta_kit") == ["op_b"]
    assert "op_b" in harness.agent.get_abilities()

    visible = await harness.visible_tools()
    assert "op_b" in visible
    # 原有工具不受影响。
    assert set(before) <= set(visible)

    outcome = await harness.call("op_b")
    assert outcome.outcome.value == "success"
    assert outcome.data == {"who": "beta.beta_kit.op_b"}


async def test_mount_is_idempotent(harness: _Harness):
    first = await harness.mount("beta.beta_kit.op_b", version="0.1.0")
    second = await harness.mount("beta.beta_kit.op_b", version="0.1.0")

    assert first.status == "mounted"
    assert second.status == "already_mounted"
    assert harness.agent.get_abilities().count("op_b") == 1
    assert await _granted_members(harness, "beta_kit") == ["op_b"]
    assert "op_b" in await harness.visible_tools()


async def test_mount_unbound_leaves_it_discoverable_not_resident(harness: _Harness):
    result = await harness.mount("beta.beta_kit.op_b", version="0.1.0", bind=False)

    assert result.status == "mounted_unbound"
    assert "op_b" in harness.agent.get_abilities()
    assert "op_b" not in await harness.visible_tools()
    # 未绑定成员仍授予且可执行：经 execute_tool 直接调用应当通过。
    outcome = await harness.call("op_b")
    assert outcome.outcome.value == "success"


async def test_mount_of_already_present_member_reports_already(harness: _Harness):
    """启动时就装着的成员再挂载一次：无变化。"""
    result = await harness.mount("alpha.alpha_kit.op_a", version="0.1.0")

    assert result.status == "already_mounted"
    assert harness.agent.get_abilities().count("op_a") == 1


async def test_mount_kernel_member_reuses_unversioned_instance(harness: _Harness):
    """REST 带内置包版本挂载 kernel 成员时，不能创建第二个版本化实例槽。"""
    result = await harness.mount("ghrah.fs.read_file", version="0.1.0")

    assert result.status == "mounted"
    mounted = next(
        item
        for item in (await harness.instances.get(AGENT)).members
        if item["member"] == "ghrah.fs.read_file"
    )
    assert mounted["ability_type"] == "kernel"
    assert mounted["version"] is None


async def test_mount_does_not_disturb_conversation_controls(harness: _Harness):
    await harness.mount("beta.beta_kit.op_b", version="0.1.0")

    visible = await harness.visible_tools()
    assert "execute_tool" in visible
    assert "search_tools" in visible
    assert harness.agent.get_abilities().count("run_script") <= 1


async def test_mounted_snapshot_entry_matches_the_creation_line(harness: _Harness):
    """挂载写进快照的条目，与创建 Agent 时写的逐字段同形（含 data 与 package_digest）。"""
    created = next(
        item
        for item in (await harness.instances.get(AGENT)).members
        if item["member"] == "alpha.alpha_kit.op_a"
    )
    await harness.mount("beta.beta_kit.op_b", version="0.1.0")
    mounted = next(
        item
        for item in (await harness.instances.get(AGENT)).members
        if item["member"] == "beta.beta_kit.op_b"
    )

    assert set(mounted) == set(created)
    assert mounted["axes"] == {"visible": True, "bind": True}
    assert set(mounted["data"]) == set(created["data"])
    assert mounted["package_digest"].startswith("sha256:")


async def test_mount_unbound_records_bind_axis_not_available(harness: _Harness):
    """未绑定要写成 ``bind: False``。写成 ``available: False`` 会让重启后的
    启动物化把成员当成不可用，不再为它造对象。"""
    await harness.mount("beta.beta_kit.op_b", version="0.1.0", bind=False)
    mounted = next(
        item
        for item in (await harness.instances.get(AGENT)).members
        if item["member"] == "beta.beta_kit.op_b"
    )

    assert mounted["axes"] == {"visible": True, "bind": False}
    assert "available" not in mounted["axes"]


async def _restart_from_snapshot(harness: _Harness) -> _Harness:
    """按实例快照重启 Agent，步骤与 CoreUnit._restore_from_snapshot 相同。

    释放上一代的注册 → 从快照重新解析成员 → 重新物化 → 重建 Agent。
    """
    from ghrah.core.agents.assembly import member_axes_from_spec, prepare_member_requests
    from ghrah.manifest.resolver import ResolvedAgent

    await harness.materializer.release_registration(AGENT)
    record = await harness.instances.get(AGENT)
    assert record is not None
    members, abilities = prepare_member_requests(
        harness.materializer._source, record.members, restoring=True
    )
    resolved = ResolvedAgent(
        config=harness.resolved.config,
        abilities=abilities,
        surface=harness.resolved.surface,
        member_axes=member_axes_from_spec(members),
        member_requests=members,
    )
    async with harness.materializer.registration(AGENT) as registration:
        table = (await harness.materializer.materialize(agent=AGENT, resolved=resolved)).abilities
        registration.committed = True
    await harness.materializer.bind_run(AGENT, table)

    llm = _RecordingLLM()
    agent = AgentBuilder.from_config(
        resolved.config,
        abilities=table,
        llm_factory=lambda config: llm,
        tool_table_projector=harness.materializer.tool_table_projector(
            AGENT, _Materialization(table)
        ),
    )
    agent._llm = llm
    harness.table = table
    harness.agent = agent
    harness.llm = llm
    harness.resolved = resolved
    return harness


async def test_mounted_member_survives_restart(harness: _Harness):
    """挂载后重启：成员仍在快照里、仍被授予、仍有执行对象、仍可调用。"""
    await harness.mount("beta.beta_kit.op_b", version="0.1.0")
    restarted = await _restart_from_snapshot(harness)

    snapshot = await restarted.instances.get(AGENT)
    assert snapshot is not None
    assert [item["member"] for item in snapshot.members] == [
        "alpha.alpha_kit.op_a",
        "beta.beta_kit.op_b",
    ]
    # 启动核定按「快照成员 + 策略」重算后，新成员的授权没有被撤掉。
    assert await _granted_members(restarted, "beta_kit") == ["op_b"]
    assert "op_b" in restarted.agent.get_abilities()
    assert "op_b" in await restarted.visible_tools()

    outcome = await restarted.call("op_b")
    assert outcome.outcome.value == "success"
    assert outcome.data == {"who": "beta.beta_kit.op_b"}


async def test_mounted_unbound_member_survives_restart_as_unbound(harness: _Harness):
    """未绑定挂载的成员重启后仍是可见未绑定，不会变成常驻，也不会被当成不可用。"""
    await harness.mount("beta.beta_kit.op_b", version="0.1.0", bind=False)
    restarted = await _restart_from_snapshot(harness)

    snapshot_member = next(
        item
        for item in (await restarted.instances.get(AGENT)).members
        if item["member"] == "beta.beta_kit.op_b"
    )
    assert snapshot_member["axes"] == {"visible": True, "bind": False}
    assert "op_b" in restarted.agent.get_abilities()
    assert "op_b" not in await restarted.visible_tools()
    assert (await restarted.call("op_b")).outcome.value == "success"


async def test_restart_keeps_only_what_is_in_the_snapshot(harness: _Harness):
    """启动核定只认快照成员：没挂载过的包不会因为别处有记录而出现。"""
    restarted = await _restart_from_snapshot(harness)

    assert await _granted_members(restarted, "beta_kit") == []
    assert "op_b" not in restarted.agent.get_abilities()


async def _unmount(harness: _Harness, member: str, version: str) -> MountResult:
    return await unmount_member(
        materializer=harness.materializer,
        store=harness.store,
        instances=harness.instances,
        agent=AGENT,
        table=harness.table,
        agent_handle=harness.agent,
        member=member,
        version=version,
    )


async def test_unmount_removes_it_from_the_running_agent(harness: _Harness):
    await harness.mount("beta.beta_kit.op_b", version="0.1.0")
    assert "op_b" in await harness.visible_tools()

    result = await _unmount(harness, "beta.beta_kit.op_b", "0.1.0")

    assert result.status == "unmounted"
    assert "op_b" not in harness.agent.get_abilities()
    assert "op_b" not in await harness.visible_tools()
    assert await _granted_members(harness, "beta_kit") == []
    assert await _bound_tool_names(harness, "beta_kit") == []
    snapshot = await harness.instances.get(AGENT)
    assert snapshot is not None
    assert [item["member"] for item in snapshot.members] == ["alpha.alpha_kit.op_a"]


async def test_unmounted_member_cannot_be_called(harness: _Harness):
    await harness.mount("beta.beta_kit.op_b", version="0.1.0")
    assert (await harness.call("op_b")).outcome.value == "success"

    await _unmount(harness, "beta.beta_kit.op_b", "0.1.0")

    outcome = await harness.call("op_b")
    assert outcome.outcome.value == "failure"


async def test_unmount_keeps_the_other_members(harness: _Harness):
    await harness.mount("beta.beta_kit.op_b", version="0.1.0")
    await _unmount(harness, "beta.beta_kit.op_b", "0.1.0")

    visible = await harness.visible_tools()
    assert "op_a" in visible
    assert "execute_tool" in visible
    assert (await harness.call("op_a")).outcome.value == "success"


async def test_unmounted_member_does_not_come_back_after_restart(harness: _Harness):
    await harness.mount("beta.beta_kit.op_b", version="0.1.0")
    await _unmount(harness, "beta.beta_kit.op_b", "0.1.0")
    restarted = await _restart_from_snapshot(harness)

    assert "op_b" not in restarted.agent.get_abilities()
    assert await _granted_members(restarted, "beta_kit") == []


async def test_unmount_a_member_that_was_there_at_startup(harness: _Harness):
    """启动时就装着的成员也能卸载。"""
    result = await _unmount(harness, "alpha.alpha_kit.op_a", "0.1.0")

    assert result.status == "unmounted"
    assert "op_a" not in harness.agent.get_abilities()
    assert "op_a" not in await harness.visible_tools()
    snapshot = await harness.instances.get(AGENT)
    assert snapshot is not None
    assert snapshot.members == []


async def test_unmount_unknown_member_reports_no_change(harness: _Harness):
    result = await _unmount(harness, "beta.beta_kit.missing", "0.1.0")

    assert result.status == "already_mounted"
    assert result.changed is False


async def test_unmount_is_idempotent(harness: _Harness):
    await harness.mount("beta.beta_kit.op_b", version="0.1.0")
    first = await _unmount(harness, "beta.beta_kit.op_b", "0.1.0")
    second = await _unmount(harness, "beta.beta_kit.op_b", "0.1.0")

    assert first.status == "unmounted"
    assert second.status == "already_mounted"
    assert second.changed is False


async def test_member_can_be_mounted_again_after_unmount(harness: _Harness):
    """卸载后重新挂载：只登记一个对象，可用，快照里只有一条。"""
    await harness.mount("beta.beta_kit.op_b", version="0.1.0")
    await _unmount(harness, "beta.beta_kit.op_b", "0.1.0")

    again = await harness.mount("beta.beta_kit.op_b", version="0.1.0")

    assert again.status == "mounted"
    assert harness.agent.get_abilities().count("op_b") == 1
    assert "op_b" in await harness.visible_tools()
    assert (await harness.call("op_b")).outcome.value == "success"
    snapshot = await harness.instances.get(AGENT)
    assert snapshot is not None
    assert [item["member"] for item in snapshot.members].count("beta.beta_kit.op_b") == 1


async def test_mount_is_refused_while_the_agent_is_busy(harness: _Harness):
    """Agent 正在一轮迭代里：拒绝挂载，关系库和内存都不变。"""
    harness.agent._context_manager.begin_iteration()
    try:
        assert harness.agent.busy is True

        with pytest.raises(MountError) as caught:
            await harness.mount("beta.beta_kit.op_b", version="0.1.0")

        assert caught.value.code == "agent_busy"
    finally:
        harness.agent._context_manager.commit_iteration(ability_names=["probe"])

    assert "op_b" not in harness.agent.get_abilities()
    assert await _granted_members(harness, "beta_kit") == []
    assert await _bound_tool_names(harness, "beta_kit") == []
    snapshot = await harness.instances.get(AGENT)
    assert snapshot is not None
    assert [item["member"] for item in snapshot.members] == ["alpha.alpha_kit.op_a"]

    # 空闲后同一请求能成功。
    assert (await harness.mount("beta.beta_kit.op_b", version="0.1.0")).status == "mounted"


async def test_unmount_is_refused_while_the_agent_is_busy(harness: _Harness):
    await harness.mount("beta.beta_kit.op_b", version="0.1.0")
    harness.agent._context_manager.begin_iteration()
    try:
        with pytest.raises(MountError) as caught:
            await _unmount(harness, "beta.beta_kit.op_b", "0.1.0")
        assert caught.value.code == "agent_busy"
    finally:
        harness.agent._context_manager.commit_iteration(ability_names=["probe"])

    assert "op_b" in harness.agent.get_abilities()
    assert await _granted_members(harness, "beta_kit") == ["op_b"]


async def _mount_offline(harness: _Harness, member: str, version: str) -> MountResult:
    return await mount_member(
        materializer=harness.materializer,
        store=harness.store,
        instances=harness.instances,
        agent=AGENT,
        table=harness.table,
        agent_handle=None,
        member=member,
        version=version,
    )


async def test_mount_while_offline_only_persists(harness: _Harness):
    """Agent 未运行：只写授权、工具选择和快照，不碰任何运行中的对象。"""
    await harness.materializer.release_registration(AGENT)
    result = await _mount_offline(harness, "beta.beta_kit.op_b", version="0.1.0")

    assert result.status == "offline"
    assert await _granted_members(harness, "beta_kit") == ["op_b"]
    assert await _bound_tool_names(harness, "beta_kit") == ["op_b"]
    snapshot = await harness.instances.get(AGENT)
    assert snapshot is not None
    assert "beta.beta_kit.op_b" in [item["member"] for item in snapshot.members]
    # 运行中的表没被碰（Agent 已离线，表是上一代留下的）。
    assert "op_b" not in [a.name for a in harness.table]


async def test_mount_while_offline_takes_effect_at_next_start(harness: _Harness):
    await harness.materializer.release_registration(AGENT)
    await _mount_offline(harness, "beta.beta_kit.op_b", version="0.1.0")
    restarted = await _restart_from_snapshot(harness)

    assert "op_b" in restarted.agent.get_abilities()
    assert "op_b" in await restarted.visible_tools()
    assert (await restarted.call("op_b")).outcome.value == "success"


SKILL = "gamma.gamma_kit.guide"


async def _load_skill(harness: _Harness, name: str) -> ActionResult:
    """经真实执行器调 load_skill，即模型读技能走的那条路。"""
    loader = next(item for item in harness.table if item.name == "load_skill")
    call = make_call(
        member=loader.member_reference,
        agent=AGENT,
        run=RUN,
        project_id=PROJECT,
        tool_call_id="load-skill",
        arguments={"full_name": name},
    )
    return await LocalAbilityExecutor(
        agent_name="probe-agent", hooks=[], workspace_root=None
    ).execute_ability(loader, call, harness.agent._build_services({}))


async def test_mount_skill_makes_it_readable_without_restart(harness: _Harness):
    before = await _load_skill(harness, "guide")
    assert before.outcome.value == "failure"

    result = await harness.mount(SKILL, version="0.1.0")

    assert result.status == "mounted"
    assert result.tool_name == ""
    loaded = await _load_skill(harness, "guide")
    assert loaded.outcome.value == "success"
    assert "照着做" in loaded.data["content"]

    # Skill 进了技能目录的已绑定组，模型下一轮知道有这个技能可读。
    bound, _unbound = await harness.table.tool_surface.read_skill_groups()
    assert "gamma.gamma_kit.guide" in {item.member.member for item in bound}

    # Skill 没有可执行对象：不登记进 Agent，也不占工具选择。
    assert "guide" not in harness.agent.get_abilities()
    assert await _bound_tool_names(harness, "gamma_kit") == []


async def test_mounted_skill_is_in_the_snapshot_and_survives_restart(harness: _Harness):
    await harness.mount(SKILL, version="0.1.0")
    snapshot = await harness.instances.get(AGENT)
    assert snapshot is not None
    entry = next(item for item in snapshot.members if item["member"] == SKILL)
    assert entry["type"] == "skill"
    assert entry["axes"] == {"visible": True, "bind": True}
    assert "data" in entry and "package_digest" in entry

    restarted = await _restart_from_snapshot(harness)
    assert (await _load_skill(restarted, "guide")).outcome.value == "success"


async def test_mount_skill_unbound_keeps_it_readable_but_out_of_the_catalog(
    harness: _Harness,
):
    result = await harness.mount(SKILL, version="0.1.0", bind=False)

    assert result.status == "mounted_unbound"
    assert (await _load_skill(harness, "guide")).outcome.value == "success"
    bound, unbound = await harness.table.tool_surface.read_skill_groups()
    names = {item.member.member for item in bound}
    assert SKILL not in names


async def test_unmount_skill_makes_it_unreadable(harness: _Harness):
    await harness.mount(SKILL, version="0.1.0")
    assert (await _load_skill(harness, "guide")).outcome.value == "success"

    result = await _unmount(harness, SKILL, "0.1.0")

    assert result.status == "unmounted"
    assert (await _load_skill(harness, "guide")).outcome.value == "failure"
    snapshot = await harness.instances.get(AGENT)
    assert snapshot is not None
    assert SKILL not in [item["member"] for item in snapshot.members]

    restarted = await _restart_from_snapshot(harness)
    assert (await _load_skill(restarted, "guide")).outcome.value == "failure"


class _SupervisorStub:
    """只提供命令处理器用到的两件事：按 ID 取句柄、列在线 Agent。"""

    def __init__(self, agent: Any) -> None:
        self.online = True
        self._agent = agent

    async def get_agent_handle_by_id(self, agent_id: str) -> Any | None:
        return self._agent if self.online and agent_id == AGENT else None

    async def list_agents(self) -> list[dict[str, Any]]:
        if not self.online:
            return []
        return [{"agent_id": AGENT, "name": "probe-agent", "incarnation_id": "inc-1"}]


def _core_unit(harness: _Harness) -> CoreUnit:
    """把一个真实 CoreUnit 接到已搭好的授权库、物化器、实例库和 Agent 上。"""
    from ghrah.core.unit import CoreUnit, CoreUnitConfig

    unit = CoreUnit(CoreUnitConfig(project_id=PROJECT, workspace_root=str(harness.root)))
    unit._assembly = harness.assembly
    unit._startup_materializer = harness.materializer
    unit._agent_instances = harness.instances
    unit._supervisor = _SupervisorStub(harness.agent)
    return unit


async def _unit_command(unit: CoreUnit, command: str, **payload: Any) -> dict[str, Any]:
    return await unit.handle_command(command, payload, None)


async def test_mount_command_mounts_through_the_core_unit(harness: _Harness):
    unit = _core_unit(harness)
    assert "op_b" not in await harness.visible_tools()

    result = await _unit_command(
        unit, "agent_mount_member", agent_id=AGENT, member="beta.beta_kit.op_b", version="0.1.0"
    )

    assert result["success"] is True, result
    assert result["data"]["status"] == "mounted"
    assert "op_b" in await harness.visible_tools()
    assert (await harness.call("op_b")).outcome.value == "success"
    assert [item["member"] for item in (await harness.instances.get(AGENT)).members] == [
        "alpha.alpha_kit.op_a",
        "beta.beta_kit.op_b",
    ]


async def test_mount_command_defaults_to_bound(harness: _Harness):
    unit = _core_unit(harness)

    result = await _unit_command(
        unit, "agent_mount_member", agent_id=AGENT, member="beta.beta_kit.op_b", version="0.1.0"
    )

    assert result["data"]["status"] == "mounted"
    assert "op_b" in await harness.visible_tools()


async def test_mount_command_accepts_bind_false(harness: _Harness):
    unit = _core_unit(harness)

    result = await _unit_command(
        unit,
        "agent_mount_member",
        agent_id=AGENT,
        member="beta.beta_kit.op_b",
        version="0.1.0",
        bind=False,
    )

    assert result["data"]["status"] == "mounted_unbound"
    assert "op_b" not in await harness.visible_tools()


async def test_mount_command_mounts_a_skill(harness: _Harness):
    unit = _core_unit(harness)

    result = await _unit_command(
        unit, "agent_mount_member", agent_id=AGENT, member=SKILL, version="0.1.0"
    )

    assert result["success"] is True, result
    assert result["data"]["status"] == "mounted"
    assert (await _load_skill(harness, "guide")).outcome.value == "success"


async def test_unmount_command_unmounts_through_the_core_unit(harness: _Harness):
    unit = _core_unit(harness)
    await _unit_command(
        unit, "agent_mount_member", agent_id=AGENT, member="beta.beta_kit.op_b", version="0.1.0"
    )

    result = await _unit_command(
        unit, "agent_unmount_member", agent_id=AGENT, member="beta.beta_kit.op_b", version="0.1.0"
    )

    assert result["success"] is True, result
    assert result["data"]["status"] == "unmounted"
    assert "op_b" not in await harness.visible_tools()
    assert (await harness.call("op_b")).outcome.value == "failure"


async def test_mount_command_while_offline_persists_only(harness: _Harness):
    unit = _core_unit(harness)
    await harness.materializer.release_registration(AGENT)
    unit._supervisor.online = False

    result = await _unit_command(
        unit, "agent_mount_member", agent_id=AGENT, member="beta.beta_kit.op_b", version="0.1.0"
    )

    assert result["success"] is True, result
    assert result["data"]["status"] == "offline"
    # 离线只落库：快照里有了，运行中的表没被碰。
    assert "beta.beta_kit.op_b" in [
        item["member"] for item in (await harness.instances.get(AGENT)).members
    ]
    assert "op_b" not in [a.name for a in harness.table]


async def test_mount_command_reports_busy(harness: _Harness):
    unit = _core_unit(harness)
    harness.agent._context_manager.begin_iteration()
    try:
        result = await _unit_command(
            unit, "agent_mount_member", agent_id=AGENT, member="beta.beta_kit.op_b", version="0.1.0"
        )
    finally:
        harness.agent._context_manager.commit_iteration(ability_names=["probe"])

    assert result["success"] is False
    assert result["error"] == "agent_busy"


async def test_mount_command_rejects_bad_input_without_changing_anything(harness: _Harness):
    unit = _core_unit(harness)

    missing_version = await _unit_command(
        unit, "agent_mount_member", agent_id=AGENT, member="beta.beta_kit.op_b"
    )
    unknown_member = await _unit_command(
        unit,
        "agent_mount_member",
        agent_id=AGENT,
        member="beta.beta_kit.no_such_op",
        version="0.1.0",
    )
    unknown_agent = await _unit_command(
        unit,
        "agent_mount_member",
        agent_id="f" * 32,
        member="beta.beta_kit.op_b",
        version="0.1.0",
    )

    assert missing_version["success"] is False
    assert unknown_member["success"] is False
    assert unknown_member["error"] == "member_not_found"
    assert unknown_agent["success"] is False
    assert "op_b" not in harness.agent.get_abilities()
    assert await _granted_members(harness, "beta_kit") == []


def _builder_tool(name: str):
    """按安装时同一方式加载构造 Agent 包里的一个 Operation 模块。"""
    import importlib.util

    repo = next(
        parent
        for parent in Path(__file__).resolve().parents
        if (parent / "ghrah-subject" / "pyproject.toml").exists()
    )
    operations = (
        repo
        / "ghrah-subject"
        / "src"
        / "ghrah"
        / "subject"
        / "shipped_abilities"
        / "ability_creator"
        / "operations"
    )
    sys.path.insert(0, str(operations))
    try:
        spec = importlib.util.spec_from_file_location(f"_op_{name}", operations / f"{name}.py")
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        return module
    finally:
        sys.path.remove(str(operations))


def _host_port(harness: _Harness, unit: CoreUnit | None = None):
    """宿主命令端口：把构造 Agent 工具发的命令直接交给真实 CoreUnit。"""
    from ghrah.ability.execution.execution_services import HOST_COMMAND_PORT

    unit = unit if unit is not None else _core_unit(harness)

    class _Port:
        async def dispatch(self, command: str, payload: dict[str, Any]) -> dict[str, Any]:
            return await unit.handle_command(command, payload, None)

    return {HOST_COMMAND_PORT: _Port()}


def _builder_call(tool_call_id: str, **arguments: Any):
    return make_call(
        arguments=arguments,
        project_id=PROJECT,
        agent="builder-1",
        run=RUN,
        tool_call_id=tool_call_id,
    )


async def test_builder_tool_mounts_an_operation_on_a_real_agent_end_to_end(harness: _Harness):
    """整条链：构造 Agent 的工具 → 宿主命令 → Core 命令 → 真实 Agent。

    工具是包里的 Operation，只能经宿主命令端口发命令。这里用真实的
    mount_member 模块和真实的 CoreUnit，中间不替身。
    """
    module = _builder_tool("mount_member")

    result = await module.execute(
        _builder_call("mount-1", agent_id=AGENT, member="beta.beta_kit.op_b", version="0.1.0"),
        _host_port(harness),
    )

    assert result.outcome.value == "success", result.data
    assert result.data == {"status": "mounted", "member": "beta.beta_kit.op_b"}
    assert "op_b" in await harness.visible_tools()
    assert (await harness.call("op_b")).outcome.value == "success"


async def test_builder_tool_mounts_a_skill_end_to_end(harness: _Harness):
    module = _builder_tool("mount_member")

    result = await module.execute(
        _builder_call("mount-skill-1", agent_id=AGENT, member=SKILL, version="0.1.0"),
        _host_port(harness),
    )

    assert result.outcome.value == "success", result.data
    assert result.data["status"] == "mounted"
    assert (await _load_skill(harness, "guide")).outcome.value == "success"


async def test_builder_tool_unmounts_end_to_end(harness: _Harness):
    await harness.mount("beta.beta_kit.op_b", version="0.1.0")
    module = _builder_tool("unmount_member")

    result = await module.execute(
        _builder_call("unmount-1", agent_id=AGENT, member="beta.beta_kit.op_b", version="0.1.0"),
        _host_port(harness),
    )

    assert result.outcome.value == "success", result.data
    assert result.data["status"] == "unmounted"
    assert "op_b" not in await harness.visible_tools()
    assert (await harness.call("op_b")).outcome.value == "failure"


async def test_builder_tool_reports_busy_without_mounting(harness: _Harness):
    """目标 Agent 正忙：工具告诉构造 Agent 重试，而不是让它去重建。"""
    module = _builder_tool("mount_member")
    harness.agent._context_manager.begin_iteration()
    try:
        result = await module.execute(
            _builder_call(
                "mount-busy", agent_id=AGENT, member="beta.beta_kit.op_b", version="0.1.0"
            ),
            _host_port(harness),
        )
    finally:
        harness.agent._context_manager.commit_iteration(ability_names=["probe"])

    assert result.outcome.value == "failure"
    assert result.data["code"] == "agent_busy"
    assert result.data["retry"] is True
    assert "再调一次" in result.data["error"]
    assert "op_b" not in harness.agent.get_abilities()


async def test_builder_tool_mount_works_while_the_target_is_offline(harness: _Harness):
    """目标 Agent 没在运行：工具如实报告 offline，成员在下次启动时生效。"""
    unit = _core_unit(harness)
    await harness.materializer.release_registration(AGENT)
    unit._supervisor.online = False
    module = _builder_tool("mount_member")

    result = await module.execute(
        _builder_call(
            "mount-offline", agent_id=AGENT, member="beta.beta_kit.op_b", version="0.1.0"
        ),
        _host_port(harness, unit),
    )

    assert result.outcome.value == "success", result.data
    assert result.data["status"] == "offline"
