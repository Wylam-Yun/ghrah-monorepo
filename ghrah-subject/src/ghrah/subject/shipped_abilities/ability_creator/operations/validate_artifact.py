# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""按产物类型校验草稿，返回逐条结果。"""

from __future__ import annotations

from typing import Any

from _shared import port_or_failure, receipt_to_result, success  # type: ignore[import-not-found]
from ghrah.types.results import ActionResult
from pydantic import BaseModel, ConfigDict, Field

PERMISSIONS: dict[str, object] = {}
TITLE = "Validate Artifact"
SUMMARY = (
    "校验草稿里的产物。skill：严格构建 + 成员存在；operation：严格构建 + 入口 ABI 预检 + "
    "成员存在。返回 passed 与逐条 checks；未通过时把 detail 作为失败原因修正后重验。"
)
TAGS = ["ability_creator", "validate"]
EFFECTS: list[str] = []
TIMEOUT_MS = 120_000


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    draft_id: str = Field(min_length=1, description="草稿 id")
    artifact_type: str = Field(description="skill 或 operation")
    member_key: str = Field(default="", max_length=64, description="要检查的成员键")


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    draft_id: str
    artifact_type: str
    passed: bool
    checks: list[dict[str, Any]] = Field(description="每项含 name/ok/detail")


async def execute(call: Any, services: Any) -> ActionResult:
    port = port_or_failure(services)
    if isinstance(port, ActionResult):
        return port
    receipt = await port.dispatch(
        "ability_creator_validate",
        {
            "draft_id": call.arguments.get("draft_id"),
            "artifact_type": call.arguments.get("artifact_type"),
            "member_key": call.arguments.get("member_key"),
        },
    )
    if not isinstance(receipt, dict) or not receipt.get("success"):
        return receipt_to_result(receipt if isinstance(receipt, dict) else {})
    data = receipt.get("data") or {}
    return success(
        {
            "draft_id": str(data.get("draft_id") or ""),
            "artifact_type": str(data.get("artifact_type") or ""),
            "passed": bool(data.get("passed")),
            "checks": data.get("checks") or [],
        }
    )
