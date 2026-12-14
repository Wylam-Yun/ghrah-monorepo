# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""在草稿里生成 Operation 源文件：固定配方或 custom 函数体。"""

from __future__ import annotations

from typing import Any

from _shared import port_or_failure, receipt_to_result, success  # type: ignore[import-not-found]
from ghrah.types.results import ActionResult
from pydantic import BaseModel, ConfigDict, Field

PERMISSIONS: dict[str, object] = {}
TITLE = "Author Operation"
SUMMARY = (
    "在草稿里生成 operations/<key>.py。recipe 填固定配方（normalize_text）或 custom；"
    "custom 时必须提供 code 函数体，要求 Input/Output 模型与 async execute(call, services) 三要素，"
    "import 限白名单（ghrah/pydantic/纯计算标准库），模块级只允许 import/类/函数/赋值，"
    "execute 必须返回 ActionResult(ActionOutcome.SUCCESS, {...}) 信封（不是 Output 模型）。"
    "返回成员全名，供 Agent Template 引用。"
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
    recipe: str = Field(description="配方标识：normalize_text 或 custom")
    title: str = Field(min_length=1, max_length=128, description="工具展示名")
    summary: str = Field(
        min_length=1, max_length=512, description="一句话说明；模型据此决定是否调用"
    )
    code: str | None = Field(
        default=None,
        max_length=65536,
        description=(
            "custom 配方的函数体源码；recipe 为 custom 时必填。"
            "须含 Input/Output 类与 async def execute(call, services)，"
            "import 限白名单，模块级只允许 import/类/函数/赋值，"
            "execute 返回 ActionResult(ActionOutcome.SUCCESS, {...}) 信封"
        ),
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
