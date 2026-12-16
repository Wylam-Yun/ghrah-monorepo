# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0

from __future__ import annotations

import json
import logging
from collections.abc import AsyncIterator
from dataclasses import replace
from typing import TYPE_CHECKING, Any

from ghrah.chat.content import (
    AudioBlock,
    ErrorBlock,
    FileBlock,
    ImageBlock,
    ReasoningBlock,
    TextBlock,
    ToolCallBlock,
    ToolCallChunkBlock,
    expand_video_blocks,
)
from ghrah.chat.format import ChatFormat, LLMResponse, LLMStreamEvent
from ghrah.chat.message import ChatMessage
from ghrah.types.tokens import TokenUsage

if TYPE_CHECKING:
    from ghrah.types.config_types import ModelOverrides

logger = logging.getLogger(__name__)


def _first(*values: Any) -> Any:
    """取第一个非 None 值；SDK 对象与 dict 双轨取值时消除 ``None`` 噪声。"""

    for value in values:
        if value is not None:
            return value
    return None


def _as_dict(obj: Any) -> dict[str, Any]:
    """SDK 分块对象转 dict 视图；非映射形态返回空 dict（不抛错）。"""

    if isinstance(obj, dict):
        return obj
    if hasattr(obj, "model_dump"):
        try:
            dumped = obj.model_dump()
            return dumped if isinstance(dumped, dict) else {}
        except Exception:  # noqa: BLE001 - SDK dump 失败按无字段处理
            return {}
    if hasattr(obj, "dict"):
        try:
            dumped = obj.dict()
            return dumped if isinstance(dumped, dict) else {}
        except Exception:  # noqa: BLE001
            return {}
    return {}


def _pick_usage(chunk: Any, current: dict[str, Any] | None) -> dict[str, Any] | None:
    """取分块里的 usage（OpenAI 在末块带）；空/None 时保留上一个非空值。"""

    usage = _first(getattr(chunk, "usage", None), _as_dict(chunk).get("usage"))
    if isinstance(usage, dict) and usage:
        return usage
    if usage is not None and not isinstance(usage, dict):
        usage = _as_dict(usage)
        if usage:
            return usage
    return current


class OpenAIFormat(ChatFormat):
    def __init__(
        self,
        model: str = "",
        api_key: str | None = None,
        base_url: str | None = None,
        temperature: float | None = 0.7,
        max_tokens: int | None = None,
        top_p: float | None = None,
        connection_options: dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> None:
        super().__init__()
        self._model = model
        self._api_key = api_key
        self._base_url = base_url
        self._temperature = temperature
        self._max_tokens = max_tokens
        self._top_p = top_p
        self._top_k: int | None = None
        self._client: Any = None
        self._connection_options = dict(connection_options or {})

    @property
    def model(self) -> str:
        return self._model

    def apply_model_overrides(self, overrides: ModelOverrides) -> None:

        super().apply_model_overrides(overrides)
        if overrides.top_k is not None:
            self._top_k = overrides.top_k

    def _get_client(self) -> Any:
        if self._client is None:
            import openai

            kwargs: dict[str, Any] = dict(self._connection_options)
            if self._api_key:
                kwargs["api_key"] = self._api_key
            if self._base_url:
                kwargs["base_url"] = self._base_url
            self._client = openai.AsyncOpenAI(**kwargs)
        return self._client

    async def generate(
        self,
        messages: list[ChatMessage],
        tools: list[dict[str, Any]] | None = None,
    ) -> LLMResponse:
        client = self._get_client()
        formatted = self._format_messages(messages)

        api_kwargs: dict[str, Any] = {
            "model": self._model,
            "messages": formatted,
        }
        if self._max_tokens is not None:
            api_kwargs["max_tokens"] = self._max_tokens
        if self._top_p is not None:
            api_kwargs["top_p"] = self._top_p

        if self._temperature is not None:
            api_kwargs["temperature"] = self._temperature

        effective_tools = tools if tools is not None else self._tools
        if effective_tools:
            api_kwargs["tools"] = self._format_tools(effective_tools)

        if self._top_k is not None:
            api_kwargs["top_k"] = self._top_k
        response = await client.chat.completions.create(
            **self._request_kwargs(api_kwargs, client.chat.completions.create)
        )
        return self._parse_response(response)

    async def stream(
        self,
        messages: list[ChatMessage],
        tools: list[dict[str, Any]] | None = None,
    ) -> AsyncIterator[LLMStreamEvent]:
        """流式生成：逐块产出增量，收尾拼出与非流式同构的完整 ``LLMResponse``。

        兼容 DeepSeek/zhipu 系的 ``reasoning_content`` 增量、OpenAI 的
        ``tool_calls`` 分片（按 ``index`` 聚合 arguments）、末块 ``usage``。
        传输异常统一 :class:`LLMError`；``CancelledError`` 原样透传；句柄必关。
        """
        from ghrah.llm.errors import LLMError

        client = self._get_client()
        formatted = self._format_messages(messages)

        api_kwargs: dict[str, Any] = {
            "model": self._model,
            "messages": formatted,
            "stream": True,
        }
        if self._max_tokens is not None:
            api_kwargs["max_tokens"] = self._max_tokens
        if self._top_p is not None:
            api_kwargs["top_p"] = self._top_p
        if self._temperature is not None:
            api_kwargs["temperature"] = self._temperature
        effective_tools = tools if tools is not None else self._tools
        if effective_tools:
            api_kwargs["tools"] = self._format_tools(effective_tools)
        if self._top_k is not None:
            api_kwargs["top_k"] = self._top_k

        try:
            chunk_stream = await client.chat.completions.create(
                **self._request_kwargs(api_kwargs, client.chat.completions.create)
            )
        except Exception as exc:  # noqa: BLE001 - SDK 异常类型由发行版决定
            raise LLMError(self._model, f"stream request failed: {exc}") from exc

        # 聚合状态：文本/推理按序拼；tool_calls 按 index 聚合（id/name 首块到、
        # arguments 逐块追加）。choice 结构在 dict 与 SDK 对象间形态不一，双轨取值。
        text_parts: list[str] = []
        reasoning_parts: list[str] = []
        tool_acc: dict[int, dict[str, Any]] = {}
        tool_order: list[int] = []
        finish_reason: str | None = None
        usage: dict[str, Any] | None = None
        model_name = ""

        try:
            async for chunk in chunk_stream:
                model_name = _first(getattr(chunk, "model", "")) or model_name
                usage = _pick_usage(chunk, usage)
                choices = getattr(chunk, "choices", None) or _as_dict(chunk).get("choices") or []
                if not choices:
                    continue
                choice = choices[0]
                finish_reason = (
                    _first(
                        getattr(choice, "finish_reason", None),
                        _as_dict(choice).get("finish_reason"),
                    )
                    or finish_reason
                )
                delta = getattr(choice, "delta", None) or _as_dict(choice).get("delta") or {}

                reasoning_chunk = _first(
                    getattr(delta, "reasoning_content", None),
                    _as_dict(delta).get("reasoning_content"),
                )
                if reasoning_chunk:
                    reasoning_parts.append(str(reasoning_chunk))
                    yield LLMStreamEvent(block=ReasoningBlock(reasoning=str(reasoning_chunk)))

                content_chunk = _first(
                    getattr(delta, "content", None), _as_dict(delta).get("content")
                )
                if content_chunk:
                    text_parts.append(str(content_chunk))
                    yield LLMStreamEvent(block=TextBlock(text=str(content_chunk)))

                tc_deltas = (
                    getattr(delta, "tool_calls", None) or _as_dict(delta).get("tool_calls") or []
                )
                for tc in tc_deltas:
                    idx = _first(getattr(tc, "index", None), _as_dict(tc).get("index"))
                    if idx is None:
                        idx = 0
                    entry = tool_acc.setdefault(idx, {"id": "", "name": "", "arguments": ""})
                    if idx not in tool_order:
                        tool_order.append(idx)
                    fn = getattr(tc, "function", None) or _as_dict(tc).get("function") or {}
                    # OpenAI 形态：id/name 在分片直层（与 function 同级）；
                    # 部分厂商把它们塞进 function——两处都查。
                    entry["id"] = (
                        _first(
                            getattr(tc, "id", None),
                            _as_dict(tc).get("id"),
                            getattr(fn, "id", None),
                            _as_dict(fn).get("id"),
                        )
                        or entry["id"]
                    )
                    entry["name"] = (
                        _first(
                            getattr(tc, "name", None),
                            _as_dict(tc).get("name"),
                            getattr(fn, "name", None),
                            _as_dict(fn).get("name"),
                        )
                        or entry["name"]
                    )
                    args_chunk = _first(
                        getattr(fn, "arguments", None), _as_dict(fn).get("arguments")
                    )
                    if args_chunk:
                        entry["arguments"] += str(args_chunk)
                        yield LLMStreamEvent(
                            block=ToolCallChunkBlock(
                                index=idx,
                                id=entry["id"] or None,
                                name=entry["name"] or None,
                                arguments_chunk=str(args_chunk),
                            )
                        )
        except Exception as exc:  # noqa: BLE001 - SDK/网络异常类型不可枚举
            raise LLMError(self._model, f"stream interrupted: {exc}") from exc
        finally:
            close = getattr(chunk_stream, "close", None)
            if close is not None:
                try:
                    await close()
                except Exception:  # noqa: BLE001 - 关闭失败不掩盖主流程
                    logger.debug("stream close failed", exc_info=True)

        # ── 收尾：拼出与非流式同构的完整响应 ──
        content_blocks: list[Any] = []
        if reasoning_parts:
            content_blocks.append(ReasoningBlock(reasoning="".join(reasoning_parts)))
        if text_parts:
            content_blocks.append(TextBlock(text="".join(text_parts)))
        for idx in tool_order:
            entry = tool_acc[idx]
            try:
                arguments: dict[str, Any] = (
                    json.loads(entry["arguments"]) if entry["arguments"] else {}
                )
            except json.JSONDecodeError, TypeError:
                arguments = {}
            content_blocks.append(
                ToolCallBlock(
                    id=entry["id"] or "",
                    name=entry["name"],
                    arguments=arguments,
                )
            )
        if not content_blocks:
            content_blocks.append(TextBlock(text=""))

        token_usage = None
        if usage:
            prompt_details = usage.get("prompt_tokens_details") or {}
            token_usage = TokenUsage(
                input_tokens=usage.get("prompt_tokens", 0) or 0,
                output_tokens=usage.get("completion_tokens", 0) or 0,
                total_tokens=usage.get("total_tokens", 0) or 0,
                cache_read_tokens=prompt_details.get("cached_tokens", 0) or 0,
            )

        response_metadata: dict[str, Any] = {}
        if model_name:
            response_metadata["model"] = model_name
        if finish_reason:
            response_metadata["finish_reason"] = finish_reason
        if usage:
            response_metadata["usage"] = {
                "prompt_tokens": usage.get("prompt_tokens", 0),
                "completion_tokens": usage.get("completion_tokens", 0),
                "total_tokens": usage.get("total_tokens", 0),
            }

        yield LLMStreamEvent(
            response=LLMResponse(
                content_blocks=content_blocks,
                token_usage=token_usage,
                response_metadata=response_metadata,
            )
        )

    def _format_messages(self, messages: list[ChatMessage]) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        for msg in messages:
            msg = replace(msg, content_blocks=expand_video_blocks(msg.content_blocks))
            role = "assistant" if msg.role == "ai" else msg.role
            formatted = self._format_single_message(msg, role)
            if isinstance(formatted, list):
                result.extend(formatted)
            else:
                result.append(formatted)
        return result

    def _format_single_message(
        self, msg: ChatMessage, role: str
    ) -> dict[str, Any] | list[dict[str, Any]]:
        if msg.role == "tool":
            results = msg.tool_results
            if results:
                return {
                    "role": "tool",
                    "tool_call_id": results[0].tool_call_id,
                    "content": results[0].content,
                }
            return {"role": "tool", "tool_call_id": "", "content": ""}

        has_multimodal = any(
            isinstance(b, (ImageBlock, AudioBlock, FileBlock)) for b in msg.content_blocks
        )

        if not has_multimodal and not msg.has_tool_calls:
            text_parts = []
            for b in msg.content_blocks:
                if isinstance(b, TextBlock):
                    text_parts.append(b.text)
                elif isinstance(b, ReasoningBlock):
                    pass
            content = "".join(text_parts) or None
            d: dict[str, Any] = {"role": role, "content": content}

            reasoning_blocks = msg.find_blocks(ReasoningBlock)
            if reasoning_blocks and msg.role == "ai":
                d["reasoning_content"] = reasoning_blocks[0].reasoning

            tool_calls_list = msg.tool_calls
            if tool_calls_list and msg.role == "ai":
                d["tool_calls"] = [
                    {
                        "id": tc.id,
                        "type": "function",
                        "function": {
                            "name": tc.name,
                            "arguments": json.dumps(tc.arguments, ensure_ascii=False),
                        },
                    }
                    for tc in tool_calls_list
                ]
            return d

        content_parts: list[dict[str, Any]] = []
        for b in msg.content_blocks:
            if isinstance(b, TextBlock):
                content_parts.append({"type": "text", "text": b.text})
            elif isinstance(b, ReasoningBlock):
                pass
            elif isinstance(b, ImageBlock):
                if b.url:
                    content_parts.append(
                        {
                            "type": "image_url",
                            "image_url": {"url": b.url},
                        }
                    )
                elif b.base64:
                    img_part: dict[str, Any] = {
                        "type": "image_url",
                        "image_url": {
                            "url": f"data:{b.mime_type or 'image/png'};base64,{b.base64}"
                        },
                    }
                    content_parts.append(img_part)
            elif isinstance(b, AudioBlock):
                content_parts.append(
                    {
                        "type": "input_audio",
                        "input_audio": {
                            "data": b.data,
                            "format": b.mime_type.split("/")[-1] if b.mime_type else "wav",
                        },
                    }
                )
            elif isinstance(b, FileBlock):
                file_part: dict[str, Any] = {
                    "type": "file",
                    "file": {},
                }
                if b.base64:
                    file_part["file"]["file_data"] = (
                        f"data:{b.mime_type or 'application/octet-stream'};base64,{b.base64}"
                    )
                if b.filename:
                    file_part["file"]["filename"] = b.filename
                content_parts.append(file_part)

        result_dict: dict[str, Any] = {"role": role, "content": content_parts}

        reasoning_blocks = msg.find_blocks(ReasoningBlock)
        if reasoning_blocks and msg.role == "ai":
            result_dict["reasoning_content"] = reasoning_blocks[0].reasoning

        tool_calls_list = msg.tool_calls
        if tool_calls_list and msg.role == "ai":
            result_dict["tool_calls"] = [
                {
                    "id": tc.id,
                    "type": "function",
                    "function": {
                        "name": tc.name,
                        "arguments": json.dumps(tc.arguments, ensure_ascii=False),
                    },
                }
                for tc in tool_calls_list
            ]

        return result_dict

    def _format_tools(self, tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
        formatted: list[dict[str, Any]] = []
        for tool in tools:
            if "function" in tool and "type" in tool:
                formatted.append(tool)
            else:
                func_schema: dict[str, Any] = {
                    "name": tool.get("name", ""),
                    "parameters": tool.get("parameters", tool.get("args", {})),
                }
                if tool.get("description"):
                    func_schema["description"] = tool["description"]
                formatted.append({"type": "function", "function": func_schema})
        return formatted

    def _parse_response(self, response: Any) -> LLMResponse:
        choice = response.choices[0] if response.choices else None
        if choice is None:
            return LLMResponse(
                content_blocks=[
                    ErrorBlock(error_type="provider_error", message="No choices in response")
                ]
            )

        message = choice.message
        content_blocks: list[Any] = []

        # DeepSeek reasoning_content
        reasoning_content = getattr(message, "reasoning_content", None)
        if reasoning_content:
            content_blocks.append(ReasoningBlock(reasoning=str(reasoning_content)))

        # Parse content (text)
        content = getattr(message, "content", None)
        if content:
            if isinstance(content, str):
                content_blocks.append(TextBlock(text=content))
            elif isinstance(content, list):
                for part in content:
                    if isinstance(part, dict):
                        if part.get("type") == "text":
                            content_blocks.append(TextBlock(text=part.get("text", "")))
                        elif part.get("type") == "reasoning":
                            content_blocks.append(
                                ReasoningBlock(
                                    reasoning=str(part.get("text", part.get("reasoning", "")))
                                )
                            )

        # Parse tool_calls
        tool_calls = getattr(message, "tool_calls", None)
        if tool_calls:
            for tc in tool_calls:
                arguments: dict[str, Any] = {}
                func = getattr(tc, "function", None)
                if func:
                    args_str = getattr(func, "arguments", "{}")
                    try:
                        arguments = json.loads(args_str) if isinstance(args_str, str) else args_str
                    except json.JSONDecodeError, TypeError:
                        arguments = {}
                    name = getattr(func, "name", "")
                else:
                    arguments = tc.get("arguments", tc.get("args", {}))
                    name = tc.get("name", "")

                content_blocks.append(
                    ToolCallBlock(
                        id=getattr(tc, "id", ""),
                        name=name,
                        arguments=arguments,
                    )
                )

        if not content_blocks and not tool_calls:
            content_blocks.append(TextBlock(text=""))

        # Token usage（归一化口径：prompt_tokens 已含 cached_tokens，cache 维度单列）
        token_usage = None
        usage = getattr(response, "usage", None)
        if usage:
            input_tokens = getattr(usage, "prompt_tokens", 0) or 0
            output_tokens = getattr(usage, "completion_tokens", 0) or 0
            prompt_details = getattr(usage, "prompt_tokens_details", None)
            cached_tokens = getattr(prompt_details, "cached_tokens", 0) if prompt_details else 0
            token_usage = TokenUsage(
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                total_tokens=getattr(usage, "total_tokens", 0) or (input_tokens + output_tokens),
                cache_read_tokens=cached_tokens or 0,
            )

        # Response metadata
        response_metadata: dict[str, Any] = {}
        model_name = getattr(response, "model", None)
        if model_name:
            response_metadata["model"] = model_name
        finish_reason = getattr(choice, "finish_reason", None)
        if finish_reason:
            response_metadata["finish_reason"] = finish_reason
        raw_usage = getattr(response, "usage", None)
        if raw_usage:
            response_metadata["usage"] = {
                "prompt_tokens": getattr(raw_usage, "prompt_tokens", 0),
                "completion_tokens": getattr(raw_usage, "completion_tokens", 0),
                "total_tokens": getattr(raw_usage, "total_tokens", 0),
            }

        return LLMResponse(
            content_blocks=content_blocks,
            token_usage=token_usage,
            response_metadata=response_metadata,
            raw=response,
        )
