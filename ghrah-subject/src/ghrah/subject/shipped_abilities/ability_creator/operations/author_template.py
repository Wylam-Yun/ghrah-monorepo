# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""把 Agent Template Spec 渲染成标准模板请求体。"""

from __future__ import annotations

from typing import Any

from _shared import (  # type: ignore[import-not-found]
    caller_agent_id,
    caller_project_id,
    port_or_failure,
    receipt_to_result,
    success,
)
from ghrah.types.results import ActionResult
from pydantic import BaseModel, ConfigDict, Field

PERMISSIONS: dict[str, object] = {}
TITLE = "Author Template"
SUMMARY = (
    "把 Agent Template Spec 渲染成标准模板请求体（不保存）。必须包含 ghrah.core.conversation "
    "和 ghrah.core.end_task 两个控制成员，max_iterations 必须是正整数或 -1（默认不限制）。"
    "model.endpoint_name 可以不填，不填就沿用当前 Agent 自己在用的模型端点；"
    "填了则必须是实例里已登记的名字（区分大小写），不存在会被拦下并列出可用的。"
    "返回完整请求体，供用户确认后交给 save_template。"
)
TAGS = ["ability_creator", "template"]
EFFECTS: list[str] = []
TIMEOUT_MS = 30_000


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    metadata: dict[str, Any] = Field(description="namespace/name/title/description/tags")
    model: dict[str, Any] = Field(
        description=(
            "可含 endpoint_name（可省略，省略则沿用当前 Agent 的端点）与可选 model_overrides"
        )
    )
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
    endpoint_inherited: bool = Field(
        default=False, description="端点名是否为沿用当前 Agent 的，而不是调用方给的"
    )


async def execute(call: Any, services: Any) -> ActionResult:
    port = port_or_failure(services)
    if isinstance(port, ActionResult):
        return port
    receipt = await port.dispatch(
        "ability_creator_template_render",
        {
            "template": dict(call.arguments),
            "caller_agent_id": caller_agent_id(call),
            "caller_project_id": caller_project_id(call),
        },
    )
    if not isinstance(receipt, dict) or not receipt.get("success"):
        return receipt_to_result(receipt if isinstance(receipt, dict) else {})
    data = receipt.get("data") or {}
    return success(
        {
            "template": data.get("template") or {},
            "passed": bool(data.get("passed")),
            "checks": data.get("checks") or [],
            "endpoint_inherited": bool(data.get("endpoint_inherited")),
        }
    )
