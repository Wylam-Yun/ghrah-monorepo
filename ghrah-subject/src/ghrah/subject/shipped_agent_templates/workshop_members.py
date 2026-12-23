# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""构造与测试模板共同申请的内核成员，逐项声明以便审阅模板修订。"""

from typing import Any

# 系统元工具也要出现在模板中。运行时仍按授权策略核定，新增成员须显式审核。
_OPERATIONS = {
    "core": (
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
    ),
    "shell": ("execute_command",),
    "fs": (
        "delete_file",
        "edit_file",
        "list_directory",
        "move_file",
        "read_file",
        "search_files",
        "write_file",
    ),
}


def workshop_kernel_members() -> list[dict[str, Any]]:
    """为每个工坊模板独立生成成员列表。"""
    return [
        {
            "namespace": "ghrah",
            "name": package,
            "member": f"ghrah.{package}.{key}",
            "type": "operation",
            "version": None,
            "ability_type": "kernel",
        }
        for package, keys in _OPERATIONS.items()
        for key in keys
    ]
