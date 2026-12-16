# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""按模板新修订原位重建 Agent（保留 agent_id，调优 Agent 模板产物的最后一步）。"""

from __future__ import annotations

from typing import Any

from _shared import (  # type: ignore[import-not-found]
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
    "把一个已有 Agent 按指定模板修订原位重建：Agent 创建时钉在当时的模板修订上，"
    "用 update_template 改了模板之后必须重建才生效。重建保留 agent_id——对话历史、"
    "所在房间和执行轨迹全部保留，只有装配内容换成新修订；Agent 正忙时会被拒绝，"
    "稍后重试即可。会改变项目状态，需要用户确认后调用。"
    "返回 agent_id（与传入相同）；重建失败时旧装配保持原样，如实返回失败原因。"
)
TAGS = ["ability_creator", "agent"]
EFFECTS: list[str] = ["project:agent-write"]
TIMEOUT_MS = 120_000


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    agent_id: str = Field(min_length=1, description="要重建的 Agent 的 id")
    name: str = Field(min_length=1, description="Agent 的显示名（必须与现有名字一致）")
    template_id: str = Field(min_length=1, description="模板 id")
    revision: int = Field(ge=1, description="模板修订号（通常是刚存出来的新修订）")
    initial_bindings: list[str] | None = Field(
        default=None, description="启动时绑定进模型上下文的成员全名；省略表示全部绑定"
    )


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    agent_id: str = Field(description="Agent 的 id（与传入相同：原位重建不换号）")
    agent_name: str
    rebuilt: bool = Field(description="是否已按新修订重建完成")


async def execute(call: Any, services: Any) -> ActionResult:
    project_id = project_id_or_failure(call)
    if isinstance(project_id, ActionResult):
        return project_id
    port = port_or_failure(services)
    if isinstance(port, ActionResult):
        return port
    args = dict(call.arguments)
    agent_id = str(args.get("agent_id") or "")
    rebuilt = await port.dispatch(
        "project_rebuild_agent",
        {
            "project_id": project_id,
            "agent_id": agent_id,
            "agent": {
                "name": args.get("name", ""),
                "template_id": args.get("template_id", ""),
                "revision": int(args.get("revision") or 0),
                "desired_state": "running",
                "initial_bindings": args.get("initial_bindings"),
            },
        },
    )
    if not isinstance(rebuilt, dict) or not rebuilt.get("success"):
        return receipt_to_result(rebuilt if isinstance(rebuilt, dict) else {})
    data = rebuilt.get("data") or {}
    return success(
        {
            "agent_id": str(data.get("agent_id") or agent_id),
            "agent_name": str(data.get("agent_name") or args.get("name", "")),
            "rebuilt": True,
        }
    )
