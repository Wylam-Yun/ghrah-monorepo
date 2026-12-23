# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""ability_creator 的纯文本生成：Spec → SKILL.md / Operation 源码 / 模板请求体。

本模块只做字符串渲染与形状校验，不读写磁盘、不访问网络、不调用宿主。写盘、
构建与安装由 :mod:`ghrah.subject.ability_creator.service` 承接。

Operation 有两条生成路径：

- **固定配方**（``recipe`` 命中 RECIPES）：调用方只提供配方标识与类型化参数，
  函数体来自本模块内的模板。
- **custom**（``recipe == "custom"``）：调用方提交函数体源码。落盘前经
  :func:`validate_custom_code` 做 **AST 静态检查**（只解析、永不执行）：
  语法必须可解析、模块级结构必须满足 Operation ABI。import 不设白名单；
  检测到的风险能力会写入 ``EFFECTS``，供审阅页、包元数据与 HITL 安装闸
  门展示，本层不提供执行沙箱。
"""

from __future__ import annotations

import ast
import json
import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

__all__ = [
    "RESERVED_NAMESPACES",
    "REQUIRED_CONTROL_MEMBERS",
    "ArtifactError",
    "Recipe",
    "normalize_text_recipe",
    "render_operation_module",
    "render_skill_markdown",
    "render_template_request",
    "validate_custom_code",
    "validate_operation_spec",
    "validate_skill_spec",
    "validate_template_spec",
]


OPERATION_KEY_PATTERN = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
SKILL_KEY_PATTERN = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
SEMVER_PATTERN = re.compile(r"^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$")
TEMPLATE_NAMESPACE_PATTERN = re.compile(r"^[a-z][a-z0-9_.]*[a-z0-9]$")
TEMPLATE_NAME_PATTERN = re.compile(r"^[a-z][a-z0-9_]*$")
PACKAGE_PART_PATTERN = re.compile(r"^[a-z][a-z0-9_]*$")
DESCRIPTION_MAX_CHARS = 1024

#: 用户通道不得安装的命名空间（``mcp`` 留给快照，``ghrah`` 留给内置包与发行版预装）。
RESERVED_NAMESPACES: frozenset[str] = frozenset({"ghrah", "mcp"})

#: 新模板必须显式包含的循环收尾成员；缺失会导致纯文本回复后轮次永不收尾。
REQUIRED_CONTROL_MEMBERS: tuple[str, ...] = (
    "ghrah.core.conversation",
    "ghrah.core.end_task",
)

DEFAULT_MAX_ITERATIONS = -1


class ArtifactError(ValueError):
    """Spec 不满足产物契约；``path`` 指向出问题的字段。"""

    def __init__(self, path: str, message: str) -> None:
        super().__init__(f"{path}: {message}")
        self.path = path
        self.message = message


def _require_str(spec: Mapping[str, Any], key: str, *, max_length: int = 4096) -> str:
    value = spec.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ArtifactError(key, "必须是非空字符串")
    if len(value) > max_length:
        raise ArtifactError(key, f"长度 {len(value)} 超过上限 {max_length}")
    return value


def _optional_str_list(spec: Mapping[str, Any], key: str, *, max_items: int = 32) -> list[str]:
    value = spec.get(key)
    if value is None:
        return []
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise ArtifactError(key, "必须是字符串数组")
    if len(value) > max_items:
        raise ArtifactError(key, f"数量 {len(value)} 超过上限 {max_items}")
    return value


# ─────────────────────────────── Skill ───────────────────────────────


def _skill_title(spec: Mapping[str, Any]) -> str:
    """Skill 的展示标题；没给或只给了空白时回落成 key。

    校验与渲染都用这一个函数取标题，保证「校验放行的，渲染一定能正确处理」。
    包内 Operation 把 ``title`` 的缺省值定为空串，所以宿主侧收到的是 ``""`` 而不是
    缺键，判断「有没有给标题」不能只看键在不在或值是不是 ``None``。
    """
    title = spec.get("title")
    if isinstance(title, str) and title.strip():
        return title
    return str(spec["key"])


def validate_skill_spec(spec: Mapping[str, Any]) -> None:
    """校验 Skill Spec 的形状；不合法即抛 :class:`ArtifactError`。

    ``title`` 可省略：省略、``None``、空串或纯空白都表示「用 key 当标题」。
    """
    key = spec.get("key")
    if not isinstance(key, str) or not SKILL_KEY_PATTERN.fullmatch(key) or len(key) > 64:
        raise ArtifactError("key", "须为小写字母或数字、以单个连字符分段，且不超过 64 字符")
    _require_str(spec, "description", max_length=DESCRIPTION_MAX_CHARS)
    title = spec.get("title")
    if title is not None and not isinstance(title, str):
        raise ArtifactError("title", "必须是字符串")
    if isinstance(title, str) and len(title) > 128:
        raise ArtifactError("title", f"长度 {len(title)} 超过上限 128")
    _optional_str_list(spec, "tags", max_items=16)
    _require_str(spec, "body")


def render_skill_markdown(spec: Mapping[str, Any]) -> str:
    """把 Skill Spec 渲染成 ``SKILL.md`` 全文（frontmatter + 正文）。"""
    validate_skill_spec(spec)
    title = _skill_title(spec)
    tags = _optional_str_list(spec, "tags", max_items=16)
    description = " ".join(spec["description"].split())
    lines: list[str] = [
        "---",
        f"name: {spec['key']}",
        f"description: {json.dumps(description, ensure_ascii=False)}",
    ]
    lines.append("metadata:")
    lines.append(f"  title: {json.dumps(str(title), ensure_ascii=False)}")
    if tags:
        rendered_tags = ", ".join(json.dumps(tag, ensure_ascii=False) for tag in tags)
        lines.append(f"  tags: [{rendered_tags}]")
    lines.append("---")
    lines.append("")
    lines.append(spec["body"].strip("\n"))
    lines.append("")
    return "\n".join(lines)


# ─────────────────────────────── Operation ───────────────────────────────


@dataclass(frozen=True)
class Recipe:
    """一个固定配方：它声明输入输出字段，实现由 :func:`render_operation_module` 渲染。"""

    recipe_id: str
    title: str
    summary: str
    input_field: str
    output_field: str
    effect: str = "normalizes"


#: 全部可用配方。新增配方必须在此登记；未登记的 ``recipe_id`` 一律拒绝。
RECIPES: Mapping[str, Recipe] = {
    "normalize_text": Recipe(
        recipe_id="normalize_text",
        title="文本规范化",
        summary="去掉文本的首尾空白并合并内部连续空白；不读写文件、不访问网络。",
        input_field="text",
        output_field="text",
    ),
}


def normalize_text_recipe(text: str) -> str:
    """``normalize_text`` 配方的实现；调试与安装后调用共用同一函数语义。"""
    return " ".join(text.split())


def validate_operation_spec(spec: Mapping[str, Any]) -> Recipe | None:
    """校验 Operation Spec；返回命中的配方，custom 路径返回 ``None``。"""
    key = spec.get("key")
    if not isinstance(key, str) or not OPERATION_KEY_PATTERN.fullmatch(key):
        raise ArtifactError("key", "须匹配 ^[a-z][a-z0-9_]{0,63}$")
    if key in {"search_tools", "describe_tool", "execute_tool", "run_script"}:
        raise ArtifactError("key", "与框架保留的工具名冲突")
    recipe_id = spec.get("recipe")
    if not isinstance(recipe_id, str) or (recipe_id not in RECIPES and recipe_id != "custom"):
        raise ArtifactError("recipe", f"未知配方；可用：{sorted(RECIPES)} 或 custom")
    _require_str(spec, "title", max_length=128)
    _require_str(spec, "summary", max_length=512)
    _optional_str_list(spec, "tags", max_items=16)
    if recipe_id == "custom":
        return None
    return RECIPES[recipe_id]


def render_operation_module(spec: Mapping[str, Any]) -> str:
    """按固定配方或 custom 源码渲染 ``operations/<key>.py`` 全文。

    custom 路径：函数体来自调用方提交的 ``code``，落盘前经
    :func:`validate_custom_code` 的 AST 静态检查；检测到的风险能力写入
    ``EFFECTS``。
    """
    recipe = validate_operation_spec(spec)
    title = spec["title"].strip()
    summary = spec["summary"].strip()
    tags = _optional_str_list(spec, "tags", max_items=16)
    # 字符串一律经 JSON 编码后落到源码里，避免引号、反斜杠或换行破坏生成的模块。
    literals = {
        "TITLE": json.dumps(title, ensure_ascii=False),
        "SUMMARY": json.dumps(summary, ensure_ascii=False),
        "TAGS": json.dumps(
            [*tags, "custom" if recipe is None else recipe.recipe_id], ensure_ascii=False
        ),
    }
    if recipe is None:
        code = spec.get("code")
        if not isinstance(code, str) or not code.strip():
            raise ArtifactError("code", "recipe 为 custom 时必须提供函数体源码")
        effects = validate_custom_code(code)
        return (
            _CUSTOM_OPERATION_HEADER.format(
                title=literals["TITLE"],
                summary=literals["SUMMARY"],
                tags=literals["TAGS"],
                effects=json.dumps(effects, ensure_ascii=False),
            )
            + code.strip()
            + "\n"
        )
    return _OPERATION_TEMPLATE.format(
        title=literals["TITLE"],
        summary=literals["SUMMARY"],
        tags=literals["TAGS"],
        input_field=recipe.input_field,
        output_field=recipe.output_field,
    )


#: custom 路径的文件头：元信息由本模块渲染，函数体追加在后。
_CUSTOM_OPERATION_HEADER = '''\
# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""由 ability_creator 按 custom 配方生成：函数体由构造方提供，经 AST 静态检查。"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from ghrah.types.results import ActionOutcome, ActionResult

PERMISSIONS: dict[str, object] = {{}}
TITLE = {title}
SUMMARY = {summary}
TAGS = {tags}
EFFECTS: list[str] = {effects}
TIMEOUT_MS = 30_000
RESOURCES = {{"paths": []}}
EXPOSE = True
'''


#: import 根名与风险能力标签的对应表；仅为静态披露，不是运行期拦截。
_IMPORT_RISK_TAGS: Mapping[str, str] = {
    "io": "filesystem:read",
    "os": "filesystem:read",
    "pathlib": "filesystem:read",
    "shutil": "filesystem:write",
    "tempfile": "filesystem:write",
    "subprocess": "shell:execute",
    "ctypes": "shell:execute",
    "aiohttp": "net:request",
    "http": "net:request",
    "httpx": "net:request",
    "requests": "net:request",
    "socket": "net:request",
    "ssl": "net:request",
    "urllib": "net:request",
    "importlib": "dynamic:exec",
}

#: 会直接触发动态导入或代码执行的内置名；仅覆盖一眼可判定的调用形式。
_DYNAMIC_EXECUTION_NAMES = frozenset(
    {
        "__import__",
        "builtins.__import__",
        "builtins.eval",
        "builtins.exec",
        "eval",
        "exec",
        "os.system",
        "os.popen",
    }
)


def validate_custom_code(code: str) -> list[str]:
    """对 custom 函数体做 **AST 静态检查**，并返回风险能力标签。

    检查四类问题，任何一条命中即抛 :class:`ArtifactError`：

    1. 语法不可解析；
    2. 缺少 Operation ABI 的三要素：``Input`` / ``Output`` 类定义、
       ``async def execute(call, services)``；
    3. 模块级出现了函数/类定义与赋值以外的语句（如顶层 ``print``、
       顶层调用），防在校验期 import 时产生副作用。
    4. ``execute`` 的返回值不是 ``ActionResult`` 信封（2026-12-14 真机
       「生成 Google 链接」三用例全挂的教训：custom 函数体返回 ``Output``
       模型，core 运行期信封检查才报 ``Operation must return
       ActionResult``，校验期不拦等于把必挂的代码放进安装）。``Output``
       模型是给校验期用的 schema，不是返回值。

    import 与调用能力只做非阻断披露：检测结果写入生成模块的
    ``EFFECTS``。本函数不执行源码，也不声称覆盖所有动态行为。
    """
    try:
        tree = ast.parse(code)
    except SyntaxError as exc:
        raise ArtifactError("code", f"语法错误：{exc.msg}（第 {exc.lineno} 行）") from exc

    saw_input = False
    saw_output = False
    saw_execute = False
    for node in tree.body:
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            _check_custom_import(node)
        elif isinstance(node, ast.ClassDef):
            if node.name == "Input":
                saw_input = True
            elif node.name == "Output":
                saw_output = True
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            # 普通同步 def（辅助函数）与 async def 同样合法。
            if node.name == "execute" and len(node.args.args) == 2:
                saw_execute = True
                _check_execute_returns(node)
        elif isinstance(node, (ast.Assign, ast.AnnAssign)):
            # 模块级常量（TITLE/SUMMARY 等）允许。
            continue
        else:
            # 顶层 print(...)、顶层调用、条件/循环等：import 时立即执行，拒绝。
            raise ArtifactError(
                "code",
                "模块级只允许 import、类定义、函数定义与赋值；"
                f"第 {getattr(node, 'lineno', '?')} 行是可执行语句",
            )
    if not (saw_input and saw_output and saw_execute):
        missing = [
            name
            for name, ok in (
                ("Input 类", saw_input),
                ("Output 类", saw_output),
                ("execute 函数", saw_execute),
            )
            if not ok
        ]
        raise ArtifactError("code", f"缺少 Operation ABI 必备结构：{missing}")
    return _scan_effect_tags(tree)


def _check_custom_import(node: ast.Import | ast.ImportFrom) -> None:
    # 相对 import（level > 0）一律拒绝：standalone 模块没有稳定包上下文，目标无法安全解析。
    if isinstance(node, ast.ImportFrom) and node.level > 0:
        raise ArtifactError("code", "不允许相对 import")


def _scan_effect_tags(tree: ast.Module) -> list[str]:
    """从 AST 静态读取风险能力标签，返回排序去重后的 ``EFFECTS`` 列表。"""
    effects: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                effect = _IMPORT_RISK_TAGS.get(alias.name.split(".", 1)[0])
                if effect is not None:
                    effects.add(effect)
        elif isinstance(node, ast.ImportFrom):
            if node.level == 0 and node.module:
                effect = _IMPORT_RISK_TAGS.get(node.module.split(".", 1)[0])
                if effect is not None:
                    effects.add(effect)
        elif isinstance(node, ast.Call):
            name = _dotted_name(node.func)
            if name in _DYNAMIC_EXECUTION_NAMES:
                effects.add("dynamic:exec")
    return sorted(effects)


#: 返回值被允许的「直接信封构造」形式。core 的运行期信封检查
#: （``provider.py`` 的 ``isinstance(result, ActionResult)``）只认这些；
#: 其余写法（返回 ``Output`` 模型、返回裸 dict、不带 return 的隐式 None）
#: 一律运行期必挂，所以在这里提前拦。
_ACTIONRESULT_RETURNS = frozenset(
    {"ActionResult", "ActionOutcome.SUCCESS", "ActionOutcome.FAILURE"}
)


def _check_execute_returns(func: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
    """静态检查 ``execute`` 的 return：必须返回 ``ActionResult`` 信封。

    合法形式：

    - ``return ActionResult(ActionOutcome.SUCCESS, {...})``
    - ``return ActionResult(ActionOutcome.FAILURE, {...})``
    - 间接返回（``return self._helper(...)`` / ``result = ...; return result``）：
      走不到 return 的尾表达式是 Name/Attribute/Call 且不是裸的 ``Output(...)``，
      不误判——只拦「一眼必挂」的显式模型/字面量返回。
    - 早退分支无 return（隐式 None）在 core 同样必挂，但静态判定分支
      覆盖不可靠，不在此拦，交给运行期。

    拦截形式（都是真机撞过的）：

    - ``return Output(...)``：返回 pydantic 模型，不是 ActionResult；
    - ``return {...}`` / ``return "..."`` / ``return None``：裸字面量；
    - ``return`` 裸 return（返回 None）。
    """
    for node in ast.walk(func):
        if not isinstance(node, ast.Return):
            continue
        value = node.value
        if value is None:  # 裸 return / 隐式 None：难判定，交给运行期。
            continue
        # Call：看被调名字。ActionResult(...) 合法；Output(...) / 其他构造不认。
        if isinstance(value, ast.Call):
            name = _dotted_name(value.func)
            if name in ("ActionResult",):
                continue
            if name in ("Input", "Output"):
                raise ArtifactError(
                    "code",
                    f"第 {node.lineno} 行返回了 {name}(...)：custom Operation 的 execute "
                    "必须返回 ActionResult 信封（如 return ActionResult(ActionOutcome.SUCCESS, "
                    "{...})），Input/Output 模型只用于参数校验和输出 schema，不是返回值。"
                    f"（头部模板已 import ActionResult/ActionOutcome，直接用即可）",
                )
            # 其他 Call（如辅助函数）：不误拦，交给运行期。
            continue
        if isinstance(value, (ast.Dict, ast.Constant, ast.Tuple, ast.List)):
            raise ArtifactError(
                "code",
                f"第 {node.lineno} 行返回了字面量：custom Operation 的 execute 必须返回 "
                "ActionResult 信封（如 return ActionResult(ActionOutcome.SUCCESS, {...})），"
                "不能直接返回 dict/常量。",
            )
        # Name/Attribute/IfExp/BinOp 等：可能合法（间接返回），不误拦。


def _dotted_name(node: ast.expr) -> str:
    """把 ``ast.Name``/``ast.Attribute`` 链还原成点分名（``ActionResult``、
    ``ActionOutcome.SUCCESS`` 等）；其他表达式返回空串。"""
    parts: list[str] = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    if isinstance(node, ast.Name):
        parts.append(node.id)
        return ".".join(reversed(parts))
    return ""


_OPERATION_TEMPLATE = '''\
# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""由 ability_creator 按固定配方 normalize_text 生成；请勿手工修改函数体。"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from ghrah.types.results import ActionOutcome, ActionResult

PERMISSIONS: dict[str, object] = {{}}
TITLE = {title}
SUMMARY = {summary}
TAGS = {tags}
EFFECTS: list[str] = []
TIMEOUT_MS = 2_000
RESOURCES = {{"paths": []}}
EXPOSE = True


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    {input_field}: str = Field(max_length=4096, description="待规范化的原始文本")


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    {output_field}: str = Field(description="规范化后的文本")


async def execute(call: Any, services: Any) -> ActionResult:
    """规范化输入文本的空白。"""
    args = Input.model_validate(call.arguments)
    normalized = " ".join(args.{input_field}.split())
    return ActionResult(ActionOutcome.SUCCESS, {{"{output_field}": normalized}})
'''


# ─────────────────────────────── Agent Template ───────────────────────────────


def validate_template_spec(spec: Mapping[str, Any]) -> None:
    """校验模板 Spec 的形状；成员是否存在由服务层对照目录核对。"""
    metadata = spec.get("metadata")
    if not isinstance(metadata, Mapping):
        raise ArtifactError("metadata", "必须是对象")
    namespace = metadata.get("namespace")
    name = metadata.get("name")
    if not isinstance(namespace, str) or not TEMPLATE_NAMESPACE_PATTERN.fullmatch(namespace):
        raise ArtifactError("metadata.namespace", "须为小写字母开头的小写字母、数字、下划线或点")
    if not isinstance(name, str) or not TEMPLATE_NAME_PATTERN.fullmatch(name):
        raise ArtifactError("metadata.name", "须匹配 ^[a-z][a-z0-9_]*$")
    model = spec.get("model")
    if not isinstance(model, Mapping) or not isinstance(model.get("endpoint_name"), str):
        raise ArtifactError("model.endpoint_name", "创建 Agent 前必须指定模型端点")
    prompt = spec.get("prompt")
    if not isinstance(prompt, Mapping):
        raise ArtifactError("prompt", "必须是对象")
    system_prompt = prompt.get("system_prompt")
    if not isinstance(system_prompt, str) or not system_prompt.strip():
        raise ArtifactError("prompt.system_prompt", "创建 Agent 前必须填写系统提示词")
    members = spec.get("available_members")
    if not isinstance(members, list) or not members:
        raise ArtifactError("available_members", "至少需要一个成员")
    # 缺循环收尾成员会让 Agent 在纯文本回复后永不结束轮次，渲染前就拦住。
    present = {
        item.get("member") for item in members if isinstance(item, Mapping) and item.get("member")
    }
    missing = [member for member in REQUIRED_CONTROL_MEMBERS if member not in present]
    if missing:
        raise ArtifactError("available_members", f"缺少必需的控制成员: {missing}；请补上后再渲染")

    max_iterations = None
    policy = spec.get("context_policy")
    if isinstance(policy, Mapping):
        max_iterations = policy.get("max_iterations")
    if max_iterations is None:
        max_iterations = DEFAULT_MAX_ITERATIONS
    if not isinstance(max_iterations, int) or max_iterations < -1 or max_iterations == 0:
        raise ArtifactError(
            "context_policy.max_iterations", "必须是正整数，或 -1 表示不限制；0 无效"
        )


def render_template_request(spec: Mapping[str, Any]) -> dict[str, Any]:
    """把模板 Spec 渲染成 ``POST /api/v1/agent-templates`` 的请求体。"""
    validate_template_spec(spec)
    metadata = dict(spec["metadata"])
    context_policy = spec.get("context_policy", {})
    request: dict[str, Any] = {
        "metadata": {
            "namespace": metadata["namespace"],
            "name": metadata["name"],
            "title": str(metadata.get("title") or metadata["name"]),
            "description": str(metadata.get("description") or ""),
            "tags": _optional_str_list(metadata, "tags"),
            "icon": "",
            "deprecated": False,
        },
        "model": {
            "endpoint_name": spec["model"]["endpoint_name"],
            "model_overrides": spec["model"].get("model_overrides"),
        },
        "prompt": {"system_prompt": spec["prompt"]["system_prompt"]},
        "context_policy": {
            "max_iterations": int(context_policy.get("max_iterations", DEFAULT_MAX_ITERATIONS)),
            "communication_timeout": 300.0,
            "window": None,
            "overrides": None,
        },
        "available_members": [dict(item) for item in spec["available_members"]],
        "permission_request": {
            "auto_approve": [],
            "require_approval_by_default": True,
            "safe_extra_commands": [],
            "safe_extra_sub_commands": None,
        },
        "path_request": [],
    }
    return request
