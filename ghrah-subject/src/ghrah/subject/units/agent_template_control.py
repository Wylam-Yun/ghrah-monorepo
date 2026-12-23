# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""Agent 模板（``agent-templates``）的观察端 REST。

实例级资源，无项目前缀：模板是 Subject 侧资源，由 Subject 持有 CRUD 与
持久化；Core 不读模板库。本 unit 只做 HTTP 形状、鉴权与错误映射，业务与
规范化在 ``template_store``（service/store）。

错误映射与信封沿用能力管理面：``{"error": {code, message, detail}}``。异常
处理器与 CORS 由 ``AbilityControlUnit`` 注册，本 unit **必须排在它之后**挂载。
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from typing import Any

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import JSONResponse
from ghrah.protocol.agent_control import (
    AgentTemplateArchiveRequest,
    AgentTemplateContextPolicyView,
    AgentTemplateCreateRequest,
    AgentTemplateDetailView,
    AgentTemplateListView,
    AgentTemplateMemberView,
    AgentTemplateMetadataView,
    AgentTemplateModelView,
    AgentTemplatePathRequestView,
    AgentTemplatePermissionRequestView,
    AgentTemplatePromptView,
    AgentTemplateReferencesView,
    AgentTemplateRevisionSummaryView,
    AgentTemplateRevisionsView,
    AgentTemplateSummaryView,
    AgentTemplateUnarchiveRequest,
    AgentTemplateUpdateRequest,
)
from pydantic import BaseModel, ValidationError

from ghrah.subject.config import SubjectConfig
from ghrah.subject.runtime.service_keys import (
    CORE_CATALOG_SERVICE,
    OBSERVER_ENDPOINT,
    TEMPLATE_STORE,
)
from ghrah.subject.template_store import (
    AgentTemplateRecord,
    AgentTemplateService,
    TemplateConflictError,
    TemplateIdentityConflictError,
    TemplateNotFoundError,
    TemplateStore,
)
from ghrah.subject.unit.base import RouteSpec, SubjectUnit, UnitMeta
from ghrah.subject.units.ability_control import (
    AbilityApiError,
    _authorized,
    _serializable_validation_errors,
)

__all__ = [
    "AgentTemplateControlUnit",
    "build_agent_template_control_router",
    "ensure_builder_template",
    "ensure_general_template",
    "ensure_tester_template",
]

logger = logging.getLogger(__name__)


def _default_llm_endpoint() -> str | None:
    """agentconf 端点目录里第一个 LLM 端点名（agentconf 不可用时 None）。

    模板端点出厂留空会被装配层拒绝（``model.endpoint_name is required``），
    平台没有实例级默认端点兜底；ensure 时写入目录里的第一个 LLM 端点，
    与旧前端「端点目录取第一个」的决策等价，用户建 Agent 前仍可改模板。
    """
    from agentconf import AgentsConfig

    from ghrah.subject.config import SubjectConfig

    db_path = SubjectConfig.from_env().agentconf_db_path
    try:
        cfg = AgentsConfig(db_path) if db_path else AgentsConfig()
        rows = cfg.list_model_endpoints(model_type="llm")
        return rows[0].name if rows else None
    except Exception:  # noqa: BLE001 — 端点目录读不到不阻断种入
        logger.warning("builder template: agentconf 端点目录不可读，模板端点留空")
        return None


async def _ensure_shipped_template(
    service: AgentTemplateService,
    *,
    namespace: str,
    name: str,
    create_payload: Callable[[], dict[str, Any]],
) -> None:
    """启动期把出厂模板的拷贝种入模板库（纯种入，不覆盖既有修订）。

    库里有该身份的未归档最新版时视为已出生，什么都不做——出生后模板归
    实例所有，源码升级不悄悄覆盖（同 ShippedAbilityUnit 的幂等语义）。
    种入时把 ``model.endpoint_name`` 补成 agentconf 目录里的第一个 LLM
    端点（装配层要求端点必填，且平台无默认端点兜底）。种入失败记诊断
    错误并继续启动，不阻断 Subject。
    """
    label = f"{namespace}.{name}"
    try:
        listing = await service.list(namespace=namespace, name=name)
        if listing:
            return
        payload = create_payload()
        endpoint = _default_llm_endpoint()
        if endpoint:
            payload["model"] = {"endpoint_name": endpoint}
        else:
            logger.warning(
                "%s: agentconf 无 LLM 端点，模板端点留空（创建前需在「模型与 MCP」配置端点）",
                label,
            )
        record = await service.create(payload)
        logger.info(
            "%s template seeded (%s, revision %s, endpoint=%s)",
            label,
            record.template_id,
            record.revision,
            endpoint,
        )
    except TemplateIdentityConflictError:
        # 身份下只剩归档修订：list 查不到未归档版于是走 create，又撞上含归档的
        # 身份唯一约束。这是用户手工归档后的稳态，不能静默重建——按实例所有
        # 语义，恢复或删除是用户的显式操作。
        logger.warning(
            "%s template seed skipped: 身份下只有已归档修订，需手工恢复或删除后才能重新种入",
            label,
        )
    except Exception:  # noqa: BLE001 — 种入失败不阻断模板管理面
        logger.exception("%s template seed failed", label)


async def ensure_builder_template(service: AgentTemplateService) -> None:
    """启动期种入构造模板（``ghrah.ability_builder``）的出厂拷贝。

    出厂数据在 ``shipped_agent_templates/builder_template.py``；幂等语义见
    :func:`_ensure_shipped_template`。
    """
    from ghrah.subject.shipped_agent_templates.builder_template import (
        BUILDER_TEMPLATE_NAME,
        BUILDER_TEMPLATE_NAMESPACE,
        builder_template_create_payload,
    )

    await _ensure_shipped_template(
        service,
        namespace=BUILDER_TEMPLATE_NAMESPACE,
        name=BUILDER_TEMPLATE_NAME,
        create_payload=builder_template_create_payload,
    )


async def ensure_tester_template(service: AgentTemplateService) -> None:
    """启动期种入测试模板（``ghrah.ability_tester``）的出厂拷贝。

    出厂数据在 ``shipped_agent_templates/tester_template.py``；幂等语义见
    :func:`_ensure_shipped_template`。工坊环境测试节点的每任务测试 Agent
    统一从该模板实例化，新实例开箱即可进入环境测试。
    """
    from ghrah.subject.shipped_agent_templates.tester_template import (
        TESTER_TEMPLATE_NAME,
        TESTER_TEMPLATE_NAMESPACE,
        tester_template_create_payload,
    )

    await _ensure_shipped_template(
        service,
        namespace=TESTER_TEMPLATE_NAMESPACE,
        name=TESTER_TEMPLATE_NAME,
        create_payload=tester_template_create_payload,
    )


async def ensure_general_template(service: AgentTemplateService) -> None:
    """启动期种入通用助手模板（``ghrah.general_assistant``）的出厂拷贝。

    出厂数据在 ``shipped_agent_templates/general_template.py``；幂等语义见
    :func:`_ensure_shipped_template`。
    """
    from ghrah.subject.shipped_agent_templates.general_template import (
        GENERAL_TEMPLATE_NAME,
        GENERAL_TEMPLATE_NAMESPACE,
        general_template_create_payload,
    )

    await _ensure_shipped_template(
        service,
        namespace=GENERAL_TEMPLATE_NAMESPACE,
        name=GENERAL_TEMPLATE_NAME,
        create_payload=general_template_create_payload,
    )


def _metadata(record: AgentTemplateRecord) -> AgentTemplateMetadataView:
    """记录元数据 → wire 视图。"""
    return AgentTemplateMetadataView.model_validate(record.metadata.model_dump(mode="json"))


def _summary(record: AgentTemplateRecord) -> AgentTemplateSummaryView:
    """记录 → 列表摘要（不含五组配置正文）。"""
    return AgentTemplateSummaryView(
        template_id=record.template_id,
        revision=record.revision,
        is_latest=record.latest,
        metadata=_metadata(record),
        created_at=record.created_at,
        updated_at=record.updated_at,
        archived_at=record.archived_at,
        reference_count=record.reference_count,
    )


def _detail(record: AgentTemplateRecord) -> AgentTemplateDetailView:
    """记录 → 详情视图（全量配置 + ``reference_count`` 恒 0）。"""
    return AgentTemplateDetailView(
        template_id=record.template_id,
        revision=record.revision,
        is_latest=record.latest,
        metadata=_metadata(record),
        model=AgentTemplateModelView.model_validate(record.model.model_dump(mode="json")),
        prompt=AgentTemplatePromptView.model_validate(record.prompt.model_dump(mode="json")),
        context_policy=AgentTemplateContextPolicyView.model_validate(
            record.context_policy.model_dump(mode="json")
        ),
        available_members=[
            AgentTemplateMemberView.model_validate(item.model_dump(mode="json"))
            for item in record.available_members
        ],
        permission_request=AgentTemplatePermissionRequestView.model_validate(
            record.permission_request.model_dump(mode="json")
        ),
        path_request=[
            AgentTemplatePathRequestView.model_validate(item.model_dump(mode="json"))
            for item in record.path_request
        ],
        created_at=record.created_at,
        updated_at=record.updated_at,
        archived_at=record.archived_at,
        reference_count=record.reference_count,
    )


def build_agent_template_control_router(
    *,
    config: SubjectConfig,
    service: AgentTemplateService,
    catalog: Any | None = None,
) -> APIRouter:
    """构造模板路由；鉴权与能力管理面同形（回环免 token）。

    Args:
        catalog: Core 目录端口；用来把「整包」展开成逐个成员。None 时整包申请
            会被拒绝——落库不留整包，必须能展开。
    """
    router = APIRouter(prefix="/api/v1")
    enabled = config.observer_http_api_enabled

    async def _ensure_enabled() -> None:
        if enabled:
            return
        raise AbilityApiError(
            "capability_unavailable",
            "观测端能力管理面未启用（observer_http_api_enabled=false）",
        )

    async def _authorize(request: Request) -> None:
        if not _authorized(request, config):
            raise AbilityApiError("access_denied", "非回环请求需要有效 Bearer token")

    async def _guarded(call: Awaitable[Any]) -> Any:
        """把 store/service 的领域错误映射到 REST 错误码。"""
        try:
            return await call
        except ValidationError as error:
            raise AbilityApiError(
                "invalid_request",
                "模板请求不合法",
                detail={"errors": _serializable_validation_errors(error.errors())},
                status=400,
            ) from error
        except TemplateNotFoundError as error:
            raise AbilityApiError("template_not_found", str(error), status=404) from error
        except TemplateIdentityConflictError as error:
            raise AbilityApiError("template_identity_exists", str(error), status=409) from error
        except TemplateConflictError as error:
            detail: dict[str, Any] = {"current_revision": error.current_revision}
            if error.archived:
                detail["archived"] = True
            raise AbilityApiError(
                "template_revision_conflict", str(error), detail=detail, status=409
            ) from error

    async def _profile(namespace: str, name: str, version: str | None) -> Any:
        """取某个包版本的画像；``version`` 为空时取目录里的当前版本。"""
        detail = await catalog.package_detail(namespace=namespace, name=name)
        versions = [item for item in detail.versions if item.origin != "mcp"]
        if not versions:
            raise AbilityApiError(
                "package_not_found", f"能力包没有可申请版本：{namespace}.{name}", status=404
            )
        chosen = next((item for item in versions if item.version == version), None)
        if version and chosen is None:
            raise AbilityApiError(
                "package_version_not_found",
                f"能力包 {namespace}.{name} 没有版本 {version}",
                status=404,
            )
        chosen = chosen or versions[-1]
        profile = await catalog.package_version_profile(
            namespace=namespace, name=name, version=chosen.version
        )
        return profile

    async def _body(request: Request) -> dict[str, Any]:
        try:
            raw = await request.json()
        except Exception as error:
            raise AbilityApiError("invalid_request", "请求体必须是 JSON") from error
        if not isinstance(raw, dict):
            raise AbilityApiError("invalid_request", "请求体必须是 JSON 对象")
        return raw

    def _parse[ModelT: BaseModel](
        body: dict[str, Any], model: type[ModelT], message: str
    ) -> ModelT:
        try:
            return model.model_validate(body)
        except ValidationError as error:
            raise AbilityApiError(
                "invalid_request",
                message,
                detail={"errors": _serializable_validation_errors(error.errors())},
                status=400,
            ) from error

    async def _list(
        request: Request,
        namespace: str | None = Query(default=None),
        name: str | None = Query(default=None),
        tag: str | None = Query(default=None),
        deprecated: bool | None = Query(default=None),
        include_archived: bool = Query(default=False),
        include_history: bool = Query(default=False),
        _: None = Depends(_ensure_enabled),
    ) -> dict[str, Any]:
        await _authorize(request)
        records = await _guarded(
            service.list(
                namespace=namespace,
                name=name,
                tag=tag,
                deprecated=deprecated,
                include_archived=include_archived,
                include_history=include_history,
            )
        )
        return AgentTemplateListView(templates=[_summary(record) for record in records]).model_dump(
            mode="json"
        )

    router.add_api_route("/agent-templates", _list, methods=["GET"])

    async def _get(
        template_id: str,
        request: Request,
        revision: int | None = Query(default=None, ge=1),
        _: None = Depends(_ensure_enabled),
    ) -> dict[str, Any]:
        await _authorize(request)
        record = await _guarded(
            service.get(template_id)
            if revision is None
            else service.get_version(template_id, revision)
        )
        return _detail(record).model_dump(mode="json")

    router.add_api_route("/agent-templates/{template_id}", _get, methods=["GET"])

    async def _revisions(
        template_id: str,
        request: Request,
        _: None = Depends(_ensure_enabled),
    ) -> dict[str, Any]:
        await _authorize(request)
        records = await _guarded(service.versions(template_id))
        return AgentTemplateRevisionsView(
            template_id=template_id,
            revisions=[
                AgentTemplateRevisionSummaryView(
                    revision=record.revision,
                    created_at=record.created_at,
                    is_latest=record.latest,
                    reference_count=record.reference_count,
                )
                for record in records
            ],
        ).model_dump(mode="json")

    router.add_api_route("/agent-templates/{template_id}/revisions", _revisions, methods=["GET"])

    async def _create(
        request: Request,
        _: None = Depends(_ensure_enabled),
    ) -> JSONResponse:
        await _authorize(request)
        change = _parse(await _body(request), AgentTemplateCreateRequest, "创建请求不合法")
        payload = change.model_dump(mode="json", exclude_unset=True)
        record = await _guarded(service.create(payload))
        return JSONResponse(
            status_code=201,
            content=_detail(record).model_dump(mode="json"),
            headers={"Location": f"/api/v1/agent-templates/{record.template_id}"},
        )

    router.add_api_route("/agent-templates", _create, methods=["POST"])

    async def _update(
        template_id: str,
        request: Request,
        _: None = Depends(_ensure_enabled),
    ) -> dict[str, Any]:
        await _authorize(request)
        change = _parse(await _body(request), AgentTemplateUpdateRequest, "编辑请求不合法")
        payload = change.model_dump(mode="json", exclude_unset=True, exclude={"expected_revision"})
        record = await _guarded(service.update(template_id, change.expected_revision, payload))
        return _detail(record).model_dump(mode="json")

    router.add_api_route("/agent-templates/{template_id}", _update, methods=["PUT"])

    async def _archive(
        template_id: str,
        request: Request,
        _: None = Depends(_ensure_enabled),
    ) -> dict[str, Any]:
        await _authorize(request)
        change = _parse(await _body(request), AgentTemplateArchiveRequest, "归档请求不合法")
        record = await _guarded(service.archive(template_id, change.expected_revision))
        return _detail(record).model_dump(mode="json")

    router.add_api_route("/agent-templates/{template_id}/archive", _archive, methods=["POST"])

    async def _unarchive(
        template_id: str,
        request: Request,
        _: None = Depends(_ensure_enabled),
    ) -> dict[str, Any]:
        await _authorize(request)
        change = _parse(await _body(request), AgentTemplateUnarchiveRequest, "恢复请求不合法")
        record = await _guarded(service.unarchive(template_id, change.expected_revision))
        return _detail(record).model_dump(mode="json")

    router.add_api_route("/agent-templates/{template_id}/unarchive", _unarchive, methods=["POST"])

    async def _references(
        template_id: str,
        request: Request,
        _: None = Depends(_ensure_enabled),
    ) -> dict[str, Any]:
        await _authorize(request)
        # T1 不跨项目扫 ProjectStore：先确认模板存在，引用列表恒空（T2 接入）。
        await _guarded(service.get(template_id))
        return AgentTemplateReferencesView(template_id=template_id, agents=[]).model_dump(
            mode="json"
        )

    router.add_api_route("/agent-templates/{template_id}/references", _references, methods=["GET"])

    return router


class AgentTemplateControlUnit(SubjectUnit):
    """模板管理面：挂在能力管理面之后，共用同一个 FastAPI 应用。"""

    def __init__(self, config: SubjectConfig) -> None:
        self._config = config
        self._store: TemplateStore | None = None
        self._service: AgentTemplateService | None = None
        self._router: APIRouter | None = None
        self._meta = UnitMeta(
            name="agent_template_control",
            requires=frozenset({OBSERVER_ENDPOINT, CORE_CATALOG_SERVICE}),
            provides=frozenset({TEMPLATE_STORE}),
            routes=RouteSpec(),
        )

    @property
    def meta(self) -> UnitMeta:
        return self._meta

    @property
    def router(self) -> APIRouter:
        if self._router is None:
            raise RuntimeError("AgentTemplateControlUnit has not been initialized.")
        return self._router

    @property
    def service(self) -> AgentTemplateService:
        if self._service is None:
            raise RuntimeError("AgentTemplateControlUnit has not been initialized.")
        return self._service

    @property
    def store(self) -> TemplateStore:
        if self._store is None:
            raise RuntimeError("AgentTemplateControlUnit has not been initialized.")
        return self._store

    async def init(self, ctx: Any) -> None:
        endpoint = ctx.get(OBSERVER_ENDPOINT.name)
        catalog = ctx.get(CORE_CATALOG_SERVICE.name)
        store = TemplateStore(self._config.persistence.db_path)
        await store.start()
        self._store = store
        # 模板库是实例级唯一权威：以服务形式提供，创建服务与 ProjectUnit 共用同一实例。
        ctx.provide(TEMPLATE_STORE.name, store)
        service = AgentTemplateService(store)
        self._service = service
        await ensure_builder_template(service)
        await ensure_tester_template(service)
        await ensure_general_template(service)
        router = build_agent_template_control_router(
            config=self._config, service=service, catalog=catalog
        )
        endpoint.app.include_router(router)
        self._router = router
        logger.info(
            "agent template control REST mounted (enabled=%s, db=%s)",
            self._config.observer_http_api_enabled,
            self._config.persistence.db_path,
        )

    async def stop(self) -> None:
        store = self._store
        self._store = None
        self._service = None
        if store is not None:
            await store.stop()
