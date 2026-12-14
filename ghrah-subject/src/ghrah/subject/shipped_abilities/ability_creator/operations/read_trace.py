# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""读某个 Agent 的执行轨迹（轮次列表或单轮节点明细）。"""

from __future__ import annotations

from typing import Any

from _shared import (  # type: ignore[import-not-found]
    caller_agent_id,
    caller_project_id,
    port_or_failure,
    receipt_to_result,
    success,
)
from ghrah.types.results import ActionResult
from pydantic import BaseModel, ConfigDict, Field

PERMISSIONS: dict[str, object] = {}
TITLE = "Read Trace"
SUMMARY = (
    "读被测 Agent 的执行轨迹：不给 turn_id 时列出最近的轮次，给了 turn_id 时"
    "读那一轮的节点明细（调了哪些工具、返回值是什么、回复了什么）。"
    "agent_id 不填时自动读当前任务的被测对象（测试 Agent 或刚创建的业务 Agent，"
    "系统登记的，不用猜）；也可以显式填 32 位 agent_id 或 Agent 名字。"
    "判定测试用例时必须用它读被测 Agent 的轨迹逐条核对，读不到轨迹不能算通过。"
    "只读，不改变任何状态。"
)
TAGS = ["ability_creator", "trace"]
EFFECTS: list[str] = []
TIMEOUT_MS = 30_000


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    agent_id: str | None = Field(
        default=None,
        description=(
            "被测 Agent：不填则自动用当前任务登记的被测对象（推荐）；"
            "也可填 32 位 agent_id 或 Agent 名字"
        ),
    )
    turn_id: str | None = Field(
        default=None,
        description="轮次 id；给了就读该轮的节点明细，不给就列最近的轮次",
    )
    limit: int = Field(
        default=5,
        ge=1,
        le=20,
        description="列轮次时是轮次条数，读明细时是节点条数",
    )


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    turns: list[dict[str, Any]] | None = Field(
        default=None, description="list 模式：最近的轮次，新到旧"
    )
    turn: dict[str, Any] | None = Field(
        default=None, description="detail 模式：该轮的视图（含统计）"
    )
    nodes: list[dict[str, Any]] | None = Field(
        default=None, description="detail 模式：该轮的节点明细"
    )


async def execute(call: Any, services: Any) -> ActionResult:
    port = port_or_failure(services)
    if isinstance(port, ActionResult):
        return port
    args = dict(call.arguments)
    payload: dict[str, Any] = {
        "agent_id": args.get("agent_id"),
        "limit": int(args.get("limit") or 5),
        "caller_project_id": caller_project_id(call),
        "caller_agent_id": caller_agent_id(call),
    }
    # agent_id 允许缺席：宿主按当前任务登记的被测对象代填。
    if args.get("turn_id") is not None:
        payload["turn_id"] = args["turn_id"]
    receipt = await port.dispatch("ability_creator_trace_read", payload)
    if not isinstance(receipt, dict) or not receipt.get("success"):
        return receipt_to_result(receipt if isinstance(receipt, dict) else {})
    data = receipt.get("data") or {}
    result: dict[str, Any] = {}
    if data.get("turns") is not None:
        result["turns"] = data["turns"]
    if data.get("turn") is not None:
        result["turn"] = data["turn"]
    if data.get("nodes") is not None:
        result["nodes"] = data["nodes"]
    return success(result)
