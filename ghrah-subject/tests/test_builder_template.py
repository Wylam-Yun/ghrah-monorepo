# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""构造模板出厂 ensure：种入 / 幂等 / 不覆盖既有修订。"""

from __future__ import annotations

from pathlib import Path

import pytest

from ghrah.subject.shipped_agent_templates.builder_template import (
    BUILDER_MEMBERS,
    BUILDER_SYSTEM_PROMPT,
    BUILDER_TEMPLATE_IDENTITY,
    builder_template_create_payload,
)
from ghrah.subject.template_store.service import AgentTemplateService
from ghrah.subject.template_store.store import TemplateStore
from ghrah.subject.units.agent_template_control import ensure_builder_template


@pytest.fixture
async def service(tmp_path: Path) -> AgentTemplateService:
    store = TemplateStore(tmp_path / "subject.db")
    await store.start()
    try:
        yield AgentTemplateService(store)
    finally:
        await store.stop()


async def test_seed_creates_builder_template(service: AgentTemplateService) -> None:
    await ensure_builder_template(service)
    rows = await service.list(namespace="ghrah", name="ability_builder")
    assert len(rows) == 1
    config = rows[0].config()
    assert config.prompt.system_prompt == BUILDER_SYSTEM_PROMPT
    assert len(config.available_members) == len(BUILDER_MEMBERS)
    # 端点由 ensure 补：agentconf 目录里有 LLM 端点就写入（装配层要求必填，
    # 平台无默认端点兜底）；测试环境无 agentconf 端点时保持留空。
    from ghrah.subject.units.agent_template_control import _default_llm_endpoint

    assert config.model.endpoint_name == _default_llm_endpoint()
    # 控制成员必在（缺一 Agent 无法收尾轮次）。
    members = {m.member for m in config.available_members}
    assert "ghrah.core.conversation" in members
    assert "ghrah.core.end_task" in members
    assert "ghrah.core.load_skill" in members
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
    assert "`search_tools` 只列「可见但尚未绑定」的成员" in config.prompt.system_prompt
    assert "返回空表示没有待绑定成员" in config.prompt.system_prompt


async def test_seed_is_idempotent(service: AgentTemplateService) -> None:
    await ensure_builder_template(service)
    first = (await service.list(namespace="ghrah", name="ability_builder"))[0]
    await ensure_builder_template(service)
    rows = await service.list(namespace="ghrah", name="ability_builder")
    assert len(rows) == 1
    assert rows[0].revision == first.revision


async def test_seed_does_not_touch_existing_revisions(
    service: AgentTemplateService,
) -> None:
    """库里有该身份的未归档最新版时跳过：出生后模板归实例，源码不悄悄覆盖。"""
    await ensure_builder_template(service)
    first = (await service.list(namespace="ghrah", name="ability_builder"))[0]
    # 用户侧改出一个新修订（等价于 update_template 的效果）
    payload = builder_template_create_payload()
    payload["prompt"] = {"system_prompt": "user-modified"}
    updated = await service.update(first.template_id, first.revision, payload)
    assert updated.revision == first.revision + 1

    await ensure_builder_template(service)
    rows = await service.list(namespace="ghrah", name="ability_builder")
    assert len(rows) == 1
    assert rows[0].revision == updated.revision
    assert rows[0].config().prompt.system_prompt == "user-modified"


def test_payload_shape_matches_create_contract() -> None:
    """出厂 payload 与 REST 创建请求同构（ensure 走的就是 service.create）。"""
    payload = builder_template_create_payload()
    assert payload["metadata"]["namespace"] == "ghrah"
    assert payload["metadata"]["name"] == "ability_builder"
    assert set(payload) == {
        "metadata",
        "model",
        "prompt",
        "context_policy",
        "available_members",
        "permission_request",
        "path_request",
    }
    assert payload["context_policy"]["max_iterations"] == -1
    assert payload["prompt"]["system_prompt"] is BUILDER_SYSTEM_PROMPT
    # 成员版本与各自宿主登记的包版本一致（升版要同步多处之一）。
    from ghrah.subject.core_cluster.registry import ABILITY_CREATOR_VERSION

    creator_prefix = BUILDER_TEMPLATE_IDENTITY.replace("ability_builder", "ability_creator") + "."
    workbench_members = []
    for member in payload["available_members"]:
        if member["ability_type"] != "external":
            continue
        if member["name"] == "ability_creator":
            assert member["version"] == ABILITY_CREATOR_VERSION
            assert member["member"].startswith(creator_prefix)
        elif member["name"] == "workbench_agent_creator":
            workbench_members.append(member)
        else:
            raise AssertionError(f"未知 external 成员包：{member}")
    # 两个 Workbench 开发手册 skill：类型 skill、版本与包 identity 一致。
    assert {m["type"] for m in workbench_members} == {"skill"}
    assert {m["member"] for m in workbench_members} == {
        "ghrah.workbench_agent_creator.workbench-app-agent",
        "ghrah.workbench_agent_creator.material-html",
    }
    for member in workbench_members:
        assert member["version"] == "0.1.0"


def test_system_prompt_requires_workbench_skill_before_spec() -> None:
    """Workbench 路线在需求节点读手册，失败时停下来，应用 Spec 要说明交付物。"""
    requirements, spec = BUILDER_SYSTEM_PROMPT.split("## 节点 2 Spec", maxsplit=1)
    assert "15 个构造工具" in requirements
    assert "ghrah.ability_creator.create_draft" in requirements
    assert "ghrah.core.load_skill" in requirements
    assert 'load_skill(full_name="workbench_agent_creator/workbench-app-agent")' in requirements
    assert 'load_skill(full_name="workbench_agent_creator/material-html")' in requirements
    assert "必须在本任务收到对应手册正文后" in requirements
    assert "并停在需求节点" in requirements
    assert all(f"`{field}`" in spec for field in ("kind: app", "app.root", "app.entry"))
