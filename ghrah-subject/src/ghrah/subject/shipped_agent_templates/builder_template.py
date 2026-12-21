# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""构造模板（``ghrah.ability_builder``）的出厂装配数据。

本模块只保留**结构与成员**：System Prompt 全文在旁边的
``builder_prompt.md``（纯 Markdown，直接读、直接改）。它随发行版源码
交付，由 ``units/agent_template_control`` 在启动期 ensure 进
``agent_templates`` 表（纯种入：库里已有未归档最新版时不覆盖——出生后
模板归实例所有）。

shipped_agent_templates（出厂 Agent 模板）：随发行版交付的 Agent 模板出厂数据，与
``shipped_abilities/``（能力包源树，每个子目录一个带 ability.yaml 的
包）语义分开，装载器按 distro 清单定位后者、不会扫到前者。

工坊工作流的节点标题与停止点提示语逐字锚定在 ``builder_prompt.md``，
一致性门禁 ``tests/test_workshop_consistency.py`` 以它为锤对象。改
``builder_prompt.md`` 时必须同步前端 ``workshop-nodes.ts`` /
``stop-points.ts``（经 ``export:workshop-nodes`` 导出的 fixture 会被
逐字回查），两侧同一次提交。
"""

from __future__ import annotations

from importlib import resources
from typing import Any

from ghrah.subject.core_cluster.registry import ABILITY_CREATOR_VERSION

__all__ = [
    "BUILDER_TEMPLATE_DESCRIPTION",
    "BUILDER_TEMPLATE_IDENTITY",
    "BUILDER_TEMPLATE_NAME",
    "BUILDER_TEMPLATE_NAMESPACE",
    "BUILDER_TEMPLATE_TITLE",
    "BUILDER_MEMBERS",
    "BUILDER_SYSTEM_PROMPT",
    "builder_template_create_payload",
]

BUILDER_TEMPLATE_NAMESPACE = "ghrah"
BUILDER_TEMPLATE_NAME = "ability_builder"
BUILDER_TEMPLATE_IDENTITY = f"{BUILDER_TEMPLATE_NAMESPACE}.{BUILDER_TEMPLATE_NAME}"
BUILDER_TEMPLATE_TITLE = "Ability Builder"
BUILDER_TEMPLATE_DESCRIPTION = "能力工坊构造 Agent 的标准模板（System Prompt 内置全工作流）"

#: System Prompt 全文：读同目录的 ``builder_prompt.md``（模块级缓存一次）。
_BUILDER_PROMPT_TEXT: str | None = None


def _load_prompt() -> str:
    """读 ``builder_prompt.md`` 全文（含结尾换行；空文件直接断言失败）。"""
    global _BUILDER_PROMPT_TEXT
    if _BUILDER_PROMPT_TEXT is None:
        raw = (
            resources.files("ghrah.subject.shipped_agent_templates")
            .joinpath("builder_prompt.md")
            .read_text(encoding="utf-8")
        )
        assert raw.strip(), "builder_prompt.md 不能为空"
        _BUILDER_PROMPT_TEXT = raw
    return _BUILDER_PROMPT_TEXT


#: 构造工具键。与 ``registry.py`` 的 ``_ability_creator_host_command_grants``
#: 成员表一致；新增工具时两侧同步。
_BUILDER_OPERATION_KEYS: tuple[str, ...] = (
    "author_operation",
    "author_skill",
    "author_template",
    "build_package",
    "create_draft",
    "install_package",
    "instantiate_agent",
    "mount_member",
    "read_trace",
    "recreate_agent",
    "room_inspect",
    "save_template",
    "unmount_member",
    "update_template",
    "validate_artifact",
)

#: 构造 Agent 预挂的资料型 skill 成员（``ghrah.workbench_agent_creator`` 包）。
#: 两个 skill 都是纯 Markdown 手册（无宿主命令、无权限面），构造 Agent 读它们
#: 获得在 Workbench 上开发应用型 Agent / 物料 HTML 的路线知识；版本与
#: ``shipped_abilities/workbench_agent_creator/ability.yaml`` 的 identity 一致。
_WORKBENCH_AGENT_CREATOR_VERSION = "0.1.0"

_WORKBENCH_SKILL_MEMBERS: tuple[tuple[str, str], ...] = (
    ("workbench-app-agent", "ghrah.workbench_agent_creator.workbench-app-agent"),
    ("material-html", "ghrah.workbench_agent_creator.material-html"),
)

_KERNEL_MEMBERS: tuple[tuple[str, str], ...] = (
    ("conversation", "ghrah.core.conversation"),
    ("end_task", "ghrah.core.end_task"),
    ("load_skill", "ghrah.core.load_skill"),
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
)


def _member_entries() -> list[dict[str, Any]]:
    members: list[dict[str, Any]] = []
    for _key, full_name in _KERNEL_MEMBERS:
        members.append(
            {
                "namespace": "ghrah",
                "name": "core",
                "member": full_name,
                "type": "operation",
                "version": None,
                "ability_type": "kernel",
            }
        )
    for name, full_name in _KERNEL_OPERATION_PACKAGES:
        members.append(
            {
                "namespace": "ghrah",
                "name": name,
                "member": full_name,
                "type": "operation",
                "version": None,
                "ability_type": "kernel",
            }
        )
    for key in _BUILDER_OPERATION_KEYS:
        members.append(
            {
                "namespace": "ghrah",
                "name": "ability_creator",
                "member": f"ghrah.ability_creator.{key}",
                "type": "operation",
                "version": ABILITY_CREATOR_VERSION,
                "ability_type": "external",
            }
        )
    for _key, full_name in _WORKBENCH_SKILL_MEMBERS:
        members.append(
            {
                "namespace": "ghrah",
                "name": "workbench_agent_creator",
                "member": full_name,
                "type": "skill",
                "version": _WORKBENCH_AGENT_CREATOR_VERSION,
                "ability_type": "external",
            }
        )
    return members


#: 模板 ``available_members`` 出厂值：3 个控制/读取成员 + 8 个 shell/fs 内核工具
#: + 15 个构造工具 + 2 个
#: Workbench 开发手册 skill。预装包按版本引用（external）。
BUILDER_MEMBERS: list[dict[str, Any]] = _member_entries()


def builder_template_create_payload() -> dict[str, Any]:
    """ensure 用的模板创建请求体（与 REST ``POST /agent-templates`` 同构）。

    模型端点留空：由 ensure 按 agentconf 端点目录补写（装配层要求必填）；
    ensure 只负责模板就位，不替用户选端点。
    """
    return {
        "metadata": {
            "namespace": BUILDER_TEMPLATE_NAMESPACE,
            "name": BUILDER_TEMPLATE_NAME,
            "title": BUILDER_TEMPLATE_TITLE,
            "description": BUILDER_TEMPLATE_DESCRIPTION,
            "tags": ["ability_creator", "workshop"],
            "icon": "✦",
            "deprecated": False,
        },
        "model": {},
        "prompt": {"system_prompt": _load_prompt()},
        "context_policy": {
            "max_iterations": -1,
            "communication_timeout": 300,
            "window": None,
            "overrides": None,
        },
        "available_members": BUILDER_MEMBERS,
        "permission_request": {
            "auto_approve": [],
            "require_approval_by_default": True,
            "safe_extra_commands": [],
            "safe_extra_sub_commands": None,
        },
        "path_request": [],
    }


#: System Prompt 全文（= ``builder_prompt.md`` 内容；导入时读一次）。
#: 读写分离：改文案只改 md，不动本文件。
BUILDER_SYSTEM_PROMPT: str = _load_prompt()
