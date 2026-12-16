# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""能力工坊一致性门禁：builder System Prompt ↔ 前端节点/停止点单一声明源。

前端 ``workshop-nodes.ts`` 与 ``stop-points.ts`` 是节点定义的单一声明源，
经 ``export:workshop-nodes`` 脚本导出为 ``tests/fixtures/workshop-nodes.json``；
构造 Agent 的行为契约在 ``shipped_abilities/builder_template.py`` 的
``BUILDER_SYSTEM_PROMPT``（构造模板出厂 System Prompt，随发行版由 subject
启动期 ensure 种入模板库）。本测试断言两侧没有漂移：

1. 每个节点声明的小节标题在 System Prompt 里真实存在；
2. 每个节点声明的工具在该节点对应小节的正文跨度里出现（任一出现位置）；
3. 四个停止点的逐字提示语在 System Prompt 里逐字存在——前端按钮替用户发的
   确认语与提示词告诉用户回复的话必须逐字一致，差一个字流程就咬不上。

已知限制：Skill/Operation 两分支的小节标题相同（如「### 3. 生成与校验」
出现两次），工具断言取「任一小节跨度内出现即算」。两分支的专有工具
（author_skill / author_operation）互不重叠，共享工具（create_draft 等）
在任一分支漏写时不会被本测试发现；接受这一限制，因为该漂移模式现实中
几乎只会以「整节重命名/删除」的形式出现，而那会被断言 1 捕获。
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

_ROOT = Path(__file__).resolve().parent.parent
_PROMPT_SOURCE = _ROOT / "src/ghrah/subject/shipped_abilities/builder_template.py"


def _builder_system_prompt() -> str:
    """从出厂数据模块取 System Prompt 全文（不走文件读，走真实常量）。"""
    import re

    source = _PROMPT_SOURCE.read_text(encoding="utf-8")
    match = re.search(
        r'BUILDER_SYSTEM_PROMPT = """\\\n(.*?)"""\n',
        source,
        re.DOTALL,
    )
    assert match, "builder_template.py 里找不到 BUILDER_SYSTEM_PROMPT 三引号常量"
    return match.group(1)


_FIXTURE_PATH = _ROOT / "tests/fixtures/workshop-nodes.json"

_EXPECTED_KEYS = ["requirements", "spec", "generation", "review", "testing", "delivery"]


@pytest.fixture(scope="module")
def skill_text() -> str:
    return _builder_system_prompt()


@pytest.fixture(scope="module")
def fixture() -> dict:
    return json.loads(_FIXTURE_PATH.read_text(encoding="utf-8"))


def _section_spans(text: str, heading: str) -> list[str]:
    """取某标题所有出现位置的正文跨度（到下一个同级或更高级标题为止）。"""
    spans: list[str] = []
    level = len(heading) - len(heading.lstrip("#"))
    boundary = re.compile(rf"^#{{1,{level}}}\s", re.MULTILINE)
    for match in re.finditer(re.escape(heading), text):
        rest = text[match.end() :]
        nxt = boundary.search(rest)
        spans.append(rest[: nxt.start()] if nxt else rest)
    return spans


def test_fixture_format(fixture: dict) -> None:
    assert fixture["format"] == "ghrah.workshop-nodes.v1"
    keys = [node["key"] for node in fixture["nodes"]]
    assert keys == _EXPECTED_KEYS, f"节点序列漂移：{keys}"
    assert len(fixture["stopPoints"]) == 4


def test_every_node_section_exists_in_skill(fixture: dict, skill_text: str) -> None:
    missing: list[str] = []
    for node in fixture["nodes"]:
        for key in ("skillSection", "templateSection"):
            section = node.get(key)
            if section and section not in skill_text:
                missing.append(f"{node['key']}.{key}: {section}")
    assert not missing, "System Prompt 里找不到这些节点小节：\n" + "\n".join(missing)


def test_every_node_tool_documented_in_section(fixture: dict, skill_text: str) -> None:
    missing: list[str] = []
    for node in fixture["nodes"]:
        tools = set(node.get("tools") or [])
        for branch_tools in (node.get("branchTools") or {}).values():
            tools.update(branch_tools)
        if not tools:
            continue
        sections = [node["skillSection"], node.get("templateSection")]
        spans: list[str] = []
        for section in sections:
            if section:
                spans.extend(_section_spans(skill_text, section))
        assert spans, f"{node['key']}: 小节在 System Prompt 里不存在"
        for tool in sorted(tools):
            if not any(f"`{tool}`" in span for span in spans):
                missing.append(f"{node['key']}: {tool}")
    assert not missing, "这些工具没出现在对应小节的正文里：\n" + "\n".join(missing)


def test_stop_point_phrases_verbatim(fixture: dict, skill_text: str) -> None:
    """停止点提示语逐字一致——前端按钮发的确认语和 System Prompt 约定的是同一句话。"""
    missing: list[str] = []
    for stop in fixture["stopPoints"]:
        if stop["marker"] not in skill_text:
            missing.append(f"{stop['id']}: 标记 {stop['marker']}")
        for phrase in stop["phrases"]:
            if phrase not in skill_text:
                missing.append(f"{stop['id']}: {phrase[:50]}…")
    assert not missing, "System Prompt 里找不到这些停止点提示语：\n" + "\n".join(missing)
