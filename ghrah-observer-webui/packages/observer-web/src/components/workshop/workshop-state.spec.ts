// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import type { ActionNode } from "@ghrah/protocol";
import { describe, expect, it } from "vitest";
import {
  candidateCaseTurnIds,
  deriveWorkshopState,
  extractLatestSpec,
  isTerminalTurnStatus,
  nextPackageVersion,
  parseGhrahSpecTexts,
  parseTestCasesCsv,
  parseTestCasesJson,
  turnNodesOpenWithInput,
  wireMessageText,
} from "./workshop-state";

function node(
  id: string,
  parent: string | null,
  tools: Record<string, unknown>[] = [],
  text = "",
): ActionNode {
  return {
    id,
    parent_id: parent,
    agent_name: "ability-builder",
    timestamp: `2026-01-01T00:00:${id.padStart(2, "0")}Z`,
    iteration: Number.parseInt(id, 10) || 0,
    ability_names: tools.map((_, index) => `local.ability_creator.tool${index}`),
    agent_state: {},
    messages_delta: text
      ? [
          {
            role: "ai",
            content_blocks: [{ type: "text", text }],
            source: "agent:ability-builder",
            metadata: {},
          },
        ]
      : [],
    messages_snapshot: null,
    is_snapshot: false,
    action_results: tools.map((data) => ({
      ability_name: `local.ability_creator.${String(data.tool)}`,
      action_result: {
        outcome: data.outcome as "success" | "failure",
        data: (data.data as Record<string, unknown>) ?? {},
        next_action_hint: null,
      },
    })),
    metadata: {},
    session_id: "s1",
    created_on_branch_id: "b1",
    turn_id: null,
  };
}

const spec = `\`\`\`ghrah-spec\n${JSON.stringify({ kind: "skill", package: { namespace: "demo", name: "x", version: "0.1.0" }, key: "x", title: "X", description: "d", tags: [], body: "b" })}\n\`\`\``;
const progress = {
  currentNode: "requirements" as const,
  specConfirmed: false,
  testingFinished: false,
  deliveryFinished: false,
};

describe("deriveWorkshopState", () => {
  it("detects the latest ghrah-spec block and completes requirements", () => {
    const state = deriveWorkshopState({
      nodes: [node("1", null, [], `first\n${spec}`)],
      boundary: null,
      progress,
      kind: "skill",
    });
    expect(state.spec.status).toBe("valid");
    expect(state.complete.requirements).toBe(true);
    expect(state.states.requirements).toBe("done");
  });

  it("honors the task boundary for out-of-order history", () => {
    const state = deriveWorkshopState({
      nodes: [node("2", "1", [], spec), node("1", null)],
      boundary: { startAfterNodeId: "1", startedAt: "2026-01-01T00:00:00Z" },
      progress,
      kind: "skill",
    });
    expect(state.taskNodes.map((item) => item.id)).toEqual(["2"]);
    expect(state.complete.requirements).toBe(true);
    const before = deriveWorkshopState({
      nodes: [node("2", "1", [], spec), node("1", null)],
      boundary: { startAfterNodeId: "2", startedAt: "2026-01-01T00:00:00Z" },
      progress,
      kind: "skill",
    });
    expect(before.complete.requirements).toBe(false);
  });

  it("uses the last validation result and marks retries failed", () => {
    const validate = (passed: boolean) => ({
      tool: "validate_artifact",
      outcome: "success",
      data: { passed, checks: [{ name: "abi", ok: passed, detail: "" }] },
    });
    const nodes = [node("1", null, [validate(false)]), node("2", "1", [validate(false)])];
    const state = deriveWorkshopState({
      nodes,
      boundary: null,
      progress: { ...progress, currentNode: "generation", specConfirmed: true },
      kind: "skill",
    });
    expect(state.validation.attempts).toBe(2);
    expect(state.validation.passed).toBe(false);
    expect(state.states.generation).toBe("failed");
    const recovered = deriveWorkshopState({
      nodes: [...nodes, node("3", "2", [validate(true)])],
      boundary: null,
      progress: { ...progress, currentNode: "generation", specConfirmed: true },
      kind: "skill",
    });
    expect(recovered.validation.passed).toBe(true);
    expect(recovered.states.generation).toBe("done");
  });

  it("invalidates old generation events after rollback", () => {
    const validate = {
      tool: "validate_artifact",
      outcome: "success",
      data: { passed: true, checks: [] },
    };
    const state = deriveWorkshopState({
      nodes: [node("1", null, [validate])],
      boundary: null,
      progress: { ...progress, currentNode: "spec", invalidateAfterNodeId: "1" },
      kind: "skill",
    });
    expect(state.validation.passed).toBe(false);
    expect(state.complete.generation).toBe(false);
  });
});

describe("ghrah-spec parsing", () => {
  it("uses the latest code block and reports bad JSON", () => {
    expect(parseGhrahSpecTexts([`${spec}\nolder`, spec]).status).toBe("valid");
    const bad = parseGhrahSpecTexts([spec, "```ghrah-spec\n{bad\n```"]);
    expect(bad.status).toBe("invalid");
  });

  it("reports missing fields", () => {
    const result = parseGhrahSpecTexts(['```ghrah-spec\n{"kind":"skill"}\n```']);
    expect(result.status).toBe("invalid");
    if (result.status === "invalid") expect(result.missing).toContain("package");
  });
});

describe("test-case parsing and versions", () => {
  it("parses JSON cases and row errors", () => {
    const parsed = parseTestCasesJson(
      JSON.stringify({ cases: [{ input: "hello", must_call: ["x"] }, { input: "" }] }),
    );
    expect(parsed.cases).toHaveLength(1);
    expect(parsed.errors).toHaveLength(1);
  });

  it("parses CSV cases", () => {
    const parsed = parseTestCasesCsv('input,must_call,expected_output\n"hello, world",a;b,"x,y"\n');
    expect(parsed.errors).toEqual([]);
    expect(parsed.cases[0].must_call).toEqual(["a", "b"]);
    expect(parsed.cases[0].input).toBe("hello, world");
  });

  it("computes workshop package versions as a minor bump", () => {
    // SKILL.md 调优规则：首次 0.1.0，之后每次再装升 minor（0.2.0、0.3.0），patch 归零。
    expect(nextPackageVersion([])).toBe("0.1.0");
    expect(nextPackageVersion(["0.1.0"])).toBe("0.2.0");
    expect(nextPackageVersion(["0.1.0", "2.3.4", "1.0.0"])).toBe("2.4.0");
    expect(nextPackageVersion(["0.9.0"])).toBe("0.10.0");
    expect(nextPackageVersion(["not-a-version"])).toBe("0.1.0");
  });
});

function specBlock(title: string): string {
  return `\`\`\`ghrah-spec\n${JSON.stringify({ kind: "skill", package: { namespace: "demo", name: "x", version: "0.1.0" }, key: "x", title, description: "d", tags: [], body: "b" })}\n\`\`\``;
}

describe("extractLatestSpec time merge", () => {
  it("lets a newer Room spec win over an older node spec (user edit)", () => {
    const result = extractLatestSpec(
      [node("1", null, [], specBlock("node-version"))],
      [
        {
          content: specBlock("room-version"),
          timestamp: Date.parse("2026-01-01T00:00:05Z"),
        },
      ],
      "2026-01-01T00:00:00Z",
    );
    expect(result.status).toBe("valid");
    if (result.status === "valid") expect(result.value.title).toBe("room-version");
  });

  it("lets a newer node spec win over an older Room spec (builder re-draft)", () => {
    const result = extractLatestSpec(
      [node("5", null, [], specBlock("node-version"))],
      [
        {
          content: specBlock("room-version"),
          timestamp: Date.parse("2026-01-01T00:00:01Z") / 1000,
        },
      ],
      "2026-01-01T00:00:00Z",
    );
    expect(result.status).toBe("valid");
    if (result.status === "valid") expect(result.value.title).toBe("node-version");
  });

  it("accepts epoch-seconds Room timestamps", () => {
    // 后端 Room 条目时间戳是 epoch 秒（time.time()）：秒级时间也必须参与同一套排序。
    const result = extractLatestSpec(
      [node("1", null, [], specBlock("node-version"))],
      [
        {
          content: specBlock("room-version"),
          timestamp: Date.parse("2026-01-01T00:00:05Z") / 1000,
        },
      ],
      "2026-01-01T00:00:00Z",
    );
    expect(result.status).toBe("valid");
    if (result.status === "valid") expect(result.value.title).toBe("room-version");
  });

  it("still filters Room messages before the task boundary", () => {
    const result = extractLatestSpec(
      [node("2", null, [], specBlock("node-version"))],
      [
        {
          content: specBlock("old-room-version"),
          timestamp: Date.parse("2026-01-01T00:00:01Z"),
        },
      ],
      "2026-01-01T00:00:03Z",
    );
    // 节点 2 时间戳是 00:00:02，也在边界前——但节点由上游按边界裁剪，这里不过滤节点；
    // 本用例只验证边界前的 Room 消息不参与。
    expect(result.status).toBe("valid");
    if (result.status === "valid") expect(result.value.title).toBe("node-version");
  });
});

describe("createdAgent derivation with recreate_agent", () => {
  const instantiate = {
    tool: "instantiate_agent",
    outcome: "success",
    data: { agent_id: "agent-old", agent_name: "old" },
  };
  const recreate = {
    tool: "recreate_agent",
    outcome: "success",
    data: { agent_id: "agent-new", agent_name: "new", removed_old: true },
  };

  it("prefers a later recreate over instantiate (test target follows the live agent)", () => {
    const state = deriveWorkshopState({
      nodes: [node("1", null, [instantiate]), node("2", "1", [recreate])],
      boundary: null,
      progress,
      kind: "agent_template",
    });
    expect(state.artifacts.createdAgent?.agent_id).toBe("agent-new");
  });

  it("keeps instantiate when it is the latest success", () => {
    const state = deriveWorkshopState({
      nodes: [node("1", null, [recreate]), node("2", "1", [instantiate])],
      boundary: null,
      progress,
      kind: "agent_template",
    });
    expect(state.artifacts.createdAgent?.agent_id).toBe("agent-old");
  });

  it("ignores failed recreate attempts", () => {
    const failedRecreate = {
      tool: "recreate_agent",
      outcome: "failure",
      data: { agent_id: "", removed_old: true },
    };
    const state = deriveWorkshopState({
      nodes: [node("1", null, [instantiate]), node("2", "1", [failedRecreate])],
      boundary: null,
      progress,
      kind: "agent_template",
    });
    expect(state.artifacts.createdAgent?.agent_id).toBe("agent-old");
  });
});

describe("turn polling helpers", () => {
  it("knows the terminal turn statuses aligned with ghrah-core", () => {
    for (const status of ["closed", "failed", "interrupted", "rolled_back", "aborted"]) {
      expect(isTerminalTurnStatus(status)).toBe(true);
    }
    for (const status of ["open", "waiting_hitl", "paused", "pausing", ""]) {
      expect(isTerminalTurnStatus(status)).toBe(false);
    }
  });

  it("lists fresh candidate ids oldest-first, excluding consumed ones", () => {
    const items = [
      { turnId: "n3", status: "open" },
      { turnId: "n2", status: "closed" },
      { turnId: "n1", status: "closed" },
    ];
    // baseline 是 n1：n2/n3 都是新轮次，最旧在前；n2 被消费后只剩 n3。
    expect(candidateCaseTurnIds(items, "n1", new Set())).toEqual(["n2", "n3"]);
    expect(candidateCaseTurnIds(items, "n1", new Set(["n2"]))).toEqual(["n3"]);
  });

  it("returns no candidates when no turn is newer than the baseline", () => {
    expect(candidateCaseTurnIds([{ turnId: "n1", status: "closed" }], "n1", new Set())).toEqual([]);
    expect(candidateCaseTurnIds([], "n1", new Set())).toEqual([]);
    expect(candidateCaseTurnIds([], null, new Set())).toEqual([]);
  });

  it("treats every turn as candidate when baseline is null", () => {
    const items = [
      { turnId: "n2", status: "open" },
      { turnId: "n1", status: "closed" },
    ];
    expect(candidateCaseTurnIds(items, null, new Set())).toEqual(["n1", "n2"]);
  });

  it("returns no candidates when the baseline is missing from a truncated page", () => {
    // 页被截断找不到 baseline 时宁可继续等（最终超时标 unknown），也不拿旧轮次误判。
    const items = [
      { turnId: "n3", status: "closed" },
      { turnId: "n2", status: "closed" },
    ];
    expect(candidateCaseTurnIds(items, "n1", new Set())).toEqual([]);
  });
});

describe("turn attribution by opener text", () => {
  function openerNode(input: string, role: "user" | "ai" = "user"): ActionNode {
    return {
      ...node("1", null),
      messages_delta: [
        {
          role,
          content_blocks: [{ type: "text", text: input }],
          metadata: {},
        },
      ],
    } as ActionNode;
  }

  it("matches when a user message text equals the case input verbatim", () => {
    const nodes = [openerNode("查一下订单")];
    expect(turnNodesOpenWithInput(nodes, "查一下订单")).toBe(true);
  });

  it("rejects non-user roles and mismatched or whitespace-differing text", () => {
    expect(turnNodesOpenWithInput([openerNode("查一下订单", "ai")], "查一下订单")).toBe(false);
    expect(turnNodesOpenWithInput([openerNode("别的输入")], "查一下订单")).toBe(false);
    // 逐字匹配：首尾空白差异也不算命中（防止近似文本错认）。
    expect(turnNodesOpenWithInput([openerNode("查一下订单 ")], "查一下订单")).toBe(false);
  });

  it("scans every node in the turn, not just the first", () => {
    const nodes = [openerNode("无关"), openerNode("查一下订单")];
    expect(turnNodesOpenWithInput(nodes, "查一下订单")).toBe(true);
  });

  it("wireMessageText joins text blocks and ignores non-text blocks", () => {
    expect(
      wireMessageText({
        role: "user",
        content_blocks: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
        metadata: {},
      }),
    ).toBe("ab");
  });
});
