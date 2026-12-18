# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""WorkshopStoreControlUnit：能力工坊任务记录的服务端存储 REST 面。

背景：工坊任务记录（任务索引 + 每任务快照）此前只存浏览器 localStorage，
换浏览器/清缓存即丢。本单元把记录本体挪到实例服务端（sqlite opaque blob），
前端改为内存镜像 + 写穿。路由保持薄：鉴权、键白名单、错误映射在这里；
存储实现全部在 :class:`WorkshopDocStore`。
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request

from ghrah.subject.runtime.service_keys import OBSERVER_ENDPOINT
from ghrah.subject.unit.base import RouteSpec, SubjectUnit, UnitMeta
from ghrah.subject.units.ability_control import AbilityApiError, _authorized
from ghrah.subject.workshop_store import WorkshopDocStore
from ghrah.subject.workshop_store.errors import WorkshopVersionConflictError

logger = logging.getLogger(__name__)

__all__ = ["WorkshopStoreControlUnit", "build_workshop_store_router"]

#: 文档键白名单（零隐式：不在名单里的键直接拒绝，不静默开辟新文档）。
#: tasks = 任务索引 + 当前任务指针；snapshots = 每任务的过程快照。
DOC_KEYS: frozenset[str] = frozenset({"tasks", "snapshots"})


class WorkshopStoreControlUnit(SubjectUnit):
    """工坊记录存储单元：实例级资源，无命令面，只有 REST。"""

    def __init__(self, config: Any) -> None:
        self._config = config
        self._ctx: Any | None = None
        self._store: WorkshopDocStore | None = None
        self._meta = UnitMeta(name="workshop_store_control", routes=RouteSpec())

    @property
    def meta(self) -> UnitMeta:
        return self._meta

    @property
    def store(self) -> WorkshopDocStore:
        if self._store is None:
            raise RuntimeError("WorkshopStoreControlUnit has not been initialized.")
        return self._store

    async def init(self, ctx: Any) -> None:
        self._ctx = ctx
        db_path = getattr(getattr(self._config, "persistence", None), "db_path", "")
        # 与实例主库相邻落库：跟随实例数据根的整体迁移/备份。
        store_path = Path(db_path).parent / "workshop-store.sqlite3"
        self._store = WorkshopDocStore(store_path)
        endpoint = ctx.get(OBSERVER_ENDPOINT.name)
        if endpoint is not None:
            endpoint.app.include_router(build_workshop_store_router(config=self._config, unit=self))
        logger.info("workshop store mounted (db=%s)", store_path)

    async def stop(self) -> None:
        if self._store is not None:
            self._store.close()
        self._store = None
        self._ctx = None


def _guard(request: Request, config: Any) -> None:
    """与能力工坊同一套鉴权：开关 + 回环/Bearer。"""
    if not getattr(config, "observer_http_api_enabled", False):
        raise AbilityApiError("capability_unavailable", "观测端 HTTP API 未启用")
    if not _authorized(request, config):
        raise AbilityApiError("access_denied", "非回环请求需要有效 Bearer token")


def build_workshop_store_router(*, config: Any, unit: WorkshopStoreControlUnit) -> APIRouter:
    """构造工坊记录存储路由（前缀 ``/api/v1/workshop-store``）。"""
    router = APIRouter(prefix="/api/v1/workshop-store")

    @router.get("/{project_id}/documents")
    async def _read_all(request: Request, project_id: str) -> dict:
        """一次性水合读取：返回项目下全部文档及服务端落库时间。"""
        _guard(request, config)
        return {"documents": unit.store.read_documents(project_id)}

    @router.put("/{project_id}/documents/{doc_key}")
    async def _write_one(request: Request, project_id: str, doc_key: str) -> dict:
        """全量替换一个文档。payload 不透明：后端不解析结构，schema 演进免迁移。"""
        _guard(request, config)
        if doc_key not in DOC_KEYS:
            raise AbilityApiError("invalid_request", f"未知文档键: {doc_key!r}")
        body = await request.json()
        if not isinstance(body, dict) or "payload" not in body:
            raise AbilityApiError("invalid_request", "body 需要 payload 字段")
        expected_updated_at = body.get("expected_updated_at")
        if expected_updated_at is not None and not isinstance(expected_updated_at, str):
            raise AbilityApiError("invalid_request", "expected_updated_at 必须是字符串")
        try:
            updated_at = unit.store.write_document(
                project_id,
                doc_key,
                body["payload"],
                expected_updated_at,
            )
        except WorkshopVersionConflictError as error:
            raise AbilityApiError(
                "conflict",
                "工坊文档已被其他客户端更新，请重新读取后合并",
                detail={"updated_at": error.current_updated_at},
            ) from error
        return {"doc_key": doc_key, "updated_at": updated_at}

    return router
