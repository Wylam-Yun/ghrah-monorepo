# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""ability_creator 能力包验收：包本身、生成器、宿主侧服务与命令面。

只覆盖 ``local.ability_creator`` 及其宿主侧实现，不依赖模型或运行中的实例。
"""

from __future__ import annotations

import importlib.util
import sys
from collections.abc import AsyncIterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any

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

from ghrah.subject.ability_creator.generate import (
    RECIPES,
    ArtifactError,
    render_operation_module,
    render_skill_markdown,
    render_template_request,
)
from ghrah.subject.ability_creator.service import CreatorService
from ghrah.subject.core_cluster.registry import (
    _HOST_COMMAND_GRANTS,
    _PROJECT_AGENT_MANAGE_HOST_COMMAND_GRANTS,
    ABILITY_CREATOR_PACKAGE,
    ABILITY_CREATOR_VERSION,
)
from ghrah.subject.template_store.store import TemplateStore
from ghrah.subject.unit.base import CommandContext, CommandSource
from ghrah.subject.units.ability_creator import ABILITY_CREATOR_COMMANDS, AbilityCreatorUnit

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

#: 包里应当有的工具；名字变了这里必须跟着变，SKILL.md 同理。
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
}


# ───────────────────────── 包本身 ─────────────────────────


def _definition() -> dict[str, Any]:
    return yaml.safe_load((PACKAGE / "ability.yaml").read_text(encoding="utf-8"))


def test_package_builds_and_index_is_current() -> None:
    """严格构建通过，且磁盘上的 members 与声明一致（幂等）。"""
    check(PACKAGE)
    definition = _definition()
    assert definition["identity"] == {
        "namespace": "local",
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


def test_package_declares_every_tool_and_the_workflow_skill() -> None:
    members = _definition()["members"]
    operations = {m["member"].rsplit(".", 1)[-1] for m in members if m["type"] == "operation"}
    skills = {m["member"].rsplit(".", 1)[-1] for m in members if m["type"] == "skill"}
    assert operations == EXPECTED_OPERATIONS
    assert skills == {"ability-creation-workflow"}


def test_every_operation_passes_the_install_time_abi_precheck() -> None:
    """安装期预检会加载每个 Operation；全部必须通过。"""
    validate_source_tree(PACKAGE)


@pytest.mark.parametrize("tool", sorted(EXPECTED_OPERATIONS))
def test_state_changing_tools_require_human_approval(tool: str) -> None:
    """三个会改状态的工具必须声明人工审批，其余不声明。"""
    member = next(m for m in _definition()["members"] if m["member"].endswith("." + tool))
    hitl = bool((member["data"].get("permissions") or {}).get("require_hitl"))
    assert hitl == (tool in {"install_package", "save_template", "instantiate_agent"})


def test_workflow_skill_states_the_stop_points() -> None:
    """SKILL.md 必须写清四个停止点和用户要回复的话。"""
    text = (PACKAGE / "skills" / "ability-creation-workflow" / "SKILL.md").read_text(
        encoding="utf-8"
    )
    for reply in ("确认 Spec", "确认安装", "确认保存", "确认创建"):
        assert reply in text
    for tool in EXPECTED_OPERATIONS:
        assert f"`{tool}`" in text
    frontmatter = text.split("---\n", 2)[1]
    assert "必须先读完本技能" in frontmatter


def test_skill_text_matches_real_tool_parameters() -> None:
    """SKILL.md 里点名的参数必须是工具真实接受的参数。"""
    text = (PACKAGE / "skills" / "ability-creation-workflow" / "SKILL.md").read_text(
        encoding="utf-8"
    )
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
            missing = set(module.Input.model_json_schema()["required"]) - documented
            assert not missing, f"{tool} 的必填参数未写进 SKILL.md: {missing}"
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


def test_generated_operation_runs_and_normalizes_text() -> None:
    source = render_operation_module(OPERATION_SPEC)
    namespace: dict[str, Any] = {}
    exec(compile(source, "normalize_title.py", "exec"), namespace)  # noqa: S102
    call = SimpleNamespace(arguments={"text": "  登录   失败  "})
    import asyncio

    result = asyncio.run(namespace["execute"](call, None))
    assert result.outcome.value == "success"
    assert result.data == {"text": "登录 失败"}


def test_template_request_requires_control_members_and_iteration_cap() -> None:
    spec = _template_spec(CONTROL_MEMBERS)
    request = render_template_request(spec)
    assert request["context_policy"]["max_iterations"] == 30
    AgentTemplateCreateRequest.model_validate(request)  # 形状符合协议
    with pytest.raises(ArtifactError) as caught:
        render_template_request(_template_spec(CONTROL_MEMBERS[1:]))
    assert caught.value.path == "available_members"
    with pytest.raises(ArtifactError) as caught:
        render_template_request({**spec, "context_policy": {"max_iterations": -1}})
    assert caught.value.path == "context_policy.max_iterations"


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
    assert _HOST_COMMAND_GRANTS["local-ability_creator/instantiate_agent"] == {"project_add_agent"}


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
    """
    text = (PACKAGE / "skills" / "ability-creation-workflow" / "SKILL.md").read_text(
        encoding="utf-8"
    )
    for section in ("## 做 Skill", "## 做 Operation"):
        start = text.index(section)
        end = text.index("### 4. 看校验结果", start)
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
        assert len(build_rows) == 1, section
        assert len(validate_rows) == 1, section
        assert steps.index(build_rows[0]) < steps.index(validate_rows[0]), (
            f"{section}: 技能要求先校验后构建，但校验依赖构建生成的索引"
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
    text = (PACKAGE / "skills" / "ability-creation-workflow" / "SKILL.md").read_text(
        encoding="utf-8"
    )
    # 不许再出现「让用户报」的指令
    for banned in (
        "不知道就问用户",
        "不能猜",
        "不要替用户决定模型端点",
        "项目当前的版本号（`expected_revision`）",
    ):
        assert banned not in text, f"技能文本仍在让用户提供：{banned!r}"
    # 要明确写出新的默认行为
    assert "模型端点不用问" in text
    assert "项目版本号不用问" in text
    assert "model:            {}" in text
    # 参数表里不该再把 expected_revision 列为要填的项
    table_rows = [line for line in text.splitlines() if line.startswith("| `expected_revision`")]
    assert table_rows == [], table_rows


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
    """技能里要写清成员引用的六个字段，以及「store_accepts 不过是自己的写法问题」。"""
    text = (PACKAGE / "skills" / "ability-creation-workflow" / "SKILL.md").read_text(
        encoding="utf-8"
    )
    for field in ("namespace", "name", "member", "type", "version", "ability_type"):
        assert (
            f"`{field}`"
            in text.split("一个外部 Skill 成员的完整例子")[0].split("成员引用有六个字段")[-1]
        )
    assert "不能填 `skill`" in text  # ability_type 的典型错法被点名
    assert "store_accepts" in text
    assert "不是用户的需求问题" in text
