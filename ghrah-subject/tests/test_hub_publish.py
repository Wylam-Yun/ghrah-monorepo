# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""Hub 上传代理：mock Hub 五场景（成功/幂等重复/同版本冲突/Hub 故障/未配置）。

mock Hub 行为对齐 2026-12-17 真机实测记录（MM TASK-20）：上传 multipart
``file``+``uploaded_by``、包身份从 zip 内 ability.yaml 识别、详情/下载/
删除端点形状。重复上传同版本按最严假设返回 409——客户端的幂等收敛
（下载比对字节 SHA-256）正是为这个行为设计的；真机若接受幂等重传，
客户端同样收敛（200 直返），两种行为都正确。真机联调属 Hub 可达后待办。
"""

from __future__ import annotations

import io
import json
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
import yaml
from fastapi import FastAPI
from fastapi.testclient import TestClient

from ghrah.subject.ability_creator.hub_upload import publish_to_hub, sha256_hex
from ghrah.subject.ability_creator.service import CreatorError, CreatorService
from ghrah.subject.config import SubjectConfig
from ghrah.subject.units.ability_control import register_ability_control_error_handlers
from ghrah.subject.units.ability_creator import build_ability_creator_router

from test_package_import_endpoint import MANIFEST, PING_SOURCE


def _package_zip(manifest: str = MANIFEST, source: str = PING_SOURCE) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as handle:
        handle.writestr("ability.yaml", manifest.encode("utf-8"))
        handle.writestr("operations/ping.py", source.encode("utf-8"))
    return buffer.getvalue()


class MockHub:
    """线程内 stdlib mock Hub：按实测契约实现上传/详情/下载，重复版本 409。"""

    def __init__(self) -> None:
        self.packages: dict[tuple[str, str, str], tuple[bytes, str]] = {}
        self.uploads: list[dict[str, Any]] = []
        hub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args: Any) -> None:
                pass

            def _send(self, status: int, body: bytes, content_type: str = "application/json") -> None:
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self) -> None:  # noqa: N802 — stdlib 命名
                if self.path != "/api/v1/packages":
                    self._send(404, json.dumps({"error": "not found"}).encode())
                    return
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length)
                content_type = self.headers.get("Content-Type", "")
                boundary = content_type.split("boundary=")[-1].encode()
                file_bytes = b""
                uploaded_by = ""
                for part in body.split(b"--" + boundary):
                    if b'name="file"' in part:
                        # multipart 段：头部与内容以空行分隔，尾部 \r\n 剥掉。
                        file_bytes = part.split(b"\r\n\r\n", 1)[-1].rstrip(b"\r\n")
                    elif b'name="uploaded_by"' in part:
                        uploaded_by = (
                            part.split(b"\r\n\r\n", 1)[-1].rstrip(b"\r\n").decode("utf-8")
                        )
                identity = hub._identity_of(file_bytes)
                hub.uploads.append({"uploaded_by": uploaded_by, "size": len(file_bytes)})
                if identity is None:
                    self._send(422, json.dumps({"error": "invalid package"}).encode())
                    return
                key = identity
                if key in hub.packages:
                    self._send(409, json.dumps({"error": "version exists"}).encode())
                    return
                hub.packages[key] = (file_bytes, uploaded_by)
                ns, name, version = key
                self._send(
                    201,
                    json.dumps(
                        {
                            "namespace": ns,
                            "name": name,
                            "version": version,
                            "tree_digest": f"sha256:{sha256_hex(file_bytes)}",
                        }
                    ).encode(),
                )

            def do_GET(self) -> None:  # noqa: N802 — stdlib 命名
                # 路径形状：/api/v1/packages/{ns}/{name}/versions/{version}[/download]
                segments = self.path.strip("/").split("/")
                if (
                    len(segments) in (7, 8)
                    and segments[:3] == ["api", "v1", "packages"]
                    and segments[5] == "versions"
                ):
                    ns, name, version = segments[3], segments[4], segments[6]
                    key = (ns, name, version)
                    if key not in hub.packages:
                        self._send(404, json.dumps({"error": "not found"}).encode())
                        return
                    blob, uploader = hub.packages[key]
                    if len(segments) == 7:
                        self._send(
                            200,
                            json.dumps(
                                {
                                    "namespace": ns,
                                    "name": name,
                                    "version": version,
                                    "uploaded_by": uploader,
                                    "tree_digest": f"sha256:{sha256_hex(blob)}",
                                }
                            ).encode(),
                        )
                        return
                    if len(segments) == 8 and segments[7] == "download":
                        self._send(200, blob, "application/zip")
                        return
                self._send(404, json.dumps({"error": "not found"}).encode())

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self._server.server_address[1]
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    @staticmethod
    def _identity_of(blob: bytes) -> tuple[str, str, str] | None:
        try:
            with zipfile.ZipFile(io.BytesIO(blob)) as archive:
                document = yaml.safe_load(archive.read("ability.yaml").decode("utf-8"))
            identity = document.get("identity") or {}
            return (str(identity["namespace"]), str(identity["name"]), str(identity["version"]))
        except Exception:
            return None

    def start(self) -> str:
        self._thread.start()
        return f"http://127.0.0.1:{self.port}"

    def stop(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


@pytest.fixture
def hub() -> Any:
    mock = MockHub()
    url = mock.start()
    mock.url = url
    try:
        yield mock
    finally:
        mock.stop()


BLOB = _package_zip()


async def test_publish_success(hub: MockHub) -> None:
    result = await publish_to_hub(
        base_url=hub.url,
        uploaded_by="wylam",
        namespace="acme",
        name="demo",
        version="1.0.0",
        blob=BLOB,
    )
    assert result["registered"] is True
    assert result["already_registered"] is False
    assert result["sha256"] == sha256_hex(BLOB)
    assert result["hub_page_url"] == f"{hub.url}/p/acme/demo?version=1.0.0"
    # 外部终态：Hub 里真的登记了这个版本且字节一致。
    assert hub.packages[("acme", "demo", "1.0.0")][0] == BLOB
    assert hub.uploads[0]["uploaded_by"] == "wylam"


async def test_publish_duplicate_same_bytes_is_idempotent(hub: MockHub) -> None:
    kwargs = {
        "base_url": hub.url,
        "uploaded_by": "wylam",
        "namespace": "acme",
        "name": "demo",
        "version": "1.0.0",
        "blob": BLOB,
    }
    first = await publish_to_hub(**kwargs)
    assert first["registered"] is True
    second = await publish_to_hub(**kwargs)
    assert second["registered"] is True
    assert second["already_registered"] is True


async def test_publish_same_version_different_bytes_conflicts(hub: MockHub) -> None:
    base = {
        "base_url": hub.url,
        "uploaded_by": "wylam",
        "namespace": "acme",
        "name": "demo",
        "version": "1.0.0",
    }
    await publish_to_hub(**base, blob=BLOB)
    other = _package_zip(source=PING_SOURCE + "\n# different\n")
    with pytest.raises(CreatorError) as caught:
        await publish_to_hub(**base, blob=other)
    assert caught.value.code == "hub_conflict"


async def test_publish_hub_unreachable(tmp_path: Path) -> None:
    # 未监听的端口：连接拒绝 → hub_unreachable（映射 502）。
    with pytest.raises(CreatorError) as caught:
        await publish_to_hub(
            base_url="http://127.0.0.1:1",
            uploaded_by="wylam",
            namespace="acme",
            name="demo",
            version="1.0.0",
            blob=BLOB,
        )
    assert caught.value.code == "hub_unreachable"


# ───────────────────── HTTP 端点层 ─────────────────────


def _endpoint_client(
    tmp_path: Path, *, hub_url: str = ""
) -> tuple[TestClient, CreatorService]:
    install_root = tmp_path / "ability"
    install_root.mkdir(parents=True)
    service = CreatorService(draft_root=tmp_path / "drafts", install_root=install_root)
    config = SubjectConfig(
        ability_source="builtin",
        observer_http_api_enabled=True,
        hub_base_url=hub_url,
    )
    unit = SimpleNamespace(service=service, _templates=None)
    app = FastAPI()
    app.include_router(build_ability_creator_router(config=config, unit=unit))
    register_ability_control_error_handlers(app)
    return TestClient(app), service


def _install_package(service: CreatorService, install_root: Path) -> None:
    """直接把合成包落进安装根（不经过构建链路，端点测试只关心交付段）。"""
    slot = install_root / "acme" / "demo" / "1.0.0"
    slot.mkdir(parents=True)
    with zipfile.ZipFile(io.BytesIO(BLOB)) as archive:
        archive.extractall(slot)


def test_endpoint_status_reflects_config(tmp_path: Path, hub: MockHub) -> None:
    client, _ = _endpoint_client(tmp_path, hub_url=hub.url)
    configured = client.get("/api/v1/ability-creator/hub/status")
    assert configured.status_code == 200
    assert configured.json()["configured"] is True

    client2, _ = _endpoint_client(tmp_path / "plain", hub_url="")
    unconfigured = client2.get("/api/v1/ability-creator/hub/status")
    assert unconfigured.status_code == 200
    assert unconfigured.json()["configured"] is False


def test_endpoint_publish_roundtrip_through_mock_hub(tmp_path: Path, hub: MockHub) -> None:
    client, service = _endpoint_client(tmp_path, hub_url=hub.url)
    _install_package(service, tmp_path / "ability")

    response = client.post(
        "/api/v1/ability-creator/hub/publish",
        json={"namespace": "acme", "name": "demo", "version": "1.0.0"},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["registered"] is True
    # 外部终态：mock Hub 登记版本字节与安装根导出一致。
    key = ("acme", "demo", "1.0.0")
    assert key in hub.packages
    exported = service.build_package_archive("acme", "demo", "1.0.0")
    assert hub.packages[key][0] == exported
    assert body["sha256"] == sha256_hex(exported)

    # 幂等重传：同字节再走一遍端点 → already_registered。
    again = client.post(
        "/api/v1/ability-creator/hub/publish",
        json={"namespace": "acme", "name": "demo", "version": "1.0.0"},
    )
    assert again.status_code == 200, again.text
    assert again.json()["already_registered"] is True


def test_endpoint_publish_unconfigured_is_400(tmp_path: Path) -> None:
    client, service = _endpoint_client(tmp_path, hub_url="")
    _install_package(service, tmp_path / "ability")
    response = client.post(
        "/api/v1/ability-creator/hub/publish",
        json={"namespace": "acme", "name": "demo", "version": "1.0.0"},
    )
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "hub_unconfigured"


def test_endpoint_publish_hub_down_is_502(tmp_path: Path) -> None:
    client, service = _endpoint_client(tmp_path, hub_url="http://127.0.0.1:1")
    _install_package(service, tmp_path / "ability")
    response = client.post(
        "/api/v1/ability-creator/hub/publish",
        json={"namespace": "acme", "name": "demo", "version": "1.0.0"},
    )
    assert response.status_code == 502
    assert response.json()["error"]["code"] == "hub_unreachable"


def test_endpoint_publish_missing_package_is_404(tmp_path: Path, hub: MockHub) -> None:
    client, _service = _endpoint_client(tmp_path, hub_url=hub.url)
    response = client.post(
        "/api/v1/ability-creator/hub/publish",
        json={"namespace": "acme", "name": "ghost", "version": "1.0.0"},
    )
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "package_not_found"
