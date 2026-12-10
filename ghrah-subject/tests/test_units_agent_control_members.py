# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""成员挂载/卸载的 REST 路由：请求形状、命令透传与稳定码到 HTTP 的映射。

调用方按 ``error.code`` 分支（``agent_busy`` 要重试、``*_not_found`` 是目标不存在），
这里锁住这些码到 HTTP 状态的对应关系。命令层行为由
``test_agent_entity_member_mount.py`` 覆盖。
"""

from __future__ import annotations

import json
from typing import Any

import pytest
from fastapi import FastAPI

from ghrah.subject.errors import StableError
from ghrah.subject.project.models import AgentRecord, ProjectRecord, make_project_record
from ghrah.subject.units.ability_control import register_ability_control_error_handlers
from ghrah.subject.units.agent_control import build_agent_control_router

PROJECT_ID = "project-1"
AGENT_ID = "a" * 32
MEMBER = "wylam.dev_tools.clean_text"


class _ProjectStore:
    def __init__(self, record: ProjectRecord) -> None:
        self.record = record

    async def get(self, project_id: str) -> ProjectRecord | None:
        return self.record if project_id == self.record.project_id else None


class _Agents:
    """最小 AgentEntityManager：只实现路由用到的 ``execute``。"""

    def __init__(self, result: dict[str, Any] | None = None) -> None:
        self.result = result
        self.payloads: list[dict[str, Any]] = []

    async def execute(self, payload: Any) -> dict[str, Any]:
        self.payloads.append(payload.model_dump(mode="json"))
        if isinstance(self.result, BaseException):
            raise self.result
        return self.result if self.result is not None else {"status": "mounted", "member": MEMBER}


class _Projects:
    def __init__(self, agents: _Agents) -> None:
        self.agents = agents

    async def handle_command(self, command: str, payload: dict[str, Any]) -> dict[str, Any]:
        raise AssertionError(f"成员挂载/卸载不应走命令通道：{command}")


def _app(agents: _Agents) -> FastAPI:
    config = type(
        "_Config",
        (),
        {
            "observer_http_api_enabled": True,
            "observer_http_api_token": "",
            "ability_source": "builtin",
        },
    )()
    record = make_project_record(name="demo", project_root_locator="file:///tmp/demo").model_copy(
        update={
            "project_id": PROJECT_ID,
            "agents": [
                AgentRecord(
                    name="requirement",
                    agent_id=AGENT_ID,
                    desired_state="running",
                    runtime_status="running",
                )
            ],
        }
    )
    app = FastAPI()
    app.include_router(
        build_agent_control_router(
            config=config,  # type: ignore[arg-type]
            project_store=_ProjectStore(record),
            projects=_Projects(agents),  # type: ignore[arg-type]
            core_ports=None,
        )
    )
    register_ability_control_error_handlers(app)
    return app


async def _call(
    app: FastAPI, method: str, body: dict[str, Any] | None = None
) -> tuple[int, dict[str, Any]]:
    """不经网络，直接把请求喂给 ASGI 应用。"""
    path = f"/api/v1/projects/{PROJECT_ID}/agents/{AGENT_ID}/members"
    raw = b"" if body is None else json.dumps(body).encode()
    messages: list[dict[str, Any]] = []

    async def receive() -> dict[str, Any]:
        return {"type": "http.request", "body": raw, "more_body": False}

    async def send(message: dict[str, Any]) -> None:
        messages.append(message)

    headers = [(b"host", b"testserver")]
    if body is not None:
        headers.append((b"content-type", b"application/json"))
        headers.append((b"content-length", str(len(raw)).encode()))
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "root_path": "",
        "headers": headers,
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    }
    await app(scope, receive, send)
    status = next(item["status"] for item in messages if item["type"] == "http.response.start")
    payload = b"".join(
        item.get("body", b"") for item in messages if item["type"] == "http.response.body"
    )
    return status, json.loads(payload or b"{}")


async def test_put_member_mounts_through_the_entity_operation() -> None:
    agents = _Agents()

    status, payload = await _call(_app(agents), "PUT", {"member": MEMBER, "version": "0.2.0"})

    assert status == 200, payload
    assert payload == {"status": "mounted", "member": MEMBER}
    assert agents.payloads == [
        {
            "project_id": PROJECT_ID,
            "agent_id": AGENT_ID,
            "operation": {
                "type": "member.mount",
                "member": MEMBER,
                "version": "0.2.0",
                "bind": True,
            },
        }
    ]


async def test_put_member_forwards_bind_false() -> None:
    agents = _Agents()

    status, _ = await _call(
        _app(agents), "PUT", {"member": MEMBER, "version": "0.2.0", "bind": False}
    )

    assert status == 200
    assert agents.payloads[0]["operation"]["bind"] is False


async def test_put_member_returns_the_status_the_entity_reported() -> None:
    agents = _Agents({"status": "offline", "member": MEMBER})

    status, payload = await _call(_app(agents), "PUT", {"member": MEMBER, "version": "0.2.0"})

    assert status == 200
    assert payload["status"] == "offline"


async def test_delete_member_unmounts_through_the_entity_operation() -> None:
    agents = _Agents({"status": "unmounted", "member": MEMBER})

    status, payload = await _call(_app(agents), "DELETE", {"member": MEMBER, "version": "0.2.0"})

    assert status == 200, payload
    assert payload == {"status": "unmounted", "member": MEMBER}
    assert agents.payloads == [
        {
            "project_id": PROJECT_ID,
            "agent_id": AGENT_ID,
            "operation": {
                "type": "member.unmount",
                "member": MEMBER,
                "version": "0.2.0",
            },
        }
    ]


@pytest.mark.parametrize(
    "body",
    [
        {"version": "0.2.0"},
        {"member": MEMBER},
        {"member": "", "version": "0.2.0"},
        {"member": MEMBER, "version": "0.2.0", "unexpected": 1},
    ],
)
async def test_put_rejects_a_bad_body_before_touching_the_entity(body: dict[str, Any]) -> None:
    agents = _Agents()

    status, payload = await _call(_app(agents), "PUT", body)

    assert status == 400
    assert payload["error"]["code"] == "invalid_request"
    assert agents.payloads == []


async def test_put_rejects_a_body_that_carries_the_operation_type() -> None:
    """``type`` 由路径与方法表达，调用方不该传；传了要拒，不静默忽略。"""
    agents = _Agents()

    status, payload = await _call(
        _app(agents),
        "PUT",
        {"type": "member.unmount", "member": MEMBER, "version": "0.2.0"},
    )

    assert status == 400
    assert payload["error"]["code"] == "invalid_request"
    assert agents.payloads == []


async def test_put_forwards_a_loose_bind_for_core_to_judge() -> None:
    """协议模型对 bind 是宽松校验，REST 层不另立规则：转成布尔后交给 Core，
    由 Core 的命令处理器拒绝非布尔值。"""
    agents = _Agents()

    status, _ = await _call(
        _app(agents), "PUT", {"member": MEMBER, "version": "0.2.0", "bind": "yes"}
    )

    assert status == 200
    assert agents.payloads[0]["operation"]["bind"] is True


async def test_delete_rejects_a_bind_field() -> None:
    """卸载没有 bind：请求体多带字段要被拒，而不是悄悄忽略。"""
    agents = _Agents()

    status, payload = await _call(
        _app(agents), "DELETE", {"member": MEMBER, "version": "0.2.0", "bind": False}
    )

    assert status == 400
    assert agents.payloads == []


@pytest.mark.parametrize(
    ("code", "status", "wire"),
    [
        ("agent_busy", 409, "agent_busy"),
        ("agent_not_found", 404, "not_found"),
        ("member_not_found", 404, "not_found"),
        ("agent_member_mount_failed", 400, "agent_member_mount_failed"),
        ("agent_member_unmount_failed", 400, "agent_member_unmount_failed"),
    ],
)
async def test_put_maps_stable_codes_to_http(code: str, status: int, wire: str) -> None:
    agents = _Agents(StableError(code, "detail from core"))

    got, payload = await _call(_app(agents), "PUT", {"member": MEMBER, "version": "0.2.0"})

    assert got == status, payload
    assert payload["error"]["code"] == wire


async def test_mount_failure_keeps_the_core_reason_in_detail() -> None:
    agents = _Agents(StableError("agent_member_mount_failed", "attach_failed"))

    _, payload = await _call(_app(agents), "PUT", {"member": MEMBER, "version": "0.2.0"})

    assert "attach_failed" in json.dumps(payload, ensure_ascii=False)
