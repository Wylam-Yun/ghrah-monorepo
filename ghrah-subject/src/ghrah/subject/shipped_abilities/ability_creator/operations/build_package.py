# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""用构建器把草稿构建成标准能力包。"""

from __future__ import annotations

from typing import Any

from _shared import port_or_failure, receipt_to_result, success  # type: ignore[import-not-found]
from ghrah.types.results import ActionResult
from pydantic import BaseModel, ConfigDict, Field

PERMISSIONS: dict[str, object] = {}
TITLE = "Build Package"
SUMMARY = (
    "用 ghrah 的标准构建器处理草稿：生成 ability.yaml 的 members 索引。写完所有成员后、"
    "安装之前调用一次。"
)
TAGS = ["ability_creator", "package"]
EFFECTS: list[str] = []
TIMEOUT_MS = 120_000


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    draft_id: str = Field(min_length=1, description="草稿 id")


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    draft_id: str
    changed: bool
    files: list[str] = Field(description="草稿内的文件清单")


async def execute(call: Any, services: Any) -> ActionResult:
    port = port_or_failure(services)
    if isinstance(port, ActionResult):
        return port
    receipt = await port.dispatch(
        "ability_creator_package_build",
        {"draft_id": call.arguments.get("draft_id")},
    )
    if not isinstance(receipt, dict) or not receipt.get("success"):
        return receipt_to_result(receipt if isinstance(receipt, dict) else {})
    data = receipt.get("data") or {}
    return success(
        {
            "draft_id": str(data.get("draft_id") or ""),
            "changed": bool(data.get("changed")),
            "files": data.get("files") or [],
        }
    )
