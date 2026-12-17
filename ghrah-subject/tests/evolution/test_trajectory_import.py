# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""轨迹库上传导入的契约测试：校验、落盘、预览与 create 白名单放行。"""

from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from ghrah.subject.evolution.router import create_router
from ghrah.subject.evolution.service import EvolutionConfig, EvolutionService

# 与真实 action-chains 库一致的表结构（SqliteSessionSource 校验 nodes 的
# 必要列：iteration / messages_delta / messages_snapshot 都得在）。
_SCHEMA = """
CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY, agent_name TEXT NOT NULL, name TEXT,
    root_node_id TEXT, active_branch_id TEXT, lifecycle TEXT,
    system_prompt TEXT, created_at TEXT, updated_at TEXT
);
CREATE TABLE branches (
    branch_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, name TEXT,
    head_node_id TEXT, lifecycle TEXT, parent_branch_id TEXT, created_at TEXT
);
CREATE TABLE nodes (
    id TEXT PRIMARY KEY, parent_id TEXT, agent_name TEXT NOT NULL,
    session_id TEXT NOT NULL, timestamp TEXT NOT NULL, iteration INTEGER NOT NULL,
    created_on_branch_id TEXT NOT NULL, is_snapshot INTEGER NOT NULL,
    ability_names TEXT NOT NULL, agent_state TEXT NOT NULL,
    messages_delta TEXT NOT NULL, messages_snapshot TEXT,
    action_results TEXT NOT NULL, metadata TEXT NOT NULL, created_at TEXT NOT NULL
);
"""


def _write_db(path: Path) -> None:
    connection = sqlite3.connect(path)
    connection.executescript(_SCHEMA)
    connection.execute(
        "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            "s1",
            "a1",
            "Session 1",
            "n1",
            "b1",
            "open",
            "",
            "2026-11-26T00:00:00Z",
            "2026-11-26T00:00:01Z",
        ),
    )
    connection.execute(
        "INSERT INTO branches VALUES (?, ?, ?, ?, ?, ?, ?)",
        ("b1", "s1", "main", "n1", "open", None, "2026-11-26"),
    )
    connection.execute(
        "INSERT INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            "n1",
            None,
            "a1",
            "s1",
            "2026-11-26T00:00:01Z",
            1,
            "b1",
            0,
            '["load_skill"]',
            "{}",
            '[{"role": "user", "content_blocks": [{"type": "text", "text": "设计刀具"}]}]',
            None,
            "[]",
            "{}",
            "2026-11-26T00:00:01Z",
        ),
    )
    connection.commit()
    connection.close()


def _make_db_bytes() -> bytes:
    """构造一个带单会话单节点的最小轨迹库，返回文件字节。"""

    from tempfile import NamedTemporaryFile

    with NamedTemporaryFile(suffix=".sqlite3", delete=False) as handle:
        target = Path(handle.name)
    try:
        _write_db(target)
        return target.read_bytes()
    finally:
        target.unlink(missing_ok=True)


def _service(tmp_path: Path) -> EvolutionService:
    return EvolutionService(
        EvolutionConfig(
            root=tmp_path / "evo",
            default_model="demo-model",
            projects_root=tmp_path / "projects",
            ability_roots=(),
            install_root=tmp_path / "ability",
            mode="ingest",
            api_token=None,
        )
    )


def test_import_stores_and_previews_sessions(tmp_path: Path) -> None:
    service = _service(tmp_path)
    result = service.import_trajectory_file(_make_db_bytes())

    source = Path(result["source_db"])
    assert source.is_file()
    assert source.parent.parent == service.uploads_root
    assert len(result["sessions"]) == 1
    session = result["sessions"][0]
    assert session["session_id"] == "s1"
    assert session["node_count"] == 1
    assert session["title"] == "设计刀具"
    assert session["project_id"] == "uploaded"


def test_import_rejects_empty_and_invalid_payloads(tmp_path: Path) -> None:
    service = _service(tmp_path)

    with pytest.raises(ValueError):
        service.import_trajectory_file(b"")

    with pytest.raises(ValueError):
        service.import_trajectory_file(b"not a sqlite file at all")

    # 垃圾输入不应留下任何落盘目录
    assert not list((service.uploads_root).glob("*")) if service.uploads_root.exists() else True


def test_import_rejects_db_without_trajectories(tmp_path: Path) -> None:
    service = _service(tmp_path)
    # 合法 sqlite 但没有表结构：过不了 schema 校验，应 400
    from tempfile import NamedTemporaryFile

    with NamedTemporaryFile(suffix=".sqlite3", delete=False) as handle:
        target = Path(handle.name)
    try:
        data = target.read_bytes()
    finally:
        target.unlink(missing_ok=True)
    with pytest.raises(ValueError):
        service.import_trajectory_file(data)


def test_import_rejects_db_missing_runtime_columns(tmp_path: Path) -> None:
    service = _service(tmp_path)
    data = _make_db_bytes()
    from tempfile import NamedTemporaryFile

    with NamedTemporaryFile(suffix=".sqlite3", delete=False) as handle:
        target = Path(handle.name)
    try:
        target.write_bytes(data)
        with sqlite3.connect(target) as connection:
            connection.execute("ALTER TABLE branches DROP COLUMN name")
        payload = target.read_bytes()
    finally:
        target.unlink(missing_ok=True)

    with pytest.raises(ValueError) as excinfo:
        service.import_trajectory_file(payload)
    assert "branches 缺少列" in str(excinfo.value)
    assert not list(service.uploads_root.glob("*")) if service.uploads_root.exists() else True


def test_imported_source_db_passes_create_allowlist(tmp_path: Path) -> None:
    """上传返回的 source_db 必须能通过 create 的目录白名单（本测试的核心价值）。"""

    service = _service(tmp_path)
    # 造一个可安装的 ability 包目录（create 只要求目录存在）
    package_root = tmp_path / "ability" / "demo" / "ability" / "0.1.0"
    package_root.mkdir(parents=True)

    result = service.import_trajectory_file(_make_db_bytes())

    # create 走到包解析（_ability_base 读 ability.yaml）之前，白名单已放行；
    # 这里用缺 ability.yaml 的包验证白名单不拦截：报错应为包解析而非「不在允许的根目录内」。
    with pytest.raises(ValueError) as excinfo:
        service.create(
            source_db=result["source_db"],
            ability_root=str(package_root),
        )
    assert "不在允许的根目录内" not in str(excinfo.value)


def test_router_import_endpoint_contract(tmp_path: Path) -> None:
    service = _service(tmp_path)
    app = FastAPI()
    app.include_router(create_router(service))
    client = TestClient(app)

    # 合法文件 → 201 + 预览
    response = client.post(
        "/api/v1/evolution/trajectories/import",
        files={"file": ("action-chains.sqlite3", _make_db_bytes(), "application/octet-stream")},
    )
    assert response.status_code == 201
    payload: dict[str, Any] = response.json()
    assert payload["sessions"][0]["session_id"] == "s1"

    # 垃圾文件 → 400
    bad = client.post(
        "/api/v1/evolution/trajectories/import",
        files={"file": ("bad.bin", b"garbage", "application/octet-stream")},
    )
    assert bad.status_code == 400
