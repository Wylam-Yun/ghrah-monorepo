# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""把一个成员挂载到运行中的 Agent 上，不重启。"""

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
TITLE = "Mount Member"
SUMMARY = (
    "把一个成员（Operation 或 Skill）挂载到一个已有 Agent 上，不重启、不换 agent_id、"
    "对话历史不丢，下一轮就能用。给业务 Agent 加能力用它，不要用 recreate_agent。"
    "agent_id 填目标 Agent 的 id；member 填成员全名（install_package 或 author_* 返回的）；"
    "version 填成员所属包的版本。bind 省略表示绑定进模型上下文（下一轮直接能调），"
    "传 false 表示只可见、Agent 要用 search_tools 才能发现。"
    "返回 status：mounted 已挂载并绑定；mounted_unbound 已挂载未绑定；"
    "already_mounted 本来就在，没变化；offline 目标 Agent 没在运行，已落库，它下次启动生效。"
    "会改变目标 Agent 的能力，需要用户确认后调用。"
)
TAGS = ["ability_creator", "agent"]
EFFECTS: list[str] = ["project:agent-write"]
TIMEOUT_MS = 60_000

#: 宿主命令名。Agent 正在处理消息时宿主回这个码，调用方稍后重试即可。
BUSY = "agent_busy"


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    agent_id: str = Field(min_length=1, description="要挂载到的目标 Agent 的 id")
    member: str = Field(
        min_length=1,
        description=(
            "成员全名，如 wylam.dev_tools.clean_text；用 install_package 或 author_* 返回的那个"
        ),
    )
    version: str = Field(min_length=1, description="成员所属包的版本，如 0.1.0")
    bind: bool = Field(
        default=True,
        description=(
            "是否绑定进模型上下文。true 下一轮直接能调；false 只可见，要用 search_tools 发现"
        ),
    )


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: str = Field(description="mounted / mounted_unbound / already_mounted / offline")
    member: str


def _reason(receipt: dict[str, Any]) -> str:
    """从宿主回执里取给人看的原因。"""
    detail = receipt.get("error_detail")
    if detail:
        return str(detail)
    return str(receipt.get("error") or "host command failed")


async def execute(call: Any, services: Any) -> ActionResult:
    project_id = project_id_or_failure(call)
    if isinstance(project_id, ActionResult):
        return project_id
    port = port_or_failure(services)
    if isinstance(port, ActionResult):
        return port
    args = dict(call.arguments)
    receipt = await port.dispatch(
        "agent_mount_member",
        {
            "project_id": project_id,
            "agent_id": str(args.get("agent_id") or ""),
            "member": str(args.get("member") or ""),
            "version": str(args.get("version") or ""),
            "bind": args.get("bind", True) is not False,
        },
    )
    if not isinstance(receipt, dict) or not receipt.get("success"):
        reason = _reason(receipt if isinstance(receipt, dict) else {})
        code = str(receipt.get("error") or "") if isinstance(receipt, dict) else ""
        if code == BUSY:
            # 忙不是真失败：带上机器可读的码，让调用方知道该重试而不是改走重建。
            return failure(
                "目标 Agent 正在处理消息，暂时不能挂载。等它这一轮结束后用同样的参数再调一次，"
                "不要改用 recreate_agent。",
                code=BUSY,
                retry=True,
            )
        return failure(f"挂载失败：{reason}", code=code or "unknown")
    data = receipt.get("data") or {}
    return success(
        {
            "status": str(data.get("status") or ""),
            "member": str(args.get("member") or ""),
        }
    )
