# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""删除一个 Agent 并按模板新修订重建（调优 Agent 模板产物的最后一步）。"""

from __future__ import annotations

from typing import Any

from _shared import (  # type: ignore[import-not-found]
    failure,
    port_or_failure,
    project_id_or_failure,
    receipt_to_result,
    success,
)
from ghrah.types.results import ActionResult
from pydantic import BaseModel, ConfigDict, Field

PERMISSIONS: dict[str, object] = {"require_hitl": True}
TITLE = "Recreate Agent"
SUMMARY = (
    "删除一个已有 Agent 并按指定模板修订重建：Agent 创建时钉在当时的模板修订上，"
    "用 update_template 改了模板之后必须重建才生效。重建会丢掉这个 Agent 的全部对话历史，"
    "新 Agent 以 running 状态启动。会改变项目状态，需要用户确认后调用。"
    "返回新 agent_id；如果旧 Agent 已删除但重建失败，会如实返回 removed_old=true 和失败原因。"
)
TAGS = ["ability_creator", "agent"]
EFFECTS: list[str] = ["project:agent-write"]
TIMEOUT_MS = 120_000


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    agent_id: str = Field(min_length=1, description="要替换掉的旧 Agent 的 id")
    name: str = Field(min_length=1, description="新 Agent 的显示名")
    template_id: str = Field(min_length=1, description="模板 id")
    revision: int = Field(ge=1, description="模板修订号（通常是刚存出来的新修订）")
    initial_bindings: list[str] | None = Field(
        default=None, description="启动时绑定进模型上下文的成员全名；省略表示全部绑定"
    )


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    agent_id: str = Field(description="新 Agent 的 id")
    agent_name: str
    removed_old: bool = Field(description="旧 Agent 是否已删除（成功时恒为 true）")


async def execute(call: Any, services: Any) -> ActionResult:
    project_id = project_id_or_failure(call)
    if isinstance(project_id, ActionResult):
        return project_id
    port = port_or_failure(services)
    if isinstance(port, ActionResult):
        return port
    args = dict(call.arguments)
    old_agent_id = str(args.get("agent_id") or "")
    # 第一步：删旧 Agent。失败直接返回，不继续——宁可不重建，不留「旧的没了新的没来」。
    removed = await port.dispatch(
        "project_remove_agent",
        {"project_id": project_id, "agent_id": old_agent_id, "agent_name": ""},
    )
    if not isinstance(removed, dict) or not removed.get("success"):
        return receipt_to_result(removed if isinstance(removed, dict) else {})
    # 第二步：按模板修订创建新 Agent（payload 形状照 instantiate_agent）。
    added = await port.dispatch(
        "project_add_agent",
        {
            "project_id": project_id,
            "agent": {
                "name": args.get("name", ""),
                "template_id": args.get("template_id", ""),
                "revision": int(args.get("revision") or 0),
                "desired_state": "running",
                "initial_bindings": args.get("initial_bindings"),
            },
        },
    )
    if not isinstance(added, dict) or not added.get("success"):
        # 不隐瞒旧 Agent 已删：调用方要知道实例现在处于「旧的没了、新的没建出来」。
        error = ""
        if isinstance(added, dict):
            error = str(added.get("error") or "")
        return failure(
            error or "host command failed",
            agent_id="",
            removed_old=True,
        )
    data = added.get("data") or {}
    return success(
        {
            "agent_id": str(data.get("agent_id") or ""),
            "agent_name": str(data.get("agent_name") or args.get("name", "")),
            "removed_old": True,
        }
    )
