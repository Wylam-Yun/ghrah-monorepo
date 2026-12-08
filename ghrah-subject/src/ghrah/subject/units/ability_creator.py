# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""AbilityCreatorUnit：接 ``ability_creator_*`` 与 ``agent_template_create`` 命令。

能力包 ``ghrah.ability_creator`` 里的 Operation 只做参数转发，真正的生成、校验、
构建与安装由本单元承接（Operation 文件被安装进实例后拿不到 Subject 的服务对象，
只能经宿主命令回来）。本单元不挂 HTTP 路由。
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from ghrah.protocol.agent_control import AgentTemplateCreateRequest
from pydantic import ValidationError

from ghrah.subject.ability_creator.service import CreatorError, CreatorService
from ghrah.subject.runtime.service_keys import CORE_CATALOG_SERVICE, TEMPLATE_STORE
from ghrah.subject.template_store.service import AgentTemplateService
from ghrah.subject.unit.base import CommandContext, RouteSpec, SubjectUnit, UnitMeta

logger = logging.getLogger(__name__)

__all__ = ["ABILITY_CREATOR_COMMANDS", "AbilityCreatorUnit"]

#: 本单元处理的全部命令名。``agent_template_create`` 供 ``save_template`` 调用。
ABILITY_CREATOR_COMMANDS: frozenset[str] = frozenset(
    {
        "ability_creator_draft_create",
        "ability_creator_skill_write",
        "ability_creator_operation_write",
        "ability_creator_template_render",
        "ability_creator_validate",
        "ability_creator_package_build",
        "ability_creator_package_install",
        "agent_template_create",
    }
)

_DRAFT_COMMANDS: frozenset[str] = frozenset(
    {
        "ability_creator_draft_create",
        "ability_creator_skill_write",
        "ability_creator_operation_write",
        "ability_creator_template_render",
        "ability_creator_validate",
        "ability_creator_package_build",
        "ability_creator_package_install",
    }
)


def _ok(data: dict[str, Any]) -> dict[str, Any]:
    return {"success": True, "data": data, "error": None}


def _fail(message: str, code: str) -> dict[str, Any]:
    """失败回执；``code`` 必填，保证调用方拿到的失败形状一致。"""
    return {"success": False, "data": None, "error": message, "code": code}


class AbilityCreatorUnit(SubjectUnit):
    """构造工作流的宿主侧命令面。"""

    def __init__(self, config: Any) -> None:
        self._config = config
        self._ctx: Any | None = None
        self._templates: AgentTemplateService | None = None
        self._service: CreatorService | None = None
        install_root = getattr(getattr(config, "ability", None), "install_root", None)
        data_dir = Path(getattr(getattr(config, "persistence", None), "db_path", "")).parent
        self._draft_root = data_dir / "ability-creator" if data_dir.name else Path()
        self._install_root = Path(install_root) if install_root else None
        self._meta = UnitMeta(
            name="ability_creator",
            requires=frozenset({TEMPLATE_STORE, CORE_CATALOG_SERVICE}),
            routes=RouteSpec(commands=ABILITY_CREATOR_COMMANDS),
        )

    @property
    def meta(self) -> UnitMeta:
        return self._meta

    @property
    def service(self) -> CreatorService:
        if self._service is None:
            raise RuntimeError("AbilityCreatorUnit has not been initialized.")
        return self._service

    async def init(self, ctx: Any) -> None:
        self._ctx = ctx
        store = ctx.get(TEMPLATE_STORE.name)
        if store is None:
            raise RuntimeError("AbilityCreatorUnit requires the agent template store")
        self._templates = AgentTemplateService(store)
        self._service = CreatorService(draft_root=self._draft_root, install_root=self._install_root)
        logger.info(
            "ability creator commands mounted (draft_root=%s, install_root=%s)",
            self._draft_root,
            self._install_root or "<unset>",
        )

    async def stop(self) -> None:
        self._service = None
        self._templates = None
        self._ctx = None

    async def handle_command(
        self,
        command: str,
        payload: dict[str, Any],
        cmd_ctx: CommandContext,
    ) -> dict[str, Any]:
        if command == "agent_template_create":
            return await self._create_template(payload)
        if command not in _DRAFT_COMMANDS:
            return _fail(f"unknown command: {command}", "unknown_command")
        handlers: dict[str, Any] = {
            "ability_creator_draft_create": self.service.create_draft,
            "ability_creator_skill_write": self.service.write_skill,
            "ability_creator_operation_write": self.service.write_operation,
            "ability_creator_template_render": self.service.validate_template,
            "ability_creator_package_build": self.service.write_manifest,
            "ability_creator_package_install": self.service.install,
            "ability_creator_validate": self.service.validate,
        }
        try:
            return _ok(dict(await handlers[command](payload)))
        except CreatorError as error:
            return _fail(error.message, error.code)

    async def _create_template(self, payload: dict[str, Any]) -> dict[str, Any]:
        """登记模板：形状由协议模型校验，落库走现成的模板服务。"""
        if self._templates is None:
            return _fail("ability creator has not been initialized", "not_initialized")
        try:
            change = AgentTemplateCreateRequest.model_validate(payload.get("template") or {})
        except ValidationError as error:
            first = error.errors(include_url=False)[0]
            return _fail(
                f"{'.'.join(str(part) for part in first['loc'])}: {first['msg']}",
                "invalid_request",
            )
        try:
            record = await self._templates.create(
                change.model_dump(mode="json", exclude_unset=True)
            )
        except ValidationError as error:
            first = error.errors(include_url=False)[0]
            return _fail(
                f"{'.'.join(str(part) for part in first['loc'])}: {first['msg']}",
                "invalid_request",
            )
        except Exception as error:  # noqa: BLE001 - 模板库的领域错误原样回传
            return _fail(str(error), "template_create_failed")
        return _ok(
            {
                "template_id": record.template_id,
                "revision": record.revision,
                "is_latest": record.latest,
                "metadata": record.metadata.model_dump(mode="json"),
            }
        )
