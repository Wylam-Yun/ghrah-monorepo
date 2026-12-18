# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""工坊任务记录的实例级文档存储（sqlite，opaque JSON blob）。

设计要点：

- 存储单元是「文档」而不是任务行：`(project_id, doc_key)` 一行，payload 是
  不透明 JSON。前端 schema 演进（加字段、加快照类型）不需要后端迁移——后端
  不理解 payload 结构，这是刻意的。
- 当前两个文档键：``tasks``（任务索引 + 当前任务指针）与 ``snapshots``
  （每任务的 spec/文件/校验/测试快照）。键集合在单元路由层白名单校验。
- 写是带版本条件的全量替换：前端用内存镜像 + 写穿，每次写把整个文档推过来。
  前端水合时拿到服务端 ``updated_at``，后续写入作为乐观锁版本携带；并发客户端
  必须先读到新版本再合并重写。sqlite 单事务替换保证不会写到一半。
"""

from __future__ import annotations

import json
import sqlite3
import threading
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ghrah.subject.workshop_store.errors import WorkshopVersionConflictError

_SCHEMA = """
CREATE TABLE IF NOT EXISTS workshop_docs (
    project_id TEXT NOT NULL,
    doc_key TEXT NOT NULL,
    payload TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project_id, doc_key)
);
"""


class WorkshopDocStore:
    """线程安全的薄封装：FastAPI 路由在事件循环里调用，sqlite 操作都很小，

    用同步驱动 + 锁即可（实例级单用户量级，犯不上为两行的读写拉异步层）。
    """

    def __init__(self, db_path: Path) -> None:
        db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._db = sqlite3.connect(str(db_path), check_same_thread=False)
        with self._lock:
            self._db.executescript(_SCHEMA)
            self._db.commit()

    def close(self) -> None:
        with self._lock:
            self._db.close()

    def read_documents(self, project_id: str) -> dict[str, dict[str, Any]]:
        """读出项目下全部文档：``{doc_key: {"payload": ..., "updated_at": ...}}``。"""
        with self._lock:
            rows = self._db.execute(
                "SELECT doc_key, payload, updated_at FROM workshop_docs WHERE project_id = ?",
                (project_id,),
            ).fetchall()
        out: dict[str, dict[str, Any]] = {}
        for doc_key, payload, updated_at in rows:
            try:
                parsed = json.loads(payload)
            except ValueError, TypeError:
                continue
            out[doc_key] = {"payload": parsed, "updated_at": updated_at}
        return out

    def write_document(
        self,
        project_id: str,
        doc_key: str,
        payload: Any,
        expected_updated_at: str | None = None,
    ) -> str:
        """全量替换一个文档，返回服务端落库时间（ISO8601 UTC）。

        ``expected_updated_at`` 为 ``None`` 时表示调用方确认目标尚不存在；
        否则必须与服务端当前版本一致，否则抛出 409 冲突而不覆盖数据。
        """
        # 序列化先在锁外做：payload 非法（不可 JSON）时连库都不碰。
        blob = json.dumps(payload, ensure_ascii=False)
        updated_at = datetime.now(UTC).isoformat()
        with self._lock:
            row = self._db.execute(
                "SELECT updated_at FROM workshop_docs WHERE project_id = ? AND doc_key = ?",
                (project_id, doc_key),
            ).fetchone()
            current_updated_at = row[0] if row else None
            if current_updated_at != expected_updated_at:
                raise WorkshopVersionConflictError(current_updated_at) from None
            self._db.execute(
                "INSERT INTO workshop_docs (project_id, doc_key, payload, updated_at) "
                "VALUES (?, ?, ?, ?) "
                "ON CONFLICT (project_id, doc_key) DO UPDATE SET "
                "payload = excluded.payload, updated_at = excluded.updated_at",
                (project_id, doc_key, blob, updated_at),
            )
            self._db.commit()
        return updated_at
