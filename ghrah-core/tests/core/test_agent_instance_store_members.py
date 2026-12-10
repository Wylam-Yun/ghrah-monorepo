# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""实例快照的成员追加与移除（运行期挂载/卸载 member 的持久化落点）。

挂载把成员追加进 ``agent_instances.members``，卸载把它移除；两步都必须保住
快照里其余成员与其余字段（配置、表面、MCP 引用、创建时间），否则一次挂载
就会把 Agent 的别的配置改掉。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from ghrah.core.agents import AgentInstanceStore

AGENT = "a" * 32


def _member(name: str, *, version: str | None = "0.1.0") -> dict[str, Any]:
    return {
        "member": name,
        "namespace": "wylam",
        "name": "kit",
        "type": "operation",
        "ability_type": "external",
        "version": version,
        "axes": {"bind": True, "visible": True},
        "data": {"title": name.rsplit(".", 1)[-1]},
    }


async def _store(tmp_path: Path, *members: dict[str, Any]) -> AgentInstanceStore:
    store = AgentInstanceStore(tmp_path / "db" / "agents.sqlite3")
    await store.start()
    await store.save(
        agent_id=AGENT,
        name="weekly",
        config={"max_iterations": 30},
        members=list(members),
        surface={"mode": "auto"},
        mcp_refs=["search"],
        incarnation_id="inc-1",
    )
    return store


async def test_add_member_appends_and_keeps_everything_else(tmp_path: Path) -> None:
    first = _member("wylam.kit.op_a")
    store = await _store(tmp_path, first)
    try:
        created = (await store.get(AGENT)).created_at
        record = await store.add_member(AGENT, _member("wylam.kit.op_b"))

        assert record is not None
        assert [item["member"] for item in record.members] == [
            "wylam.kit.op_a",
            "wylam.kit.op_b",
        ]
        # 其余字段原样保留，创建时间不被改写。
        assert record.name == "weekly"
        assert record.config == {"max_iterations": 30}
        assert record.surface == {"mode": "auto"}
        assert record.mcp_refs == ["search"]
        assert record.incarnation_id == "inc-1"
        assert record.created_at == created

        loaded = await store.get(AGENT)
        assert loaded is not None
        assert loaded.members[-1] == _member("wylam.kit.op_b")
        assert loaded.members[0] == first
    finally:
        await store.close()


async def test_add_member_is_idempotent(tmp_path: Path) -> None:
    store = await _store(tmp_path, _member("wylam.kit.op_a"))
    try:
        before = await store.get(AGENT)
        again = await store.add_member(AGENT, _member("wylam.kit.op_a"))

        assert again is not None
        assert len(again.members) == 1
        assert (await store.get(AGENT)).members == before.members
    finally:
        await store.close()


async def test_add_member_distinguishes_versions_of_the_same_package(
    tmp_path: Path,
) -> None:
    """同一个包的新版本是另一个成员引用，不能被当成「已存在」吞掉。"""
    store = await _store(tmp_path, _member("wylam.kit.op_a", version="0.1.0"))
    try:
        record = await store.add_member(AGENT, _member("wylam.kit.op_a", version="0.2.0"))

        assert record is not None
        assert [item["version"] for item in record.members] == ["0.1.0", "0.2.0"]
    finally:
        await store.close()


async def test_add_member_returns_none_for_unknown_agent(tmp_path: Path) -> None:
    store = await _store(tmp_path, _member("wylam.kit.op_a"))
    try:
        assert await store.add_member("b" * 32, _member("wylam.kit.op_b")) is None
        assert (await store.get(AGENT)).members == [_member("wylam.kit.op_a")]
    finally:
        await store.close()


async def test_remove_member_drops_only_the_target(tmp_path: Path) -> None:
    op_a = _member("wylam.kit.op_a")
    store = await _store(tmp_path, op_a, _member("wylam.kit.op_b"))
    try:
        record = await store.remove_member(AGENT, "wylam.kit.op_b")

        assert record is not None
        assert record.members == [op_a]
        assert record.config == {"max_iterations": 30}
        assert record.surface == {"mode": "auto"}
        assert (await store.get(AGENT)).members == [op_a]
    finally:
        await store.close()


async def test_remove_member_without_version_removes_the_only_version(
    tmp_path: Path,
) -> None:
    op_a = _member("wylam.kit.op_a")
    store = await _store(tmp_path, op_a)
    try:
        record = await store.remove_member(AGENT, "wylam.kit.op_a")

        assert record is not None
        assert record.members == []
        assert (await store.get(AGENT)).members == []
    finally:
        await store.close()


async def test_remove_member_without_version_refuses_when_versions_coexist(
    tmp_path: Path,
) -> None:
    """同一全名有多个版本时，不指明版本就不猜，报错让调用方点名。"""
    old = _member("wylam.kit.op_a", version="0.1.0")
    new = _member("wylam.kit.op_a", version="0.2.0")
    store = await _store(tmp_path, old, new)
    try:
        with pytest.raises(ValueError, match="version"):
            await store.remove_member(AGENT, "wylam.kit.op_a")

        # 报错后快照不变。
        assert (await store.get(AGENT)).members == [old, new]

        # 点名版本后只移除那一个。
        record = await store.remove_member(AGENT, "wylam.kit.op_a", version="0.1.0")
        assert record is not None
        assert record.members == [new]
    finally:
        await store.close()


async def test_remove_member_is_idempotent(tmp_path: Path) -> None:
    op_a = _member("wylam.kit.op_a")
    store = await _store(tmp_path, op_a)
    try:
        record = await store.remove_member(AGENT, "wylam.kit.missing")

        assert record is not None
        assert record.members == [op_a]
    finally:
        await store.close()


async def test_remove_member_returns_none_for_unknown_agent(tmp_path: Path) -> None:
    store = await _store(tmp_path, _member("wylam.kit.op_a"))
    try:
        assert await store.remove_member("b" * 32, "wylam.kit.op_a") is None
        assert (await store.get(AGENT)).members == [_member("wylam.kit.op_a")]
    finally:
        await store.close()
