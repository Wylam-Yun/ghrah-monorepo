# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""运行期挂载单个成员：把启动装配的各步对一个成员在运行期重放。

挂载一个成员要同时到位五样事实，缺一样模型都看不到或调不通：

1. 包版本登记进关系库（否则授权找不到实例）；
2. 授权记录；
3. 工具选择记录（物化只为「已选为工具」的成员造对象）；
4. 可执行对象登记进 Agent 与工具面的表；
5. 绑定集合与受信运行代次（前者决定是否常驻模型上下文，后者决定接纳层放不放行）。

最后把成员写进实例快照，重启时启动核定才不会把它撤掉。

每一步都是启动装配已有的路径，这里只负责按序调用并在中途失败时回滚。
装配算法本身（``materialize`` / ``_instantiate`` / ``prepare_member_requests``）
不改动。
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ghrah.protocol.ability_tree import BindToolRequest, RevokeAbilityRequest, UnbindToolRequest

from ghrah.ability.access.backends import file_member_paths
from ghrah.ability.access.errors import AccessError
from ghrah.ability.access.facts import GrantFacts, skill_scope_facts, stored_facts
from ghrah.ability.access.startup import AuthorizedToolTable, StartupGrantError, _instance_id
from ghrah.ability.access.store import AbilityAccessStore, AccessIdentity
from ghrah.core.agents.assembly import prepare_member_requests
from ghrah.core.agents.instance_store import AgentInstanceStore

logger = logging.getLogger(__name__)

__all__ = [
    "ALREADY_MOUNTED",
    "MOUNTED",
    "MOUNTED_UNBOUND",
    "OFFLINE",
    "UNMOUNTED",
    "MountError",
    "MountResult",
    "key_of",
    "mount_member",
    "split_member",
    "unmount_member",
]

MOUNTED = "mounted"
MOUNTED_UNBOUND = "mounted_unbound"
ALREADY_MOUNTED = "already_mounted"
OFFLINE = "offline"
UNMOUNTED = "unmounted"


class MountError(RuntimeError):
    """挂载或卸载被拒绝、失败；``code`` 是稳定的原因码，``detail`` 给人看。"""

    def __init__(self, code: str, detail: str = "") -> None:
        super().__init__(f"{code}: {detail}" if detail else code)
        self.code = code
        self.detail = detail


@dataclass(frozen=True)
class MountResult:
    """一次挂载或卸载的结果。

    Attributes:
        status: 挂载为 :data:`MOUNTED` / :data:`MOUNTED_UNBOUND` /
            :data:`ALREADY_MOUNTED`；卸载为 :data:`UNMOUNTED` /
            :data:`ALREADY_MOUNTED`（成员本就不在）。
            挂载时 Agent 未运行为 :data:`OFFLINE`（已落库，下次启动生效）。
        member: 成员全名。
        tool_name: 模型可见的工具名；没有可执行对象时为空串。
        changed: 是否真的改了状态（幂等命中时为 ``False``）。
    """

    status: str
    member: str
    tool_name: str = ""
    changed: bool = True


def split_member(full_name: str) -> tuple[str, str, str]:
    """把成员全名切成 ``(命名空间, 包名, 键)``。

    全名是 ``<namespace>.<name>.<key>``；单层身份包只有 ``<namespace>.<key>``，
    此时包名与命名空间相同。

    Raises:
        MountError: 全名不是两段以上的点分标识。
    """
    parts = full_name.split(".")
    if len(parts) < 2 or not all(part for part in parts):
        raise MountError("invalid_member", f"成员全名不合法：{full_name!r}")
    if len(parts) == 2:
        return parts[0], parts[0], parts[1]
    return parts[0], parts[1], ".".join(parts[2:])


def _in_snapshot(snapshot: Any, member: str, version: str | None) -> bool:
    if snapshot is None:
        return False
    return any(
        item.get("member") == member and (version is None or item.get("version") == version)
        for item in snapshot.members
    )


def snapshot_type(snapshot: Any, member: str, version: str) -> str:
    """从实例快照读一个成员的类型（``operation`` / ``skill`` / ``mcp``）。"""
    for item in snapshot.members:
        if item.get("member") == member and item.get("version") == version:
            return str(item.get("type") or "operation")
    return "operation"


async def _grant_record(
    store: AbilityAccessStore, actor: AccessIdentity, agent: str, alias: str
) -> tuple[Any | None, GrantFacts]:
    """读某别名现有的授权记录与事实；没有授权时事实为空。"""
    for record in await store.grants(actor, agent):
        if record.alias == alias:
            return record, stored_facts(list(record.members), list(record.content), record.axes)
    return None, GrantFacts()


async def _rollback_grant(
    store: AbilityAccessStore,
    actor: AccessIdentity,
    agent: str,
    alias: str,
    before_record: Any | None,
    before: GrantFacts,
) -> None:
    """把某别名的授权恢复成挂载前的事实。

    ``write_grant`` 是整条替换，所以恢复也是整条写回；挂载前没有授权就整条撤销。
    回滚是尽力而为：失败只记日志，由调用方按返回的失败决定是否重试。
    """
    try:
        revision = await store.agent_revision(actor, agent)
        if before_record is None or before.empty:
            await store.write_revoke(actor, agent, _revoke_request(alias, revision))
            return
        await store.write_grant(
            actor,
            agent,
            before.to_request(
                alias=alias,
                instance_id=before_record.instance_id,
                expected_revision=revision,
                allowed_roots=tuple(before_record.roots),
            ),
        )
    except AccessError as error:
        logger.warning("挂载回滚授权失败 agent=%s alias=%s code=%s", agent, alias, error.code)


async def _rollback_binding(
    store: AbilityAccessStore, actor: AccessIdentity, agent: str, tool_name: str
) -> None:
    try:
        await store.write_unbind_tool(
            actor, agent, _unbind_request(tool_name, await store.agent_revision(actor, agent))
        )
    except AccessError as error:
        logger.warning(
            "挂载回滚工具选择失败 agent=%s tool=%s code=%s", agent, tool_name, error.code
        )


def _revoke_request(alias: str, revision: int) -> RevokeAbilityRequest:
    return RevokeAbilityRequest(alias=alias, expected_revision=revision)


def _unbind_request(tool_name: str, revision: int) -> UnbindToolRequest:
    return UnbindToolRequest(tool_name=tool_name, expected_revision=revision)


async def mount_member(
    *,
    materializer: Any,
    store: AbilityAccessStore,
    instances: AgentInstanceStore,
    agent: str,
    table: AuthorizedToolTable,
    agent_handle: Any,
    member: str,
    version: str,
    bind: bool = True,
) -> MountResult:
    """给一个 Agent 挂载一个成员（Operation 或 Skill），不重启。

    Args:
        materializer: 启动物化器，提供包登记与单成员物化。
        store: 授权关系库。
        instances: 实例快照库。
        agent: 稳定 Agent ID。
        table: Agent 当前的授权工具表（带工具面）；Agent 离线时可传空表。
        agent_handle: 运行中的 Agent 句柄；``None`` 表示 Agent 未运行，
            此时只落库，下次启动生效。
        member: 成员全名。
        version: 成员所属包的版本。
        bind: 是否绑定进模型上下文；``False`` 表示可见但未绑定。

    Returns:
        挂载结果。

    Raises:
        MountError: 成员不合法、Agent 正忙、包里没有该成员，或任一步失败
            （失败时授权与工具选择已回滚）。
    """
    if getattr(agent_handle, "busy", False):
        raise MountError("agent_busy", "Agent 正在处理消息，稍后重试")
    actor: AccessIdentity = materializer._actor  # noqa: SLF001 - 与启动核定同一身份
    snapshot = await instances.get(agent)
    if snapshot is None:
        raise MountError("agent_not_found", f"实例快照不存在：{agent}")
    namespace, package_name, key = split_member(member)
    package = f"{namespace}.{package_name}"
    origin = materializer._source.origins.get(package)  # noqa: SLF001
    is_kernel = origin is not None and origin.kind == "builtin"
    package_version: str | None = None if is_kernel else version
    if _in_snapshot(snapshot, member, package_version):
        return MountResult(ALREADY_MOUNTED, member, key_of(member), changed=False)

    instance_id = _instance_id(package, package_version)

    # 1. 登记包版本（幂等；不撤销其它 Agent 的既有授予）。
    try:
        await materializer._register(  # noqa: SLF001 - 与启动核定同一条登记路径
            materializer._source.definitions(),  # noqa: SLF001
            package,
            {key},
            package_version=package_version,
            invalidate_grants=False,
        )
    except StartupGrantError as error:
        raise MountError("package_unavailable", str(error)) from error

    # 2. 写授权。write_grant 是整条替换，所以把新成员并进该别名现有的事实里。
    before_record, before = await _grant_record(store, actor, agent, package_name)
    if before_record is not None and before_record.instance_id != instance_id:
        raise MountError(
            "alias_conflict",
            f"别名 {package_name} 已被包 {package} 的另一个版本占用，请先卸载旧版本",
        )
    instance = await store.instance(instance_id)
    definition = instance["definition"]
    if key in definition["operations"]:
        kind, wanted = "operation", before.with_member(key)
    elif key in definition.get("skills", {}):
        kind, wanted = "skill", before.union(skill_scope_facts(definition, key))
    else:
        raise MountError("member_not_found", f"包 {package}@{package_version} 里没有成员 {key}")
    allowed_roots = tuple(before_record.roots) if before_record is not None else ()
    if file_member_paths(definition, key) and not allowed_roots:
        allowed_roots = (str(Path(str(materializer._workspace_root)).resolve()),)  # noqa: SLF001
    try:
        await store.write_grant(
            actor,
            agent,
            wanted.to_request(
                alias=package_name,
                instance_id=instance_id,
                expected_revision=await store.agent_revision(actor, agent),
                allowed_roots=allowed_roots,
            ),
        )
    except AccessError as error:
        raise MountError(error.code, f"写授权被关系库拒绝：{member}") from error

    # 3. 写工具选择。Skill 是内容，没有可执行对象，不选为工具。
    if kind == "operation":
        try:
            await store.write_bind_tool(
                actor,
                agent,
                BindToolRequest(
                    alias=package_name,
                    member=key,
                    tool_name=key,
                    expected_revision=await store.agent_revision(actor, agent),
                ),
            )
        except AccessError as error:
            await _rollback_grant(store, actor, agent, package_name, before_record, before)
            raise MountError(error.code, f"写工具选择被关系库拒绝：{member}") from error

    # 4–6. 造对象并登记、设绑定、写快照。三步任一失败都整体回滚，
    # 关系库与内存回到挂载前。
    try:
        tool_name = await _attach(
            materializer=materializer,
            store=store,
            instances=instances,
            agent=agent,
            table=table,
            agent_handle=agent_handle,
            member=member,
            alias=package_name,
            key=key,
            version=package_version,
            bind=bind,
            kind=kind,
        )
    except Exception as error:  # noqa: BLE001 - 任何一步失败都要回到挂载前
        if kind == "operation":
            await _rollback_binding(store, actor, agent, key)
        await _rollback_grant(store, actor, agent, package_name, before_record, before)
        if isinstance(error, MountError):
            raise
        raise MountError("attach_failed", f"{member}: {error}") from error

    if agent_handle is None:
        return MountResult(OFFLINE, member)
    return MountResult(MOUNTED if bind else MOUNTED_UNBOUND, member, tool_name)


async def _attach(
    *,
    materializer: Any,
    store: AbilityAccessStore,
    instances: AgentInstanceStore,
    agent: str,
    table: AuthorizedToolTable,
    agent_handle: Any,
    member: str,
    alias: str,
    key: str,
    version: str,
    bind: bool,
    kind: str,
) -> str:
    """登记对象、设绑定、写快照；失败时先撤掉自己已做的部分再抛出。

    Skill 是内容，没有可执行对象：不物化、不登记，只写快照并进绑定集合
    （技能目录每轮按绑定集合分组，决定模型是否常驻看到它）。

    Agent 离线（``agent_handle`` 为 ``None``）时只写快照：没有运行中的对象可
    登记，成员由下次启动的启动核定按快照授予并物化。

    Returns:
        模型可见的工具名；Skill 与离线时为空串。
    """
    entry = _snapshot_entry(materializer, member, version, bind, kind)
    if agent_handle is None:
        await instances.add_member(agent, entry)
        return ""

    registered: list[Any] = []
    try:
        tool_name = ""
        if kind == "operation":
            built = await materializer.instantiate_member(
                agent=agent,
                alias=alias,
                member=key,
                agent_name=str(getattr(getattr(agent_handle, "config", None), "name", "") or ""),
            )
            fresh = [item for item in built if item.name not in {a.name for a in table}]
            if not fresh:
                existing_names = {item.name for item in built}
                if not any(item.name in existing_names for item in table):
                    raise MountError("instantiate_failed", f"成员 {member} 未能物化出执行对象")
                tool_name = key
                await instances.add_member(agent, entry)
                await _apply_bind(table, tool_name, bind)
                return tool_name
            run = store.current_run(agent)
            for ability in fresh:
                table.append(ability)
                agent_handle.register_ability(ability)
                ability.bind_run(run)
                registered.append(ability)
            tool_name = fresh[0].name

        # 先把成员写进快照再设绑定：set_member_bound 会把绑定状态持久化回
        # 快照，而它只对快照里已有的成员生效，顺序反了对快照不起作用。
        await instances.add_member(agent, entry)
        # set_member_bound 先按工具名找，找不到再到技能目录里按全名找。
        # 所以 Operation 传工具名，Skill 传全名。
        await _apply_bind(table, tool_name if kind == "operation" else member, bind)
        return tool_name
    except Exception:
        for ability in reversed(registered):
            table.remove(ability)
            agent_handle.unregister_ability(ability.name)
        raise


def key_of(member: str) -> str:
    """成员全名的键（最后一段）。"""
    return split_member(member)[2]


async def _apply_bind(table: AuthorizedToolTable, target: str, bind: bool) -> None:
    """把成员加入/移出工具面的绑定集合（持久化到实例快照的 ``axes.bind``）。

    Args:
        table: Agent 当前的授权工具表（带工具面）。
        target: Operation 传模型可见的工具名；Skill 传成员全名。
        bind: 是否绑定。
    """
    surface = table.tool_surface
    if surface is None:
        raise MountError("surface_unavailable", "工具面未接线，无法设置绑定")
    ok, error = await surface.set_member_bound(target, bind=bind)
    if not ok:
        raise MountError("bind_failed", error)


def _snapshot_entry(
    materializer: Any, member: str, version: str | None, bind: bool, kind: str
) -> dict[str, Any]:
    """按创建线的同一段解析产出快照成员条目。

    ``prepare_member_requests`` 是创建 Agent 时产出快照条目的函数：给它引用态
    成员，返回带定义数据与包摘要的定义态条目。挂载复用它，保证两种方式写进
    快照的形状逐字段一致。
    """
    source = materializer._source  # noqa: SLF001 - 与启动核定同一个能力来源
    # 轴用快照的标准键：``bind`` 决定是否常驻模型上下文。不能写 ``available``，
    # 那是读旧快照的兼容别名，写成 False 会让启动物化把成员当成「不可用」。
    requests, _ = prepare_member_requests(
        source,
        [
            {
                "member": member,
                "type": kind,
                "ability_type": "kernel" if version is None else "external",
                "version": version,
                "axes": {"visible": True, "bind": bind},
            }
        ],
    )
    if len(requests) != 1:
        raise StartupGrantError(f"成员 {member} 解析出 {len(requests)} 条快照条目，应为 1 条")
    return requests[0]


async def unmount_member(
    *,
    materializer: Any,
    store: AbilityAccessStore,
    instances: AgentInstanceStore,
    agent: str,
    table: AuthorizedToolTable,
    agent_handle: Any,
    member: str,
    version: str,
) -> MountResult:
    """给一个 Agent 卸载一个成员，不重启。

    注销执行对象、撤销授权与工具选择、从实例快照移除。下一轮起模型工具列表
    不再包含它，硬调由接纳层拒绝；重启后也不会回来。

    Args:
        materializer: 启动物化器（取写授权的身份）。
        store: 授权关系库。
        instances: 实例快照库。
        agent: 稳定 Agent ID。
        table: Agent 当前的授权工具表；Agent 离线时可传空表。
        agent_handle: 运行中的 Agent 句柄；``None`` 表示 Agent 未运行，
            此时只撤销授权并从快照移除。
        member: 成员全名。
        version: 成员所属包的版本。

    Returns:
        卸载结果；成员本就不在时为 :data:`ALREADY_MOUNTED` 且 ``changed=False``。

    Raises:
        MountError: Agent 正忙或实例快照不存在。
    """
    if getattr(agent_handle, "busy", False):
        raise MountError("agent_busy", "Agent 正在处理消息，稍后重试")
    actor: AccessIdentity = materializer._actor  # noqa: SLF001 - 与启动核定同一身份
    snapshot = await instances.get(agent)
    if snapshot is None:
        raise MountError("agent_not_found", f"实例快照不存在：{agent}")
    if not _in_snapshot(snapshot, member, version):
        return MountResult(ALREADY_MOUNTED, member, changed=False)

    namespace, package_name, key = split_member(member)
    instance_id = _instance_id(f"{namespace}.{package_name}", version)
    tool_name = key_of(member)

    # 1. 注销执行对象。按实例与成员键定位，不用工具名（工具名可被改名）。
    if agent_handle is not None:
        for ability in [a for a in table if getattr(a, "member_reference", None) is not None]:
            reference = ability.member_reference
            if reference.instance_id == instance_id and reference.member == key:
                table.remove(ability)
                agent_handle.unregister_ability(ability.name)
                tool_name = ability.name

    # 2. 部分撤销：只移除这个成员的地址，同别名下的其他成员保留；
    #    关系库会一并清掉它对应的工具选择行。Skill 按前缀移除，带走它的
    #    正文、资源与脚本可见性。
    address = (
        f"skill/{key}"
        if snapshot_type(snapshot, member, version) == "skill"
        else f"operations/{key}"
    )
    try:
        await store.write_revoke(
            actor,
            agent,
            RevokeAbilityRequest(
                alias=package_name,
                members=[address],
                expected_revision=await store.agent_revision(actor, agent),
            ),
        )
    except AccessError as error:
        raise MountError(error.code, f"撤销授权被关系库拒绝：{member}") from error

    # 3. 从实例快照移除。
    try:
        await instances.remove_member(agent, member, version=version)
    except Exception as error:  # noqa: BLE001 - 快照不移除，重启后成员会回来
        raise MountError("snapshot_write_failed", f"{member}: {error}") from error

    return MountResult(UNMOUNTED, member, tool_name)
