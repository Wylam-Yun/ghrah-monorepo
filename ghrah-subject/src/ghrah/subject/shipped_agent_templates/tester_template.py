# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""测试模板（``ghrah.ability_tester``）的出厂装配数据。

能力工坊环境测试节点的每任务测试 Agent（``test-<能力名>``）统一从本模板
实例化。设计沿用历史上用户认可的固定 ``testagent`` 主体：职责只有
「试用被挂载到自己身上的新能力」，不带任何预挂业务成员——被测成员由
工坊页面在「准备环境」时按任务挂载/卸载。

与构造模板的差异：

- 成员只有 5 个 kernel 成员（对话/收尾/工具执行/技能加载/工具发现），
  无 external 成员、无版本耦合；
- ``context_policy`` 显式关闭迭代与通信超时限制（用户 2026-12-17 决定：
  测试 Agent 不写死 ``max_iterations``/``communication_timeout``——
  schema 里 -1 为关闭限制，省略字段会落 300 秒默认值，必须显式传）；
- System Prompt 在同目录 ``tester_prompt.md``（读写分离同 builder）。

种入语义与 ``builder_template`` 相同：``units/agent_template_control``
启动期 ensure 进模板库，纯种入不覆盖既有修订——出生后模板归实例所有。
"""

from __future__ import annotations

from importlib import resources
from typing import Any

__all__ = [
    "TESTER_MEMBERS",
    "TESTER_SYSTEM_PROMPT",
    "TESTER_TEMPLATE_DESCRIPTION",
    "TESTER_TEMPLATE_IDENTITY",
    "TESTER_TEMPLATE_NAME",
    "TESTER_TEMPLATE_NAMESPACE",
    "TESTER_TEMPLATE_TITLE",
    "tester_template_create_payload",
]

TESTER_TEMPLATE_NAMESPACE = "ghrah"
TESTER_TEMPLATE_NAME = "ability_tester"
TESTER_TEMPLATE_IDENTITY = f"{TESTER_TEMPLATE_NAMESPACE}.{TESTER_TEMPLATE_NAME}"
TESTER_TEMPLATE_TITLE = "Ability Tester"
TESTER_TEMPLATE_DESCRIPTION = "能力工坊环境测试的标准模板（干净、无预挂成员，被测成员按任务挂载）"

_TESTER_PROMPT_TEXT: str | None = None


def _load_prompt() -> str:
    """读 ``tester_prompt.md`` 全文（含结尾换行；空文件直接断言失败）。"""
    global _TESTER_PROMPT_TEXT
    if _TESTER_PROMPT_TEXT is None:
        raw = (
            resources.files("ghrah.subject.shipped_agent_templates")
            .joinpath("tester_prompt.md")
            .read_text(encoding="utf-8")
        )
        assert raw.strip(), "tester_prompt.md 不能为空"
        _TESTER_PROMPT_TEXT = raw
    return _TESTER_PROMPT_TEXT


#: 测试 Agent 的 kernel 成员：对话与收尾是循环必备；execute_tool 执行被挂载的
#: Operation 工具；load_skill 读取被挂载的 Skill；search_tools 是内置发现入口
#: （装配层固定其轴为「不可见但绑定」）。shell/fs 是环境测试的宿主工程工具。
_TESTER_KERNEL_MEMBER_NAMES: tuple[str, ...] = (
    "conversation",
    "end_task",
    "execute_tool",
    "load_skill",
    "search_tools",
)
_TESTER_KERNEL_OPERATION_PACKAGES: tuple[tuple[str, str], ...] = (
    ("shell", "ghrah.shell.execute_command"),
    ("fs", "ghrah.fs.delete_file"),
    ("fs", "ghrah.fs.edit_file"),
    ("fs", "ghrah.fs.list_directory"),
    ("fs", "ghrah.fs.move_file"),
    ("fs", "ghrah.fs.read_file"),
    ("fs", "ghrah.fs.search_files"),
    ("fs", "ghrah.fs.write_file"),
)


def _member_entries() -> list[dict[str, Any]]:
    members: list[dict[str, Any]] = [
        {
            "namespace": "ghrah",
            "name": "core",
            "member": f"ghrah.core.{key}",
            "type": "operation",
            "version": None,
            "ability_type": "kernel",
        }
        for key in _TESTER_KERNEL_MEMBER_NAMES
    ]
    members.extend(
        {
            "namespace": "ghrah",
            "name": name,
            "member": full_name,
            "type": "operation",
            "version": None,
            "ability_type": "kernel",
        }
        for name, full_name in _TESTER_KERNEL_OPERATION_PACKAGES
    )
    return members


#: 模板 ``available_members`` 出厂值：5 个控制/发现 kernel 成员 + 8 个
#: shell/fs 内核工具，无 external。
TESTER_MEMBERS: list[dict[str, Any]] = _member_entries()


def tester_template_create_payload() -> dict[str, Any]:
    """ensure 用的模板创建请求体（与 REST ``POST /agent-templates`` 同构）。

    模型端点留空：由 ensure 按 agentconf 端点目录补写（与 builder 同款，
    装配层要求必填）；ensure 只负责模板就位，不替用户选端点。
    """
    return {
        "metadata": {
            "namespace": TESTER_TEMPLATE_NAMESPACE,
            "name": TESTER_TEMPLATE_NAME,
            "title": TESTER_TEMPLATE_TITLE,
            "description": TESTER_TEMPLATE_DESCRIPTION,
            "tags": ["ability_creator", "workshop", "testing"],
            "icon": "🧪",
            "deprecated": False,
        },
        "model": {},
        "prompt": {"system_prompt": _load_prompt()},
        "context_policy": {
            # 用户 2026-12-17 决定：测试 Agent 不写死迭代与超时限制。
            # -1 为 schema 的关闭语义；省略字段会落 max_iterations=-1 但
            # communication_timeout=300 的默认，与意图不符，必须显式。
            "max_iterations": -1,
            "communication_timeout": -1,
            "window": None,
            "overrides": None,
        },
        "available_members": TESTER_MEMBERS,
        "permission_request": {
            "auto_approve": [],
            "require_approval_by_default": True,
            "safe_extra_commands": [],
            "safe_extra_sub_commands": None,
        },
        "path_request": [],
    }


#: System Prompt 全文（= ``tester_prompt.md`` 内容；导入时读一次）。
TESTER_SYSTEM_PROMPT: str = _load_prompt()
