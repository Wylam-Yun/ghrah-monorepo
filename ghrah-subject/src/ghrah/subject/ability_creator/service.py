# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

"""ability_creator 宿主侧服务：管理草稿目录，并执行校验、构建与安装。

每个构造任务对应一个草稿目录（``<draft_root>/draft-<id>/``）。Agent 通过
``ability_creator_*`` 命令往草稿里写成员文件、校验、构建；草稿是纯工作区，
**不是**安装根，写草稿不产生任何安装或授权副作用。

信任边界：草稿内的文件由本模块按固定路径落盘，调用方只能提供成员键，
不能指定任意路径。校验与构建会在子进程里 import 草稿内的 Operation 源码，
因此相关命令只经 ``host_command_grants`` 白名单开放给受信操作者。
"""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from ghrah.ability.loading.ability_schema import parse_definition
from ghrah.ability.loading.manifest_fields import ManifestValidationError
from ghrah.ability.package.generate import (
    BuildError,
    IndexMismatchError,
    build,
    check,
    header_from_text,
)
from ghrah.ability.package.installer import AbilityInstaller, InstallerError
from ghrah.ability.package.provider import validate_source_tree
from ghrah.protocol.agent_control import AgentTemplateCreateRequest
from pydantic import ValidationError

from ghrah.subject.ability_creator.generate import (
    ArtifactError,
    render_operation_module,
    render_skill_markdown,
    render_template_request,
)

__all__ = ["CreatorError", "CreatorService"]

_DRAFT_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_PACKAGE_PART = re.compile(r"^[a-z][a-z0-9_]*$")
_SEMVER = re.compile(r"^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$")
_MEMBER = re.compile(r"^([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*)\.([A-Za-z0-9_-]+)$")
RESERVED_NAMESPACES: frozenset[str] = frozenset({"ghrah", "mcp"})
REQUIRED_CONTROL_MEMBERS: tuple[str, ...] = ("ghrah.core.conversation", "ghrah.core.end_task")


class CreatorError(RuntimeError):
    """一次构造命令的领域失败；``code`` 供 Operation 映射，``path`` 指向字段。"""

    def __init__(self, code: str, message: str, *, path: str | None = None) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message
        self.path = path


def _text(payload: Mapping[str, Any], key: str) -> str:
    value = payload.get(key)
    if not isinstance(value, str) or not value.strip():
        raise CreatorError("invalid_request", f"{key} 必须是非空字符串", path=key)
    return value


def _mapping(payload: Mapping[str, Any], key: str) -> Mapping[str, Any]:
    value = payload.get(key)
    if not isinstance(value, Mapping):
        raise CreatorError("invalid_request", f"{key} 必须是对象", path=key)
    return value


def _artifact_error(error: ArtifactError) -> CreatorError:
    return CreatorError("invalid_spec", error.message, path=error.path)


def _store_acceptance(request: Mapping[str, Any]) -> dict[str, Any]:
    """渲染出的模板，模板库收不收、能不能据此建出 Agent。

    先用模板库登记时的同一个协议模型校验——渲染和保存必须认同一套规则，否则会出现
    「author_template 说通过、用户也确认了，save_template 才拒绝」（真机上发生过：
    成员引用的 ability_type 填成 skill、member 写成简写）。用户确认过的模板按流程要
    原样保存，所以这类错误必须在渲染这一站就拦住。

    再补一条模板库不拦、但建 Agent 时会出事的：外部包的成员必须带版本号。模板库的
    模型对外部成员的 version 为空是放行的，可 Agent 启动时按「包 + 版本」去找定义，
    没有版本号就不知道该用哪个；同一个包装了多个版本时尤其如此。
    """
    try:
        AgentTemplateCreateRequest.model_validate(request)
    except ValidationError as error:
        first = error.errors(include_url=False)[0]
        where = ".".join(str(part) for part in first["loc"])
        return {
            "name": "store_accepts",
            "ok": False,
            "detail": f"{where}: {first['msg']}（这样的成员引用模板库不会收，请改成合法的写法）",
        }
    for index, item in enumerate(request.get("available_members") or []):
        if item.get("ability_type") == "external" and not str(item.get("version") or "").strip():
            return {
                "name": "store_accepts",
                "ok": False,
                "detail": (
                    f"available_members.{index}.version: 外部包的成员必须带版本号"
                    f"（当前为空）。请填上 {item.get('namespace')}.{item.get('name')} 的版本号，"
                    '例如 "0.1.0"；不确定就问用户，不要猜'
                ),
            }
    return {"name": "store_accepts", "ok": True, "detail": "模板库可以接受这份模板"}


def _render_header(header: Mapping[str, str]) -> str:
    """把包身份渲染成 ``ability.yaml`` 头段；``members`` 留给构建器生成。"""
    return (
        "format: ghrah.ability-definition\n"
        "schema_version: '2'\n"
        "identity:\n"
        f"  namespace: {header['namespace']}\n"
        f"  name: {header['name']}\n"
        f"  version: {header['version']}\n"
        f"title: {json.dumps(header['title'], ensure_ascii=False)}\n"
        f"description: {json.dumps(header['description'], ensure_ascii=False)}\n"
    )


class CreatorService:
    """草稿目录与构建/安装动作的宿主侧实现。"""

    def __init__(self, *, draft_root: Path, install_root: Path | None) -> None:
        self._draft_root = Path(draft_root)
        self._install_root = Path(install_root) if install_root else None

    @property
    def draft_root(self) -> Path:
        return self._draft_root

    def _draft_dir(self, draft_id: str) -> Path:
        """校验草稿 id 并定位草稿目录；越界或不存在即失败。"""
        if not isinstance(draft_id, str) or not _DRAFT_ID.fullmatch(draft_id):
            raise CreatorError("draft_not_found", f"草稿 id 非法: {draft_id!r}")
        base = self._draft_root.resolve()
        path = (base / f"draft-{draft_id}").resolve()
        if path.parent != base:
            raise CreatorError("draft_not_found", "草稿 id 越界")
        if not path.is_dir():
            raise CreatorError("draft_not_found", f"草稿 {draft_id!r} 不存在")
        return path

    @staticmethod
    def _write(path: Path, text: str) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8", newline="\n")

    @staticmethod
    def _files(root: Path) -> list[str]:
        return sorted(
            p.relative_to(root).as_posix()
            for p in root.rglob("*")
            if p.is_file() and "__pycache__" not in p.parts
        )

    # ───────────────────────── 草稿与包头 ─────────────────────────

    async def create_draft(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        """新建草稿目录并写 ``ability.yaml`` 头段。"""
        self._draft_root.mkdir(parents=True, exist_ok=True)
        header = self._header(payload.get("package"))
        import tempfile

        path = Path(tempfile.mkdtemp(prefix="draft-", dir=self._draft_root))
        (path / "operations").mkdir()
        (path / "skills").mkdir()
        (path / "ability.yaml").write_text(_render_header(header), encoding="utf-8", newline="\n")
        return {"draft_id": path.name.removeprefix("draft-"), "package": header}

    def _header(self, raw: Any) -> dict[str, str]:
        package = raw if isinstance(raw, Mapping) else None
        if package is None:
            raise CreatorError("invalid_request", "package 必须是对象", path="package")
        namespace = _text(package, "namespace")
        name = _text(package, "name")
        version = _text(package, "version")
        for field, value in (("namespace", namespace), ("name", name)):
            if not _PACKAGE_PART.fullmatch(value):
                raise CreatorError("invalid_spec", f"{field} 须匹配 ^[a-z][a-z0-9_]*$", path=field)
        if namespace in RESERVED_NAMESPACES:
            raise CreatorError(
                "reserved_namespace",
                f"命名空间 {namespace!r} 保留；请换一个（例如你自己的组织名）",
                path="namespace",
            )
        if not _SEMVER.fullmatch(version):
            raise CreatorError("invalid_spec", "version 须为 X.Y.Z", path="version")
        title = package.get("title") or name
        description = package.get("description") or ""
        return {
            "namespace": namespace,
            "name": name,
            "version": version,
            "title": str(title),
            "description": str(description),
        }

    # ───────────────────────── 写成员 ─────────────────────────

    async def write_skill(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        """按 Skill Spec 在草稿内生成 ``skills/<key>/SKILL.md``。"""
        root = self._draft_dir(str(payload.get("draft_id", "")))
        try:
            text = render_skill_markdown(_mapping(payload, "skill"))
        except ArtifactError as error:
            raise _artifact_error(error) from error
        key = payload["skill"]["key"]
        path = root / "skills" / key / "SKILL.md"
        self._write(path, text)
        identity = self._identity(root)
        return {
            "draft_id": payload["draft_id"],
            "path": f"skills/{key}/SKILL.md",
            "member": f"{identity['namespace']}.{identity['name']}.{key}",
        }

    async def write_operation(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        """按固定配方在草稿内生成 ``operations/<key>.py``。"""
        root = self._draft_dir(str(payload.get("draft_id", "")))
        try:
            text = render_operation_module(_mapping(payload, "operation"))
        except ArtifactError as error:
            raise _artifact_error(error) from error
        key = payload["operation"]["key"]
        self._write(root / "operations" / f"{key}.py", text)
        identity = self._identity(root)
        return {
            "draft_id": payload["draft_id"],
            "path": f"operations/{key}.py",
            "member": f"{identity['namespace']}.{identity['name']}.{key}",
        }

    @staticmethod
    def _identity(root: Path) -> dict[str, str]:
        """读草稿头段里的包身份（``members`` 尚未生成时也能读）。"""
        identity = header_from_text((root / "ability.yaml").read_text(encoding="utf-8"))["identity"]
        return {"namespace": identity["namespace"], "name": identity["name"]}

    async def write_manifest(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        """用仓库自带的构建器把草稿构建成标准包（生成 ``members``）。"""
        root = self._draft_dir(str(payload.get("draft_id", "")))
        try:
            result = build(root)
        except BuildError as error:
            raise CreatorError("build_failed", str(error)) from error
        return {
            "draft_id": payload["draft_id"],
            "changed": result.changed,
            "files": self._files(root),
        }

    # ───────────────────────── 校验 ─────────────────────────

    async def validate(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        """按产物类型逐项校验草稿，返回通过标记与逐条结果。"""
        root = self._draft_dir(str(payload.get("draft_id", "")))
        kind = _text(payload, "artifact_type")
        checks: list[dict[str, Any]] = []
        if kind == "skill":
            self._validate_build(root, checks)
            self._validate_member(root, checks, "skills", payload.get("member_key"))
        elif kind == "operation":
            self._validate_build(root, checks)
            self._validate_abi(root, checks)
            self._validate_member(root, checks, "operations", payload.get("member_key"))
        else:
            raise CreatorError(
                "invalid_request", "artifact_type 只支持 skill 或 operation", path="artifact_type"
            )
        return {
            "draft_id": payload["draft_id"],
            "artifact_type": kind,
            "passed": all(item["ok"] for item in checks),
            "checks": checks,
        }

    def _validate_build(self, root: Path, checks: list[dict[str, Any]]) -> None:
        try:
            check(root)
        except IndexMismatchError:
            # 索引过期不是产物有问题：成员文件已经写好，只差 build_package 重新生成索引。
            # 单独给一句能照着做的提示，不把整段 diff 甩给模型。
            checks.append(
                {
                    "name": "strict_build",
                    "ok": False,
                    "detail": (
                        "成员索引不是最新的：请先调用 build_package（参数 draft_id），"
                        "再重新调用 validate_artifact。不要修改 Spec。"
                    ),
                }
            )
        except Exception as error:  # noqa: BLE001 - 逐项回传失败原因，不中断其余检查
            checks.append({"name": "strict_build", "ok": False, "detail": str(error)[:2000]})
        else:
            checks.append({"name": "strict_build", "ok": True, "detail": "构建器严格校验通过"})

    def _validate_abi(self, root: Path, checks: list[dict[str, Any]]) -> None:
        try:
            validate_source_tree(root)
        except Exception as error:  # noqa: BLE001
            checks.append({"name": "operation_abi", "ok": False, "detail": str(error)[:2000]})
        else:
            checks.append({"name": "operation_abi", "ok": True, "detail": "入口 ABI 预检通过"})

    def _validate_member(
        self, root: Path, checks: list[dict[str, Any]], folder: str, key: Any
    ) -> None:
        if not isinstance(key, str) or not key:
            return
        present = (
            (root / folder / key).is_dir()
            if folder == "skills"
            else (root / folder / f"{key}.py").is_file()
        )
        checks.append(
            {
                "name": "member_present",
                "ok": present,
                "detail": f"{folder}/{key} " + ("已生成" if present else "不存在"),
            }
        )

    # ───────────────────────── 模板 ─────────────────────────

    async def validate_template(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        """校验模板 Spec 的形状，并对照目录核对每个成员引用。"""
        spec = _mapping(payload, "template")
        checks: list[dict[str, Any]] = []
        try:
            request = render_template_request(spec)
        except ArtifactError as error:
            raise _artifact_error(error) from error
        checks.append({"name": "template_shape", "ok": True, "detail": "七组字段可解析"})
        members = {item["member"] for item in request["available_members"]}
        missing = [m for m in REQUIRED_CONTROL_MEMBERS if m not in members]
        checks.append(
            {
                "name": "control_members",
                "ok": not missing,
                "detail": "必需的控制成员齐全" if not missing else f"缺少 {missing}",
            }
        )
        checks.append(
            {
                "name": "max_iterations",
                "ok": request["context_policy"]["max_iterations"] > 0,
                "detail": f"max_iterations={request['context_policy']['max_iterations']}",
            }
        )
        checks.append(_store_acceptance(request))
        return {
            "template": request,
            "passed": all(item["ok"] for item in checks),
            "checks": checks,
        }

    # ───────────────────────── 安装 ─────────────────────────

    async def install(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        """把构建好的草稿安装进安装根。"""
        root = self._draft_dir(str(payload.get("draft_id", "")))
        if self._install_root is None:
            raise CreatorError("install_root_unavailable", "能力包安装根未配置")
        try:
            check(root)
        except BuildError as error:
            raise CreatorError("build_failed", str(error)) from error
        try:
            validate_source_tree(root)
        except ManifestValidationError as error:
            raise CreatorError("operation_abi_failed", str(error)) from error
        try:
            result = AbilityInstaller(self._install_root).install(root)
        except InstallerError as error:
            raise CreatorError(error.code, str(error)) from error
        definition = parse_definition(
            (root / "ability.yaml").read_text(encoding="utf-8"), source=str(root)
        )
        return {
            "full_name": result.full_name,
            "version": result.version,
            "package_digest": result.package_digest,
            "already_installed": result.already_installed,
            "members": sorted(
                f"{definition.identity.namespace}.{definition.identity.name}.{key}"
                for key in (*definition.operations, *definition.skills)
            ),
            "member_records": [
                {
                    "namespace": definition.identity.namespace,
                    "name": definition.identity.name,
                    "member": f"{definition.identity.namespace}.{definition.identity.name}.{key}",
                    "type": "skill" if key in definition.skills else "operation",
                    "version": definition.identity.version,
                    "ability_type": "external",
                }
                for key in (*definition.operations, *definition.skills)
            ],
        }
