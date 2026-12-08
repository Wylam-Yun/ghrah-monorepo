# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""按固定配方在草稿里生成 Operation 源文件。"""

from __future__ import annotations

from typing import Any

from _shared import port_or_failure, receipt_to_result, success  # type: ignore[import-not-found]
from ghrah.types.results import ActionResult
from pydantic import BaseModel, ConfigDict, Field

PERMISSIONS: dict[str, object] = {}
TITLE = "Author Operation"
SUMMARY = (
    "按固定配方生成 operations/<key>.py。只能选已有配方（normalize_text：去掉首尾空白并"
    "合并内部空白），不能自定义代码。返回成员全名，供 Agent Template 引用。"
)
TAGS = ["ability_creator", "operation"]
EFFECTS: list[str] = []
TIMEOUT_MS = 30_000


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    draft_id: str = Field(min_length=1, description="create_draft 返回的草稿 id")
    key: str = Field(
        min_length=1,
        max_length=64,
        description="Operation 键，小写字母开头、下划线分段，如 normalize_title",
    )
    recipe: str = Field(description="固定配方标识；当前可用：normalize_text")
    title: str = Field(min_length=1, max_length=128, description="工具展示名")
    summary: str = Field(
        min_length=1, max_length=512, description="一句话说明；模型据此决定是否调用"
    )
    tags: list[str] = Field(default_factory=list, max_length=16, description="标签")


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    draft_id: str
    path: str
    member: str = Field(description="成员全名，形如 demo.triage.normalize_title")


async def execute(call: Any, services: Any) -> ActionResult:
    port = port_or_failure(services)
    if isinstance(port, ActionResult):
        return port
    receipt = await port.dispatch(
        "ability_creator_operation_write",
        {"draft_id": call.arguments.get("draft_id"), "operation": dict(call.arguments)},
    )
    if not isinstance(receipt, dict) or not receipt.get("success"):
        return receipt_to_result(receipt if isinstance(receipt, dict) else {})
    data = receipt.get("data") or {}
    return success(
        {
            "draft_id": str(data.get("draft_id") or ""),
            "path": str(data.get("path") or ""),
            "member": str(data.get("member") or ""),
        }
    )
