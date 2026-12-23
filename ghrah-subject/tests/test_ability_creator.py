# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""ability_creator 能力包验收：包本身、生成器、宿主侧服务与命令面。

只覆盖 ``local.ability_creator`` 及其宿主侧实现，不依赖模型或运行中的实例。
"""

from __future__ import annotations

import importlib.util
import json
import re
import sys
from collections.abc import AsyncIterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest
import yaml
from agentconf import AgentsConfig
from ghrah.ability.access.backends import admission_for
from ghrah.ability.access.startup import _instance_id
from ghrah.ability.package.generate import check
from ghrah.ability.package.provider import validate_source_tree
from ghrah.ability.provider_contracts import PYTHON_CONTRACT
from ghrah.ability.versions import capture_ability_version
from ghrah.protocol.agent_control import AgentTemplateCreateRequest
from pydantic import ValidationError

from ghrah.subject.ability_creator.generate import (
    RECIPES,
    ArtifactError,
    render_operation_module,
    render_skill_markdown,
    render_template_request,
)
from ghrah.subject.ability_creator.service import (
    CreatorError,
    CreatorService,
    build_agent_app_bundle,
    build_agent_bundle,
)
from ghrah.subject.core_cluster.registry import (
    _HOST_COMMAND_GRANTS,
    _PROJECT_AGENT_MANAGE_HOST_COMMAND_GRANTS,
    ABILITY_CREATOR_PACKAGE,
    ABILITY_CREATOR_VERSION,
)
from ghrah.subject.template_store.store import TemplateStore
from ghrah.subject.unit.base import CommandContext, CommandSource
from ghrah.subject.units.ability_creator import (
    ABILITY_CREATOR_COMMANDS,
    AbilityCreatorUnit,
    build_ability_creator_router,
)

REPO = Path(__file__).resolve().parents[2]
PACKAGE = (
    REPO / "ghrah-subject" / "src" / "ghrah" / "subject" / "shipped_abilities" / "ability_creator"
)

SKILL_SPEC: dict[str, Any] = {
    "key": "login-triage",
    "description": "登录故障分诊说明：收集现象后给排查步骤，只给建议不做账号操作。",
    "title": "登录故障分诊",
    "tags": ["it", "triage"],
    "body": "# 登录故障分诊\n\n先问清现象、设备、时间、是否多人。只给建议。\n",
}
OPERATION_SPEC: dict[str, Any] = {
    "key": "normalize_title",
    "recipe": "normalize_text",
    "title": "规范化工单标题",
    "summary": "去掉标题首尾空白并合并内部空白。",
    "tags": ["ticket"],
}
PACKAGE_SPEC: dict[str, Any] = {
    "namespace": "demo",
    "name": "triage",
    "version": "0.1.0",
    "title": "IT 登录故障分诊",
    "description": "分诊用的 Skill 与 Operation",
}
CONTROL_MEMBERS = [
    {
        "namespace": "ghrah",
        "name": "core",
        "member": "ghrah.core.conversation",
        "type": "operation",
        "version": None,
        "ability_type": "kernel",
    },
    {
        "namespace": "ghrah",
        "name": "core",
        "member": "ghrah.core.end_task",
        "type": "operation",
        "version": None,
        "ability_type": "kernel",
    },
]

#: 构造知识已从包内 SKILL.md 迁入构造模板出厂 System Prompt
#: （shipped_agent_templates/builder_template.py）。工作流文本断言一律锤它。
PROMPT_SOURCE = REPO / "ghrah-subject/src/ghrah/subject/shipped_agent_templates/builder_prompt.md"


#: 包里应当有的工具#: 包里应当有的工具；名字变了这里必须跟着变，System Prompt 同理。
EXPECTED_OPERATIONS = {
    "create_draft",
    "author_skill",
    "author_operation",
    "author_template",
    "validate_artifact",
    "build_package",
    "install_package",
    "save_template",
    "instantiate_agent",
    "read_trace",
    "update_template",
    "recreate_agent",
    "mount_member",
    "unmount_member",
    "room_inspect",
}


# ───────────────────────── 包本身 ─────────────────────────


def _definition() -> dict[str, Any]:
    return yaml.safe_load((PACKAGE / "ability.yaml").read_text(encoding="utf-8"))


def test_package_builds_and_index_is_current() -> None:
    """严格构建通过，且磁盘上的 members 与声明一致（幂等）。

    包内置化为 ``ghrah.`` 命名空间：必须按预装通道（``shipped=True``）校验，
    与 ShippedAbilityUnit 的安装形态一致。
    """
    check(PACKAGE, shipped=True)
    definition = _definition()
    assert definition["identity"] == {
        "namespace": "ghrah",
        "name": "ability_creator",
        "version": ABILITY_CREATOR_VERSION,
    }
    assert definition["format"] == "ghrah.ability-definition"
    assert definition["schema_version"] == "2"


def test_every_tool_is_admitted_by_the_runtime_backend_layer() -> None:
    """每个 Operation 都能被准入层找到后端。

    准入层按命名空间找后端：``ghrah`` 命名空间只属于内置包，放在那里的外部 Python 包
    查不到后端，安装、授权、注册全部正常，但调用时被拒（``the backend is not supported
    by the admission layer``）。这条断言把这类错误挡在自测阶段。

    准入层读的是关系库提交后的定义（成员按类型分表），不是 ``ability.yaml`` 里的
    v2 成员数组，所以这里走 ``capture_ability_version`` 取同一个形态。
    """
    version = capture_ability_version(
        (PACKAGE / "ability.yaml").read_text(encoding="utf-8"), root=PACKAGE
    )
    definition = version.definition().model_dump(mode="json")
    operations = definition["operations"]
    assert set(operations) == EXPECTED_OPERATIONS
    for key in operations:
        admission = admission_for(definition, key)
        assert admission is not None, key
        assert admission.contract == PYTHON_CONTRACT


def test_package_declares_every_tool_and_no_workflow_skill() -> None:
    """包瘦身为纯工具集：工作流知识迁入 System Prompt 后不再有 skill 成员。"""
    members = _definition()["members"]
    operations = {m["member"].rsplit(".", 1)[-1] for m in members if m["type"] == "operation"}
    skills = {m["member"].rsplit(".", 1)[-1] for m in members if m["type"] == "skill"}
    assert operations == EXPECTED_OPERATIONS
    assert skills == set()


def test_every_operation_passes_the_install_time_abi_precheck() -> None:
    """安装期预检会加载每个 Operation；全部必须通过。"""
    validate_source_tree(PACKAGE)


@pytest.mark.parametrize("tool", sorted(EXPECTED_OPERATIONS))
def test_state_changing_tools_require_human_approval(tool: str) -> None:
    """会改状态的工具必须声明人工审批，其余不声明。

    挂载/卸载会改变目标 Agent 的能力，和重建 Agent 同级，同样要审批。
    """
    member = next(m for m in _definition()["members"] if m["member"].endswith("." + tool))
    hitl = bool((member["data"].get("permissions") or {}).get("require_hitl"))
    assert hitl == (
        tool
        in {
            "install_package",
            "save_template",
            "instantiate_agent",
            "update_template",
            "recreate_agent",
            "mount_member",
            "unmount_member",
        }
    )


def test_workflow_prompt_states_the_stop_points() -> None:
    """构造 System Prompt 必须写清四个停止点和用户要回复的话。"""
    text = PROMPT_SOURCE.read_text(encoding="utf-8")
    for reply in ("确认 Spec", "确认安装", "确认保存", "确认创建"):
        assert reply in text
    for tool in EXPECTED_OPERATIONS:
        assert f"`{tool}`" in text
    assert "工作流仍以本提示词为唯一权威" in text


def test_skill_text_matches_real_tool_parameters() -> None:
    """System Prompt 里点名的参数必须是工具真实接受的参数。"""
    text = PROMPT_SOURCE.read_text(encoding="utf-8")
    operations = PACKAGE / "operations"
    sys.path.insert(0, str(operations))
    try:
        for tool in sorted(EXPECTED_OPERATIONS):
            spec = importlib.util.spec_from_file_location(
                f"_creator_{tool}", operations / f"{tool}.py"
            )
            assert spec is not None and spec.loader is not None
            module = importlib.util.module_from_spec(spec)
            sys.modules[spec.name] = module
            spec.loader.exec_module(module)
            documented = {
                name
                for name in module.Input.model_json_schema()["properties"]
                if f"`{name}`" in text
            }
            missing = set(module.Input.model_json_schema().get("required", [])) - documented
            assert not missing, f"{tool} 的必填参数未写进 System Prompt: {missing}"
    finally:
        sys.path.remove(str(operations))


# ───────────────────────── 生成器 ─────────────────────────


def test_skill_markdown_has_valid_frontmatter() -> None:
    text = render_skill_markdown(SKILL_SPEC)
    assert text.startswith("---\n")
    header, body = text[4:].split("\n---\n", 1)
    meta = yaml.safe_load(header)
    assert meta["name"] == SKILL_SPEC["key"]
    assert meta["description"] == SKILL_SPEC["description"]
    assert body.strip().startswith("# 登录故障分诊")


@pytest.mark.parametrize(
    ("patch", "path"),
    [
        ({"key": "Bad_Key"}, "key"),
        ({"key": "x" * 65}, "key"),
        ({"description": "  "}, "description"),
        ({"description": "长" * 1025}, "description"),
        ({"body": ""}, "body"),
        ({"title": "长" * 129}, "title"),
        ({"title": 123}, "title"),
    ],
)
def test_skill_spec_rejects_invalid_input(patch: dict[str, Any], path: str) -> None:
    with pytest.raises(ArtifactError) as caught:
        render_skill_markdown({**SKILL_SPEC, **patch})
    assert caught.value.path == path


@pytest.mark.parametrize("title", ["", None, "   "])
def test_skill_title_is_optional_and_falls_back_to_key(title: Any) -> None:
    """``title`` 省略或留空都表示用 key 当标题。

    包内 Operation 把 ``title`` 的缺省值定为空串，所以宿主侧收到的是 ``""`` 而不是
    缺键。这里覆盖空串、空白串和 ``None`` 三种「没给标题」的形态。
    """
    meta = yaml.safe_load(
        render_skill_markdown({**SKILL_SPEC, "title": title})[4:].split("\n---\n", 1)[0]
    )
    assert meta["metadata"]["title"] == SKILL_SPEC["key"]


def test_skill_title_can_be_omitted_entirely() -> None:
    spec = {k: v for k, v in SKILL_SPEC.items() if k != "title"}
    meta = yaml.safe_load(render_skill_markdown(spec)[4:].split("\n---\n", 1)[0])
    assert meta["metadata"]["title"] == SKILL_SPEC["key"]


def test_operation_is_rendered_from_a_fixed_recipe_only() -> None:
    source = render_operation_module(OPERATION_SPEC)
    assert "normalize_text" in RECIPES
    # 函数体来自固定模板：调用方给的文字只作为字符串常量出现，不能变成可执行代码。
    assert source.count("async def execute") == 1
    assert '" ".join(args.text.split())' in source
    with pytest.raises(ArtifactError) as caught:
        render_operation_module({**OPERATION_SPEC, "recipe": "arbitrary_python"})
    assert caught.value.path == "recipe"
    with pytest.raises(ArtifactError):
        render_operation_module({**OPERATION_SPEC, "key": "execute_tool"})


# ───────────────────────── custom 配方路径 ─────────────────────────
#
# 背景（2026-12-14，用户）：固定配方把 Operation 的能力上限钉死在开发者预写的模板上，
# 真机第一撞墙（「打开 Google 网址」）即暴露。放开函数体，护栏换位：AST 静态检查
# （语法/三要素/模块级无可执行语句）+ 风险标签披露 + 审阅页完整展示 + HITL 安装闸门；
# import 白名单已移除，执行隔离沙箱不属于这一层。


_CUSTOM_CODE = """
from urllib.parse import urlencode

from pydantic import BaseModel, ConfigDict, Field

_SAFE_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~"


def _encode_query(text: str) -> str:
    parts = []
    for ch in text:
        if ch == " ":
            parts.append("+")
        elif ch in _SAFE_CHARS:
            parts.append(ch)
        else:
            parts.append("".join("%%%02X" % byte for byte in ch.encode("utf-8")))
    return "".join(parts)


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query: str = Field(default="", description="搜索关键词，留空返回 Google 首页")


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    url: str


async def execute(call: object, services: object) -> object:
    args = Input.model_validate(call.arguments)  # type: ignore[attr-defined]
    query = args.query.strip()
    if query:
        url = "https://www.google.com/search?q=" + _encode_query(query)
    else:
        url = "https://www.google.com"
    return ActionResult(ActionOutcome.SUCCESS, {"url": url})
"""


def test_custom_operation_renders_and_passes_static_checks() -> None:
    """custom 路径：合法函数体渲染成模块，AST 检查全过。

    覆盖真机「打开 Google 网址」撞墙的三个缺口：``from urllib.parse import``
    的网络风险披露、模块级普通同步 ``def`` 辅助函数、
    ``execute`` 返回 ``ActionResult`` 信封（返回 ``Output`` 模型是运行期
    必挂：core 信封检查报 ``Operation must return ActionResult``）。
    """
    spec = {**OPERATION_SPEC, "recipe": "custom", "code": _CUSTOM_CODE}
    source = render_operation_module(spec)
    assert "from pydantic import" in source
    assert "async def execute" in source
    # 元信息头由本模块渲染，custom 标签进 TAGS。
    assert '''"custom"''' in source
    # 三要素保留在渲染产物里。
    assert "class Input" in source and "class Output" in source
    # 辅助函数与网络子模块 import 原样保留。
    assert "from urllib.parse import urlencode" in source
    assert "def _encode_query" in source
    # 网络相关 import 是非阻断披露，写入生成模块的 EFFECTS。
    assert 'EFFECTS: list[str] = ["net:request"]' in source
    # 信封返回保留。
    assert "ActionResult(ActionOutcome.SUCCESS" in source


@pytest.mark.parametrize(
    ("label", "code", "expected_effects"),
    [
        ("文件系统 import", "import os\nimport pathlib", ["filesystem:read"]),
        ("命令执行 import", "import subprocess", ["shell:execute"]),
        ("网络 import", "import urllib", ["net:request"]),
        (
            "网络三方库 import",
            "import requests",
            ["net:request"],
        ),
        (
            "动态 import",
            "import importlib",
            ["dynamic:exec"],
        ),
    ],
)
def test_custom_operation_allows_and_discloses_risk_imports(
    label: str, code: str, expected_effects: list[str]
) -> None:
    """custom Operation 可用标准库/三方包，并在 EFFECTS 中披露风险能力。"""
    full_code = code + _CUSTOM_CODE.replace("from urllib.parse import urlencode\n\n", "")
    spec = {**OPERATION_SPEC, "recipe": "custom", "code": full_code}
    source = render_operation_module(spec)
    rendered_effects = json.loads(
        re.search(r"^EFFECTS: list\[str\] = (.+)$", source, re.MULTILINE).group(1)
    )
    assert rendered_effects == expected_effects, label


@pytest.mark.parametrize(
    ("label", "code"),
    [
        ("语法错误", "def ("),
        ("相对 import", "from . import x"),
        ("缺 Input", _CUSTOM_CODE.replace("class Input(BaseModel):", "class InputX(BaseModel):")),
        (
            "缺 Output",
            _CUSTOM_CODE.replace("class Output(BaseModel):", "class OutputX(BaseModel):"),
        ),
        ("缺 execute", _CUSTOM_CODE.replace("async def execute", "async def execute_x")),
        ("模块级可执行语句", _CUSTOM_CODE + "\nprint('boom')\n"),
        (
            # 2026-12-14 真机三用例全挂的写法：返回 Output 模型。
            "返回 Output 模型",
            _CUSTOM_CODE.replace(
                'return ActionResult(ActionOutcome.SUCCESS, {"url": url})', "return Output(url=url)"
            ),
        ),
        (
            # 裸 dict 返回同样过不了 core 的运行期信封检查。
            "返回裸 dict",
            _CUSTOM_CODE.replace(
                'return ActionResult(ActionOutcome.SUCCESS, {"url": url})', "return {'url': url}"
            ),
        ),
        (
            # 常量返回（如返回字符串）也是字面量。
            "返回常量",
            _CUSTOM_CODE.replace(
                'return ActionResult(ActionOutcome.SUCCESS, {"url": url})', 'return "ok"'
            ),
        ),
        (
            # 中途分支返回 Output：任一 return 是模型返回都要拦。
            "分支返回 Output 模型",
            _CUSTOM_CODE.replace(
                '    else:\n        url = "https://www.google.com"\n    return ActionResult(',
                (
                    '    else:\n        return Output(url="https://www.google.com")\n'
                    "    return ActionResult("
                ),
            ),
        ),
    ],
)
def test_custom_operation_static_checks_reject_bad_code(label: str, code: str) -> None:
    """AST 静态检查的负向用例：语法、相对 import、三要素、模块级语句、返回信封。"""
    spec = {**OPERATION_SPEC, "recipe": "custom", "code": code}
    with pytest.raises(ArtifactError) as caught:
        render_operation_module(spec)
    assert caught.value.path == "code", label


@pytest.mark.parametrize(
    ("label", "code"),
    [
        (
            "间接返回（调用辅助函数）",
            _CUSTOM_CODE.replace(
                'return ActionResult(ActionOutcome.SUCCESS, {"url": url})',
                "return _wrap(url)",
            ).replace(
                "async def execute",
                (
                    "def _wrap(u: str) -> ActionResult:\n"
                    "    return ActionResult(ActionOutcome.SUCCESS, {'url': u})\n"
                    "\n\nasync def execute"
                ),
            ),
        ),
        (
            # 失败分支返回 FAILURE 信封：合法。
            "返回 FAILURE 信封",
            _CUSTOM_CODE.replace(
                'return ActionResult(ActionOutcome.SUCCESS, {"url": url})',
                'return ActionResult(ActionOutcome.FAILURE, {"error": "bad"})',
            ),
        ),
        (
            # 变量透传：return result（Name 节点），静态不误拦。
            "变量透传返回",
            _CUSTOM_CODE.replace(
                'return ActionResult(ActionOutcome.SUCCESS, {"url": url})',
                'result = ActionResult(ActionOutcome.SUCCESS, {"url": url})\n    return result',
            ),
        ),
    ],
)
def test_custom_operation_return_check_allows_indirect_forms(label: str, code: str) -> None:
    """返回信封检查不误伤间接返回、FAILURE 分支与变量透传。"""
    spec = {**OPERATION_SPEC, "recipe": "custom", "code": code}
    source = render_operation_module(spec)
    assert "async def execute" in source, label


def test_custom_operation_requires_code() -> None:
    """custom 路径不给 code：在 code 字段上被拒，不是 recipe。"""
    with pytest.raises(ArtifactError) as caught:
        render_operation_module({**OPERATION_SPEC, "recipe": "custom"})
    assert caught.value.path == "code"


def test_generated_operation_runs_and_normalizes_text() -> None:
    source = render_operation_module(OPERATION_SPEC)
    namespace: dict[str, Any] = {}
    exec(compile(source, "normalize_title.py", "exec"), namespace)  # noqa: S102
    call = SimpleNamespace(arguments={"text": "  登录   失败  "})
    import asyncio

    result = asyncio.run(namespace["execute"](call, None))
    assert result.outcome.value == "success"
    assert result.data == {"text": "登录 失败"}


def test_template_request_requires_control_members_and_valid_iteration_policy() -> None:
    spec = _template_spec(CONTROL_MEMBERS)
    request = render_template_request(spec)
    assert request["context_policy"]["max_iterations"] == 30
    AgentTemplateCreateRequest.model_validate(request)  # 形状符合协议
    with pytest.raises(ArtifactError) as caught:
        render_template_request(_template_spec(CONTROL_MEMBERS[1:]))
    assert caught.value.path == "available_members"
    unlimited = render_template_request({**spec, "context_policy": {"max_iterations": -1}})
    assert unlimited["context_policy"]["max_iterations"] == -1
    with pytest.raises(ArtifactError) as caught:
        render_template_request({**spec, "context_policy": {"max_iterations": 0}})
    assert caught.value.path == "context_policy.max_iterations"


def test_template_request_defaults_to_unlimited_iterations() -> None:
    spec = _template_spec(CONTROL_MEMBERS)
    del spec["context_policy"]
    request = render_template_request(spec)
    assert request["context_policy"]["max_iterations"] == -1


def _template_spec(members: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "metadata": {"namespace": "local", "name": "login_triage", "title": "IT 登录故障分诊"},
        "model": {"endpoint_name": "glm-5.4"},
        "prompt": {"system_prompt": "你是 IT 服务台分诊助手。"},
        "context_policy": {"max_iterations": 30},
        "available_members": members,
    }


# ───────────────────────── 宿主白名单 ─────────────────────────


def test_allowlist_covers_every_tool_under_the_versioned_instance_id() -> None:
    """外部包按版本登记，白名单必须用带版本的实例键才能对上。"""
    versioned = _instance_id(ABILITY_CREATOR_PACKAGE, ABILITY_CREATOR_VERSION)
    ours = {k: v for k, v in _HOST_COMMAND_GRANTS.items() if "ability_creator" in k}
    assert len(ours) == 2 * len(EXPECTED_OPERATIONS)
    for tool in EXPECTED_OPERATIONS:
        assert f"{versioned}/{tool}" in ours
        assert ours[f"{versioned}/{tool}"]
    assert _HOST_COMMAND_GRANTS["ghrah-ability_creator/instantiate_agent"] == {"project_add_agent"}


def test_existing_package_allowlist_is_untouched() -> None:
    assert all(
        _HOST_COMMAND_GRANTS[k] == v for k, v in _PROJECT_AGENT_MANAGE_HOST_COMMAND_GRANTS.items()
    )


# ───────────────────────── 宿主侧服务与命令面 ─────────────────────────


class _Context:
    def __init__(self, store: TemplateStore) -> None:
        self._store = store

    def get(self, name: str) -> Any:
        return self._store if name == "agent_template_store" else None


@pytest.fixture
async def unit(
    tmp_path: Path,
) -> AsyncIterator[tuple[AbilityCreatorUnit, CommandContext, TemplateStore]]:
    config = SimpleNamespace(
        ability=SimpleNamespace(install_root=str(tmp_path / "ability")),
        persistence=SimpleNamespace(db_path=str(tmp_path / "data" / "subject.db")),
    )
    store = TemplateStore(config.persistence.db_path)
    await store.start()
    try:
        creator = AbilityCreatorUnit(config)
        await creator.init(_Context(store))
        yield creator, CommandContext(CommandSource.CORE, "req-1", None, None), store
    finally:
        await store.stop()


async def _call(
    unit: AbilityCreatorUnit, ctx: CommandContext, command: str, payload: dict[str, Any]
) -> dict[str, Any]:
    receipt = await unit.handle_command(command, payload, ctx)
    assert set(receipt) == {"success", "data", "error", "code"} or set(receipt) == {
        "success",
        "data",
        "error",
    }, receipt
    return receipt


async def test_declared_commands_match_the_package_tools(
    unit: tuple[AbilityCreatorUnit, CommandContext, TemplateStore],
) -> None:
    creator, _, _ = unit
    assert creator.meta.routes.commands == ABILITY_CREATOR_COMMANDS
    assert "agent_template_create" in ABILITY_CREATOR_COMMANDS


async def test_three_artifacts_flow_end_to_end(
    unit: tuple[AbilityCreatorUnit, CommandContext, TemplateStore], tmp_path: Path
) -> None:
    """今天的三条测试任务：Skill、Operation、模板（含登记）。"""
    creator, ctx, store = unit
    draft = await _call(creator, ctx, "ability_creator_draft_create", {"package": PACKAGE_SPEC})
    assert draft["success"], draft
    draft_id = draft["data"]["draft_id"]

    skill = await _call(
        creator, ctx, "ability_creator_skill_write", {"draft_id": draft_id, "skill": SKILL_SPEC}
    )
    assert skill["success"], skill
    assert skill["data"]["member"] == "demo.triage.login-triage"

    operation = await _call(
        creator,
        ctx,
        "ability_creator_operation_write",
        {"draft_id": draft_id, "operation": OPERATION_SPEC},
    )
    assert operation["success"], operation
    assert operation["data"]["member"] == "demo.triage.normalize_title"

    built = await _call(creator, ctx, "ability_creator_package_build", {"draft_id": draft_id})
    assert built["success"] and built["data"]["changed"], built

    for kind, key in (("skill", "login-triage"), ("operation", "normalize_title")):
        validated = await _call(
            creator,
            ctx,
            "ability_creator_validate",
            {"draft_id": draft_id, "artifact_type": kind, "member_key": key},
        )
        assert validated["success"] and validated["data"]["passed"], validated
        assert all(item["ok"] for item in validated["data"]["checks"])

    installed = await _call(creator, ctx, "ability_creator_package_install", {"draft_id": draft_id})
    assert installed["success"], installed
    assert installed["data"]["full_name"] == "demo.triage"
    assert not installed["data"]["already_installed"]
    slot = tmp_path / "ability" / "demo" / "triage" / "0.1.0"
    assert (slot / "skills" / "login-triage" / "SKILL.md").is_file()
    assert (slot / "operations" / "normalize_title.py").is_file()
    assert (slot.parent / "0.1.0.lock.yaml").is_file()

    again = await _call(creator, ctx, "ability_creator_package_install", {"draft_id": draft_id})
    assert again["success"] and again["data"]["already_installed"]

    records = installed["data"]["member_records"]
    rendered = await _call(
        creator,
        ctx,
        "ability_creator_template_render",
        {"template": _template_spec(CONTROL_MEMBERS + records)},
    )
    assert rendered["success"] and rendered["data"]["passed"], rendered

    saved = await _call(
        creator, ctx, "agent_template_create", {"template": rendered["data"]["template"]}
    )
    assert saved["success"], saved
    assert saved["data"]["revision"] == 1

    record = await store.get(saved["data"]["template_id"])
    config = record.config()
    assert len(config.available_members) == 4
    assert config.model.endpoint_name == "glm-5.4"
    assert config.context_policy.max_iterations == 30


@pytest.mark.parametrize(
    ("label", "command", "payload", "code"),
    [
        (
            "保留命名空间",
            "ability_creator_draft_create",
            {"package": {"namespace": "ghrah", "name": "x", "version": "0.1.0"}},
            "reserved_namespace",
        ),
        (
            "版本号非法",
            "ability_creator_draft_create",
            {"package": {"namespace": "demo", "name": "x", "version": "1.0"}},
            "invalid_spec",
        ),
        (
            "草稿不存在",
            "ability_creator_validate",
            {"draft_id": "nope", "artifact_type": "skill"},
            "draft_not_found",
        ),
        (
            "路径穿越",
            "ability_creator_validate",
            {"draft_id": "../../etc", "artifact_type": "skill"},
            "draft_not_found",
        ),
        (
            "未知配方",
            "ability_creator_operation_write",
            {
                "draft_id": "x",
                "operation": {
                    "key": "k",
                    "recipe": "arbitrary_python",
                    "title": "t",
                    "summary": "s",
                },
            },
            "draft_not_found",
        ),
        ("未知命令", "no_such_command", {}, "unknown_command"),
        (
            "模板成员全名不一致",
            "agent_template_create",
            {
                "template": {
                    "metadata": {"namespace": "local", "name": "x"},
                    "available_members": [
                        {"namespace": "demo", "name": "triage", "member": "demo.other.thing"}
                    ],
                }
            },
            "invalid_request",
        ),
    ],
)
async def test_invalid_requests_are_rejected_with_a_code(
    unit: tuple[AbilityCreatorUnit, CommandContext, TemplateStore],
    label: str,
    command: str,
    payload: dict[str, Any],
    code: str,
) -> None:
    creator, ctx, _ = unit
    receipt = await _call(creator, ctx, command, payload)
    assert receipt["success"] is False, label
    assert receipt["code"] == code, (label, receipt)
    assert receipt["error"]


def test_creator_service_builds_a_real_package(tmp_path: Path) -> None:
    """服务层脱离单元也能工作：草稿 → 构建 → 校验 → 安装。"""
    import asyncio

    service = CreatorService(draft_root=tmp_path / "drafts", install_root=tmp_path / "ability")

    async def run() -> None:
        draft = await service.create_draft({"package": PACKAGE_SPEC})
        draft_id = draft["draft_id"]
        await service.write_skill({"draft_id": draft_id, "skill": SKILL_SPEC})
        await service.write_operation({"draft_id": draft_id, "operation": OPERATION_SPEC})
        result = await service.write_manifest({"draft_id": draft_id})
        assert result["changed"]
        validated = await service.validate(
            {"draft_id": draft_id, "artifact_type": "operation", "member_key": "normalize_title"}
        )
        assert validated["passed"]
        installed = await service.install({"draft_id": draft_id})
        assert installed["full_name"] == "demo.triage"

        asyncio.run(run())


def test_creator_service_tells_the_model_to_build_before_validating(tmp_path: Path) -> None:
    """没构建就校验时，提示要写明下一步调 build_package，不能只甩一段索引 diff。

    工作流技能曾经把校验排在构建前面，模型照做就会在这里失败并去改 Spec。
    """
    import asyncio

    service = CreatorService(draft_root=tmp_path / "drafts", install_root=None)

    async def run() -> None:
        draft = await service.create_draft({"package": PACKAGE_SPEC})
        draft_id = draft["draft_id"]
        await service.write_skill({"draft_id": draft_id, "skill": SKILL_SPEC})
        early = await service.validate(
            {"draft_id": draft_id, "artifact_type": "skill", "member_key": SKILL_SPEC["key"]}
        )
        assert early["passed"] is False
        failed = next(item for item in early["checks"] if item["name"] == "strict_build")
        assert "build_package" in failed["detail"]
        # 成员文件确实已经写好，只是索引没生成
        assert next(i for i in early["checks"] if i["name"] == "member_present")["ok"]
        await service.write_manifest({"draft_id": draft_id})
        late = await service.validate(
            {"draft_id": draft_id, "artifact_type": "skill", "member_key": SKILL_SPEC["key"]}
        )
        assert late["passed"], late

    asyncio.run(run())


def test_workflow_skill_builds_before_it_validates() -> None:
    """技能文本里的调用顺序必须是构建在 校验前面，和服务层的实际要求一致。

    服务层的校验检查的是包索引，索引由构建生成。端到端测试用的是正确顺序，所以
    技能文本写反时测试照样全绿——这条断言把两者钉在一起。

    2026-12-14 起 SKILL.md 按六节点组织：Skill/Operation 的生成工具链在
    「## 节点 3 生成与校验」的各产物卡里，每卡一张表、build 行先于 validate 行。
    """
    text = PROMPT_SOURCE.read_text(encoding="utf-8")
    for card in ("### Skill 卡", "### Operation 卡"):
        # 节点 3 里的卡；同一标题在节点 2 也出现，取节点 3 那个（最后一个）。
        # 卡的正文边界：卡标题行的行尾之后到下一个标题行（## 或 ###）为止。
        start = text.rindex(card, 0, text.index("## 节点 4"))
        end = text.index("\n##", start)
        steps = text[start:end]
        build_rows = [
            line
            for line in steps.splitlines()
            if line.startswith("|") and "`build_package`" in line
        ]
        validate_rows = [
            line
            for line in steps.splitlines()
            if line.startswith("|") and "`validate_artifact`" in line
        ]
        assert len(build_rows) == 1, card
        assert len(validate_rows) == 1, card
        assert steps.index(build_rows[0]) < steps.index(validate_rows[0]), (
            f"{card}: 技能要求先校验后构建，但校验依赖构建生成的索引"
        )


# ───────────────────────── 端点继承与项目版本号 ─────────────────────────
#
# 背景（2026-12-08 真机）：构造 Agent 让用户报「模型端点名」和「项目版本号」。
# 用户报的 GLM-5.4 大小写不对，建出的 Agent 显示在线却一条消息都收不了；
# 版本号则因为项目活动频繁，用户查到的值转眼就过期。这两样本不该让用户管。


class _AgentConfig:
    def __init__(self, endpoint_name: str) -> None:
        self.model = SimpleNamespace(endpoint_name=endpoint_name)


class _Agents:
    """CoreFacade.agents：只实现 config。刻意不提供别的，实现若调不存在的入口就会像真机一样失败。"""

    def __init__(self, endpoints: dict[str, str]) -> None:
        self._endpoints = endpoints
        self.calls: list[str] = []

    async def config(self, *, agent_id: str) -> _AgentConfig:
        self.calls.append(agent_id)
        name = self._endpoints.get(agent_id)
        if name is None:
            raise KeyError(agent_id)
        return _AgentConfig(name)


class _CoreFacade:
    """按项目取到的 Core 端口就是这个形状：有 agents，没有 dispatch。

    dispatch 属于「工具调宿主」那个方向的端口；把它列进「不存在的属性」是为了
    防止再把两个方向搞混。
    """

    def __init__(self, endpoints: dict[str, str]) -> None:
        self.agents = _Agents(endpoints)


class _CorePorts:
    def __init__(self, endpoints: dict[str, str]) -> None:
        self._facade = _CoreFacade(endpoints)
        self.projects: list[str] = []

    def for_project(self, project_id: str) -> _CoreFacade:
        assert project_id, "project_id required"
        self.projects.append(project_id)
        return self._facade


class _ContextWithCore(_Context):
    def __init__(self, store: TemplateStore, core_ports: Any) -> None:
        super().__init__(store)
        self._core_ports = core_ports

    def get(self, name: str) -> Any:
        if name == "core.port":
            return self._core_ports
        return super().get(name)


def _template_payload(model: dict[str, Any], **extra: Any) -> dict[str, Any]:
    control = [
        {
            "namespace": "ghrah",
            "name": "core",
            "member": "ghrah.core.conversation",
            "type": "operation",
            "version": None,
            "ability_type": "kernel",
        },
        {
            "namespace": "ghrah",
            "name": "core",
            "member": "ghrah.core.end_task",
            "type": "operation",
            "version": None,
            "ability_type": "kernel",
        },
    ]
    template = {
        "metadata": {"namespace": "wylam", "name": "ppt", "title": "PPT"},
        "model": model,
        "prompt": {"system_prompt": "你做 PPT。"},
        "context_policy": {"max_iterations": 30},
        "available_members": control,
    }
    return {"template": template, **extra}


@pytest.fixture
async def unit_with_core(
    tmp_path: Path,
) -> AsyncIterator[tuple[AbilityCreatorUnit, CommandContext, TemplateStore]]:
    """挂了假 Core 端口的单元，端点目录是一个只含 glm-5.4 的临时库。

    端点目录用真实的临时库而不是替换内部函数：这样夹具不依赖任何「新代码才有的
    名字」，同一份测试在修复前后都能初始化，反向验证时看到的才是断言失败。
    """
    agentconf_db = tmp_path / "agentconf.db"
    catalog = AgentsConfig(str(agentconf_db))
    provider = catalog.create_provider(
        "acme", "openai_compatible", "https://example.invalid/v1", api_key=None
    )
    catalog.create_model_endpoint(provider.name, "glm-5.4", "glm-5.4", "openai")
    config = SimpleNamespace(
        ability=SimpleNamespace(install_root=str(tmp_path / "ability")),
        persistence=SimpleNamespace(db_path=str(tmp_path / "data" / "subject.db")),
        agentconf_db_path=str(agentconf_db),
    )
    store = TemplateStore(config.persistence.db_path)
    await store.start()
    try:
        creator = AbilityCreatorUnit(config)
        await creator.init(_ContextWithCore(store, _CorePorts({"builder-1": "glm-5.4"})))
        yield creator, CommandContext(CommandSource.CORE, "req-1", None, None), store
    finally:
        await store.stop()


async def test_template_inherits_the_calling_agents_endpoint_when_none_is_given(
    unit_with_core: tuple[AbilityCreatorUnit, CommandContext, TemplateStore],
) -> None:
    """没给端点名：沿用调用方 Agent 自己在用的，不让用户报。

    修复前：``model`` 里没有 endpoint_name 会直接渲染出一个没有模型的模板，
    保存能过，但建出的 Agent 起不来。
    """
    creator, ctx, _ = unit_with_core
    receipt = await creator.handle_command(
        "ability_creator_template_render",
        _template_payload({}, caller_agent_id="builder-1", caller_project_id="proj-1"),
        ctx,
    )
    assert receipt["success"], receipt
    data = receipt["data"]
    assert data["template"]["model"]["endpoint_name"] == "glm-5.4"
    assert data["endpoint_inherited"] is True


async def test_unknown_endpoint_is_rejected_before_rendering_with_the_available_ones_listed(
    unit_with_core: tuple[AbilityCreatorUnit, CommandContext, TemplateStore],
) -> None:
    """给了端点名但实例里没有（含大小写不对）：渲染前拦住，并列出可用的。

    修复前：不校验，GLM-5.4 能一路保存并建出 Agent，直到给它发消息才报
    「model_endpoints 资源未找到」。
    """
    creator, ctx, _ = unit_with_core
    receipt = await creator.handle_command(
        "ability_creator_template_render",
        _template_payload(
            {"endpoint_name": "GLM-5.4"}, caller_agent_id="builder-1", caller_project_id="proj-1"
        ),
        ctx,
    )
    assert receipt["success"] is False
    assert receipt["code"] == "unknown_endpoint"
    # 错误里要能让用户直接看到能填什么，并且点明区分大小写
    assert "glm-5.4" in receipt["error"]
    assert "GLM-5.4" in receipt["error"]
    assert "大小写" in receipt["error"]


async def test_a_valid_endpoint_name_is_kept_as_given(
    unit_with_core: tuple[AbilityCreatorUnit, CommandContext, TemplateStore],
) -> None:
    """用户明确指定且名字正确：原样采用，不算继承。"""
    creator, ctx, _ = unit_with_core
    receipt = await creator.handle_command(
        "ability_creator_template_render",
        _template_payload(
            {"endpoint_name": "glm-5.4"}, caller_agent_id="builder-1", caller_project_id="proj-1"
        ),
        ctx,
    )
    assert receipt["success"], receipt
    assert receipt["data"]["template"]["model"]["endpoint_name"] == "glm-5.4"
    assert receipt["data"]["endpoint_inherited"] is False


async def test_missing_endpoint_and_unknown_caller_is_reported_not_guessed(
    unit_with_core: tuple[AbilityCreatorUnit, CommandContext, TemplateStore],
) -> None:
    """既没给端点名、也读不到调用方的端点：明确报错并列出可用的，不编一个。"""
    creator, ctx, _ = unit_with_core
    receipt = await creator.handle_command(
        "ability_creator_template_render",
        _template_payload({}, caller_agent_id="nobody", caller_project_id="proj-1"),
        ctx,
    )
    assert receipt["success"] is False
    assert receipt["code"] == "endpoint_unresolved"
    assert "glm-5.4" in receipt["error"]


def test_instantiate_agent_does_not_require_a_project_version() -> None:
    """``expected_revision`` 可省略。

    修复前它是必填，而且不传时代码里填的是 0——0 会被当成「以为是第 0 版」
    去比对，永远冲突，所以只能让用户去查一个随时在变的数字。
    """
    import importlib.util as _ilu

    spec = _ilu.spec_from_file_location(
        "_creator_instantiate", PACKAGE / "operations" / "instantiate_agent.py"
    )
    assert spec is not None and spec.loader is not None
    sys.path.insert(0, str(PACKAGE / "operations"))
    try:
        module = _ilu.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
    finally:
        sys.path.remove(str(PACKAGE / "operations"))
    schema = module.Input.model_json_schema()
    assert "expected_revision" not in schema.get("required", [])


def test_instantiate_agent_omits_the_version_so_the_host_takes_the_current_one() -> None:
    """不传版本号时，发给宿主的载荷里不能有 expected_version，更不能是 0。"""
    import asyncio
    import importlib.util as _ilu

    spec = _ilu.spec_from_file_location(
        "_creator_instantiate2", PACKAGE / "operations" / "instantiate_agent.py"
    )
    assert spec is not None and spec.loader is not None
    sys.path.insert(0, str(PACKAGE / "operations"))
    try:
        module = _ilu.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
    finally:
        sys.path.remove(str(PACKAGE / "operations"))

    sent: list[dict[str, Any]] = []

    class _Port:
        async def dispatch(self, command: str, payload: dict[str, Any]) -> dict[str, Any]:
            sent.append({"command": command, "payload": payload})
            return {
                "success": True,
                "data": {"agent_id": "new-1", "agent_name": payload["agent"]["name"]},
            }

    call = SimpleNamespace(
        identity=SimpleNamespace(project_id="proj-1", agent="builder-1"),
        arguments={
            "name": "PPT 制作助手",
            "template_id": "tpl-1",
            "revision": 1,
            "desired_state": "running",
        },
    )
    result = asyncio.run(module.execute(call, SimpleNamespace(get=lambda _k: _Port())))
    assert result.outcome.value == "success"
    assert sent[0]["command"] == "project_add_agent"
    assert "expected_version" not in sent[0]["payload"]


def test_workflow_skill_no_longer_makes_the_user_supply_endpoint_or_version() -> None:
    """技能文本不能再去要端点名和项目版本号——工具支持了「不填」，文本也得跟上。

    此前两次 bug 都是「代码对了、写给模型看的说明没改」，这条把两者钉在一起。
    """
    text = PROMPT_SOURCE.read_text(encoding="utf-8")
    # 不许再出现「让用户报」的指令
    for banned in (
        "不知道就问用户",
        "不能猜",
        "不要替用户决定模型端点",
        "项目当前的版本号（`expected_revision`）",
    ):
        assert banned not in text, f"提示词文本仍在让用户提供：{banned!r}"
    # 要明确写出新的默认行为
    assert "模型端点不用问" in text
    assert "项目版本号不用问" in text
    assert "model:            {}" in text
    # 参数表里不该再把 expected_revision 列为要填的项
    table_rows = [line for line in text.splitlines() if line.startswith("| `expected_revision`")]
    assert table_rows == [], table_rows


def test_workflow_skill_has_the_builder_draft_the_spec() -> None:
    """Spec 的每一项由构造 Agent 拟好，用户只审阅——不能再把 Spec 拆成问卷。

    背景（2026-12-10 真机）：用户说「我想做一个调研 agent harness 最新论文的 skill」，
    构造 Agent 回了一整页要用户填的表（触发场景、步骤、期望输出、安全边界、
    包名、key）。用户要的是直接看到一版 Spec 再改。
    """
    text = PROMPT_SOURCE.read_text(encoding="utf-8")
    # 不许再出现「让用户填」的指令
    for banned in (
        "请补充上面缺的信息，补齐后我起草 Spec",
        "四项缺任何一项就停下来问",
        "它不是程序，不能执行动作",
        "没选就问一句",
    ):
        assert banned not in text, f"提示词文本仍在让用户逐项提供：{banned!r}"
    # 要明确写出新的默认行为
    assert "你负责起草，用户负责审阅" in text
    assert "Skill 的步骤里可以调用工具" in text
    assert "产物类型由你从需求里判断" in text
    # 停止点 ① 只在需求本身说不通时才停
    stop_one = text.split("| ① 需求不清 |")[1].split("\n", 1)[0]
    assert "说不通" in stop_one, stop_one


def test_workflow_skill_drafts_cases_as_test_case_blocks() -> None:
    """起草用例时每条单独一个 ```test-case 代码块，块里是一段自然语言。

    背景（2026-12-10 真机）：用户让构造 Agent 创建测试用例，它拟了 4 条，但写成了
    一张 Markdown 表格。工坊的「从聊天导入」只认代码块，一条也导不进来。
    根因是工作流只说了「拟一版用例表」，没规定格式；用例本来多为自然语言，
    所以定为每条一个 test-case 代码块，不要求 JSON。

    这里用前端 ``parseTestCaseBlocks`` 的同一段正则去解析 SKILL.md 里的示例，
    保证「工作流教的写法」和「前端能导入的格式」是同一个，而不是各说各的。
    """
    text = PROMPT_SOURCE.read_text(encoding="utf-8")
    # 与前端 workshop-state.ts 的 parseTestCaseBlocks 保持同一写法。
    pattern = re.compile(r"```test-case[^\S\r\n]*\r?\n([\s\S]*?)```")
    blocks = [
        m.group(1).replace("\r\n", "\n").replace("\r", "\n").strip() for m in pattern.finditer(text)
    ]
    # 工作流里要有能照着写的示例，且示例本身能被前端解析成用例。
    assert len(blocks) >= 2, f"SKILL.md 里没有 test-case 示例代码块：{blocks}"
    for block in blocks:
        assert block, "空的 test-case 块"
        # 块里是发给被测对象的原话，不是结构化数据。
        assert not block.startswith(("{", "[")), f"示例用例写成了结构化数据：{block!r}"
        assert "must_call" not in block and "input" not in block

    # 规则要写明。
    drafting = text.split("### 1. 起草用例")[1].split("### 2.")[0]
    assert "一条用例一个代码块" in drafting
    assert "写成一段自然语言" in drafting
    assert "不要写成 JSON" in drafting
    # 旧的四列表格不能再出现。
    for banned in ("`must_call` / `forbid_call`", "`expected_output` |", "每条用例四列"):
        assert banned not in text, f"技能文本仍在要求旧的四列用例表：{banned!r}"

    # 页面不自动判定：工作流不能再让构造 Agent 逐条出通过/失败。
    assert "页面不自动判通过或失败" in text
    assert "通过 / 失败 / 无法判定" not in text
    # 用户让它帮忙分析时仍可用 read_trace 读轨迹（一致性门禁也要求这个小节提到它）。
    assert "read_trace" in text.split("## 节点 5 环境测试")[1].split("## 节点 6 交付")[0]


# ───────────────────────── 渲染与保存认同一套规则 ─────────────────────────
#
# 背景（2026-12-08 真机）：author_template 返回 passed=true，用户确认了，
# save_template 才拒绝——成员引用的 ability_type 填成 skill、member 写成简写。
# 用户确认过的模板按流程要原样保存，所以这类错误必须在渲染这一站拦住。


def _ppt_member(**override: Any) -> dict[str, Any]:
    member: dict[str, Any] = {
        "namespace": "wylam",
        "name": "ppt_studio",
        "member": "wylam.ppt_studio.ppt-design",
        "type": "skill",
        "version": "0.1.0",
        "ability_type": "external",
    }
    member.update(override)
    return member


async def test_render_rejects_a_member_reference_the_store_would_refuse(
    tmp_path: Path,
) -> None:
    """用真机上构造 Agent 实际发出的那条坏成员：渲染必须不通过，并指明是哪个字段。

    修复前：渲染只查控制成员和迭代次数，这一条能一路 passed=true，到保存才失败。
    """
    service = CreatorService(draft_root=tmp_path / "drafts", install_root=None)
    payload = _template_payload({"endpoint_name": "glm-5.4"})
    payload["template"]["available_members"].append(
        _ppt_member(member="ppt-design", ability_type="skill", version=None)
    )
    result = await service.validate_template(payload)
    assert result["passed"] is False
    failed = next(item for item in result["checks"] if item["name"] == "store_accepts")
    assert failed["ok"] is False
    # 错误要能指路：第几个成员、哪个字段
    assert "available_members.2" in failed["detail"]
    assert "ability_type" in failed["detail"]


@pytest.mark.parametrize(
    "override",
    [
        {"member": "ppt-design"},
        {"ability_type": "skill"},
        {"ability_type": "operation"},
        {"version": None},
        {"version": ""},
        {"member": "wylam.other.ppt-design"},
    ],
)
async def test_each_common_member_reference_mistake_is_caught_at_render_time(
    tmp_path: Path, override: dict[str, Any]
) -> None:
    """技能里列的「最常写错的三个地方」逐个都能在渲染时拦住。

    其中 version 为空这一条模板库自己是放行的，是这里额外补的规则：外部成员不带
    版本号，Agent 启动时不知道该用包的哪个版本。
    """
    service = CreatorService(draft_root=tmp_path / "drafts", install_root=None)
    payload = _template_payload({"endpoint_name": "glm-5.4"})
    payload["template"]["available_members"].append(_ppt_member(**override))
    result = await service.validate_template(payload)
    assert result["passed"] is False, override
    assert any(item["name"] == "store_accepts" and not item["ok"] for item in result["checks"])


async def test_a_correctly_written_member_passes_both_render_and_the_store(
    tmp_path: Path,
) -> None:
    """写对了的成员：渲染通过，并且同一个模型也确实收——两边认的是同一套规则。"""
    service = CreatorService(draft_root=tmp_path / "drafts", install_root=None)
    payload = _template_payload({"endpoint_name": "glm-5.4"})
    payload["template"]["available_members"].append(_ppt_member())
    result = await service.validate_template(payload)
    assert result["passed"] is True, result["checks"]
    assert all(item["ok"] for item in result["checks"])
    AgentTemplateCreateRequest.model_validate(result["template"])  # 模板库会收


def test_workflow_skill_explains_how_to_write_a_member_reference() -> None:
    """技能里要写清成员引用的六个字段，以及「store_accepts 不过是自己的写法问题」。

    2026-12-14 起 SKILL.md 按六节点组织：成员引用的字段表移到附录 A，
    起始标记从「成员引用有六个字段」改为「成员引用的六字段」。
    """
    text = PROMPT_SOURCE.read_text(encoding="utf-8")
    for field in ("namespace", "name", "member", "type", "version", "ability_type"):
        assert (
            f"`{field}`"
            in text.split("一个外部 Skill 成员的完整例子")[0].split("成员引用的六字段")[-1]
        )
    assert "不能填 `skill`" in text  # ability_type 的典型错法被点名
    assert "store_accepts" in text
    assert "不是用户的需求问题" in text


# ───────────────────────── 三个新 Operation 的转发（0.2.0 新增）────────────────────────


def _load_operation(tool: str) -> Any:
    """按安装时同一方式加载包内 Operation 模块（operations 目录进 sys.path）。"""
    operations = PACKAGE / "operations"
    sys.path.insert(0, str(operations))
    try:
        spec = importlib.util.spec_from_file_location(f"_op_{tool}", operations / f"{tool}.py")
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        return module
    finally:
        sys.path.remove(str(operations))


class _Port:
    """脚本化宿主命令端口：按命令名回预置回执，并记录全部调用。"""

    def __init__(self, receipts: dict[str, dict[str, Any]]) -> None:
        self._receipts = receipts
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def dispatch(self, command: str, payload: dict[str, Any]) -> dict[str, Any]:
        self.calls.append((command, dict(payload)))
        return self._receipts.get(command, {"success": False, "error": "unwired", "data": None})


def _op_call(
    arguments: dict[str, Any], project_id: str = "proj-1", agent: str = "builder-1"
) -> Any:
    return SimpleNamespace(
        arguments=arguments,
        identity=SimpleNamespace(project_id=project_id, agent=agent),
    )


def _op_services(port: _Port) -> dict[Any, Any]:
    from ghrah.ability.execution.execution_services import HOST_COMMAND_PORT

    return {HOST_COMMAND_PORT: port}


async def test_read_trace_list_mode_forwards_caller_identity_and_limit() -> None:
    module = _load_operation("read_trace")
    port = _Port(
        {"ability_creator_trace_read": {"success": True, "data": {"turns": [{"turn_id": "t1"}]}}}
    )
    result = await module.execute(_op_call({"agent_id": "agent-x", "limit": 3}), _op_services(port))
    assert result.outcome.value == "success"
    command, payload = port.calls[0]
    assert command == "ability_creator_trace_read"
    assert payload["agent_id"] == "agent-x"
    assert payload["limit"] == 3
    # 受信身份进 payload，不接受工具参数里的项目 id
    assert payload["caller_project_id"] == "proj-1"
    assert payload["caller_agent_id"] == "builder-1"
    assert "turn_id" not in payload  # list 模式不带 turn_id
    assert result.data["turns"] == [{"turn_id": "t1"}]


async def test_read_trace_detail_mode_passes_turn_id_and_shapes_nodes() -> None:
    module = _load_operation("read_trace")
    port = _Port(
        {
            "ability_creator_trace_read": {
                "success": True,
                "data": {"turn": {"turn_id": "t9"}, "nodes": [{"id": "n1"}]},
            }
        }
    )
    result = await module.execute(
        _op_call({"agent_id": "agent-x", "turn_id": "t9"}), _op_services(port)
    )
    assert result.outcome.value == "success"
    assert port.calls[0][1]["turn_id"] == "t9"
    assert result.data["turn"] == {"turn_id": "t9"}
    assert result.data["nodes"] == [{"id": "n1"}]


@pytest.mark.parametrize(
    ("arguments", "path"),
    [
        ({"limit": 0}, "limit"),
        ({"limit": 21}, "limit"),
        ({"bogus": 1}, None),
    ],
)
def test_read_trace_input_validation(arguments: dict[str, Any], path: str | None) -> None:
    module = _load_operation("read_trace")
    with pytest.raises(ValidationError):
        module.Input.model_validate(arguments)


async def test_read_trace_failure_is_passed_back() -> None:
    module = _load_operation("read_trace")
    port = _Port({"ability_creator_trace_read": {"success": False, "error": "Turn not found"}})
    result = await module.execute(_op_call({"agent_id": "a"}), _op_services(port))
    assert result.outcome.value == "failure"
    assert "Turn not found" in str(result.data.get("error"))


async def test_update_template_forwards_only_the_groups_that_were_given() -> None:
    """省略≠null：没给的可选组不能进 payload，否则模板服务会把原组清掉。"""
    module = _load_operation("update_template")
    port = _Port(
        {
            "agent_template_update": {
                "success": True,
                "data": {"template_id": "tpl-1", "revision": 3, "is_latest": True},
            }
        }
    )
    result = await module.execute(
        _op_call(
            {
                "template_id": "tpl-1",
                "expected_revision": 2,
                "prompt": {"system_prompt": "新提示词"},
            }
        ),
        _op_services(port),
    )
    assert result.outcome.value == "success"
    command, payload = port.calls[0]
    assert command == "agent_template_update"
    assert payload["template_id"] == "tpl-1"
    assert payload["expected_revision"] == 2
    assert payload["prompt"] == {"system_prompt": "新提示词"}
    for absent in ("title", "description", "model", "context_policy", "available_members"):
        assert absent not in payload, absent
    assert result.data == {"template_id": "tpl-1", "revision": 3, "is_latest": True}


async def test_update_template_revision_conflict_is_passed_back() -> None:
    module = _load_operation("update_template")
    port = _Port({"agent_template_update": {"success": False, "error": "revision 不一致"}})
    result = await module.execute(
        _op_call({"template_id": "tpl-1", "expected_revision": 1, "title": "x"}),
        _op_services(port),
    )
    assert result.outcome.value == "failure"
    assert "revision" in str(result.data.get("error"))


async def test_recreate_agent_dispatches_in_place_rebuild() -> None:
    """recreate_agent 走原位重建：保 agent_id，不再先删后建。"""
    module = _load_operation("recreate_agent")
    port = _Port(
        {
            "project_rebuild_agent": {
                "success": True,
                "data": {"agent_id": "agent-old", "agent_name": "ppt"},
            },
        }
    )
    result = await module.execute(
        _op_call({"agent_id": "agent-old", "name": "ppt", "template_id": "tpl-1", "revision": 2}),
        _op_services(port),
    )
    assert result.outcome.value == "success"
    assert [command for command, _ in port.calls] == ["project_rebuild_agent"]
    payload = port.calls[0][1]
    assert payload["project_id"] == "proj-1"  # 受信身份
    assert payload["agent_id"] == "agent-old"
    agent = payload["agent"]
    assert agent["name"] == "ppt"
    assert agent["template_id"] == "tpl-1"
    assert agent["revision"] == 2
    assert agent["desired_state"] == "running"
    assert result.data["agent_id"] == "agent-old"  # 不换号
    assert result.data["rebuilt"] is True


async def test_recreate_agent_reports_rebuild_failure() -> None:
    """重建失败如实回报：不会出现「旧的没了、新的没来」的中间态。"""
    module = _load_operation("recreate_agent")
    port = _Port({"project_rebuild_agent": {"success": False, "error": "agent_busy"}})
    result = await module.execute(
        _op_call({"agent_id": "a", "name": "n", "template_id": "t", "revision": 1}),
        _op_services(port),
    )
    assert result.outcome.value == "failure"
    assert "agent_busy" in str(result.data.get("error"))
    assert len(port.calls) == 1


# ───────────────────────── agent_template_update 宿主命令 ─────────────────────────


async def test_update_template_host_command_stores_a_new_revision(
    unit: tuple[AbilityCreatorUnit, CommandContext, TemplateStore],
) -> None:
    creator, ctx, _store = unit
    created = await _call(
        creator, ctx, "agent_template_create", _template_payload({"endpoint_name": "glm-5.4"})
    )
    assert created["success"], created
    template_id = created["data"]["template_id"]
    receipt = await _call(
        creator,
        ctx,
        "agent_template_update",
        {
            "template_id": template_id,
            "expected_revision": 1,
            "prompt": {"system_prompt": "改成做表格。"},
        },
    )
    assert receipt["success"], receipt
    assert receipt["data"]["revision"] == 2
    assert receipt["data"]["is_latest"] is True


async def test_update_template_host_command_reports_not_found(
    unit: tuple[AbilityCreatorUnit, CommandContext, TemplateStore],
) -> None:
    creator, ctx, _store = unit
    receipt = await _call(
        creator,
        ctx,
        "agent_template_update",
        {"template_id": "tpl-missing", "expected_revision": 1, "title": "x"},
    )
    assert receipt["success"] is False
    assert receipt["code"] == "not_found"


async def test_update_template_host_command_reports_revision_conflict(
    unit: tuple[AbilityCreatorUnit, CommandContext, TemplateStore],
) -> None:
    creator, ctx, _store = unit
    created = await _call(
        creator, ctx, "agent_template_create", _template_payload({"endpoint_name": "glm-5.4"})
    )
    template_id = created["data"]["template_id"]
    receipt = await _call(
        creator,
        ctx,
        "agent_template_update",
        {"template_id": template_id, "expected_revision": 99, "title": "x"},
    )
    assert receipt["success"] is False
    assert receipt["code"] == "revision_conflict"


async def test_update_template_host_command_rejects_empty_change(
    unit: tuple[AbilityCreatorUnit, CommandContext, TemplateStore],
) -> None:
    creator, ctx, _store = unit
    receipt = await _call(
        creator, ctx, "agent_template_update", {"template_id": "t", "expected_revision": 1}
    )
    assert receipt["success"] is False
    assert receipt["code"] == "invalid_request"


# ───────────────────────── ability_creator_trace_read 宿主命令 ─────────────────────────


class _Turns:
    """CorePort.turns 的测试替身：list/detail/nodes_page 三个入口。"""

    def __init__(self) -> None:
        self.list_calls: list[dict[str, Any]] = []

    async def list(self, *, agent_id: str, limit: int = 50, **kw: Any) -> Any:
        self.list_calls.append({"agent_id": agent_id, "limit": limit})
        if agent_id == "missing":
            from ghrah.protocol.errors import ApiError
            from ghrah.protocol.problem import ProblemCode

            raise ApiError(ProblemCode.NOT_FOUND, "Turn not found")
        turn = SimpleNamespace(model_dump=lambda mode="json": {"turn_id": "t1"})
        return SimpleNamespace(items=[turn])

    async def detail(self, *, agent_id: str, turn_id: str) -> Any:
        card = SimpleNamespace(model_dump=lambda mode="json": {"turn_id": turn_id, "stats": {}})
        return SimpleNamespace(turn=card, nodes=[])

    async def nodes_page(self, *, agent_id: str, turn_id: str, limit: int = 50, **kw: Any) -> Any:
        long_text = "x" * 5000
        node = SimpleNamespace(
            model_dump=lambda mode="json": {
                "id": "n1",
                "messages_delta": [{"role": "user", "content": long_text}],
            }
        )
        return SimpleNamespace(nodes=[node])


class _TraceFacade:
    def __init__(self) -> None:
        self.turns = _Turns()
        # _resolve_agent_id 会先按名字换 id（agent-x 不是 32 位），给 agents 面。
        self.agents = _AgentsListing([("agent-x", "0123456789abcdef0123456789abcdef")])


class _TracePorts:
    def __init__(self) -> None:
        self.facade = _TraceFacade()
        self.locators: dict[str, str] = {}

    def remember_locator(self, project_id: str, locator: str) -> None:
        self.locators[project_id] = locator

    def for_project(self, project_id: str) -> _TraceFacade:
        if project_id not in self.locators:
            raise ValueError(f"project locator unavailable: {project_id}")
        return self.facade


class _Projects:
    """项目管理器替身：只接 project_get。"""

    def __init__(self, locator: str = "file:///tmp/proj") -> None:
        self._locator = locator

    async def handle_command(self, command: str, payload: dict[str, Any]) -> dict[str, Any]:
        assert command == "project_get"
        if payload.get("project_id") == "proj-gone":
            return {"success": False, "error": "not found"}
        return {
            "success": True,
            "data": {
                "project": {
                    "project_id": payload["project_id"],
                    "project_root_locator": self._locator,
                }
            },
        }


class _ContextFull(_Context):
    def __init__(self, store: TemplateStore, core_ports: Any, projects: Any) -> None:
        super().__init__(store)
        self._core_ports = core_ports
        self._projects = projects

    def get(self, name: str) -> Any:
        if name == "core.port":
            return self._core_ports
        if name == "project_manager":
            return self._projects
        return super().get(name)


@pytest.fixture
async def unit_with_trace(
    tmp_path: Path,
) -> AsyncIterator[tuple[AbilityCreatorUnit, CommandContext, _TracePorts]]:
    config = SimpleNamespace(
        ability=SimpleNamespace(install_root=str(tmp_path / "ability")),
        persistence=SimpleNamespace(db_path=str(tmp_path / "data" / "subject.db")),
    )
    store = TemplateStore(config.persistence.db_path)
    await store.start()
    ports = _TracePorts()
    try:
        creator = AbilityCreatorUnit(config)
        await creator.init(_ContextFull(store, ports, _Projects()))
        yield creator, CommandContext(CommandSource.CORE, "req-1", None, None), ports
    finally:
        await store.stop()


async def test_trace_read_list_mode_returns_turns(
    unit_with_trace: tuple[AbilityCreatorUnit, CommandContext, _TracePorts],
) -> None:
    creator, ctx, ports = unit_with_trace
    receipt = await _call(
        creator,
        ctx,
        "ability_creator_trace_read",
        {"agent_id": "agent-x", "limit": 4, "caller_project_id": "proj-1"},
    )
    assert receipt["success"], receipt
    assert receipt["data"]["turns"] == [{"turn_id": "t1"}]
    # 项目根定位符必须先登记，端口才造得出来（与 turn_control 同一模式）
    assert ports.locators.get("proj-1")
    assert ports.facade.turns.list_calls[0]["limit"] == 4


async def test_trace_read_detail_mode_truncates_long_node_text(
    unit_with_trace: tuple[AbilityCreatorUnit, CommandContext, _TracePorts],
) -> None:
    creator, ctx, _ports = unit_with_trace
    receipt = await _call(
        creator,
        ctx,
        "ability_creator_trace_read",
        {"agent_id": "agent-x", "turn_id": "t9", "caller_project_id": "proj-1"},
    )
    assert receipt["success"], receipt
    assert receipt["data"]["turn"]["turn_id"] == "t9"
    node = receipt["data"]["nodes"][0]
    content = node["messages_delta"][0]["content"]
    assert len(content) < 5000
    assert content.endswith("…[truncated]")
    assert node["truncated"] is True


async def test_trace_read_unknown_project_is_a_clean_failure(
    unit_with_trace: tuple[AbilityCreatorUnit, CommandContext, _TracePorts],
) -> None:
    creator, ctx, _ports = unit_with_trace
    receipt = await _call(
        creator,
        ctx,
        "ability_creator_trace_read",
        {"agent_id": "agent-x", "caller_project_id": "proj-gone"},
    )
    assert receipt["success"] is False
    assert receipt["code"] == "trace_read_failed"


async def test_trace_read_core_error_is_a_clean_failure(
    unit_with_trace: tuple[AbilityCreatorUnit, CommandContext, _TracePorts],
) -> None:
    creator, ctx, _ports = unit_with_trace
    receipt = await _call(
        creator,
        ctx,
        "ability_creator_trace_read",
        {"agent_id": "missing", "caller_project_id": "proj-1"},
    )
    assert receipt["success"] is False
    assert receipt["code"] == "trace_read_failed"


# ───────────────────────── 草稿文件读写（服务层 + HTTP）────────────────────────


async def test_write_then_read_roundtrip_and_history_backup(tmp_path: Path) -> None:
    service = CreatorService(draft_root=tmp_path / "drafts", install_root=None)
    draft = await service.create_draft({"package": PACKAGE_SPEC})
    draft_id = draft["draft_id"]
    backed = await service.write_draft_file(draft_id, "notes.md", "第一版")
    assert backed is False  # 新文件没有可备份的旧内容
    assert await service.read_draft_file(draft_id, "notes.md") == "第一版"
    backed = await service.write_draft_file(draft_id, "notes.md", "第二版")
    assert backed is True
    assert await service.read_draft_file(draft_id, "notes.md") == "第二版"
    history = list((tmp_path / "drafts" / f"draft-{draft_id}" / ".history").glob("notes.md.*"))
    assert len(history) == 1
    assert history[0].read_text(encoding="utf-8") == "第一版"


@pytest.mark.parametrize(
    "path",
    ["../escape", "operations/../../escape", "/abs/path", "", "  ", "..", "a/../../b"],
)
async def test_draft_file_paths_cannot_escape_the_draft(tmp_path: Path, path: str) -> None:
    service = CreatorService(draft_root=tmp_path / "drafts", install_root=None)
    draft = await service.create_draft({"package": PACKAGE_SPEC})
    draft_id = draft["draft_id"]
    with pytest.raises(CreatorError) as caught:
        await service.read_draft_file(draft_id, path)
    assert caught.value.code == "invalid_path"
    with pytest.raises(CreatorError):
        await service.write_draft_file(draft_id, path, "x")


async def test_history_directory_is_not_writable(tmp_path: Path) -> None:
    service = CreatorService(draft_root=tmp_path / "drafts", install_root=None)
    draft = await service.create_draft({"package": PACKAGE_SPEC})
    with pytest.raises(CreatorError) as caught:
        await service.write_draft_file(draft["draft_id"], ".history/evil.md", "x")
    assert caught.value.code == "invalid_path"


async def test_reading_a_missing_file_reports_file_not_found(tmp_path: Path) -> None:
    service = CreatorService(draft_root=tmp_path / "drafts", install_root=None)
    draft = await service.create_draft({"package": PACKAGE_SPEC})
    with pytest.raises(CreatorError) as caught:
        await service.read_draft_file(draft["draft_id"], "missing.md")
    assert caught.value.code == "file_not_found"


async def test_reading_a_binary_file_is_rejected(tmp_path: Path) -> None:
    service = CreatorService(draft_root=tmp_path / "drafts", install_root=None)
    draft = await service.create_draft({"package": PACKAGE_SPEC})
    draft_id = draft["draft_id"]
    (tmp_path / "drafts" / f"draft-{draft_id}" / "blob.bin").write_bytes(b"\x00\x01\x02")
    with pytest.raises(CreatorError) as caught:
        await service.read_draft_file(draft_id, "blob.bin")
    assert caught.value.code == "binary_file"


async def test_unknown_draft_id_reports_draft_not_found(tmp_path: Path) -> None:
    service = CreatorService(draft_root=tmp_path / "drafts", install_root=None)
    with pytest.raises(CreatorError) as caught:
        await service.read_draft_file("nope", "x.md")
    assert caught.value.code == "draft_not_found"


# ───────────────────────── 交付物导出 ─────────────────────────


async def _installed_package(service: CreatorService, tmp_path: Path) -> str:
    """走真实链路装一个包，返回草稿 id。"""
    draft = await service.create_draft({"package": PACKAGE_SPEC})
    draft_id = draft["draft_id"]
    await service.write_skill({"draft_id": draft_id, "skill": SKILL_SPEC})
    await service.write_manifest({"draft_id": draft_id})
    await service.install({"draft_id": draft_id})
    return draft_id


async def test_package_archive_uses_the_consumable_layout(tmp_path: Path) -> None:
    """导出 zip 的条目必须在根目录：ability.yaml 在 zip 根，与上传导入的消费格式一致。"""
    import io as _io
    import zipfile as _zipfile

    install_root = tmp_path / "ability"
    service = CreatorService(draft_root=tmp_path / "drafts", install_root=install_root)
    await _installed_package(service, tmp_path)
    blob = service.build_package_archive(
        PACKAGE_SPEC["namespace"], PACKAGE_SPEC["name"], PACKAGE_SPEC["version"]
    )
    with _zipfile.ZipFile(_io.BytesIO(blob)) as archive:
        names = archive.namelist()
        assert "ability.yaml" in names
        assert any(name.startswith("skills/") for name in names)
        assert not any("__pycache__" in name for name in names)
        assert not any(name.startswith("/") or ".." in name.split("/") for name in names)
        manifest = yaml.safe_load(archive.read("ability.yaml").decode("utf-8"))
        assert manifest["identity"]["namespace"] == PACKAGE_SPEC["namespace"]
        assert manifest["identity"]["version"] == PACKAGE_SPEC["version"]


async def test_package_archive_missing_package_is_404ish(tmp_path: Path) -> None:
    service = CreatorService(draft_root=tmp_path / "drafts", install_root=tmp_path / "ability")
    with pytest.raises(CreatorError) as caught:
        service.build_package_archive("demo", "ghost", "0.1.0")
    assert caught.value.code == "package_not_found"


async def test_package_archive_rejects_path_shaped_inputs(tmp_path: Path) -> None:
    service = CreatorService(draft_root=tmp_path / "drafts", install_root=tmp_path / "ability")
    with pytest.raises(CreatorError):
        service.build_package_archive("..", "x", "0.1.0")
    with pytest.raises(CreatorError):
        service.build_package_archive("demo", "x", "not-semver")


async def test_app_export_resolves_default_workspace_mount(unit, tmp_path: Path) -> None:
    """项目只携带挂载 ID，导出应从登记表解析默认工作区。"""
    from unittest.mock import AsyncMock, Mock

    creator, _, _ = unit
    mounts = [{"workspace_id": "other"}, {"workspace_id": "main", "default_for_agents": True}]
    creator._projects = SimpleNamespace(
        handle_command=AsyncMock(return_value={"data": {"project": {"workspaces": mounts}}})
    )
    record = SimpleNamespace(locator=tmp_path.as_uri(), deleted_at=None)
    creator._workspaces = SimpleNamespace(get_record=Mock(return_value=record))
    assert await creator._project_workspace_root("project") == tmp_path.resolve()
    creator._workspaces.get_record.assert_called_once_with("main")


def test_agent_app_bundle_includes_real_build_files(tmp_path: Path) -> None:
    """应用导出必须携带真实入口资源，并保持 Workbench ``kind: app`` 契约。"""
    import io as _io
    import zipfile as _zipfile

    package_root = tmp_path / "coffee-coach-app"
    (package_root / "app" / "assets").mkdir(parents=True)
    manifest = {
        "format": "ghrah.agent-package",
        "schema_version": "1",
        "kind": "app",
        "identity": {"namespace": "old", "name": "old_name", "version": "0.0.1"},
        "title": "Coffee Coach",
        "description": "咖啡记录应用",
        "app": {"root": "app", "entry": "index.html"},
        "members": [
            {
                "type": "agent-template",
                "member": "old.old_name",
                "data": {"path": "AGENT_TEMPLATE.json"},
            }
        ],
        "dependencies": [],
    }
    (package_root / "agent.yaml").write_text(
        yaml.safe_dump(manifest, sort_keys=False, allow_unicode=True), encoding="utf-8"
    )
    (package_root / "AGENT_TEMPLATE.json").write_text("{}", encoding="utf-8")
    (package_root / "app" / "index.html").write_text(
        '<!doctype html><script type="module" src="assets/app.js"></script>',
        encoding="utf-8",
    )
    (package_root / "app" / "assets" / "app.js").write_text(
        'console.log("coffee")', encoding="utf-8"
    )
    (package_root / "app-src").mkdir()
    (package_root / "app-src" / "App.vue").write_text("<template />", encoding="utf-8")
    document = {
        "metadata": {
            "namespace": "demo",
            "name": "coffee_coach",
            "title": "Coffee Coach",
            "description": "咖啡记录应用",
        },
        "model": {"endpoint_name": "glm-5.4", "model_overrides": None},
        "prompt": {"system_prompt": "你管理咖啡记录。"},
        "context_policy": {"max_iterations": 30},
        "available_members": CONTROL_MEMBERS,
        "permission_request": {},
        "path_request": [],
    }
    blob = build_agent_app_bundle(document, 2, package_root)
    with _zipfile.ZipFile(_io.BytesIO(blob)) as archive:
        names = sorted(archive.namelist())
        assert names == [
            "AGENT_TEMPLATE.json",
            "agent.yaml",
            "app/assets/app.js",
            "app/index.html",
        ]
        exported_manifest = yaml.safe_load(archive.read("agent.yaml").decode("utf-8"))
        assert exported_manifest["kind"] == "app"
        assert exported_manifest["identity"] == {
            "namespace": "demo",
            "name": "coffee_coach",
            "version": "0.1.1",
        }
        assert exported_manifest["app"] == {"root": "app", "entry": "index.html"}
        assert exported_manifest["members"][0]["member"] == "demo.coffee_coach"
        body = yaml.safe_load(archive.read("AGENT_TEMPLATE.json").decode("utf-8"))
        assert body["prompt"]["system_prompt"] == "你管理咖啡记录。"


def test_agent_app_bundle_rejects_missing_entry(tmp_path: Path) -> None:
    package_root = tmp_path / "app-agent"
    (package_root / "app").mkdir(parents=True)
    manifest = {
        "format": "ghrah.agent-package",
        "schema_version": "1",
        "kind": "app",
        "identity": {"namespace": "demo", "name": "coffee_coach", "version": "0.1.0"},
        "app": {"root": "app", "entry": "index.html"},
        "members": [
            {
                "type": "agent-template",
                "member": "demo.coffee_coach",
                "data": {"path": "missing.json"},
            }
        ],
        "dependencies": [],
    }
    (package_root / "agent.yaml").write_text(
        yaml.safe_dump(manifest, sort_keys=False), encoding="utf-8"
    )
    with pytest.raises(CreatorError) as caught:
        build_agent_app_bundle(
            {"metadata": {"namespace": "demo", "name": "coffee_coach"}}, 1, package_root
        )
    assert caught.value.code == "app_entry_missing"


def test_agent_bundle_matches_the_workbench_format() -> None:
    """agent.yaml 的字段必须能被 workbench 的 agent-package 解析器读通。

    逐字段对照 ``ghrah-workbench-desktop/electron/agent-package.mjs`` 的
    ``readAgentPackage`` 与 ``examples/app-agent-verify/agent.yaml`` 样例：
    format/schema_version/identity/members/dependencies 全部按既有形状。
    """
    import io as _io
    import zipfile as _zipfile

    document = {
        "metadata": {
            "namespace": "demo",
            "name": "ppt_maker",
            "title": "PPT 助手",
            "description": "做 PPT",
            "tags": [],
            "icon": "",
            "deprecated": False,
        },
        "model": {"endpoint_name": "glm-5.4", "model_overrides": None},
        "prompt": {"system_prompt": "你做 PPT。"},
        "context_policy": {"max_iterations": 30},
        "available_members": [
            {
                "namespace": "ghrah",
                "name": "core",
                "member": "ghrah.core.conversation",
                "type": "operation",
                "version": None,
                "ability_type": "kernel",
            },
            {
                "namespace": "demo",
                "name": "triage",
                "member": "demo.triage.login-triage",
                "type": "skill",
                "version": "0.1.0",
                "ability_type": "external",
            },
        ],
        "permission_request": {},
        "path_request": [],
    }
    blob = build_agent_bundle(document, 1)
    with _zipfile.ZipFile(_io.BytesIO(blob)) as archive:
        names = sorted(archive.namelist())
        assert names == ["AGENT_TEMPLATE.json", "agent.yaml"]
        manifest = yaml.safe_load(archive.read("agent.yaml").decode("utf-8"))
        # workbench 解析器的硬性字段（readAgentPackage 逐项校验这些）
        assert manifest["format"] == "ghrah.agent-package"
        assert manifest["schema_version"] == "1"
        identity = manifest["identity"]
        assert identity["namespace"] == "demo"
        assert identity["name"] == "ppt_maker"
        assert (
            yaml.safe_load(archive.read("agent.yaml").decode("utf-8"))["identity"]["version"].count(
                "."
            )
            == 2
        )  # semver 三段
        member = manifest["members"][0]
        assert member["type"] == "agent-template"
        assert member["data"]["path"] == "AGENT_TEMPLATE.json"
        # dependencies：只有带版本的外部成员进依赖；kernel 成员不列
        assert manifest["dependencies"] == ["demo.triage@0.1.0"]
        # 模板文档原样进 AGENT_TEMPLATE.json
        body = yaml.safe_load(archive.read("AGENT_TEMPLATE.json").decode("utf-8"))
        assert body["metadata"]["name"] == "ppt_maker"
        assert body["prompt"]["system_prompt"] == "你做 PPT。"


def test_agent_bundle_version_tracks_template_revision() -> None:
    document = {
        "metadata": {"namespace": "demo", "name": "x", "title": "", "description": ""},
        "available_members": [],
    }
    import io as _io
    import zipfile as _zipfile

    for revision, expected in ((1, "0.1.0"), (4, "0.1.3")):
        blob = build_agent_bundle(document, revision)
        with _zipfile.ZipFile(_io.BytesIO(blob)) as archive:
            manifest = yaml.safe_load(archive.read("agent.yaml").decode("utf-8"))
            assert manifest["identity"]["version"] == expected


# ───────────────────────── HTTP 薄路由 ─────────────────────────


def _http_client(
    unit: AbilityCreatorUnit, *, token: str = "", enabled: bool = True, client: Any = None
) -> Any:
    """把能力工坊路由挂到最小 FastAPI 应用上（鉴权矩阵照 ability_control 的模式）。"""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from ghrah.subject.units.ability_control import register_ability_control_error_handlers

    config = SimpleNamespace(
        observer_http_api_enabled=enabled,
        observer_http_api_token=token,
    )
    app = FastAPI()
    app.include_router(build_ability_creator_router(config=config, unit=unit))
    register_ability_control_error_handlers(app)
    kwargs: dict[str, Any] = {} if client is None else {"client": client}
    return TestClient(app, **kwargs)


@pytest.fixture
async def served_unit(
    tmp_path: Path,
) -> AsyncIterator[tuple[AbilityCreatorUnit, CreatorService, str]]:
    config = SimpleNamespace(
        ability=SimpleNamespace(install_root=str(tmp_path / "ability")),
        persistence=SimpleNamespace(db_path=str(tmp_path / "data" / "subject.db")),
    )
    store = TemplateStore(config.persistence.db_path)
    await store.start()
    try:
        creator = AbilityCreatorUnit(config)
        await creator.init(_Context(store))
        service = CreatorService(
            draft_root=creator.service.draft_root, install_root=tmp_path / "ability"
        )
        creator._service = service  # 让 install_root 指到临时目录（单元默认不开安装根）
        draft = await service.create_draft({"package": PACKAGE_SPEC})
        yield creator, service, draft["draft_id"]
    finally:
        await store.stop()


async def test_http_read_write_roundtrip(
    served_unit: tuple[AbilityCreatorUnit, CreatorService, str],
) -> None:
    creator, _service, draft_id = served_unit
    client = _http_client(creator)
    put = client.put(
        f"/api/v1/ability-creator/drafts/{draft_id}/files",
        json={"path": "notes.md", "content": "内容"},
    )
    assert put.status_code == 200, put.text
    assert put.json()["backed_up"] is False
    got = client.get(
        f"/api/v1/ability-creator/drafts/{draft_id}/files", params={"path": "notes.md"}
    )
    assert got.status_code == 200
    assert got.json()["content"] == "内容"
    put2 = client.put(
        f"/api/v1/ability-creator/drafts/{draft_id}/files",
        json={"path": "notes.md", "content": "改后"},
    )
    assert put2.json()["backed_up"] is True


async def test_http_path_escape_is_400(
    served_unit: tuple[AbilityCreatorUnit, CreatorService, str],
) -> None:
    creator, _service, draft_id = served_unit
    client = _http_client(creator)
    response = client.get(
        f"/api/v1/ability-creator/drafts/{draft_id}/files", params={"path": "../x"}
    )
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "invalid_path"


async def test_http_missing_file_is_404(
    served_unit: tuple[AbilityCreatorUnit, CreatorService, str],
) -> None:
    creator, _service, draft_id = served_unit
    client = _http_client(creator)
    response = client.get(
        f"/api/v1/ability-creator/drafts/{draft_id}/files", params={"path": "missing.md"}
    )
    assert response.status_code == 404


async def test_http_binary_file_is_415(
    served_unit: tuple[AbilityCreatorUnit, CreatorService, str],
) -> None:
    creator, service, draft_id = served_unit
    (service.draft_root / f"draft-{draft_id}" / "blob.bin").write_bytes(b"\x00\x01")
    client = _http_client(creator)
    response = client.get(
        f"/api/v1/ability-creator/drafts/{draft_id}/files", params={"path": "blob.bin"}
    )
    assert response.status_code == 415


async def test_http_export_package_zip(
    served_unit: tuple[AbilityCreatorUnit, CreatorService, str],
) -> None:
    creator, service, draft_id = served_unit
    await service.write_skill({"draft_id": draft_id, "skill": SKILL_SPEC})
    await service.write_manifest({"draft_id": draft_id})
    await service.install({"draft_id": draft_id})
    client = _http_client(creator)
    spec = PACKAGE_SPEC
    response = client.get(
        f"/api/v1/ability-creator/export/package/{spec['namespace']}/{spec['name']}/{spec['version']}"
    )
    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "application/zip"
    import io as _io
    import zipfile as _zipfile

    with _zipfile.ZipFile(_io.BytesIO(response.content)) as archive:
        assert "ability.yaml" in archive.namelist()
    missing = client.get("/api/v1/ability-creator/export/package/demo/ghost/0.1.0")
    assert missing.status_code == 404


async def test_http_export_agent_bundle(
    served_unit: tuple[AbilityCreatorUnit, CreatorService, str],
) -> None:
    creator, service, draft_id = served_unit
    ctx = CommandContext(CommandSource.CORE, "req-1", None, None)
    created = await _call(
        creator, ctx, "agent_template_create", _template_payload({"endpoint_name": "glm-5.4"})
    )
    assert created["success"], created
    template_id = created["data"]["template_id"]
    client = _http_client(creator)
    response = client.get(f"/api/v1/ability-creator/export/agent-bundle/{template_id}")
    assert response.status_code == 200, response.text
    import io as _io
    import zipfile as _zipfile

    with _zipfile.ZipFile(_io.BytesIO(response.content)) as archive:
        assert sorted(archive.namelist()) == ["AGENT_TEMPLATE.json", "agent.yaml"]
        manifest = yaml.safe_load(archive.read("agent.yaml").decode("utf-8"))
        assert manifest["format"] == "ghrah.agent-package"
        assert manifest["identity"]["namespace"] == "wylam"
        assert manifest["identity"]["name"] == "ppt"
    missing = client.get("/api/v1/ability-creator/export/agent-bundle/tpl-missing")
    assert missing.status_code == 404


async def test_http_requires_auth_when_token_is_set(
    served_unit: tuple[AbilityCreatorUnit, CreatorService, str],
) -> None:
    creator, _service, draft_id = served_unit
    client = _http_client(creator, token="secret", client=("10.0.0.8", 5000))
    denied = client.get(f"/api/v1/ability-creator/drafts/{draft_id}/files", params={"path": "x.md"})
    assert denied.status_code == 403
    allowed = client.get(
        f"/api/v1/ability-creator/drafts/{draft_id}/files",
        params={"path": "x.md"},
        headers={"Authorization": "Bearer secret"},
    )
    assert allowed.status_code == 404  # 鉴权过了，文件不存在是另一回事


async def test_http_closed_when_api_disabled(
    served_unit: tuple[AbilityCreatorUnit, CreatorService, str],
) -> None:
    creator, _service, draft_id = served_unit
    client = _http_client(creator, enabled=False)
    response = client.get(
        f"/api/v1/ability-creator/drafts/{draft_id}/files", params={"path": "x.md"}
    )
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "capability_unavailable"


# ───────────────────────── mount_member / unmount_member ─────────────────────────


async def test_mount_member_dispatches_the_host_command_with_bound_by_default() -> None:
    module = _load_operation("mount_member")
    port = _Port({"agent_mount_member": {"success": True, "data": {"status": "mounted"}}})

    result = await module.execute(
        _op_call({"agent_id": "agent-x", "member": "ns.kit.op", "version": "0.1.0"}),
        _op_services(port),
    )

    assert result.outcome.value == "success"
    assert result.data == {"status": "mounted", "member": "ns.kit.op"}
    assert port.calls == [
        (
            "agent_mount_member",
            {
                "project_id": "proj-1",
                "agent_id": "agent-x",
                "member": "ns.kit.op",
                "version": "0.1.0",
                "bind": True,
            },
        )
    ]


async def test_mount_member_forwards_bind_false() -> None:
    module = _load_operation("mount_member")
    port = _Port({"agent_mount_member": {"success": True, "data": {"status": "mounted_unbound"}}})

    result = await module.execute(
        _op_call(
            {"agent_id": "agent-x", "member": "ns.kit.guide", "version": "0.1.0", "bind": False}
        ),
        _op_services(port),
    )

    assert result.outcome.value == "success"
    assert port.calls[0][1]["bind"] is False
    assert result.data["status"] == "mounted_unbound"


@pytest.mark.parametrize(
    ("status", "expected"),
    [("mounted", "mounted"), ("mounted_unbound", "mounted_unbound"), ("offline", "offline")],
)
async def test_mount_member_reports_the_status_the_host_returned(
    status: str, expected: str
) -> None:
    module = _load_operation("mount_member")
    port = _Port({"agent_mount_member": {"success": True, "data": {"status": status}}})

    result = await module.execute(
        _op_call({"agent_id": "agent-x", "member": "ns.kit.op", "version": "0.1.0"}),
        _op_services(port),
    )

    assert result.data["status"] == expected


async def test_mount_member_busy_is_retryable_not_a_real_failure() -> None:
    """Agent 正忙：告诉调用方重试，忙不是失败。"""
    module = _load_operation("mount_member")
    port = _Port({"agent_mount_member": {"success": False, "error": "agent_busy"}})

    result = await module.execute(
        _op_call({"agent_id": "agent-x", "member": "ns.kit.op", "version": "0.1.0"}),
        _op_services(port),
    )

    assert result.outcome.value == "failure"
    assert result.data["code"] == "agent_busy"
    assert result.data["retry"] is True
    assert "再调一次" in result.data["error"]


async def test_mount_member_reports_why_the_host_rejected_it() -> None:
    module = _load_operation("mount_member")
    port = _Port(
        {
            "agent_mount_member": {
                "success": False,
                "error": "member_not_found",
                "error_detail": "包里没有这个成员",
            }
        }
    )

    result = await module.execute(
        _op_call({"agent_id": "agent-x", "member": "ns.kit.missing", "version": "0.1.0"}),
        _op_services(port),
    )

    assert result.outcome.value == "failure"
    assert result.data["code"] == "member_not_found"
    assert "包里没有这个成员" in result.data["error"]


async def test_unmount_member_dispatches_the_host_command() -> None:
    module = _load_operation("unmount_member")
    port = _Port({"agent_unmount_member": {"success": True, "data": {"status": "unmounted"}}})

    result = await module.execute(
        _op_call({"agent_id": "agent-x", "member": "ns.kit.op", "version": "0.1.0"}),
        _op_services(port),
    )

    assert result.outcome.value == "success"
    assert result.data == {"status": "unmounted", "member": "ns.kit.op"}
    assert port.calls == [
        (
            "agent_unmount_member",
            {
                "project_id": "proj-1",
                "agent_id": "agent-x",
                "member": "ns.kit.op",
                "version": "0.1.0",
            },
        )
    ]


async def test_unmount_member_busy_is_retryable() -> None:
    module = _load_operation("unmount_member")
    port = _Port({"agent_unmount_member": {"success": False, "error": "agent_busy"}})

    result = await module.execute(
        _op_call({"agent_id": "agent-x", "member": "ns.kit.op", "version": "0.1.0"}),
        _op_services(port),
    )

    assert result.outcome.value == "failure"
    assert result.data["code"] == "agent_busy"
    assert result.data["retry"] is True


async def test_unmount_member_reports_why_the_host_rejected_it() -> None:
    module = _load_operation("unmount_member")
    port = _Port({"agent_unmount_member": {"success": False, "error": "version_ambiguous"}})

    result = await module.execute(
        _op_call({"agent_id": "agent-x", "member": "ns.kit.op", "version": "0.1.0"}),
        _op_services(port),
    )

    assert result.outcome.value == "failure"
    assert result.data["code"] == "version_ambiguous"


def test_mount_and_unmount_are_in_the_host_command_allow_list() -> None:
    """两个工具各自只允许派发自己的那一个宿主命令。"""
    from ghrah.subject.core_cluster.registry import _HOST_COMMAND_GRANTS

    for tool, command in (
        ("mount_member", "agent_mount_member"),
        ("unmount_member", "agent_unmount_member"),
    ):
        grants = {key.split("/", 1)[1]: value for key, value in _HOST_COMMAND_GRANTS.items()}
        assert grants[tool] == frozenset({command}), tool


# ───────────────────────── room_inspect 与按名字解析 agent_id ─────────────────────────
#
# 背景（2026-12-14 真机）：用户让构造 Agent 看「room 成员下的 testagent」，
# 它没有查房间的工具、拿名字当 agent_id 查轨迹、空列表还不报错。这三个
# 缺口分别由 room_inspect、名字解析和「查不到如实报错」补齐。


class _AgentsListing:
    """CoreFacade.agents.list()：返回项目里的 Agent（名字 + 32 位 id）。"""

    class _Item:
        def __init__(self, name: str, agent_id: str) -> None:
            self.name = name
            self.agent_id = agent_id

    def __init__(self, agents: list[tuple[str, str]]) -> None:
        self._items = [self._Item(name, agent_id) for name, agent_id in agents]

    async def list(self) -> _AgentsListing:
        return self

    @property
    def items(self) -> list[_AgentsListing._Item]:
        return self._items


class _RoomsManager:
    """RoomManager 的最小替身：只实现 handle_command(room_get_members)。"""

    def __init__(self, members: list[dict[str, Any]]) -> None:
        self._members = members
        self.commands: list[tuple[str, dict[str, Any]]] = []

    async def handle_command(self, command: str, payload: dict[str, Any]) -> dict[str, Any]:
        self.commands.append((command, payload))
        if command != "room_get_members":
            return {"success": False, "data": None, "error": f"unknown: {command}"}
        return {"success": True, "data": {"members": self._members, "count": len(self._members)}}


class _ContextWithRooms(_ContextWithCore):
    def __init__(self, store: TemplateStore, core_ports: Any, rooms: Any) -> None:
        super().__init__(store, core_ports)
        self._rooms = rooms
        self._projects = _Projects()

    def get(self, name: str) -> Any:
        if name == "room_manager":
            return self._rooms
        if name == "project_manager":
            return self._projects
        return super().get(name)


class _CorePortsForListing:
    """带 agents.list 的 Core 端口替身（既有 _CorePorts 只支持 config）。"""

    def __init__(self, agents: list[tuple[str, str]]) -> None:
        self._facade = SimpleNamespace(agents=_AgentsListing(agents))

    def for_project(self, project_id: str) -> SimpleNamespace:
        assert project_id, "project_id required"
        return self._facade


_BUILDER_ID = "36ba5d00ecae4cdeb58b301f2ba0b929"
_TEST_ID = "66b63566d97e4245a12689bf794d6876"


@pytest.fixture
async def unit_with_rooms(
    tmp_path: Path,
) -> AsyncIterator[tuple[AbilityCreatorUnit, CommandContext, TemplateStore, _RoomsManager]]:
    config = SimpleNamespace(
        ability=SimpleNamespace(install_root=str(tmp_path / "ability")),
        persistence=SimpleNamespace(db_path=str(tmp_path / "data" / "subject.db")),
    )
    store = TemplateStore(config.persistence.db_path)
    await store.start()
    rooms = _RoomsManager(
        [
            {
                "subject": _BUILDER_ID,
                "subject_type": "agent",
                "subject_name": "ability-builder",
            },
            {
                "subject": _TEST_ID,
                "subject_type": "agent",
                "subject_name": "test-google-url",
            },
        ]
    )
    ports = _CorePortsForListing([("ability-builder", _BUILDER_ID), ("test-google-url", _TEST_ID)])
    try:
        creator = AbilityCreatorUnit(config)
        await creator.init(_ContextWithRooms(store, ports, rooms))
        yield creator, CommandContext(CommandSource.CORE, "req-1", None, None), store, rooms
    finally:
        await store.stop()


async def test_room_inspect_returns_members_with_agent_ids(
    unit_with_rooms: tuple[AbilityCreatorUnit, CommandContext, TemplateStore, _RoomsManager],
) -> None:
    """room_inspect：转发 room_get_members，agent 成员补上 agent_id。"""
    creator, ctx, _, rooms = unit_with_rooms
    receipt = await creator.handle_command(
        "ability_creator_room_inspect",
        {"room_id": "room-1", "caller_project_id": "proj-1"},
        ctx,
    )
    assert receipt["success"], receipt
    data = receipt["data"]
    assert data["count"] == 2
    by_name = {m["subject_name"]: m for m in data["members"]}
    assert by_name["ability-builder"]["agent_id"] == _BUILDER_ID
    assert by_name["test-google-url"]["agent_id"] == _TEST_ID
    # 转发给 RoomManager 的是现成命令，不是自造逻辑。
    assert rooms.commands[0][0] == "room_get_members"


async def test_room_inspect_resolves_name_only_members(
    unit_with_rooms: tuple[AbilityCreatorUnit, CommandContext, TemplateStore, _RoomsManager],
) -> None:
    """成员表里存的是名字（非 32 位 id）时也能补上 agent_id。"""
    creator, ctx, _, _rooms = unit_with_rooms
    # 前端 joinRoom 传 agent_id，但名字进表也是既有形状；两条路都要兜住。
    creator._rooms = _RoomsManager(
        [{"subject": "testagent", "subject_type": "agent", "subject_name": "testagent"}]
    )
    creator._core_ports = _CorePortsForListing([("testagent", "fe78877ba73644469fdf51a1797213ea")])
    receipt = await creator.handle_command(
        "ability_creator_room_inspect",
        {"room_id": "room-1", "caller_project_id": "proj-1"},
        ctx,
    )
    assert receipt["success"], receipt
    member = receipt["data"]["members"][0]
    assert member["agent_id"] == "fe78877ba73644469fdf51a1797213ea"


async def test_room_inspect_requires_room_id(
    unit_with_rooms: tuple[AbilityCreatorUnit, CommandContext, TemplateStore, _RoomsManager],
) -> None:
    """room_id 缺席：失败回执带 code，不静默。"""
    creator, ctx, _, _rooms = unit_with_rooms
    receipt = await creator.handle_command(
        "ability_creator_room_inspect", {"caller_project_id": "proj-1"}, ctx
    )
    assert receipt["success"] is False
    assert receipt["code"] == "room_inspect_failed"


async def test_room_inspect_reports_room_manager_failure(
    unit_with_rooms: tuple[AbilityCreatorUnit, CommandContext, TemplateStore, _RoomsManager],
) -> None:
    """RoomManager 读不到房间：错误原样透传，不伪装成空名单。"""
    creator, ctx, _, _rooms = unit_with_rooms
    creator._rooms = _RoomsManager([])
    creator._rooms.handle_command = AsyncMock(
        return_value={"success": False, "data": None, "error": "room not found: room-x"}
    )
    receipt = await creator.handle_command(
        "ability_creator_room_inspect",
        {"room_id": "room-x", "caller_project_id": "proj-1"},
        ctx,
    )
    assert receipt["success"] is False
    assert "room not found" in receipt["error"]
    assert receipt["code"] == "room_inspect_failed"


async def test_resolve_agent_id_accepts_32_hex_directly(
    unit_with_rooms: tuple[AbilityCreatorUnit, CommandContext, TemplateStore, _RoomsManager],
) -> None:
    """32 位十六进制直接放行，不去查 agents 列表。"""
    creator, _, _, _rooms = unit_with_rooms
    resolved = await creator._resolve_agent_id("proj-1", _TEST_ID)
    assert resolved == _TEST_ID


async def test_resolve_agent_id_translates_name_to_id(
    unit_with_rooms: tuple[AbilityCreatorUnit, CommandContext, TemplateStore, _RoomsManager],
) -> None:
    """名字（testagent）解析成 32 位 id：read_trace 拿名字也能查。"""
    creator, _, _, _rooms = unit_with_rooms
    resolved = await creator._resolve_agent_id("proj-1", "test-google-url")
    assert resolved == _TEST_ID


async def test_resolve_agent_id_reports_unknown_name(
    unit_with_rooms: tuple[AbilityCreatorUnit, CommandContext, TemplateStore, _RoomsManager],
) -> None:
    """项目里没有这个名字：抛 CreatorError（agent_not_found），不返回空列表。

    2026-12-14 真机：拿 testagent 名字当 id 查轨迹，turns=[] 还全绿，
    构造 Agent 被骗去猜「用例还没发」。查不到必须如实报错。
    """
    creator, _, _, _rooms = unit_with_rooms
    with pytest.raises(CreatorError) as caught:
        await creator._resolve_agent_id("proj-1", "no-such-agent")
    assert caught.value.code == "agent_not_found"
    assert "no-such-agent" in caught.value.message


async def test_room_inspect_operation_forwards_and_unwraps() -> None:
    """包内 room_inspect.py：参数转发 + 回执解包（Operation 文件只做转发）。"""
    module = _load_operation("room_inspect")
    port = _Port(
        {
            "ability_creator_room_inspect": {
                "success": True,
                "data": {
                    "room_id": "room-1",
                    "members": [
                        {"subject": _TEST_ID, "subject_type": "agent", "agent_id": _TEST_ID}
                    ],
                    "count": 1,
                },
            }
        }
    )
    result = await module.execute(_op_call({"room_id": "room-1"}), _op_services(port))
    assert result.outcome.value == "success"
    assert result.data["room_id"] == "room-1"
    assert result.data["count"] == 1


async def test_room_inspect_is_in_the_host_command_allow_list() -> None:
    """room_inspect 只允许派发 ability_creator_room_inspect 一个宿主命令。"""
    from ghrah.subject.core_cluster.registry import _HOST_COMMAND_GRANTS

    grants = {key.split("/", 1)[1]: value for key, value in _HOST_COMMAND_GRANTS.items()}
    assert grants["room_inspect"] == frozenset({"ability_creator_room_inspect"})


# ───────────────────────── 被测对象登记（B 方案） ─────────────────────────
#
# 背景（2026-12-14 真机）：前端创建的测试 Agent 叫 test-build-baidu-search-url
# （成员键下划线被前端换横线），构造 Agent 按 SKILL.md 规则猜三个名字全落空。
# 修复：前端创建测试 Agent 后把 id+名字+房间登记进草稿目录，read_trace /
# room_inspect 不填时由宿主代填——答案由系统记住，构造 Agent 不猜。


async def test_register_test_target_round_trip(
    unit: tuple[AbilityCreatorUnit, CommandContext, TemplateStore],
) -> None:
    """登记 → 读回：草稿目录里的 test-target.json 是权威。"""
    creator, ctx, _ = unit
    draft = await _call(creator, ctx, "ability_creator_draft_create", {"package": PACKAGE_SPEC})
    draft_id = draft["data"]["draft_id"]
    agent_id = "4410ec80b52549e8bf61319c454fa254"
    registered = await _call(
        creator,
        ctx,
        "ability_creator_test_target_register",
        {
            "draft_id": draft_id,
            "test_agent_id": agent_id,
            "test_agent_name": "test-build-baidu-search-url",
            "room_id": "room-1",
        },
    )
    assert registered["success"], registered
    assert registered["data"]["test_agent_id"] == agent_id
    assert registered["data"]["room_id"] == "room-1"
    # 读回（service 面）
    record = creator.service.test_target_of_draft(draft_id)
    assert record == {
        "test_agent_id": agent_id,
        "test_agent_name": "test-build-baidu-search-url",
        "room_id": "room-1",
    }
    # 最近登记（宿主代填用）
    latest = creator.service.latest_test_target()
    assert latest is not None and latest["test_agent_id"] == agent_id


async def test_register_test_target_rejects_bad_agent_id(
    unit: tuple[AbilityCreatorUnit, CommandContext, TemplateStore],
) -> None:
    """agent_id 不是 32 位（如名字）：拒绝，不存一个查不到的假 id。"""
    creator, ctx, _ = unit
    draft = await _call(creator, ctx, "ability_creator_draft_create", {"package": PACKAGE_SPEC})
    receipt = await _call(
        creator,
        ctx,
        "ability_creator_test_target_register",
        {
            "draft_id": draft["data"]["draft_id"],
            "test_agent_id": "testagent",
            "test_agent_name": "testagent",
        },
    )
    assert receipt["success"] is False
    assert receipt["code"] == "invalid_request"


async def test_read_trace_without_agent_id_uses_registered_target(
    unit_with_rooms: tuple[AbilityCreatorUnit, CommandContext, TemplateStore, _RoomsManager],
) -> None:
    """read_trace 不填 agent_id：宿主代填登记的测试 Agent，不再要求必填。"""
    creator, ctx, _, _rooms = unit_with_rooms
    # 登记一个测试 Agent（走 service 面；HTTP 面由前端用）
    draft = await _call(creator, ctx, "ability_creator_draft_create", {"package": PACKAGE_SPEC})
    draft_id = draft["data"]["draft_id"]
    await _call(
        creator,
        ctx,
        "ability_creator_test_target_register",
        {
            "draft_id": draft_id,
            "test_agent_id": "0123456789abcdef0123456789abcdef",
            "test_agent_name": "test-x",
        },
    )
    # read_trace 不填 agent_id：project_get 会先走（替身只认 proj-1）
    receipt = await creator.handle_command(
        "ability_creator_trace_read",
        {"caller_project_id": "proj-1", "limit": 3},
        ctx,
    )
    # proj-1 在 _Projects 替身里不存在 → 失败但错误不是「agent_id 必填」，
    # 证明已走到项目解析、agent_id 已由登记代填。
    assert receipt["error"] != "agent_id 必填"


async def test_read_trace_without_agent_id_reports_no_registration(
    unit_with_rooms: tuple[AbilityCreatorUnit, CommandContext, TemplateStore, _RoomsManager],
) -> None:
    """不填 agent_id 且没有登记：如实报「没有已登记的被测对象」并给指引。"""
    creator, ctx, _, _rooms = unit_with_rooms
    receipt = await _call(
        creator, ctx, "ability_creator_trace_read", {"caller_project_id": "proj-1"}
    )
    assert receipt["success"] is False
    assert "没有已登记的被测对象" in receipt["error"]
    assert receipt["code"] == "trace_read_failed"


async def test_room_inspect_without_room_id_uses_registered_room(
    unit_with_rooms: tuple[AbilityCreatorUnit, CommandContext, TemplateStore, _RoomsManager],
) -> None:
    """room_inspect 不填 room_id：代填登记时记下的工坊房间。"""
    creator, ctx, _, rooms = unit_with_rooms
    draft = await _call(creator, ctx, "ability_creator_draft_create", {"package": PACKAGE_SPEC})
    await _call(
        creator,
        ctx,
        "ability_creator_test_target_register",
        {
            "draft_id": draft["data"]["draft_id"],
            "test_agent_id": "0123456789abcdef0123456789abcdef",
            "test_agent_name": "test-x",
            "room_id": "room-1",
        },
    )
    receipt = await creator.handle_command(
        "ability_creator_room_inspect", {"caller_project_id": "proj-1"}, ctx
    )
    assert receipt["success"], receipt
    assert receipt["data"]["room_id"] == "room-1"
    # 转发给 RoomManager 的 room_id 是代填的
    assert rooms.commands[0][1]["room_id"] == "room-1"
