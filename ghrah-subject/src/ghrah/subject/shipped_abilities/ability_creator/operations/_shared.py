# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""ability_creator 共用：身份校验、宿主命令端口取用与回执转换。"""

from __future__ import annotations

from typing import Any

from ghrah.ability.execution.execution_services import HOST_COMMAND_PORT
from ghrah.types.results import ActionOutcome, ActionResult

IDENTITY_NOT_BOUND = "trusted project identity is not bound"
PORT_NOT_WIRED = (
    "host command port is not wired — ability_creator requires a "
    "Subject host (CoreUnit with ctx.serial) and a matching host_command_grants entry"
)


def project_id_or_failure(call: Any) -> str | ActionResult:
    """从受信身份取 project_id；缺席时返回 FAILURE。"""
    project_id = getattr(getattr(call, "identity", None), "project_id", "") or ""
    if not project_id:
        return ActionResult(
            outcome=ActionOutcome.FAILURE,
            data={"error": IDENTITY_NOT_BOUND},
        )
    return project_id


def caller_agent_id(call: Any) -> str:
    """调用方 Agent 的稳定标识，取自受信身份而不是工具参数。

    模型在工具参数里填不了这个值，所以宿主可以拿它去读「这个 Agent 在用哪个
    模型端点」。读不到时返回空串，由宿主决定怎么兜底。
    """
    return getattr(getattr(call, "identity", None), "agent", "") or ""


def caller_project_id(call: Any) -> str:
    """调用方所在项目的标识，同样取自受信身份；读不到时返回空串。"""
    return getattr(getattr(call, "identity", None), "project_id", "") or ""


def port_or_failure(services: Any) -> Any | ActionResult:
    """取 HOST_COMMAND_PORT；未接线时返回 FAILURE（不抛异常）。"""
    port = services.get(HOST_COMMAND_PORT) if services is not None else None
    if port is None:
        return ActionResult(
            outcome=ActionOutcome.FAILURE,
            data={"error": PORT_NOT_WIRED},
        )
    return port


def is_failure(value: Any) -> bool:
    """判断 ``project_id_or_failure`` / ``port_or_failure`` 的返回是不是 FAILURE 结果。

    这两个函数失败时直接返回一个 ``ActionResult``。包内 Operation 不要为了做这个
    判断去 import ``ghrah.types``：Subject 不得依赖 Core 命名空间，模块边界守卫
    按文件计这类 import，且基线只降不升。

    Args:
        value: 上述两个函数的返回值。

    Returns:
        是 FAILURE 结果时为 ``True``；拿到正常值（项目 id、命令端口）时为 ``False``。
    """
    return isinstance(value, ActionResult)


def receipt_to_result(
    receipt: dict[str, Any], *, ok_data: dict[str, Any] | None = None
) -> ActionResult:
    """把 Subject 命令回执转成 ActionResult。"""
    if not isinstance(receipt, dict) or not receipt.get("success"):
        error = ""
        if isinstance(receipt, dict):
            error = str(receipt.get("error") or "")
        return ActionResult(
            outcome=ActionOutcome.FAILURE,
            data={"error": error or "host command failed"},
        )
    data = ok_data if ok_data is not None else (receipt.get("data") or {})
    return ActionResult(outcome=ActionOutcome.SUCCESS, data=data)


def failure(message: str, **extra: Any) -> ActionResult:
    """构造带固定文案的 FAILURE 结果。"""
    return ActionResult(outcome=ActionOutcome.FAILURE, data={"error": message, **extra})


def success(data: dict[str, Any]) -> ActionResult:
    """构造 SUCCESS 结果。"""
    return ActionResult(outcome=ActionOutcome.SUCCESS, data=data)
