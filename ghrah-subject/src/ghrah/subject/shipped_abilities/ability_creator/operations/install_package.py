# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""把校验通过的草稿安装进实例的安装根。"""

from __future__ import annotations

from typing import Any

from _shared import port_or_failure, receipt_to_result, success  # type: ignore[import-not-found]
from ghrah.types.results import ActionResult
from pydantic import BaseModel, ConfigDict, Field

PERMISSIONS: dict[str, object] = {"require_hitl": True}
TITLE = "Install Package"
SUMMARY = (
    "把校验通过的草稿安装进当前实例。安装会改变实例状态，需要用户确认后调用。"
    "返回包全名、版本、摘要与可直接用于模板的成员引用数组 member_records。"
)
TAGS = ["ability_creator", "package", "install"]
EFFECTS: list[str] = ["ability:install"]
TIMEOUT_MS = 120_000


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    draft_id: str = Field(min_length=1, description="草稿 id")


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    full_name: str = Field(description="包全名，如 demo.triage")
    version: str
    package_digest: str
    already_installed: bool = Field(description="同一版本同内容已装过")
    member_records: list[dict[str, Any]] = Field(
        description="成员引用数组，可直接放进模板的 available_members"
    )


async def execute(call: Any, services: Any) -> ActionResult:
    port = port_or_failure(services)
    if isinstance(port, ActionResult):
        return port
    receipt = await port.dispatch(
        "ability_creator_package_install",
        {"draft_id": call.arguments.get("draft_id")},
    )
    if not isinstance(receipt, dict) or not receipt.get("success"):
        return receipt_to_result(receipt if isinstance(receipt, dict) else {})
    data = receipt.get("data") or {}
    return success(
        {
            "full_name": str(data.get("full_name") or ""),
            "version": str(data.get("version") or ""),
            "package_digest": str(data.get("package_digest") or ""),
            "already_installed": bool(data.get("already_installed")),
            "member_records": data.get("member_records") or [],
        }
    )
