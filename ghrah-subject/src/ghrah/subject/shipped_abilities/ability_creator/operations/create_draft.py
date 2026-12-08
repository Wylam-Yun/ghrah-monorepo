# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""新建一个构造草稿：确定包身份（命名空间、名称、版本），后续成员都写进这个草稿。"""

from __future__ import annotations

from typing import Any

from _shared import port_or_failure, receipt_to_result, success  # type: ignore[import-not-found]
from ghrah.types.results import ActionResult
from pydantic import BaseModel, ConfigDict, Field

PERMISSIONS: dict[str, object] = {}
TITLE = "Create Draft"
SUMMARY = (
    "新建一个构造草稿并确定能力包身份（namespace/name/version）。做 Skill 或 Operation "
    "前必须先调用它拿到 draft_id。不能使用保留命名空间 ghrah 和 mcp。"
)
TAGS = ["ability_creator", "draft"]
EFFECTS: list[str] = []
TIMEOUT_MS = 30_000


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    namespace: str = Field(min_length=1, max_length=64, description="包命名空间，如 demo")
    name: str = Field(min_length=1, max_length=64, description="包名，如 triage")
    version: str = Field(default="0.1.0", max_length=32, description="语义化版本 X.Y.Z")
    title: str = Field(default="", max_length=128, description="包的展示名")
    description: str = Field(default="", max_length=1024, description="包的说明")


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    draft_id: str = Field(description="草稿 id，后续所有工具调用都要带上")
    package: dict[str, Any] = Field(description="已确定的包身份")


async def execute(call: Any, services: Any) -> ActionResult:
    port = port_or_failure(services)
    if isinstance(port, ActionResult):
        return port
    receipt = await port.dispatch(
        "ability_creator_draft_create",
        {"package": dict(call.arguments)},
    )
    if not isinstance(receipt, dict) or not receipt.get("success"):
        return receipt_to_result(receipt if isinstance(receipt, dict) else {})
    data = receipt.get("data") or {}
    return success(
        {
            "draft_id": str(data.get("draft_id") or ""),
            "package": data.get("package") or {},
        }
    )
