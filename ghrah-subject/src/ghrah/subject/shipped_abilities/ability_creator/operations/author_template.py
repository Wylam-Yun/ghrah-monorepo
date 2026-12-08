# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""把 Agent Template Spec 渲染成标准模板请求体。"""

from __future__ import annotations

from typing import Any

from _shared import port_or_failure, receipt_to_result, success  # type: ignore[import-not-found]
from ghrah.types.results import ActionResult
from pydantic import BaseModel, ConfigDict, Field

PERMISSIONS: dict[str, object] = {}
TITLE = "Author Template"
SUMMARY = (
    "把 Agent Template Spec 渲染成标准模板请求体（不保存）。必须包含 ghrah.core.conversation "
    "和 ghrah.core.end_task 两个控制成员，max_iterations 必须是正整数。返回完整请求体，"
    "供用户确认后交给 save_template。"
)
TAGS = ["ability_creator", "template"]
EFFECTS: list[str] = []
TIMEOUT_MS = 30_000


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    metadata: dict[str, Any] = Field(description="namespace/name/title/description/tags")
    model: dict[str, Any] = Field(description="endpoint_name 与可选 model_overrides")
    prompt: dict[str, Any] = Field(description="system_prompt")
    context_policy: dict[str, Any] = Field(description="max_iterations 等上下文策略")
    available_members: list[dict[str, Any]] = Field(
        description="成员引用数组，每项含 namespace/name/member/type/version/ability_type"
    )


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    template: dict[str, Any] = Field(description="标准模板请求体")
    passed: bool
    checks: list[dict[str, Any]] = Field(description="逐条校验结果")


async def execute(call: Any, services: Any) -> ActionResult:
    port = port_or_failure(services)
    if isinstance(port, ActionResult):
        return port
    receipt = await port.dispatch(
        "ability_creator_template_render",
        {"template": dict(call.arguments)},
    )
    if not isinstance(receipt, dict) or not receipt.get("success"):
        return receipt_to_result(receipt if isinstance(receipt, dict) else {})
    data = receipt.get("data") or {}
    return success(
        {
            "template": data.get("template") or {},
            "passed": bool(data.get("passed")),
            "checks": data.get("checks") or [],
        }
    )
