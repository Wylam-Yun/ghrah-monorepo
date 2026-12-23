# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""通用助手模板（``ghrah.general_assistant``）的出厂装配数据。

只挂内核（kernel）成员：``ghrah.core``、``ghrah.shell``、``ghrah.fs``、
``ghrah.cluster`` 四个内核包运行时全部可装配的 24 个成员；不挂任何外部能力包。
（``ghrah.cluster.send`` 仅注册 handler、无 manifest 声明，不属于可装配成员。）

种入语义与 ``builder_template`` 相同：由 ``units/agent_template_control``
在启动期 ensure 进模板库，纯种入不覆盖既有修订。
"""

from __future__ import annotations

from typing import Any

__all__ = [
    "GENERAL_MEMBERS",
    "GENERAL_SYSTEM_PROMPT",
    "GENERAL_TEMPLATE_DESCRIPTION",
    "GENERAL_TEMPLATE_IDENTITY",
    "GENERAL_TEMPLATE_NAME",
    "GENERAL_TEMPLATE_NAMESPACE",
    "GENERAL_TEMPLATE_TITLE",
    "general_template_create_payload",
]

GENERAL_TEMPLATE_NAMESPACE = "ghrah"
GENERAL_TEMPLATE_NAME = "general_assistant"
GENERAL_TEMPLATE_IDENTITY = f"{GENERAL_TEMPLATE_NAMESPACE}.{GENERAL_TEMPLATE_NAME}"
GENERAL_TEMPLATE_TITLE = "通用助手"
GENERAL_TEMPLATE_DESCRIPTION = "通用助手标准模板（仅内核工具，System Prompt 一句话）"

GENERAL_SYSTEM_PROMPT = "你是一个通用助手，请根据用户的需求合理使用可用工具完成任务。"

_CORE_OPERATION_KEYS: tuple[str, ...] = (
    "bind_member",
    "conversation",
    "describe_tool",
    "end_task",
    "execute_tool",
    "load_skill",
    "recall_context",
    "search_tools",
    "session_info",
    "unbind_member",
)

_KERNEL_OPERATION_PACKAGES: tuple[tuple[str, str], ...] = (
    ("shell", "ghrah.shell.execute_command"),
    ("fs", "ghrah.fs.delete_file"),
    ("fs", "ghrah.fs.edit_file"),
    ("fs", "ghrah.fs.list_directory"),
    ("fs", "ghrah.fs.move_file"),
    ("fs", "ghrah.fs.read_file"),
    ("fs", "ghrah.fs.search_files"),
    ("fs", "ghrah.fs.write_file"),
    ("cluster", "ghrah.cluster.broadcast_message"),
    ("cluster", "ghrah.cluster.query_agents"),
    ("cluster", "ghrah.cluster.query_manifests"),
    ("cluster", "ghrah.cluster.send_message"),
    ("cluster", "ghrah.cluster.spawn_agent"),
    ("cluster", "ghrah.cluster.terminate_agent"),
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
        for key in _CORE_OPERATION_KEYS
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
        for name, full_name in _KERNEL_OPERATION_PACKAGES
    )
    return members


#: 模板 ``available_members`` 出厂值：4 个内核包全部可装配的 24 个成员，无 external。
GENERAL_MEMBERS: list[dict[str, Any]] = _member_entries()


def general_template_create_payload() -> dict[str, Any]:
    """ensure 用的模板创建请求体（与 REST ``POST /agent-templates`` 同构）。

    模型端点留空：由 ensure 按 agentconf 端点目录补写；ensure 只负责模板
    就位，不替用户选端点。
    """
    return {
        "metadata": {
            "namespace": GENERAL_TEMPLATE_NAMESPACE,
            "name": GENERAL_TEMPLATE_NAME,
            "title": GENERAL_TEMPLATE_TITLE,
            "description": GENERAL_TEMPLATE_DESCRIPTION,
            "tags": ["general"],
            "icon": "🤖",
            "deprecated": False,
        },
        "model": {},
        "prompt": {"system_prompt": GENERAL_SYSTEM_PROMPT},
        "context_policy": {
            "max_iterations": -1,
            "communication_timeout": -1,
            "window": None,
            "overrides": None,
        },
        "available_members": GENERAL_MEMBERS,
        "permission_request": {
            "auto_approve": [],
            "require_approval_by_default": True,
            "safe_extra_commands": [],
            "safe_extra_sub_commands": None,
        },
        "path_request": [],
    }
