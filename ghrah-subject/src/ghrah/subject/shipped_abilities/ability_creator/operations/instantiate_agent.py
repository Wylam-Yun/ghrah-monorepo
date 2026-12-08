# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""用已登记的模板创建并启动业务 Agent。"""

from __future__ import annotations

from typing import Any, Literal

from _shared import port_or_failure, project_id_or_failure, receipt_to_result, success  # type: ignore[import-not-found]
from ghrah.types.results import ActionResult
from pydantic import BaseModel, ConfigDict, Field

PERMISSIONS: dict[str, object] = {"require_hitl": True}
TITLE = "Instantiate Agent"
SUMMARY = (
    "用已登记的模板创建业务 Agent。需要模板的 template_id 与 revision、新 Agent 的名字。"
    "返回 agent_id。会改变项目状态，需要用户确认后调用。"
    "expected_revision 一般不要传：不传时由系统取项目的当前版本，不会因为版本号过期而失败。"
)
TAGS = ["ability_creator", "agent"]
EFFECTS: list[str] = ["project:agent-write"]
TIMEOUT_MS = 120_000


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, description="新 Agent 的显示名")
    template_id: str = Field(min_length=1, description="save_template 返回的模板 id")
    revision: int = Field(ge=1, description="模板修订号")
    expected_revision: int | None = Field(
        default=None,
        ge=0,
        description=(
            "项目版本号，用于防止在过期的项目状态上写入。省略时系统自动取项目当前版本，推荐省略。"
        ),
    )
    desired_state: Literal["running", "stopped"] = Field(
        default="running", description="期望运行态"
    )
    initial_bindings: list[str] | None = Field(
        default=None, description="启动时绑定进模型上下文的成员全名；省略表示全部绑定"
    )


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")

    agent_id: str
    agent_name: str
    runtime_pending: bool = False
    runtime_error: str = ""


async def execute(call: Any, services: Any) -> ActionResult:
    project_id = project_id_or_failure(call)
    if isinstance(project_id, ActionResult):
        return project_id
    port = port_or_failure(services)
    if isinstance(port, ActionResult):
        return port
    args = dict(call.arguments)
    payload: dict[str, Any] = {
        "project_id": project_id,
        "agent": {
            "name": args.get("name", ""),
            "template_id": args.get("template_id", ""),
            "revision": int(args.get("revision") or 0),
            "desired_state": args.get("desired_state") or "running",
            "initial_bindings": args.get("initial_bindings"),
        },
    }
    # 调用方给了版本号才传；不传时下游取项目当前版本。
    # 不能填 0：0 会被当成「以为是第 0 版」去比对，永远冲突。
    if args.get("expected_revision") is not None:
        payload["expected_version"] = int(args["expected_revision"])
    receipt = await port.dispatch("project_add_agent", payload)
    if not isinstance(receipt, dict) or not receipt.get("success"):
        return receipt_to_result(receipt if isinstance(receipt, dict) else {})
    data = receipt.get("data") or {}
    return success(
        {
            "agent_id": str(data.get("agent_id") or ""),
            "agent_name": str(data.get("agent_name") or args.get("name", "")),
            "runtime_pending": bool(data.get("runtime_pending")),
            "runtime_error": str(data.get("runtime_error") or ""),
        }
    )
