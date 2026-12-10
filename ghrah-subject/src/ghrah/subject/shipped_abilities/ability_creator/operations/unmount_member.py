# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""把一个成员从 Agent 上卸载，不重启。"""

from __future__ import annotations

from typing import Any

from _shared import (  # type: ignore[import-not-found]
    failure,
    port_or_failure,
    project_id_or_failure,
    success,
)
from ghrah.types.results import ActionResult
from pydantic import BaseModel, ConfigDict, Field

PERMISSIONS: dict[str, object] = {"require_hitl": True}
TITLE = "Unmount Member"
SUMMARY = (
    "把一个成员从一个 Agent 上卸载，不重启、不换 agent_id、对话历史不丢。"
    "下一轮起这个 Agent 不再看到该成员，硬调会被拒；它重启后也不会回来。"
    "只影响这一个 Agent，不删能力包，别的 Agent 不受影响。"
    "返回 status：unmounted 已卸载；already_mounted 本来就没有，没变化。"
    "会改变目标 Agent 的能力，需要用户确认后调用。"
)
TAGS = ["ability_creator", "agent"]
EFFECTS: list[str] = ["project:agent-write"]
TIMEOUT_MS = 60_000

#: 宿主命令名。Agent 正在处理消息时宿主回这个码，调用方稍后重试即可。
BUSY = "agent_busy"


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    agent_id: str = Field(min_length=1, description="要卸载成员的目标 Agent 的 id")
    member: str = Field(min_length=1, description="成员全名，如 wylam.dev_tools.clean_text")
    version: str = Field(min_length=1, description="成员所属包的版本，如 0.1.0")


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: str = Field(description="unmounted / already_mounted")
    member: str


async def execute(call: Any, services: Any) -> ActionResult:
    project_id = project_id_or_failure(call)
    if isinstance(project_id, ActionResult):
        return project_id
    port = port_or_failure(services)
    if isinstance(port, ActionResult):
        return port
    args = dict(call.arguments)
    receipt = await port.dispatch(
        "agent_unmount_member",
        {
            "project_id": project_id,
            "agent_id": str(args.get("agent_id") or ""),
            "member": str(args.get("member") or ""),
            "version": str(args.get("version") or ""),
        },
    )
    if not isinstance(receipt, dict) or not receipt.get("success"):
        code = str(receipt.get("error") or "") if isinstance(receipt, dict) else ""
        detail = receipt.get("error_detail") if isinstance(receipt, dict) else None
        reason = str(detail or code or "host command failed")
        if code == BUSY:
            # 忙不是真失败：带上机器可读的码，让调用方知道该重试。
            return failure(
                "目标 Agent 正在处理消息，暂时不能卸载。等它这一轮结束后用同样的参数再调一次。",
                code=BUSY,
                retry=True,
            )
        return failure(f"卸载失败：{reason}", code=code or "unknown")
    data = receipt.get("data") or {}
    return success(
        {
            "status": str(data.get("status") or ""),
            "member": str(args.get("member") or ""),
        }
    )
