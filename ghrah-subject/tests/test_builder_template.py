# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""构造模板出厂 ensure：种入 / 幂等 / 不覆盖既有修订。"""

from __future__ import annotations

from pathlib import Path

import pytest

from ghrah.subject.shipped_abilities.builder_template import (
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
    assert payload["context_policy"]["max_iterations"] == 30
    assert payload["prompt"]["system_prompt"] is BUILDER_SYSTEM_PROMPT
    # 成员版本与宿主登记的包版本一致（升版要同步三处之一）。
    from ghrah.subject.core_cluster.registry import ABILITY_CREATOR_VERSION

    for member in payload["available_members"]:
        if member["ability_type"] == "external":
            assert member["version"] == ABILITY_CREATOR_VERSION
            assert member["namespace"] == "ghrah"
            assert member["member"].startswith(
                BUILDER_TEMPLATE_IDENTITY.replace("ability_builder", "ability_creator") + "."
            )


def test_system_prompt_declares_no_skill_members() -> None:
    """迁移后构造 Agent 没有工作流技能成员：提示词要显式堵住 load_skill 习惯。"""
    assert "你没有、也不需要读任何工作流技能" in BUILDER_SYSTEM_PROMPT
    assert "15 个构造工具" in BUILDER_SYSTEM_PROMPT
    assert "ghrah.ability_creator.create_draft" in BUILDER_SYSTEM_PROMPT
