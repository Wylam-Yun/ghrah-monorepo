# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""能力 Hub 上传代理的客户端逻辑（Subject 侧）。

背景与契约（2026-12-17 真机实测记录，Hub ``192.168.91.52:5180``）：

- 上传：``POST /api/v1/packages``，multipart 字段 ``file``（zip）+ ``uploaded_by``；
- 详情：``GET /api/v1/packages/{ns}/{name}/versions/{version}``；
- 下载：``GET .../versions/{version}/download``，字节与上传原件一致（SHA-256 可核对）；
- Hub 不允许浏览器直连（CORS），必须由 Subject 代理。

UNVERIFIED（Hub 不可达期间无法真机核对，真机联调时验证）：重复上传同版本的
Hub 原生行为——接受幂等还是 409 拒绝。本模块因此对两种行为都收敛：
409 时下载已登记版本比对字节 SHA-256，一致按「已登记」幂等成功返回，
不一致才是同版本冲突。该语义不依赖 409 响应体形状。
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from typing import Any

import aiohttp

from ghrah.subject.ability_creator.service import CreatorError

logger = logging.getLogger(__name__)

#: 上传/下载单跳超时（秒）。Hub 是内网服务，30s 足够覆盖百兆级包。
_HUB_TIMEOUT_S = 30.0


def sha256_hex(blob: bytes) -> str:
    """zip 字节的 SHA-256 hex（交付页展示与幂等比对共用同一口径）。"""
    return hashlib.sha256(blob).hexdigest()


def hub_page_url(base_url: str, namespace: str, name: str, version: str) -> str:
    """Hub 详情页（人读）链接，形状实测为 ``/p/{ns}/{name}?version={version}``。"""
    return f"{base_url}/p/{namespace}/{name}?version={version}"


def _api(base_url: str, path: str) -> str:
    return f"{base_url}/api/v1{path}"


async def _download_registered(
    session: aiohttp.ClientSession,
    base_url: str,
    namespace: str,
    name: str,
    version: str,
) -> bytes | None:
    """拉取 Hub 上同版本已登记包的字节；不存在或失败返回 None。"""
    url = _api(base_url, f"/packages/{namespace}/{name}/versions/{version}/download")
    try:
        async with session.get(url) as response:
            if response.status != 200:
                return None
            return await response.read()
    except (aiohttp.ClientError, OSError, asyncio.TimeoutError):
        return None


async def publish_to_hub(
    *,
    base_url: str,
    uploaded_by: str,
    namespace: str,
    name: str,
    version: str,
    blob: bytes,
) -> dict[str, Any]:
    """把打包好的 zip 上传登记到 Hub，返回交付页要展示的结果。

    幂等语义：同版本同字节重传 = 已登记成功（``already_registered``）；
    同版本不同字节 = ``hub_conflict``。网络/超时/5xx 归类 ``hub_unreachable``/
    ``hub_error``，由路由层映射 502。
    """
    digest = sha256_hex(blob)
    filename = f"{namespace}.{name}-{version}.zip"
    detail_url = _api(base_url, f"/packages/{namespace}/{name}/versions/{version}")
    result: dict[str, Any] = {
        "registered": False,
        "already_registered": False,
        "namespace": namespace,
        "name": name,
        "version": version,
        "sha256": digest,
        "hub_page_url": hub_page_url(base_url, namespace, name, version),
        "hub_detail_url": detail_url,
    }

    timeout = aiohttp.ClientTimeout(total=_HUB_TIMEOUT_S)
    try:
        async with aiohttp.ClientSession(timeout=timeout) as session:
            form = aiohttp.FormData()
            form.add_field(
                "file", blob, filename=filename, content_type="application/zip"
            )
            form.add_field("uploaded_by", uploaded_by)
            try:
                async with session.post(
                    _api(base_url, "/packages"), data=form
                ) as response:
                    status = response.status
                    body = await response.read()
            except (aiohttp.ClientError, OSError, asyncio.TimeoutError) as error:
                raise CreatorError(
                    "hub_unreachable", f"Hub 连接失败: {type(error).__name__}: {error}"
                ) from error

            if status in (200, 201):
                result["registered"] = True
                # Hub 回执体形状 UNVERIFIED：只浅取可序列化 detail，缺失不影响主结果。
                try:
                    parsed = json.loads(body.decode("utf-8", errors="replace"))
                    if isinstance(parsed, dict):
                        result["hub_receipt"] = parsed
                except (ValueError, UnicodeDecodeError):
                    pass
                return result

            if status == 409:
                # 同版本已存在：比对字节决定幂等还是冲突（不依赖 409 响应体形状）。
                existing = await _download_registered(session, base_url, namespace, name, version)
                if existing is not None and sha256_hex(existing) == digest:
                    result["registered"] = True
                    result["already_registered"] = True
                    return result
                raise CreatorError(
                    "hub_conflict",
                    f"Hub 上已存在 {namespace}.{name}@{version} 且内容不同；"
                    "如需替换请先到 Hub 管理侧删除该版本"
                    f"（本地 sha256={digest[:16]}…）",
                )

            snippet = body[:200].decode("utf-8", errors="replace")
            raise CreatorError(
                "hub_error",
                f"Hub 返回异常（HTTP {status}）: {snippet}",
            )
    except CreatorError:
        raise
    except (aiohttp.ClientError, OSError, asyncio.TimeoutError) as error:
        raise CreatorError(
            "hub_unreachable", f"Hub 连接失败: {type(error).__name__}: {error}"
        ) from error
