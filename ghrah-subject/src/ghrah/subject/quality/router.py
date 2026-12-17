# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""质量检查 REST 路由。

挂在 Observer FastAPI app 的 ``/api/v1/quality`` 下。领域层
:class:`ghrah.subject.quality.service.QualityCheckService` 是判定与任务状态的权威；
这里只做三件事：参数收窄、领域模型 → wire 视图的转换、领域错误 → HTTP 语义。

任务执行在服务进程内异步进行，创建与查询都是短请求；``POST /tasks`` 默认
``auto_start=false``，等页面显式点「启动」再进入执行。
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, status
from ghrah.protocol.quality_control import (
    QualityCheckHandleView,
    QualityCheckReportView,
    QualityCheckStatusView,
    QualityCheckSummaryView,
)
from pydantic import BaseModel, ConfigDict, Field

from ghrah.subject.ability_creator.service import CreatorError, resolve_draft_directory
from ghrah.subject.quality.config import QualityHttpConfig
from ghrah.subject.quality.errors import QualityCheckError
from ghrah.subject.quality.locate import locate_ability_package
from ghrah.subject.quality.models import (
    Budget,
    CheckReport,
    CheckStatus,
    CheckSummary,
    QualityCheckHandle,
)
from ghrah.subject.quality.service import QualityCheckService, QualityCheckSettings

__all__ = ["create_router"]

_STATUS_BY_CODE: dict[str, int] = {
    "invalid_request": status.HTTP_400_BAD_REQUEST,
    "invalid_input": status.HTTP_400_BAD_REQUEST,
    "not_found": status.HTTP_404_NOT_FOUND,
    "not_ready": status.HTTP_409_CONFLICT,
    "budget_exceeded": status.HTTP_409_CONFLICT,
    "unavailable": status.HTTP_503_SERVICE_UNAVAILABLE,
    "engine_failure": status.HTTP_500_INTERNAL_SERVER_ERROR,
    "invalid_report": status.HTTP_500_INTERNAL_SERVER_ERROR,
}
"""领域错误码 → HTTP 状态；未列出的码按 500 处理（本模块缺陷，不应正常出现）。"""


class CreateTaskBody(BaseModel):
    """创建检查任务的请求体；未知字段一律拒绝，避免"静默忽略参数"。

    ``package``（绝对路径）、``ability``（已安装身份）和 ``draft_id``（工坊草稿）
    三选一，由服务端定位需要检查的能力包。
    """

    model_config = ConfigDict(extra="forbid")

    package: str | None = None
    ability: str | None = None
    ability_version: str | None = None
    draft_id: str | None = None
    skill: str | None = None
    project_id: str | None = None
    model_endpoint: str | None = None
    max_turns: int | None = Field(default=None, ge=1)
    max_tool_calls: int | None = Field(default=None, ge=0)
    timeout_s: int | None = Field(default=None, ge=1)
    auto_start: bool = False


def _budget(body: CreateTaskBody) -> Budget | None:
    """把请求里的预算覆盖转成领域预算；三项都没给时返回 ``None`` 表示用默认值。"""

    if body.max_turns is None and body.max_tool_calls is None and body.timeout_s is None:
        return None
    overrides: dict[str, int] = {}
    if body.max_turns is not None:
        overrides["max_turns"] = body.max_turns
    if body.max_tool_calls is not None:
        overrides["max_tool_calls"] = body.max_tool_calls
    if body.timeout_s is not None:
        overrides["timeout_s"] = body.timeout_s
    return Budget(**overrides)


def _http_error(exc: QualityCheckError) -> HTTPException:
    """领域错误 → HTTP 错误；``detail`` 同时给机器判据（``code``）与人可读说明。"""

    return HTTPException(
        status_code=_STATUS_BY_CODE.get(exc.code, status.HTTP_500_INTERNAL_SERVER_ERROR),
        detail={"code": exc.code, "detail": str(exc)},
    )


async def _call(function: Callable[..., Awaitable[Any]], *args: Any, **kwargs: Any) -> Any:
    """执行领域调用，把 :class:`QualityCheckError` 映射成 HTTP 语义。"""

    try:
        return await function(*args, **kwargs)
    except QualityCheckError as exc:
        raise _http_error(exc) from exc


def _resolve_package(
    body: CreateTaskBody, ability_roots: tuple[Path, ...], draft_root: Path | None
) -> str:
    """将唯一指定的能力包来源解析成目录，定位失败时返回对应 HTTP 错误。"""

    sources = (body.package, body.ability, body.draft_id)
    if sum(value is not None for value in sources) != 1:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "code": "invalid_request",
                "detail": "package、ability 与 draft_id 必须且只能提供一项",
            },
        )
    if body.package is not None:
        return body.package
    if body.draft_id is not None:
        if draft_root is None:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail={"code": "unavailable", "detail": "构造草稿目录未配置"},
            )
        try:
            draft = resolve_draft_directory(draft_root, body.draft_id)
        except CreatorError as exc:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={"code": exc.code, "detail": exc.message},
            ) from exc
        if (draft / "ability.yaml").is_symlink():
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={"code": "invalid_input", "detail": "草稿定义文件不能是符号链接"},
            )
        return str(draft)
    assert body.ability is not None
    try:
        located = locate_ability_package(
            body.ability,
            body.ability_version,
            ability_roots=ability_roots,
        )
    except QualityCheckError as exc:
        raise _http_error(exc) from exc
    return str(located)


def _handle_payload(handle: QualityCheckHandle) -> dict[str, Any]:
    """句柄 → wire 视图。"""

    view = QualityCheckHandleView.model_validate(handle.model_dump())
    return view.model_dump(mode="json", by_alias=True)


def _status_payload(current: CheckStatus) -> dict[str, Any]:
    """运行态 → wire 视图（``owner_host`` / ``heartbeat_at`` 是进程内部字段）。"""

    view = QualityCheckStatusView.model_validate(
        current.model_dump(exclude={"owner_host", "heartbeat_at"}),
    )
    return view.model_dump(mode="json", by_alias=True)


def _summary_payload(summary: CheckSummary) -> dict[str, Any]:
    """列表摘要 → wire 视图（租约字段不出现在 wire 契约里）。"""

    view = QualityCheckSummaryView.model_validate(
        summary.model_dump(exclude={"owner_pid", "started_at", "heartbeat_at"}),
    )
    return view.model_dump(mode="json", by_alias=True)


def _report_payload(report: CheckReport) -> dict[str, Any]:
    """报告 → wire 视图；``counts.pass`` 走别名，与 ``report.yaml`` 同形。"""

    view = QualityCheckReportView.model_validate(report.model_dump())
    return view.model_dump(mode="json", by_alias=True)


def create_router(
    service: QualityCheckService | None = None,
    *,
    config: QualityHttpConfig | None = None,
    project_store: Any | None = None,
    ability_roots: tuple[Path, ...] = (),
    draft_root: Path | None = None,
) -> APIRouter:
    """构造质量检查路由；测试可注入 service 与配置。

    Args:
        service: 质量检查服务实例；``None`` 时用 ``config`` 构造默认服务
        config: HTTP 层配置；``None`` 时读环境变量
        project_store: Project 存储端口；装配了就在创建时校验 ``project_id`` 存在
        ability_roots: 解析 ``ability`` 身份用的用户安装根（``<root>/<ns>/<name>/<ver>``）
        draft_root: 解析工坊草稿 id 的实例草稿根目录

    Returns:
        挂在 ``/api/v1/quality`` 下的路由
    """

    resolved_config = config or QualityHttpConfig.from_env()
    resolved = service or QualityCheckService(
        settings=QualityCheckSettings(
            default_model_endpoint=resolved_config.model_endpoint,
            agentconf_db_path=resolved_config.agentconf_db_path,
            max_attempts=resolved_config.max_attempts,
        )
    )

    def root_of(root: str | None) -> str:
        """查询根：请求里给了就用请求的，否则用配置默认值。"""

        return root or str(resolved_config.root)

    async def ensure_project(project_id: str | None) -> None:
        """校验 Project 存在；没有装配 project_store 时（如本地 dev app）直接放行。"""

        if project_id is None or project_store is None:
            return
        project = await project_store.get(project_id)
        if project is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={"code": "not_found", "detail": f"Project 不存在: {project_id}"},
            )

    router = APIRouter(prefix="/api/v1/quality", tags=["quality"])

    @router.get("/config")
    async def get_config() -> dict[str, Any]:
        """返回 HTTP 层配置：任务库根目录与恢复重试上限。"""

        return {
            "root": str(resolved_config.root),
            "max_attempts": resolved_config.max_attempts,
        }

    @router.get("/tasks")
    async def list_tasks(
        limit: int = 50,
        cursor: str | None = None,
        root: str | None = None,
        project_id: str | None = None,
    ) -> dict[str, Any]:
        """列出根下的检查任务（创建时间降序，游标分页）；给了 ``project_id`` 就只返回该 Project。"""

        page = await _call(
            resolved.list,
            root=root_of(root),
            limit=limit,
            cursor=cursor,
            project_id=project_id,
        )
        return {
            "items": [_summary_payload(item) for item in page.items],
            "next_cursor": page.next_cursor,
            "has_more": page.has_more,
        }

    @router.post("/tasks", status_code=status.HTTP_201_CREATED)
    async def create_task(body: CreateTaskBody) -> dict[str, Any]:
        """检查能力包或工坊草稿；``auto_start=false`` 只创建任务。"""

        await ensure_project(body.project_id)
        handle = await _call(
            resolved.create,
            root=resolved_config.root,
            package=_resolve_package(body, ability_roots, draft_root),
            skill=body.skill,
            project_id=body.project_id,
            model_endpoint=body.model_endpoint,
            budget=_budget(body),
            auto_start=body.auto_start,
        )
        return _handle_payload(handle)

    @router.get("/tasks/{check_id}")
    async def get_task(check_id: str, root: str | None = None) -> dict[str, Any]:
        """查询任务运行态。"""

        current = await _call(resolved.status, root=root_of(root), check_id=check_id)
        return _status_payload(current)

    @router.post("/tasks/{check_id}/start", status_code=status.HTTP_202_ACCEPTED)
    async def start_task(check_id: str) -> dict[str, Any]:
        """启动一条待启动（或被中断）的任务；failed 任务从头重试；已完成的任务返回 409。"""

        current = await _call(resolved.start, root=resolved_config.root, check_id=check_id)
        return _status_payload(current)

    @router.post("/tasks/{check_id}/cancel", status_code=status.HTTP_202_ACCEPTED)
    async def cancel_task(check_id: str) -> dict[str, Any]:
        """结束一条待启动/排队/执行中的任务；已结束的任务返回 409。"""

        current = await _call(resolved.cancel, root=resolved_config.root, check_id=check_id)
        return _status_payload(current)

    @router.get("/tasks/{check_id}/report")
    async def get_report(check_id: str) -> dict[str, Any]:
        """读取准入报告；任务未完成时返回 409。"""

        report = await _call(resolved.result, root=resolved_config.root, check_id=check_id)
        return _report_payload(report)

    return router
