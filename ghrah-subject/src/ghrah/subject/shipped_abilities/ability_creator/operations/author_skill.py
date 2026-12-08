# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""把 Skill Spec 写成草稿里的 SKILL.md。"""

from __future__ import annotations

from typing import Any

from _shared import port_or_failure, receipt_to_result, success  # type: ignore[import-not-found]
from ghrah.types.results import ActionResult
from pydantic import BaseModel, ConfigDict, Field

PERMISSIONS: dict[str, object] = {}
TITLE = "Author Skill"
SUMMARY = (
    "把已确认的 Skill Spec 写成 skills/<key>/SKILL.md。正文是 Markdown：写适用场景、"
    "执行步骤和期望输出。返回成员全名，供 Agent Template 引用。"
)
TAGS = ["ability_creator", "skill"]
EFFECTS: list[str] = []
TIMEOUT_MS = 30_000


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    draft_id: str = Field(min_length=1, description="create_draft 返回的草稿 id")
    key: str = Field(
        min_length=1,
        max_length=64,
        description="Skill 键，小写字母数字、连字符分段，如 login-triage",
    )
    description: str = Field(
        min_length=1, max_length=1024, description="一句话说明这个 Skill 做什么"
    )
    title: str = Field(default="", max_length=128, description="展示名，留空则用 key")
    tags: list[str] = Field(default_factory=list, max_length=16, description="标签")
    body: str = Field(min_length=1, description="Markdown 正文（不含 frontmatter）")


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    draft_id: str
    path: str = Field(description="草稿内的相对路径")
    member: str = Field(description="成员全名，形如 demo.triage.login-triage")


async def execute(call: Any, services: Any) -> ActionResult:
    port = port_or_failure(services)
    if isinstance(port, ActionResult):
        return port
    receipt = await port.dispatch(
        "ability_creator_skill_write",
        {"draft_id": call.arguments.get("draft_id"), "skill": dict(call.arguments)},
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
