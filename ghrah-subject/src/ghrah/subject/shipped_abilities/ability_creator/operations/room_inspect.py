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
    "读工坊房间的成员名单，每个 agent 成员都带 agent_id。room_id 不填时自动用"
    "当前任务的工坊房间。找被测对象优先用 read_trace（agent_id 不填即读登记的"
    "被测对象），本工具用于看房间里都有谁。只读，不改变任何状态。"
)
TAGS = ["ability_creator", "room"]
EFFECTS: list[str] = []
TIMEOUT_MS = 30_000


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    room_id: str | None = Field(
        default=None,
        description="要查看的房间 id；不填则自动用当前任务的工坊房间",
    )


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
