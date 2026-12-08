# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""把确认过的模板请求体登记进模板库。"""

from __future__ import annotations

from typing import Any

from _shared import port_or_failure, receipt_to_result, success  # type: ignore[import-not-found]
from ghrah.types.results import ActionResult
from pydantic import BaseModel, ConfigDict, Field

PERMISSIONS: dict[str, object] = {"require_hitl": True}
TITLE = "Save Template"
SUMMARY = (
    "把用户确认过的 Agent Template 登记进当前实例的模板库。会改变实例状态，需要用户确认后调用。"
    "返回 template_id 与 revision，供 instantiate_agent 使用。"
)
TAGS = ["ability_creator", "template", "save"]
EFFECTS: list[str] = ["agent_template:write"]
TIMEOUT_MS = 60_000


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    template: dict[str, Any] = Field(description="author_template 返回并经用户确认的模板请求体")


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    template_id: str
    revision: int
    is_latest: bool = True
    metadata: dict[str, Any] = Field(default_factory=dict)


async def execute(call: Any, services: Any) -> ActionResult:
    port = port_or_failure(services)
    if isinstance(port, ActionResult):
        return port
    receipt = await port.dispatch(
        "agent_template_create",
        {"template": dict(call.arguments.get("template") or {})},
    )
    if not isinstance(receipt, dict) or not receipt.get("success"):
        return receipt_to_result(receipt if isinstance(receipt, dict) else {})
    data = receipt.get("data") or {}
    return success(
        {
            "template_id": str(data.get("template_id") or ""),
            "revision": int(data.get("revision") or 0),
            "is_latest": bool(data.get("is_latest", True)),
            "metadata": data.get("metadata") or {},
        }
    )
