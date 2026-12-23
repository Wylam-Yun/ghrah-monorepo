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

import io
import json
import re
import time
import zipfile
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

__all__ = ["CreatorError", "CreatorService", "creator_draft_root", "resolve_draft_directory"]

_DRAFT_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_AGENT_ID_RE = re.compile(r"^[0-9a-f]{32}$")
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


def creator_draft_root(db_path: str | Path) -> Path:
    """返回与实例主库相邻的构造草稿根目录。"""
    data_dir = Path(db_path).parent
    return data_dir / "ability-creator" if data_dir.name else Path()


def resolve_draft_directory(draft_root: Path, draft_id: str) -> Path:
    """按草稿 id 查找目录，并拒绝无效 id、越界或不存在的草稿。"""
    if not isinstance(draft_id, str) or not _DRAFT_ID.fullmatch(draft_id):
        raise CreatorError("draft_not_found", f"草稿 id 非法: {draft_id!r}")
    base = draft_root.resolve()
    path = (base / f"draft-{draft_id}").resolve()
    if path.parent != base:
        raise CreatorError("draft_not_found", "草稿 id 越界")
    if not path.is_dir():
        raise CreatorError("draft_not_found", f"草稿 {draft_id!r} 不存在")
    return path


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
        return resolve_draft_directory(self._draft_root, draft_id)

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

    # ───────────────────────── 被测对象登记 ─────────────────────────

    async def register_test_target(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        """前端创建测试 Agent 后，把「本草稿的被测对象」登记进草稿目录。

        存 ``draft-<id>/test-target.json``：跟产物同生命周期、按任务天然隔离，
        不依赖浏览器 localStorage（换浏览器也还在）。构造 Agent 的
        read_trace 不填 agent_id 时由宿主按这里登记的代填——答案由系统
        记住，构造 Agent 不用猜名字、用户不用传话。
        """
        draft_id = str(payload.get("draft_id") or "")
        root = self._draft_dir(draft_id)
        agent_id = str(payload.get("test_agent_id") or "")
        agent_name = str(payload.get("test_agent_name") or "")
        room_id = str(payload.get("room_id") or "")
        if not _AGENT_ID_RE.fullmatch(agent_id):
            raise CreatorError(
                "invalid_request", f"test_agent_id 必须是 32 位 agent_id: {agent_id!r}"
            )
        if not agent_name.strip():
            raise CreatorError("invalid_request", "test_agent_name 必填")
        record: dict[str, str] = {"test_agent_id": agent_id, "test_agent_name": agent_name.strip()}
        if room_id:
            record["room_id"] = room_id
        self._write(root / "test-target.json", json.dumps(record, ensure_ascii=False, indent=2))
        return {**record, "draft_id": draft_id}

    def test_target_of_draft(self, draft_id: str) -> dict[str, str] | None:
        """读草稿登记的被测对象；没有登记或草稿不存在返回 ``None``。"""
        try:
            root = self._draft_dir(draft_id)
        except CreatorError:
            return None
        path = root / "test-target.json"
        if not path.is_file():
            return None
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
        except OSError, ValueError:
            return None
        agent_id = str(record.get("test_agent_id") or "")
        agent_name = str(record.get("test_agent_name") or "")
        if not agent_id or not agent_name:
            return None
        out = {"test_agent_id": agent_id, "test_agent_name": agent_name}
        room_id = str(record.get("room_id") or "")
        if room_id:
            out["room_id"] = room_id
        return out

    def latest_test_target(self) -> dict[str, str] | None:
        """找最近修改过 test-target.json 的草稿的登记（构造 Agent 兜底解析）。

        工坊串行推进（一个构造 Agent 同时只有一个活跃任务），取「最近登记」
        语义无歧义。没有登记返回 ``None``。
        """
        candidates = sorted(
            (p for p in self._draft_root.glob("draft-*/test-target.json") if p.is_file()),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        if not candidates:
            return None
        try:
            record = json.loads(candidates[0].read_text(encoding="utf-8"))
        except OSError, ValueError:
            return None
        agent_id = str(record.get("test_agent_id") or "")
        agent_name = str(record.get("test_agent_name") or "")
        if not agent_id or not agent_name:
            return None
        out = {"test_agent_id": agent_id, "test_agent_name": agent_name}
        room_id = str(record.get("room_id") or "")
        if room_id:
            out["room_id"] = room_id
        return out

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
        checks.append(_store_acceptance(request))
        return {
            "template": request,
            "passed": all(item["ok"] for item in checks),
            "checks": checks,
        }

    # ───────────────────────── 安装 ─────────────────────────

    # ───────────────────────── 草稿文件读写（HTTP 薄路由的服务层）─────────────────────────

    def _draft_file(self, draft_id: str, rel_path: str) -> Path:
        """把草稿内相对路径解析成绝对路径；越界、绝对路径与 ``..`` 一律拒绝。

        符号链接逃逸由 ``resolve`` 后的包含检查兜底（对齐 artifact_control 的规则）。
        """
        root = self._draft_dir(draft_id)
        value = (rel_path or "").strip().replace("\\", "/")
        if (
            not value
            or "\x00" in value
            or value.startswith("/")
            or (len(value) > 1 and value[1] == ":")
        ):
            raise CreatorError("invalid_path", "只接受草稿内的相对路径", path="path")
        parts = [part for part in value.split("/") if part not in ("", ".")]
        if not parts or any(part == ".." for part in parts):
            raise CreatorError("invalid_path", "路径不允许包含 ..", path="path")
        target = (root / Path(*parts)).resolve()
        if target != root and root not in target.parents:
            raise CreatorError("invalid_path", "路径逃出草稿目录", path="path")
        return target

    async def read_draft_file(self, draft_id: str, rel_path: str) -> str:
        """读草稿内一个文本文件（UTF-8）；不存在 404、二进制 415。"""
        target = self._draft_file(draft_id, rel_path)
        if not target.is_file():
            raise CreatorError("file_not_found", f"文件不存在: {rel_path}", path="path")
        try:
            blob = target.read_bytes()
        except OSError as error:
            raise CreatorError("file_not_found", f"文件不可读: {error}", path="path") from error
        if b"\x00" in blob:
            raise CreatorError("binary_file", "二进制文件不支持文本读取", path="path")
        try:
            return blob.decode("utf-8")
        except UnicodeDecodeError as error:
            raise CreatorError("binary_file", "不是 UTF-8 文本文件", path="path") from error

    async def write_draft_file(self, draft_id: str, rel_path: str, content: str) -> bool:
        """覆盖写草稿内一个文件；写前把旧内容备份进 ``.history/``。

        备份位置：``<草稿>/.history/<原相对路径>.<unix 时间戳>``——目录结构与原路径
        一致，人肉可找。``.history`` 内部不允许直接写（它是备份区，不是工作区）。

        Returns:
            是否发生了备份（目标已存在）。
        """
        target = self._draft_file(draft_id, rel_path)
        root = self._draft_dir(draft_id)
        relative = target.relative_to(root).as_posix()
        if relative == ".history" or relative.startswith(".history/"):
            raise CreatorError("invalid_path", ".history 是备份区，不允许写入", path="path")
        backed_up = False
        if target.exists():
            stamp = int(time.time())
            backup = root / ".history" / f"{relative}.{stamp}"
            backup.parent.mkdir(parents=True, exist_ok=True)
            backup.write_bytes(target.read_bytes())
            backed_up = True
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8", newline="\n")
        return backed_up

    # ───────────────────────── 交付物导出（zip 组装，只读）─────────────────────────

    def build_package_archive(self, namespace: str, name: str, version: str) -> bytes:
        """把安装根里某个已装版本打成 zip：条目在根目录（``ability.yaml`` 在 zip 根）。

        布局与上传导入的消费格式一致——解包后 ``operations/``/``skills/`` 直接在
        根下，入库规范化按根目录发现成员。
        """
        for label, value in (("namespace", namespace), ("name", name)):
            if not re.fullmatch(r"[a-z][a-z0-9_-]*", value or ""):
                raise CreatorError("invalid_request", f"{label} 非法: {value!r}", path=label)
        if not _SEMVER.fullmatch(version or ""):
            raise CreatorError("invalid_request", f"version 非法: {version!r}", path="version")
        if self._install_root is None:
            raise CreatorError("install_root_unavailable", "能力包安装根未配置")
        slot = (self._install_root / namespace / name / version).resolve()
        root = self._install_root.resolve()
        if root not in slot.parents or not slot.is_dir():
            raise CreatorError("package_not_found", f"包未安装: {namespace}.{name}@{version}")
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
            for path in sorted(slot.rglob("*")):
                if not path.is_file() or "__pycache__" in path.parts:
                    continue
                archive.write(path, path.relative_to(slot).as_posix())
        return buffer.getvalue()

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


# ───────────────────────── Agent 整包导出（ghrah.agent-package）─────────────────────────

#: 包身份段的合法形状（与 workbench ``agent-package.mjs`` 的 IDENTITY_SEGMENT 一致）。
_IDENTITY_SEGMENT = re.compile(r"^[a-z][a-z0-9_-]*$")


def _safe_package_path(root: Path, relative: str, label: str) -> Path:
    """把应用包内相对路径约束在包根内，返回绝对路径。"""
    value = (relative or "").strip().replace("\\", "/")
    if not value or value.startswith("/") or "\x00" in value:
        raise CreatorError("invalid_path", f"{label} 必须是包内相对路径", path=label)
    parts = [part for part in value.split("/") if part not in ("", ".")]
    if not parts or any(part == ".." for part in parts):
        raise CreatorError("invalid_path", f"{label} 不得越出包目录", path=label)
    target = (root / Path(*parts)).resolve()
    if target != root and root not in target.parents:
        raise CreatorError("invalid_path", f"{label} 不得越出包目录", path=label)
    return target


def _validate_app_package(root: Path) -> None:
    """校验 Workbench 应用包的最小结构与入口契约。"""
    import yaml

    manifest_path = _safe_package_path(root, "agent.yaml", "manifest")
    if not manifest_path.is_file():
        raise CreatorError("app_manifest_missing", "应用包缺少 agent.yaml")
    try:
        manifest = yaml.safe_load(manifest_path.read_text(encoding="utf-8"))
    except (OSError, yaml.YAMLError) as error:
        raise CreatorError("app_manifest_invalid", f"agent.yaml 不可解析: {error}") from error
    if not isinstance(manifest, Mapping) or manifest.get("format") != "ghrah.agent-package":
        raise CreatorError("app_manifest_invalid", "agent.yaml 不是 ghrah.agent-package")
    if manifest.get("kind") != "app":
        raise CreatorError("app_kind_mismatch", "应用包必须声明 kind: app")
    app = manifest.get("app")
    if not isinstance(app, Mapping):
        raise CreatorError("app_contract_missing", "kind: app 缺少 app 段")
    app_root = app.get("root")
    app_entry = app.get("entry")
    if not isinstance(app_root, str) or not isinstance(app_entry, str):
        raise CreatorError("app_contract_missing", "应用包必须声明 app.root 与 app.entry")
    entry_path = _safe_package_path(root, f"{app_root}/{app_entry}", "app.entry")
    if not entry_path.is_file():
        raise CreatorError("app_entry_missing", f"应用入口不存在: {app_root}/{app_entry}")
    template_member = next(
        (
            item
            for item in manifest.get("members", [])
            if isinstance(item, Mapping) and item.get("type") == "agent-template"
        ),
        None,
    )
    template_path = "AGENT_TEMPLATE.json"
    if isinstance(template_member, Mapping):
        data = template_member.get("data")
        if isinstance(data, Mapping) and isinstance(data.get("path"), str):
            template_path = data["path"]
    if not _safe_package_path(root, template_path, "agent-template").is_file():
        raise CreatorError("app_template_missing", f"应用模板不存在: {template_path}")


def build_agent_bundle(document: Mapping[str, Any], revision: int) -> bytes:
    """把一份模板文档打成 ``ghrah.agent-package`` zip（内存中组装，不落临时文件）。

    布局严格照 ghrah-workbench-desktop 的既有消费格式（``electron/agent-package.mjs``
    的 ``readAgentPackage``）：

    - ``agent.yaml`` 在 zip 根：``format``/``schema_version``/``identity``/``title``/
      ``description``/``members``/``dependencies``；物料型 Agent 不写 ``kind``
      （解析器缺省即 material，与 workbench 测试夹具的物料形态一致）。
    - ``AGENT_TEMPLATE.json`` 在 zip 根：模板库里的模板文档原样（metadata/model/
      prompt/context_policy/available_members/permission_request/path_request）。
    - ``dependencies`` 从 ``available_members`` 里 ``ability_type == "external"`` 且
      带版本的成员推出 ``<namespace>.<name>@<version>``，去重排序；kernel 成员
      不是包依赖，不列。外部成员缺版本时无法构成合法依赖声明，跳过（模板库
      正常写出的成员恒带版本）。

    模板没有自己的 semver——只有单调的修订号。包版本按 ``0.1.<revision-1>``
    合成：首修订导出为 ``0.1.0``，每次存新修订导出的包版本单调上升，
    与能力工坊「首版 0.1.0」的惯例对齐。

    Args:
        document: 模板文档（``record.config().document()`` 的形状）。
        revision: 模板修订号（≥1）。

    Returns:
        zip 字节串。
    """
    metadata = document.get("metadata") or {}
    namespace = str(metadata.get("namespace") or "")
    name = str(metadata.get("name") or "")
    if not _IDENTITY_SEGMENT.fullmatch(namespace) or not _IDENTITY_SEGMENT.fullmatch(name):
        raise CreatorError("invalid_request", f"模板身份非法，无法导出: {namespace!r}.{name!r}")
    version = f"0.1.{max(int(revision) - 1, 0)}"
    dependencies = sorted(
        {
            f"{member['namespace']}.{member['name']}@{member['version']}"
            for member in document.get("available_members") or []
            if isinstance(member, Mapping)
            and member.get("ability_type") == "external"
            and member.get("version")
        }
    )
    manifest = {
        "format": "ghrah.agent-package",
        "schema_version": "1",
        "identity": {"namespace": namespace, "name": name, "version": version},
        "title": str(metadata.get("title") or ""),
        "description": str(metadata.get("description") or ""),
        "members": [
            {
                "type": "agent-template",
                "member": f"{namespace}.{name}",
                "data": {
                    "title": str(metadata.get("title") or ""),
                    "path": "AGENT_TEMPLATE.json",
                },
            }
        ],
        "dependencies": dependencies,
    }
    import yaml  # 局部导入：导出是唯一用 yaml 写的路径，避免模块级硬依赖顺序问题

    manifest_text = yaml.safe_dump(manifest, sort_keys=False, allow_unicode=True)
    document_text = json.dumps(dict(document), ensure_ascii=False, indent=2) + "\n"
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("agent.yaml", manifest_text)
        archive.writestr("AGENT_TEMPLATE.json", document_text)
    return buffer.getvalue()


def build_agent_app_bundle(
    document: Mapping[str, Any],
    revision: int,
    package_root: Path,
) -> bytes:
    """把模板文档与真实工作区应用产物打成 Workbench 可导入的 ``kind: app`` 包。

    ``package_root`` 必须是项目工作区内应用包目录，包含 Workbench 契约的
    ``agent.yaml``、``AGENT_TEMPLATE.json`` 与 ``app/``。入口先按 Workbench
    语义核对，再复制清单声明的应用资源；模板文档由模板库回执原样写入。
    """
    _validate_app_package(package_root)
    metadata = document.get("metadata") or {}
    namespace = str(metadata.get("namespace") or "")
    name = str(metadata.get("name") or "")
    if not _IDENTITY_SEGMENT.fullmatch(namespace) or not _IDENTITY_SEGMENT.fullmatch(name):
        raise CreatorError("invalid_request", f"模板身份非法，无法导出: {namespace!r}.{name!r}")
    import yaml

    manifest_text = (package_root / "agent.yaml").read_text(encoding="utf-8")
    manifest = yaml.safe_load(manifest_text)
    manifest["kind"] = "app"
    manifest["identity"]["namespace"] = namespace
    manifest["identity"]["name"] = name
    manifest["identity"]["version"] = f"0.1.{max(int(revision) - 1, 0)}"
    for member in manifest.get("members", []):
        if isinstance(member, Mapping) and member.get("type") == "agent-template":
            member["member"] = f"{namespace}.{name}"
            member["data"]["path"] = "AGENT_TEMPLATE.json"
    manifest_text = yaml.safe_dump(manifest, sort_keys=False, allow_unicode=True)
    document_text = json.dumps(dict(document), ensure_ascii=False, indent=2) + "\n"
    excluded = {"agent.yaml", "AGENT_TEMPLATE.json"}
    app_root = str(manifest.get("app", {}).get("root", "app"))
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("agent.yaml", manifest_text)
        archive.writestr("AGENT_TEMPLATE.json", document_text)
        for path in sorted(package_root.rglob("*")):
            if not path.is_file() or path.name in excluded and path.parent == package_root:
                continue
            relative = path.relative_to(package_root).as_posix()
            if relative.startswith(f"{app_root}/"):
                archive.write(_safe_package_path(package_root, relative, "asset"), relative)
    return buffer.getvalue()
