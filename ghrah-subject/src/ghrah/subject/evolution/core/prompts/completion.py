# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""把异步 ``ChatFormat`` 适配成同步 ``Completion``。

演化域是同步的，宿主 LLM 层是异步的；本适配器负责在线程内跑一次事件循环，
调用方用 ``LLMFactory.create(...)`` 得到 ``ChatFormat`` 后直接注入。
"""

from __future__ import annotations

import asyncio
import threading
from collections.abc import Mapping, Sequence
from typing import Any

from ghrah.chat.content import TextBlock
from ghrah.chat.format import ChatFormat
from ghrah.chat.message import ChatMessage

from ghrah.subject.evolution.core.domain.errors import GoalJudgeError
from ghrah.subject.evolution.core.domain.ports import Completion

__all__ = ["ChatFormatCompletion"]


def _run_in_thread(coroutine: Any) -> Any:
    result: dict[str, Any] = {}

    def target() -> None:
        try:
            result["value"] = asyncio.run(coroutine)
        except BaseException as exc:  # noqa: BLE001 - 跨线程传回原异常
            result["error"] = exc

    thread = threading.Thread(target=target, name="ghrah-evolution-completion", daemon=True)
    thread.start()
    thread.join()
    if "error" in result:
        raise result["error"]
    return result["value"]


_LOOP: asyncio.AbstractEventLoop | None = None
_LOOP_THREAD: threading.Thread | None = None
_LOOP_LOCK = threading.Lock()


def _shared_loop() -> asyncio.AbstractEventLoop:
    """返回长期存活的同步调用事件循环。

    不能每次 ``asyncio.run``：ChatFormat 内部的 async HTTP client 会绑定到
    第一次使用的事件循环，循环关闭后下一次调用报 ``Event loop is closed``。
    """
    global _LOOP, _LOOP_THREAD
    with _LOOP_LOCK:
        if _LOOP is None or _LOOP.is_closed() or not _LOOP.is_running():
            loop = asyncio.new_event_loop()
            thread = threading.Thread(
                target=loop.run_forever,
                name="ghrah-evolution-completion-loop",
                daemon=True,
            )
            thread.start()
            _LOOP = loop
            _LOOP_THREAD = thread
        return _LOOP


def _run(coroutine: Any) -> Any:
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run_coroutine_threadsafe(coroutine, _shared_loop()).result()
    return _run_in_thread(coroutine)


async def _generate(format: ChatFormat, messages: list[ChatMessage]) -> Any:
    """调用一次模型；优先流式，适配器未实现 stream 时回退非流式。

    与质检引擎同一口径：网关对非流式长生成有 ~60s 等待上限，进化的
    P2/P3/P10 等长输出判定走非流式必被掐断；流式没有该限制。
    """
    stream = getattr(format, "stream", None)
    if stream is not None:
        final = None
        try:
            async for event in stream(messages):
                if event.response is not None:
                    final = event.response
        except NotImplementedError:
            final = None  # 适配器声明不支持流式，回退非流式
        if final is not None:
            return final
    return await format.generate(messages)


class ChatFormatCompletion(Completion):
    """``Completion`` 的宿主实现；优先流式、回退非流式。"""

    def __init__(self, chat_format: ChatFormat) -> None:
        self._format = chat_format

    def complete(self, system: str, user: str) -> str:
        """调用模型并返回纯文本；空文本视为失败。"""
        messages = [ChatMessage.system(system), ChatMessage.user(user)]
        try:
            response = _run(_generate(self._format, messages))
        except GoalJudgeError:
            raise
        except Exception as exc:  # noqa: BLE001 - 端口边界统一异常
            raise GoalJudgeError(f"ChatFormat 生成失败: {exc}") from exc
        text = response.text.strip()
        if not text:
            raise GoalJudgeError("ChatFormat 返回空文本")
        return text

    def complete_messages(self, messages: Sequence[Mapping[str, str]]) -> str:
        """按 role/content 消息列表调用 ``generate``；system/user 映射到 ChatMessage。"""
        chat_messages: list[ChatMessage] = []
        for message in messages:
            role = str(message.get("role", "user"))
            content = str(message.get("content", ""))
            if role == "system":
                chat_messages.append(ChatMessage.system(content))
            elif role == "user":
                chat_messages.append(ChatMessage.user(content))
            elif role in {"assistant", "ai"}:
                chat_messages.append(
                    ChatMessage(role="ai", content_blocks=[TextBlock(text=content)])
                )
            else:
                raise GoalJudgeError(f"不支持的消息角色: {role}")
        try:
            response = _run(_generate(self._format, chat_messages))
        except GoalJudgeError:
            raise
        except Exception as exc:  # noqa: BLE001 - 端口边界统一异常
            raise GoalJudgeError(f"ChatFormat 生成失败: {exc}") from exc
        text = response.text.strip()
        if not text:
            raise GoalJudgeError("ChatFormat 返回空文本")
        return text
