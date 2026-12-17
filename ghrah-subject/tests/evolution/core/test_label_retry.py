# SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
#
# SPDX-License-Identifier: Apache-2.0
"""ModelLabelJudge 批级容错测试：解析失败重采样一次，仍失败丢批不丢任务。"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from ghrah.subject.evolution.core.domain.models import Segment, SessionTrajectory, TranscriptLine
from ghrah.subject.evolution.core.domain.ports import Completion
from ghrah.subject.evolution.core.prompts.contracts import ModelLabelJudge


def _trajectory(traj_id: str) -> SessionTrajectory:
    return SessionTrajectory(
        traj_id=traj_id,
        session_id=f"session-{traj_id}",
        branch_id="b1",
        started_at="2026-11-24T07:00:00+00:00",
        ended_at="2026-11-24T07:00:01+00:00",
        turn_count=1,
        model="test-model",
        terminated_by="user_end",
        task_summary="demo",
        transcript=(
            TranscriptLine(turn=1, role="user", content="做个东西"),
            TranscriptLine(turn=1, role="assistant", content="做好了。"),
        ),
        segments=(Segment(index=1, start_turn=1, end_turn=1, kind="task"),),
    )


def _valid_payload(traj_id: str) -> str:
    import json

    return json.dumps(
        [{"traj_id": traj_id, "status": "pass", "confidence": "medium", "reason": "ok"}],
        ensure_ascii=False,
    )


class _ScriptedCompletion(Completion):
    """按脚本依次返回预设输出；用于模拟模型偶发格式抖动。"""

    def __init__(self, outputs: list[str]) -> None:
        self._outputs = list(outputs)
        self.calls = 0

    def complete(self, system: str, user: str) -> str:
        raise AssertionError("label judge uses complete_messages")

    def complete_messages(self, messages: Mapping[str, Any]) -> str:
        output = self._outputs[min(self.calls, len(self._outputs) - 1)]
        self.calls += 1
        return output


def test_retry_recovers_from_bad_first_output() -> None:
    completion = _ScriptedCompletion(["不是 JSON 的解释文本", _valid_payload("t1")])
    judge = ModelLabelJudge(completion)
    labels = judge.judge_batch([_trajectory("t1")])
    assert labels["t1"].status == "pass"
    assert completion.calls == 2


def test_double_failure_drops_batch_instead_of_raising() -> None:
    completion = _ScriptedCompletion(["垃圾输出", "还是垃圾"])
    judge = ModelLabelJudge(completion)
    labels = judge.judge_batch([_trajectory("t1")])
    # 丢批：不抛异常、该轨迹无模型 label（交回规则层 unknown）。
    assert "t1" not in labels
    assert completion.calls == 2


def test_good_batches_are_unaffected_by_bad_batch() -> None:
    # 两条轨迹各自独占一批（压低 token 预算强制分批）：
    # 第一批两次垃圾（丢批），第二批一次正常（保留）。
    completion = _ScriptedCompletion(["坏", "坏", _valid_payload("t2")])
    judge = ModelLabelJudge(completion, token_budget=1)
    labels = judge.judge_batch([_trajectory("t1"), _trajectory("t2")])
    assert "t1" not in labels
    assert labels["t2"].status == "pass"
    assert completion.calls == 3
