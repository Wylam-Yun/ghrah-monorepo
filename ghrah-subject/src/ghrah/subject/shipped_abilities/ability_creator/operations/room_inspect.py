# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""读房间成员名单：把每个 agent 成员的名字换成稳定的 agent_id。"""

from __future__ import annotations

from typing import Any

from _shared import (  # type: ignore[import-not-found]
    caller_project_id,
    port_or_failure,
    receipt_to_result,
    success,
)
from ghrah.types.results import ActionResult
from pydantic import BaseModel, ConfigDict, Field

PERMISSIONS: dict[str, object] = {}
TITLE = "Room Inspect"
SUMMARY = (
    "读同一个项目里某个房间的成员名单。每个 agent 成员都带 agent_id，"
    "read_trace 直接用这个 id 读轨迹，不要拿名字当 id 去查。"
    "找被测对象（测试 Agent 或业务 Agent）先看房间成员。只读，不改变任何状态。"
)
TAGS = ["ability_creator", "room"]
EFFECTS: list[str] = []
TIMEOUT_MS = 30_000


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    room_id: str = Field(min_length=1, description="要查看的房间 id")


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    room_id: str
    members: list[dict[str, Any]] = Field(description="成员列表；agent 成员带 agent_id")
    count: int


async def execute(call: Any, services: Any) -> ActionResult:
    port = port_or_failure(services)
    if isinstance(port, ActionResult):
        return port
    args = dict(call.arguments)
    payload: dict[str, Any] = {
        "room_id": args.get("room_id"),
        "caller_project_id": caller_project_id(call),
    }
    receipt = await port.dispatch("ability_creator_room_inspect", payload)
    if not isinstance(receipt, dict) or not receipt.get("success"):
        return receipt_to_result(receipt if isinstance(receipt, dict) else {})
    data = receipt.get("data") or {}
    return success(
        {
            "room_id": str(data.get("room_id") or ""),
            "members": data.get("members") or [],
            "count": int(data.get("count") or 0),
        }
    )
