# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""测试模板出厂 ensure：种入 / 幂等 / 不覆盖既有修订 / 出厂形状。"""

from __future__ import annotations

from pathlib import Path

import pytest

from ghrah.subject.shipped_agent_templates.tester_template import (
    TESTER_MEMBERS,
    TESTER_SYSTEM_PROMPT,
)
from ghrah.subject.shipped_agent_templates.tester_template import (
    tester_template_create_payload as create_payload,
)
from ghrah.subject.template_store.service import AgentTemplateService
from ghrah.subject.template_store.store import TemplateStore
from ghrah.subject.units.agent_template_control import ensure_tester_template


@pytest.fixture
async def service(tmp_path: Path) -> AgentTemplateService:
    store = TemplateStore(tmp_path / "subject.db")
    await store.start()
    try:
        yield AgentTemplateService(store)
    finally:
        await store.stop()


async def test_seed_creates_tester_template(service: AgentTemplateService) -> None:
    await ensure_tester_template(service)
    rows = await service.list(namespace="ghrah", name="ability_tester")
    assert len(rows) == 1
    config = rows[0].config()
    assert config.prompt.system_prompt == TESTER_SYSTEM_PROMPT
    assert len(config.available_members) == len(TESTER_MEMBERS)
    # 端点由 ensure 补（同 builder）：测试环境无 agentconf 端点时保持留空。
    from ghrah.subject.units.agent_template_control import _default_llm_endpoint

    assert config.model.endpoint_name == _default_llm_endpoint()
    assert "`search_tools` 只列「可见但尚未绑定」的成员" in config.prompt.system_prompt
    assert "返回空表示没有待绑定成员" in config.prompt.system_prompt


async def test_seed_is_idempotent(service: AgentTemplateService) -> None:
    await ensure_tester_template(service)
    first = (await service.list(namespace="ghrah", name="ability_tester"))[0]
    await ensure_tester_template(service)
    rows = await service.list(namespace="ghrah", name="ability_tester")
    assert len(rows) == 1
    assert rows[0].revision == first.revision


async def test_seed_does_not_touch_existing_revisions(
    service: AgentTemplateService,
) -> None:
    """库里有该身份的未归档最新版时跳过：出生后模板归实例，源码不悄悄覆盖。"""
    await ensure_tester_template(service)
    first = (await service.list(namespace="ghrah", name="ability_tester"))[0]
    payload = create_payload()
    payload["prompt"] = {"system_prompt": "user-modified"}
    updated = await service.update(first.template_id, first.revision, payload)
    assert updated.revision == first.revision + 1

    await ensure_tester_template(service)
    rows = await service.list(namespace="ghrah", name="ability_tester")
    assert len(rows) == 1
    assert rows[0].revision == updated.revision
    assert rows[0].config().prompt.system_prompt == "user-modified"


def test_payload_shape_matches_create_contract() -> None:
    """出厂 payload 与 REST 创建请求同构（ensure 走的就是 service.create）。"""
    payload = create_payload()
    assert payload["metadata"]["namespace"] == "ghrah"
    assert payload["metadata"]["name"] == "ability_tester"
    assert set(payload) == {
        "metadata",
        "model",
        "prompt",
        "context_policy",
        "available_members",
        "permission_request",
        "path_request",
    }
    assert payload["prompt"]["system_prompt"] is TESTER_SYSTEM_PROMPT
    members = {item["member"] for item in payload["available_members"]}
    assert "ghrah.shell.execute_command" in members
    assert {
        "ghrah.fs.delete_file",
        "ghrah.fs.edit_file",
        "ghrah.fs.list_directory",
        "ghrah.fs.move_file",
        "ghrah.fs.read_file",
        "ghrah.fs.search_files",
        "ghrah.fs.write_file",
    } <= members


def test_members_are_kernel_entries_without_external_members() -> None:
    """测试 Agent 只带 kernel 成员：无预挂业务成员（被测成员按任务挂载）。"""
    payload = create_payload()
    members = payload["available_members"]
    member_names = {m["member"] for m in members}
    assert {
        "ghrah.core.conversation",
        "ghrah.core.end_task",
        "ghrah.core.execute_tool",
        "ghrah.core.load_skill",
        "ghrah.core.search_tools",
    } <= member_names
    assert len(member_names) == len(members)
    assert all(m["ability_type"] == "kernel" for m in members)
    for member in members:
        assert member["namespace"] == "ghrah"
        assert member["type"] == "operation"
        assert member["ability_type"] == "kernel"
        assert member["version"] is None
    # 不得携带历史 testagent 上的业务成员（wylam.dev_tools 等）或任何 external 成员。
    assert all(m["ability_type"] == "kernel" for m in members)


def test_context_policy_disables_iteration_and_timeout_limits() -> None:
    """用户 2026-12-17 决定：测试 Agent 不写死迭代与通信超时限制（-1 为关闭）。

    省略字段会落 communication_timeout=300 的 schema 默认，必须显式传 -1。
    """
    policy = create_payload()["context_policy"]
    assert policy["max_iterations"] == -1
    assert policy["communication_timeout"] == -1


def test_system_prompt_is_load_skill_fallback_flow() -> None:
    """提示词保持用户认可的旧 testagent 主体：工具优先 → load_skill 兜底 → 如实说没有。"""
    assert "被挂载到本 Agent 上的新能力" in TESTER_SYSTEM_PROMPT
    assert "load_skill" in TESTER_SYSTEM_PROMPT
    assert "不要假装执行" in TESTER_SYSTEM_PROMPT
    # 不点名任何具体业务成员（历史 testagent 上的 wylam.dev_tools 不带入出厂版）。
    assert "wylam" not in TESTER_SYSTEM_PROMPT
    assert "dev_tools" not in TESTER_SYSTEM_PROMPT
