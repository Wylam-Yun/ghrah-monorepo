# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""工坊两个出厂模板应完整声明、默认绑定当前 Core，每个成员只出现一次。"""

from importlib import resources

import pytest
import yaml

from ghrah.subject.agents.render import render_assembly
from ghrah.subject.shipped_agent_templates.builder_template import builder_template_create_payload
from ghrah.subject.shipped_agent_templates.tester_template import (
    tester_template_create_payload as make_tester,
)
from ghrah.subject.template_store.models import AgentTemplateConfig


@pytest.mark.parametrize("factory", [builder_template_create_payload, make_tester])
def test_workshop_core_members(factory) -> None:
    """比较内核定义，避免自动授予掩盖模板缺项。"""
    source = resources.files("ghrah.ability.builtin").joinpath("core/ability.yaml")
    expected = {row["member"] for row in yaml.safe_load(source.read_text("utf-8"))["members"]}
    assert "ghrah.core.recall_context" in expected
    payload = factory()
    declared = [m["member"] for m in payload["available_members"] if m["name"] == "core"]
    assert sorted(declared) == sorted(expected)
    payload["model"] = {"endpoint_name": "test"}
    assembly = render_assembly(
        AgentTemplateConfig.model_validate(payload),
        agent_name="workshop",
        workspaces={"default": "/ws"},
        granted=None,
    )
    bound = {m.member for m in assembly.spec.members if m.axes.available}
    assert expected <= bound
