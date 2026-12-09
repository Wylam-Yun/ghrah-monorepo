// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import type { ActionNode, ActionResultItem, ChatMessageWire } from "@ghrah/protocol";
import {
  WORKSHOP_NODE_KEYS,
  type WorkshopArtifactKind,
  type WorkshopNodeKey,
} from "./workshop-nodes";

export type WorkshopNodeState = "idle" | "done" | "active" | "waiting" | "failed" | "interrupted";

export interface WorkshopTaskBoundary {
  startAfterNodeId: string | null;
  startedAt: string;
}

export interface WorkshopProgress {
  currentNode: WorkshopNodeKey;
  specConfirmed: boolean;
  testingFinished: boolean;
  deliveryFinished: boolean;
  /** 回退/手工改稿之后，早于此节点（含它）的生成与审阅事件全部过期。 */
  invalidateAfterNodeId?: string | null;
}

export interface WorkshopMessageInput {
  content: string;
  author?: string;
  authorType?: string;
  timestamp?: number;
  nodeId?: string;
}

export interface DeriveWorkshopStateInput {
  nodes: readonly ActionNode[];
  messages?: readonly WorkshopMessageInput[];
  boundary: WorkshopTaskBoundary | null;
  progress: WorkshopProgress;
  kind?: WorkshopArtifactKind;
}

export type SpecParseResult =
  | { status: "none" }
  | { status: "invalid"; raw: string; error: string; missing: string[] }
  | { status: "valid"; raw: string; value: Record<string, unknown>; kind: WorkshopArtifactKind };

export interface ValidationCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ValidationSummary {
  tool: "validate_artifact" | "author_template" | null;
  passed: boolean;
  attempted: boolean;
  failed: boolean;
  attempts: number;
  checks: ValidationCheck[];
  detail: string;
}

export interface WorkshopToolEvent {
  tool: string;
  outcome: string;
  data: Record<string, unknown>;
  nodeId: string;
  index: number;
}

export interface WorkshopArtifacts {
  draftId: string;
  packageInfo: Record<string, unknown> | null;
  files: string[];
  authoredFiles: Array<{ path: string; member: string; tool: string }>;
  install: Record<string, unknown> | null;
  template: Record<string, unknown> | null;
  savedTemplate: Record<string, unknown> | null;
  createdAgent: Record<string, unknown> | null;
}

export interface DerivedWorkshopState {
  states: Record<WorkshopNodeKey, WorkshopNodeState>;
  complete: Record<WorkshopNodeKey, boolean>;
  orderedNodes: ActionNode[];
  taskNodes: ActionNode[];
  spec: SpecParseResult;
  validation: ValidationSummary;
  artifacts: WorkshopArtifacts;
  events: WorkshopToolEvent[];
  generationFailed: boolean;
  reviewComplete: boolean;
}

function nodeOrderValue(node: ActionNode): [number, string, string] {
  return [node.iteration ?? 0, node.timestamp ?? "", node.id ?? ""];
}

function compareNodes(left: ActionNode, right: ActionNode): number {
  const a = nodeOrderValue(left);
  const b = nodeOrderValue(right);
  return a[0] - b[0] || a[1].localeCompare(b[1]) || a[2].localeCompare(b[2]);
}

/** 以 parent_id 为主序排序；乱序输入下仍保证父节点先于子节点。 */
export function sortActionNodes(nodes: readonly ActionNode[]): ActionNode[] {
  const unique = new Map<string, ActionNode>();
  const anonymous: ActionNode[] = [];
  for (const node of nodes) {
    if (node.id) {
      if (!unique.has(node.id)) unique.set(node.id, node);
    } else anonymous.push(node);
  }
  const byParent = new Map<string, ActionNode[]>();
  const roots: ActionNode[] = [];
  for (const node of unique.values()) {
    const parent = node.parent_id ?? "";
    if (parent && unique.has(parent)) {
      const list = byParent.get(parent) ?? [];
      list.push(node);
      byParent.set(parent, list);
    } else roots.push(node);
  }
  const sortBranch = (list: ActionNode[]) => list.sort(compareNodes);
  sortBranch(roots);
  for (const list of byParent.values()) sortBranch(list);
  const out: ActionNode[] = [];
  const seen = new Set<string>();
  const walk = (node: ActionNode) => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    out.push(node);
    for (const child of byParent.get(node.id) ?? []) walk(child);
  };
  for (const root of roots) walk(root);
  const rest = [...unique.values()].filter((node) => !seen.has(node.id)).sort(compareNodes);
  for (const node of rest) walk(node);
  return [...out, ...anonymous];
}

export function nodesAfterBoundary(
  nodes: readonly ActionNode[],
  boundary: WorkshopTaskBoundary | null,
): ActionNode[] {
  const ordered = sortActionNodes(nodes);
  const marker = boundary?.startAfterNodeId;
  if (!marker) return ordered;
  const index = ordered.findIndex((node) => node.id === marker);
  return index >= 0 ? ordered.slice(index + 1) : [];
}

function nodesAfterMarker(
  nodes: readonly ActionNode[],
  marker: string | null | undefined,
): ActionNode[] {
  if (!marker) return [...nodes];
  const index = nodes.findIndex((node) => node.id === marker);
  return index >= 0 ? nodes.slice(index + 1) : [];
}

function textOfMessage(message: { content_blocks?: readonly unknown[] }): string {
  return (message.content_blocks ?? [])
    .map((block) => {
      const item = block as { type?: unknown; text?: unknown };
      return item.type === "text" && typeof item.text === "string" ? item.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

/** Room 条目时间戳统一成 epoch 毫秒；后端当前写 epoch 秒（`time.time()`），保留毫秒兼容。 */
function roomTimeMs(timestamp: number | undefined): number {
  if (timestamp === undefined || !Number.isFinite(timestamp)) return 0;
  return timestamp < 10_000_000_000 ? timestamp * 1000 : timestamp;
}

/** 节点时间戳是 ISO 字符串；缺失或不可解析时归 0，只影响跨源排序的相对位置。 */
function nodeTimeMs(timestamp: string | undefined): number {
  if (!timestamp) return 0;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : 0;
}

function specBlocks(text: string): string[] {
  const blocks: string[] = [];
  const pattern = /```ghrah-spec[^\S\r\n]*\r?\n([\s\S]*?)```/g;
  for (const match of text.matchAll(pattern)) blocks.push(match[1].trim());
  return blocks;
}

function missingSpecFields(value: Record<string, unknown>): {
  kind: WorkshopArtifactKind;
  missing: string[];
} {
  const rawKind = typeof value.kind === "string" ? value.kind : "";
  const isTemplate =
    rawKind === "agent_template" ||
    rawKind === "agent-template" ||
    rawKind === "template" ||
    (value.metadata !== undefined && value.available_members !== undefined);
  if (isTemplate) {
    const required = ["metadata", "model", "prompt", "context_policy", "available_members"];
    return {
      kind: "agent_template",
      missing: required.filter((key) => value[key] === undefined || value[key] === null),
    };
  }
  if (rawKind === "operation") {
    const required = [
      "kind",
      "package",
      "key",
      "recipe",
      "title",
      "summary",
      "tags",
      "input",
      "output",
      "example",
    ];
    return { kind: "operation", missing: required.filter((key) => value[key] === undefined) };
  }
  const required = ["kind", "package", "key", "title", "description", "tags", "body"];
  const missing = required.filter((key) => value[key] === undefined);
  if (rawKind !== "skill") missing.unshift("kind");
  return { kind: "skill", missing: [...new Set(missing)] };
}

export function parseGhrahSpecTexts(texts: readonly string[]): SpecParseResult {
  let latest: string | null = null;
  for (const text of texts) {
    const blocks = specBlocks(text);
    if (blocks.length > 0) latest = blocks.at(-1) ?? null;
  }
  if (latest === null) return { status: "none" };
  try {
    const value = JSON.parse(latest) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { status: "invalid", raw: latest, error: "Spec must be a JSON object", missing: [] };
    }
    const record = value as Record<string, unknown>;
    const shape = missingSpecFields(record);
    if (shape.missing.length > 0) {
      return {
        status: "invalid",
        raw: latest,
        error: `Missing required fields: ${shape.missing.join(", ")}`,
        missing: shape.missing,
      };
    }
    return { status: "valid", raw: latest, value: record, kind: shape.kind };
  } catch (error) {
    return {
      status: "invalid",
      raw: latest,
      error: error instanceof Error ? error.message : String(error),
      missing: [],
    };
  }
}

export function extractLatestSpec(
  nodes: readonly ActionNode[],
  messages: readonly WorkshopMessageInput[] = [],
  boundaryStartedAt = "",
): SpecParseResult {
  // 节点正文与 Room 文本投影都可能是 Spec 载体：节点承载构造 Agent 的起草，
  // Room 承载用户回发的手改版。两边按统一时间戳（epoch 毫秒）排序后取时间上
  // 最后一份 ghrah-spec 代码块——只认节点会让用户编辑版永远被旧起草盖住。
  const startedMs = Date.parse(boundaryStartedAt);
  const timed: { timeMs: number; text: string }[] = [];
  for (const node of nodes) {
    const timeMs = nodeTimeMs(node.timestamp);
    for (const message of node.messages_delta ?? []) {
      if (message.role !== "ai" && message.role !== "tool") continue;
      const text = textOfMessage(message);
      if (text) timed.push({ timeMs, text });
    }
  }
  for (const message of messages) {
    // 节点历史已由上游按任务边界裁剪；Room 投影覆盖全部历史，在这里按任务开始时间过滤。
    if (
      Number.isFinite(startedMs) &&
      message.timestamp !== undefined &&
      roomTimeMs(message.timestamp) < startedMs
    ) {
      continue;
    }
    if (message.content) {
      timed.push({ timeMs: roomTimeMs(message.timestamp), text: message.content });
    }
  }
  // Array.sort 稳定：时间戳相同（毫秒级并列）时节点文本排在 Room 文本前，
  // 并列情况下用户回发版优先，与「用户编辑即最新」的语义一致。
  timed.sort((left, right) => left.timeMs - right.timeMs);
  return parseGhrahSpecTexts(timed.map((entry) => entry.text));
}

function shortToolName(name: string): string {
  const parts = name.split(".");
  return parts.at(-1) ?? name;
}

function collectEvents(nodes: readonly ActionNode[]): WorkshopToolEvent[] {
  const events: WorkshopToolEvent[] = [];
  nodes.forEach((node, index) => {
    for (const result of node.action_results ?? []) {
      const item = result as ActionResultItem;
      events.push({
        tool: shortToolName(item.ability_name),
        outcome: item.action_result?.outcome ?? "failure",
        data: item.action_result?.data ?? {},
        nodeId: node.id,
        index,
      });
    }
  });
  return events;
}

function latestEvent(events: readonly WorkshopToolEvent[], tool: string): WorkshopToolEvent | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].tool === tool) return events[index];
  }
  return null;
}

function successData(event: WorkshopToolEvent | null): Record<string, unknown> | null {
  return event?.outcome === "success" ? event.data : null;
}

function asChecks(value: unknown): ValidationCheck[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    const row = item as Record<string, unknown>;
    return {
      name: typeof row.name === "string" ? row.name : "check",
      ok: row.ok === true,
      detail: typeof row.detail === "string" ? row.detail : "",
    };
  });
}

function validationSummary(
  events: readonly WorkshopToolEvent[],
  kind: WorkshopArtifactKind,
): ValidationSummary {
  const tool = kind === "agent_template" ? "author_template" : "validate_artifact";
  const relevant = events.filter((event) => event.tool === tool);
  const latest = relevant.at(-1) ?? null;
  const data = latest?.data ?? {};
  const checks = asChecks(data.checks);
  const passed =
    latest?.outcome === "success" &&
    (data.passed === true || (checks.length > 0 && checks.every((check) => check.ok)));
  const detail =
    typeof data.error === "string" ? data.error : (checks.find((check) => !check.ok)?.detail ?? "");
  return {
    tool: latest ? tool : null,
    passed,
    attempted: relevant.length > 0,
    failed: relevant.length > 0 && !passed,
    attempts: relevant.length,
    checks,
    detail,
  };
}

function deriveArtifacts(events: readonly WorkshopToolEvent[]): WorkshopArtifacts {
  const draft = successData(latestEvent(events, "create_draft"));
  const authoredFiles = events
    .filter(
      (event) =>
        event.outcome === "success" &&
        (event.tool === "author_skill" || event.tool === "author_operation"),
    )
    .map((event) => ({
      path: typeof event.data.path === "string" ? event.data.path : "",
      member: typeof event.data.member === "string" ? event.data.member : "",
      tool: event.tool,
    }))
    .filter((item) => item.path);
  const build = successData(latestEvent(events, "build_package"));
  const buildFiles = Array.isArray(build?.files)
    ? build.files.filter((item): item is string => typeof item === "string")
    : [];
  const files = [
    ...new Set([...buildFiles, ...authoredFiles.map((item) => item.path)].filter(Boolean)),
  ];
  const draftId =
    (typeof draft?.draft_id === "string" && draft.draft_id) ||
    events
      .map((event) => event.data.draft_id)
      .find((item): item is string => typeof item === "string") ||
    "";
  // instantiate_agent 与 recreate_agent 的成功事件都产出“当前活的目标 Agent”
  // （输出同含 agent_id/agent_name）。调优重建后旧 Agent 已删除，同一任务内
  // 时间上最新的一个成功事件才是活 Agent——只认 instantiate 会把测试目标指向死 Agent。
  let createdAgent: Record<string, unknown> | null = null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (
      event.outcome === "success" &&
      (event.tool === "instantiate_agent" || event.tool === "recreate_agent")
    ) {
      createdAgent = event.data;
      break;
    }
  }
  return {
    draftId,
    packageInfo: (draft?.package as Record<string, unknown> | undefined) ?? null,
    files,
    authoredFiles,
    install: successData(latestEvent(events, "install_package")),
    template: successData(latestEvent(events, "author_template"))?.template as Record<
      string,
      unknown
    > | null,
    savedTemplate: successData(latestEvent(events, "save_template")),
    createdAgent,
  };
}

function completeReview(events: readonly WorkshopToolEvent[]): boolean {
  const install = latestEvent(events, "install_package");
  if (install?.outcome === "success") return true;
  const saved = latestEvent(events, "save_template");
  const created = latestEvent(events, "instantiate_agent");
  return saved?.outcome === "success" && created?.outcome === "success";
}

export function deriveWorkshopState(input: DeriveWorkshopStateInput): DerivedWorkshopState {
  const kind = input.kind ?? "skill";
  const orderedNodes = sortActionNodes(input.nodes);
  const taskNodes = nodesAfterBoundary(orderedNodes, input.boundary);
  const effectiveNodes = nodesAfterMarker(taskNodes, input.progress.invalidateAfterNodeId);
  const events = collectEvents(effectiveNodes);
  const spec = extractLatestSpec(taskNodes, input.messages ?? [], input.boundary?.startedAt ?? "");
  const validation = validationSummary(events, kind);
  const artifacts = deriveArtifacts(events);
  const reviewComplete = completeReview(events);
  const generationFailed = validation.failed;
  const complete: Record<WorkshopNodeKey, boolean> = {
    requirements: spec.status !== "none",
    spec: input.progress.specConfirmed,
    generation: validation.passed,
    review: reviewComplete,
    testing: input.progress.testingFinished,
    delivery: input.progress.deliveryFinished,
  };
  const currentIndex = WORKSHOP_NODE_KEYS.indexOf(input.progress.currentNode);
  const states = {} as Record<WorkshopNodeKey, WorkshopNodeState>;
  WORKSHOP_NODE_KEYS.forEach((key, index) => {
    if (complete[key]) {
      states[key] = "done";
      return;
    }
    if (index === currentIndex) {
      if (key === "generation" && generationFailed) states[key] = "failed";
      else states[key] = "active";
      return;
    }
    if (index === currentIndex + 1 && complete[WORKSHOP_NODE_KEYS[currentIndex]]) {
      states[key] = "waiting";
      return;
    }
    states[key] = "idle";
  });
  return {
    states,
    complete,
    orderedNodes,
    taskNodes,
    spec,
    validation,
    artifacts,
    events,
    generationFailed,
    reviewComplete,
  };
}

/**
 * 已安装包再装的下一个版本号：取已装版本里 semver 最大的一个升 minor、patch 归零
 * （SKILL.md 调优规则：首次 0.1.0，之后依次 0.2.0、0.3.0）。没有已装版本时从 0.1.0 起。
 */
export function nextPackageVersion(installedVersions: readonly string[]): string {
  let best: [number, number, number] | null = null;
  for (const version of installedVersions) {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
    if (!match) continue;
    const parts: [number, number, number] = [
      Number.parseInt(match[1], 10),
      Number.parseInt(match[2], 10),
      Number.parseInt(match[3], 10),
    ];
    if (
      best === null ||
      parts[0] - best[0] > 0 ||
      (parts[0] === best[0] && parts[1] - best[1] > 0) ||
      (parts[0] === best[0] && parts[1] === best[1] && parts[2] - best[2] > 0)
    ) {
      best = parts;
    }
  }
  if (best === null) return "0.1.0";
  return `${best[0]}.${best[1] + 1}.0`;
}

export interface WorkshopTestCase {
  id: string;
  input: string;
  must_call: string[];
  forbid_call: string[];
  expected_output: string;
  reply_requirement: string;
  result?: "pass" | "fail" | "unknown" | "";
  resultDetail?: string;
  turnId?: string;
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string") return value ? [value] : [];
  return [];
}

export function normalizeTestCase(value: unknown, index: number): WorkshopTestCase | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const input = typeof row.input === "string" ? row.input : "";
  if (!input.trim()) return null;
  return {
    id: typeof row.id === "string" && row.id ? row.id : `case-${index + 1}`,
    input,
    must_call: stringList(row.must_call),
    forbid_call: stringList(row.forbid_call),
    expected_output: typeof row.expected_output === "string" ? row.expected_output : "",
    reply_requirement: typeof row.reply_requirement === "string" ? row.reply_requirement : "",
    result: ["pass", "fail", "unknown"].includes(String(row.result))
      ? (row.result as WorkshopTestCase["result"])
      : "",
    resultDetail: typeof row.resultDetail === "string" ? row.resultDetail : "",
    turnId: typeof row.turnId === "string" ? row.turnId : undefined,
  };
}

export function parseTestCasesJson(text: string): { cases: WorkshopTestCase[]; errors: string[] } {
  try {
    const parsed = JSON.parse(text) as unknown;
    const rows = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { cases?: unknown }).cases)
        ? ((parsed as { cases: unknown[] }).cases as unknown[])
        : null;
    if (!rows)
      return { cases: [], errors: ["JSON must be an array or an object with a cases array"] };
    const cases: WorkshopTestCase[] = [];
    const errors: string[] = [];
    rows.forEach((row, index) => {
      const item = normalizeTestCase(row, index);
      if (item) cases.push(item);
      else errors.push(`Row ${index + 1} is missing a non-empty input`);
    });
    return { cases, errors };
  } catch (error) {
    return { cases: [], errors: [error instanceof Error ? error.message : String(error)] };
  }
}

function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (char === '"') quoted = false;
      else cell += char;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(cell);
      cell = "";
    } else if (char === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (char !== "\r") cell += char;
  }
  row.push(cell);
  rows.push(row);
  return rows.filter((item) => item.some((cellValue) => cellValue.trim() !== ""));
}

export function parseTestCasesCsv(text: string): { cases: WorkshopTestCase[]; errors: string[] } {
  const rows = csvRows(text);
  const header = rows.shift()?.map((cell) => cell.trim()) ?? [];
  const inputIndex = header.indexOf("input");
  if (inputIndex < 0) return { cases: [], errors: ["CSV header must contain input"] };
  const pick = (row: string[], key: string) => {
    const index = header.indexOf(key);
    return index >= 0 ? (row[index] ?? "") : "";
  };
  const cases: WorkshopTestCase[] = [];
  const errors: string[] = [];
  rows.forEach((row, index) => {
    const input = row[inputIndex] ?? "";
    if (!input.trim()) {
      errors.push(`Row ${index + 2} is missing input`);
      return;
    }
    cases.push({
      id: `case-${index + 1}`,
      input,
      must_call: pick(row, "must_call")
        .split(";")
        .map((item) => item.trim())
        .filter(Boolean),
      forbid_call: pick(row, "forbid_call")
        .split(";")
        .map((item) => item.trim())
        .filter(Boolean),
      expected_output: pick(row, "expected_output"),
      reply_requirement: pick(row, "reply_requirement"),
      result: "",
    });
  });
  return { cases, errors };
}

/**
 * 轮次终态取值，与 ghrah-core `context/turn.py` 的 TERMINAL_STATUSES 对齐
 * （closed/failed/interrupted/rolled_back/aborted）；open/waiting_hitl/paused/pausing 都是非终态。
 */
export const TURN_TERMINAL_STATUSES = [
  "closed",
  "failed",
  "interrupted",
  "rolled_back",
  "aborted",
] as const;

export function isTerminalTurnStatus(status: string): boolean {
  return (TURN_TERMINAL_STATUSES as readonly string[]).includes(status);
}

export interface TurnPollItem {
  turnId: string;
  status: string;
}

/**
 * 从轮次列表页（listTurns 契约：最新在前）选出**待核验归属**的候选轮次 id：
 * baseline 之后才出现、未被本轮其他用例消费的，按创建先后（最旧在前）返回。
 *
 * 位置只够当候选，不是归属证据：并发轮次（用户手动聊的、注入的）可能排在本用例
 * 轮次前后，单靠位置会把别人的轨迹误判进本用例。归属必须再由
 * `turnNodesOpenWithInput` 核验 opener 文本逐字命中。
 *
 * - `baselineTurnId` 是发送用例前最新一轮的 id；为 null 表示发送前没有任何轮次。
 * - baseline 非空却在页内找不到（页被截断）：返回空数组继续等，宁可超时标 unknown，
 *   也不拿旧轮次误判——截断场景下任何选择都不可信。
 */
export function candidateCaseTurnIds(
  items: readonly TurnPollItem[],
  baselineTurnId: string | null,
  consumed: ReadonlySet<string>,
): string[] {
  const fresh: string[] = [];
  for (const item of items) {
    if (baselineTurnId !== null && item.turnId === baselineTurnId) {
      return fresh.reverse().filter((id) => !consumed.has(id));
    }
    fresh.push(item.turnId);
  }
  if (baselineTurnId !== null) return [];
  return fresh.reverse().filter((id) => !consumed.has(id));
}

/** 把 wire 消息的 content_blocks 拼成纯文本（text 块按序拼接，非文本块忽略）。 */
export function wireMessageText(message: ChatMessageWire): string {
  return (message.content_blocks ?? [])
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
}

/**
 * 核验候选轮次的 opener：任一节点的 messages_delta 里存在 role=user 且文本与
 * 本用例输入**逐字相同**的消息，才算该轮次属于这条用例（实证：opener 用户输入
 * 逐字保存在首轮节点的 content_blocks text 里）。核验不上就不能拿它判定——
 * 位置相近不是证据。
 */
export function turnNodesOpenWithInput(nodes: readonly ActionNode[], input: string): boolean {
  for (const node of nodes) {
    for (const message of node.messages_delta ?? []) {
      if (message.role !== "user") continue;
      if (wireMessageText(message) === input) return true;
    }
  }
  return false;
}
