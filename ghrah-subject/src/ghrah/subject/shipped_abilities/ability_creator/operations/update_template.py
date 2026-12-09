# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""修改已登记模板的成员、两轴或提示词，存为新修订。"""

from __future__ import annotations

from typing import Any

from _shared import port_or_failure, receipt_to_result, success  # type: ignore[import-not-found]
from ghrah.types.results import ActionResult
from pydantic import BaseModel, ConfigDict, Field

PERMISSIONS: dict[str, object] = {"require_hitl": True}
TITLE = "Update Template"
SUMMARY = (
    "修改已登记 Agent 模板并存为新修订：加/减 available_members 里的成员、调整成员的 "
    "visible/bind 两轴、改系统提示词都走它。expected_revision 填最近一次读到的修订号；"
    "返回 revision_conflict 说明有人先改了，重读模板拿新修订号再改。"
    "模板改了不影响已创建的 Agent——要生效须再用 recreate_agent 重建。"
    "会改变实例状态，需要用户确认后调用。"
)
TAGS = ["ability_creator", "template"]
EFFECTS: list[str] = ["agent_template:write"]
TIMEOUT_MS = 60_000

#: 可选组：出现了才进 payload（省略 ≠ null），与模板服务的整组替换语义对齐。
_OPTIONAL_GROUPS = (
    "title",
    "description",
    "model",
    "prompt",
    "context_policy",
    "available_members",
)


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    template_id: str = Field(min_length=1, description="save_template 返回的模板 id")
    expected_revision: int = Field(
        ge=1, description="最近一次读到的模板修订号；不一致会被拒绝，重读后再改"
    )
    title: str | None = Field(default=None, description="展示名；省略表示不改")
    description: str | None = Field(default=None, description="说明；省略表示不改")
    model: dict[str, Any] | None = Field(
        default=None, description="整组替换：endpoint_name 与可选 model_overrides；省略表示不改"
    )
    prompt: dict[str, Any] | None = Field(
        default=None, description="整组替换：system_prompt；省略表示不改"
    )
    context_policy: dict[str, Any] | None = Field(
        default=None, description="整组替换：max_iterations 等；省略表示不改"
    )
    available_members: list[dict[str, Any]] | None = Field(
        default=None,
        description=(
            "整组替换：成员引用数组，每项含 namespace/name/member/type/version/ability_type；"
            "省略表示不改。注意是整组替换：要加减成员必须带上完整数组"
        ),
    )


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    template_id: str
    revision: int = Field(description="新修订号")
    is_latest: bool = True


async def execute(call: Any, services: Any) -> ActionResult:
    port = port_or_failure(services)
    if isinstance(port, ActionResult):
        return port
    args = dict(call.arguments)
    payload: dict[str, Any] = {
        "template_id": args.get("template_id"),
        "expected_revision": int(args.get("expected_revision") or 0),
    }
    # 只把出现了的可选组放进 payload：模板服务按「出现的键」整组替换，
    # 缺省的键保持原值；不能转发校验层补进来的 None。
    for group in _OPTIONAL_GROUPS:
        if args.get(group) is not None:
            payload[group] = args[group]
    receipt = await port.dispatch("agent_template_update", payload)
    if not isinstance(receipt, dict) or not receipt.get("success"):
        return receipt_to_result(receipt if isinstance(receipt, dict) else {})
    data = receipt.get("data") or {}
    return success(
        {
            "template_id": str(data.get("template_id") or ""),
            "revision": int(data.get("revision") or 0),
            "is_latest": bool(data.get("is_latest", True)),
        }
    )
