# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""通用助手模板出厂 ensure：种入 / 成员范围 / 幂等 / 不覆盖既有修订。"""

from __future__ import annotations

from pathlib import Path

import pytest
from ghrah.ability.source import BuiltinAbilitySource

from ghrah.subject.shipped_agent_templates.general_template import (
    GENERAL_MEMBERS,
    GENERAL_SYSTEM_PROMPT,
    general_template_create_payload,
)
from ghrah.subject.template_store.service import AgentTemplateService
from ghrah.subject.template_store.store import TemplateStore
from ghrah.subject.units.agent_template_control import (
    _default_llm_endpoint,
    ensure_general_template,
)

_EXPECTED_PROMPT = "你是一个通用助手，请根据用户的需求合理使用可用工具完成任务。"
_EXPECTED_MEMBERS = frozenset(
    {
        "ghrah.core.bind_member",
        "ghrah.core.conversation",
        "ghrah.core.describe_tool",
        "ghrah.core.end_task",
        "ghrah.core.execute_tool",
        "ghrah.core.load_skill",
        "ghrah.core.recall_context",
        "ghrah.core.search_tools",
        "ghrah.core.session_info",
        "ghrah.core.unbind_member",
        "ghrah.shell.execute_command",
        "ghrah.fs.delete_file",
        "ghrah.fs.edit_file",
        "ghrah.fs.list_directory",
        "ghrah.fs.move_file",
        "ghrah.fs.read_file",
        "ghrah.fs.search_files",
        "ghrah.fs.write_file",
        "ghrah.cluster.broadcast_message",
        "ghrah.cluster.query_agents",
        "ghrah.cluster.query_manifests",
        "ghrah.cluster.send_message",
        "ghrah.cluster.spawn_agent",
        "ghrah.cluster.terminate_agent",
    }
)


@pytest.fixture
async def service(tmp_path: Path) -> AgentTemplateService:
    store = TemplateStore(tmp_path / "subject.db")
    await store.start()
    try:
        yield AgentTemplateService(store)
    finally:
        await store.stop()


async def test_seed_creates_general_template(service: AgentTemplateService) -> None:
    await ensure_general_template(service)
    rows = await service.list(namespace="ghrah", name="general_assistant")
    assert len(rows) == 1
    config = rows[0].config()
    assert config.metadata.title == "通用助手"
    assert GENERAL_SYSTEM_PROMPT == _EXPECTED_PROMPT
    assert config.prompt.system_prompt == GENERAL_SYSTEM_PROMPT
    assert len(config.available_members) == 24 == len(GENERAL_MEMBERS)
    assert {m.member for m in config.available_members} == _EXPECTED_MEMBERS
    for member in config.available_members:
        assert member.ability_type == "kernel"
        assert member.version is None
        assert member.type == "operation"
        assert member.name in {"core", "shell", "fs", "cluster"}
    assert config.model.endpoint_name == _default_llm_endpoint()
    assert config.context_policy.max_iterations == -1
    assert config.context_policy.communication_timeout == -1


async def test_seed_is_idempotent(service: AgentTemplateService) -> None:
    await ensure_general_template(service)
    first = (await service.list(namespace="ghrah", name="general_assistant"))[0]
    await ensure_general_template(service)
    rows = await service.list(namespace="ghrah", name="general_assistant")
    assert len(rows) == 1
    assert rows[0].revision == first.revision


async def test_seed_does_not_touch_existing_revisions(service: AgentTemplateService) -> None:
    await ensure_general_template(service)
    first = (await service.list(namespace="ghrah", name="general_assistant"))[0]
    payload = general_template_create_payload()
    payload["prompt"] = {"system_prompt": "user-modified"}
    updated = await service.update(first.template_id, first.revision, payload)
    assert updated.revision == first.revision + 1

    await ensure_general_template(service)
    rows = await service.list(namespace="ghrah", name="general_assistant")
    assert len(rows) == 1
    assert rows[0].revision == updated.revision
    assert rows[0].config().prompt.system_prompt == "user-modified"


def test_payload_shape_matches_create_contract() -> None:
    payload = general_template_create_payload()
    assert payload["metadata"]["namespace"] == "ghrah"
    assert payload["metadata"]["name"] == "general_assistant"
    assert payload["metadata"]["title"] == "通用助手"
    assert set(payload) == {
        "metadata",
        "model",
        "prompt",
        "context_policy",
        "available_members",
        "permission_request",
        "path_request",
    }


def test_members_match_all_loadable_kernel_members() -> None:
    """模板成员必须恰好等于 4 个内核包运行时全部可装配成员（不多幽灵成员、不漏内置成员）。"""
    source = BuiltinAbilitySource()
    runtime_members = {
        manifest.full_name
        for package in ("ghrah.core", "ghrah.shell", "ghrah.fs", "ghrah.cluster")
        for manifest in source.load_package_members(package)
    }
    assert runtime_members == _EXPECTED_MEMBERS
    assert {m["member"] for m in GENERAL_MEMBERS} == runtime_members
    for member in runtime_members:
        assert source.load_ability(member) is not None
