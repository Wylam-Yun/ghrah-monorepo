# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""工坊记录服务端存储：文档 CRUD、项目隔离、键白名单、opaque payload、鉴权。"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from ghrah.subject.config import SubjectConfig
from ghrah.subject.units.ability_control import register_ability_control_error_handlers
from ghrah.subject.units.workshop_store_control import (
    WorkshopStoreControlUnit,
    build_workshop_store_router,
)
from ghrah.subject.workshop_store import WorkshopDocStore, WorkshopVersionConflictError


def _client(tmp_path: Path, *, api_enabled: bool = True) -> TestClient:
    config = SubjectConfig(
        ability_source="builtin",
        observer_http_api_enabled=api_enabled,
        db_path=str(tmp_path / "subject.db"),
    )
    store = WorkshopDocStore(tmp_path / "workshop-store.sqlite3")
    unit = SimpleNamespace(store=store)
    app = FastAPI()
    app.include_router(build_workshop_store_router(config=config, unit=unit))
    register_ability_control_error_handlers(app)
    return TestClient(app)


def test_read_empty_project_returns_no_documents(tmp_path):
    client = _client(tmp_path)
    response = client.get("/api/v1/workshop-store/p1/documents")
    assert response.status_code == 200
    assert response.json() == {"documents": {}}


def test_write_then_read_roundtrip_preserves_opaque_payload(tmp_path):
    client = _client(tmp_path)
    payload = {
        "version": 2,
        "currentTaskId": "t1",
        "tasks": {"t1": {"title": "嵌套结构原样保留", "nested": {"list": [1, 2, None]}}},
    }
    write = client.put(
        "/api/v1/workshop-store/p1/documents/tasks",
        json={"payload": payload},
    )
    assert write.status_code == 200
    assert write.json()["doc_key"] == "tasks"
    assert write.json()["updated_at"]

    read = client.get("/api/v1/workshop-store/p1/documents")
    assert read.status_code == 200
    documents = read.json()["documents"]
    assert documents["tasks"]["payload"] == payload
    assert documents["tasks"]["updated_at"] == write.json()["updated_at"]


def test_write_is_full_replace_with_expected_version(tmp_path):
    client = _client(tmp_path)
    write = client.put(
        "/api/v1/workshop-store/p1/documents/tasks",
        json={"payload": {"tasks": {"t1": {}, "t2": {}}}, "expected_updated_at": None},
    )
    write_again = client.put(
        "/api/v1/workshop-store/p1/documents/tasks",
        json={
            "payload": {"tasks": {"t1": {}}},
            "expected_updated_at": write.json()["updated_at"],
        },
    )
    assert write_again.status_code == 200
    documents = client.get("/api/v1/workshop-store/p1/documents").json()["documents"]
    # 全量替换：t2 不会被旧数据残留——前端内存镜像的写穿语义依赖这一点。
    assert documents["tasks"]["payload"]["tasks"] == {"t1": {}}


def test_stale_write_conflicts_and_keeps_other_client_task(tmp_path):
    client = _client(tmp_path)
    initial = client.put(
        "/api/v1/workshop-store/p1/documents/tasks",
        json={"payload": {"tasks": {"old": {}}}, "expected_updated_at": None},
    )
    created = client.put(
        "/api/v1/workshop-store/p1/documents/tasks",
        json={
            "payload": {"tasks": {"new": {}}},
            "expected_updated_at": initial.json()["updated_at"],
        },
    )
    assert created.status_code == 200

    stale = client.put(
        "/api/v1/workshop-store/p1/documents/tasks",
        json={
            "payload": {"tasks": {"old": {"updated": True}}},
            "expected_updated_at": initial.json()["updated_at"],
        },
    )

    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "conflict"
    assert stale.json()["error"]["detail"]["updated_at"] == created.json()["updated_at"]
    saved = client.get("/api/v1/workshop-store/p1/documents").json()["documents"]
    assert saved["tasks"]["payload"]["tasks"] == {"new": {}}


def test_store_expected_version_mismatch_raises(tmp_path):
    store = WorkshopDocStore(tmp_path / "workshop-store.sqlite3")
    current = store.write_document("p1", "tasks", {"a": 1}, None)
    with pytest.raises(WorkshopVersionConflictError) as excinfo:
        store.write_document("p1", "tasks", {"a": 2}, "stale")
    assert excinfo.value.current_updated_at == current


def test_projects_are_isolated(tmp_path):
    client = _client(tmp_path)
    client.put("/api/v1/workshop-store/p1/documents/tasks", json={"payload": {"a": 1}})
    assert client.get("/api/v1/workshop-store/p2/documents").json()["documents"] == {}


def test_unknown_doc_key_rejected(tmp_path):
    client = _client(tmp_path)
    response = client.put(
        "/api/v1/workshop-store/p1/documents/evil-key",
        json={"payload": {}},
    )
    assert response.status_code == 400
    # 且什么都没有落库。
    assert client.get("/api/v1/workshop-store/p1/documents").json()["documents"] == {}


def test_missing_payload_field_rejected(tmp_path):
    client = _client(tmp_path)
    response = client.put("/api/v1/workshop-store/p1/documents/tasks", json={"nope": 1})
    assert response.status_code == 400


def test_api_disabled_rejected(tmp_path):
    client = _client(tmp_path, api_enabled=False)
    response = client.get("/api/v1/workshop-store/p1/documents")
    assert response.status_code != 200


def test_unit_init_mounts_store_next_to_subject_db(tmp_path):
    """单元装配语义：库文件与实例主库相邻（跟随实例数据根迁移/备份）。"""
    config = SubjectConfig(
        ability_source="builtin",
        observer_http_api_enabled=True,
        db_path=str(tmp_path / "subject.db"),
    )
    unit = WorkshopStoreControlUnit(config)
    assert unit.meta.name == "workshop_store_control"
    # init 需要上下文与事件循环，这里只验证单元可构造、元数据正确；
    # 端到端装配由预览实例验收覆盖。
    assert not unit.meta.requires


@pytest.mark.parametrize("doc_key", ["tasks", "snapshots"])
def test_both_document_keys_accepted(tmp_path, doc_key):
    client = _client(tmp_path)
    response = client.put(
        f"/api/v1/workshop-store/p1/documents/{doc_key}",
        json={"payload": {"x": 1}},
    )
    assert response.status_code == 200
