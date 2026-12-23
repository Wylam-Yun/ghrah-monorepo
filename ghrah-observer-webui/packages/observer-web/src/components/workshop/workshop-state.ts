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
  /** 下一个任务开始的边界节点；有它时当前任务只取到它（含）为止。 */
  endAtNodeId?: string | null;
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
  nodeId?: string | null;
  /** Room 投影里这条输入触发的轮次；还没被消费时为 null/缺省。 */
  turnId?: string | null;
  /** 该轮次所属的构造 Agent session（由 Room 的 turn 卡片反查）。 */
  sessionId?: string | null;
}

export interface DeriveWorkshopStateInput {
  nodes: readonly ActionNode[];
  messages?: readonly WorkshopMessageInput[];
  boundary: WorkshopTaskBoundary | null;
  /** 任务绑定的构造 Agent session。有它时链节点按 session 结构过滤，不再用时间边界切节点。 */
  sessionId?: string | null;
  progress: WorkshopProgress;
  kind?: WorkshopArtifactKind;
}

export type SpecParseResult =
  | { status: "none" }
  | { status: "invalid"; raw: string; error: string }
  | {
      status: "valid";
      raw: string;
      value: Record<string, unknown>;
      kind: WorkshopArtifactKind | null;
    };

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
  appPackage: Record<string, unknown> | null;
  install: Record<string, unknown> | null;
  template: Record<string, unknown> | null;
  savedTemplate: Record<string, unknown> | null;
  createdAgent: Record<string, unknown> | null;
}

export interface AppSpecDesign {
  title: string;
  description: string;
  purpose: string;
  entry: string;
  pages: string[];
  interactions: string[];
  deliverables: string[];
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
  const startIndex = marker ? ordered.findIndex((node) => node.id === marker) : -1;
  // start 标记因分页没加载到时无法结构定位；这里没有第二套时间推断可退。
  // session 才是新任务的隔离事实，节点边界只是无 session 旧记录的尽力裁剪。
  const startExclusive = marker && startIndex >= 0 ? startIndex + 1 : 0;
  let endExclusive = ordered.length;
  const endMarker = boundary?.endAtNodeId;
  if (endMarker) {
    // endAtNodeId 是下一个任务的 startAfterNodeId，也就是「本任务最后一个旧节点」，
    // 所以这里含它本身；它之后的节点已经属于下一个任务的输入/执行历史。
    const endIndex = ordered.findIndex((node) => node.id === endMarker);
    if (endIndex >= 0) endExclusive = endIndex + 1;
  }
  return ordered.slice(startExclusive, endExclusive);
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
  // 闭合栅栏必须锚定行首：body 字符串值里的内嵌 markdown 示例 fence（```text 等）
  // 在 JSON 里只能以 \n 转义形式出现、永远在行中，行首的 ``` 只可能是真正的外栅栏。
  const pattern = /```ghrah-spec[^\S\r\n]*\r?\n([\s\S]*?)^```/gm;
  for (const match of text.matchAll(pattern)) blocks.push(match[1].trim());
  return blocks;
}

function specPreviewKind(value: Record<string, unknown>): WorkshopArtifactKind | null {
  switch (value.kind) {
    case "skill":
    case "operation":
      return value.kind;
    case "agent_template":
    case "agent-template":
    case "template":
      return "agent_template";
    case "app":
      return "app";
    case undefined:
      return value.metadata !== undefined && value.available_members !== undefined
        ? "agent_template"
        : null;
    default:
      return null;
  }
}

/** Spec 页上给人看的一个字段（标签 + 值）。 */
export interface SpecDocField {
  key: string;
  label: string;
  value: string;
}

/**
 * Spec 拆成给人读的部分。`ghrah-spec` 的 JSON 只是它在对话里传递的格式，不直接给用户看：
 * Skill 是一份文档（标题 + 包信息 + Markdown 正文），Operation 是一份字段表，Agent 模板
 * 结构差异大、保持原样由调用方结构化展示。`sections` 非空时按 Markdown 渲染。
 */
/** 模板成员的展示形态：member 是全名（`<namespace>.<ability>.<key>`），version 空串表示无版本层。 */
export interface TemplatePreviewMember {
  member: string;
  type: string;
  abilityType: string;
  version: string;
}

/** Agent 模板拆成给人读的部分：身份 → 模型端点 → 系统提示词 → 成员列表。 */
export interface TemplatePreviewModel {
  title: string;
  /** `namespace.name`，缺哪项就少哪项。 */
  identity: string;
  description: string;
  tags: string[];
  endpointName: string;
  systemPrompt: string;
  members: TemplatePreviewMember[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * 把模板对象（ghrah-spec 里的 Spec 与 author_template 回执里的 template 同构）拆成展示模型。
 * 全部防御式取值：模板可能缺字段或是手工拼的半成品，预览不能因为缺键崩掉。
 */
export function templatePreviewModel(template: Record<string, unknown>): TemplatePreviewModel {
  const metadata = asRecord(template.metadata);
  const model = asRecord(template.model);
  const prompt = asRecord(template.prompt);
  const rawMembers = Array.isArray(template.available_members) ? template.available_members : [];
  const members: TemplatePreviewMember[] = rawMembers.map((item) => {
    const row = asRecord(item);
    return {
      member: text(row.member),
      type: text(row.type),
      abilityType: text(row.ability_type),
      version: text(row.version),
    };
  });
  const namespace = text(metadata.namespace);
  const name = text(metadata.name);
  return {
    title: text(metadata.title),
    identity: [namespace, name].filter(Boolean).join("."),
    description: text(metadata.description),
    tags: Array.isArray(metadata.tags) ? metadata.tags.map(String) : [],
    endpointName: text(model.endpoint_name),
    systemPrompt: text(prompt.system_prompt),
    members,
  };
}

export type SpecDocument =
  | {
      view: "document";
      kind: "skill";
      title: string;
      /** 一行标识：`namespace.name@version` · `key`，缺哪项就少哪项。 */
      identity: string;
      description: string;
      tags: string[];
      body: string;
    }
  | {
      view: "fields";
      kind: "operation";
      title: string;
      identity: string;
      fields: SpecDocField[];
      /** 输入输出例子，原样展示（JSON）。 */
      example: { input: string; output: string };
    }
  | { view: "template"; kind: "agent_template"; title: string; model: TemplatePreviewModel }
  | { view: "app"; kind: "app"; title: string; design: AppSpecDesign; model: TemplatePreviewModel }
  | { view: "raw"; title: string };

function textList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : [];
}

function appSpecDesign(spec: Record<string, unknown>): AppSpecDesign {
  const metadata = asRecord(spec.metadata);
  const design = asRecord(spec.design);
  const delivery = asRecord(spec.delivery);
  const entry = asRecord(delivery.app);
  return {
    title: text(metadata.title),
    description: text(metadata.description),
    purpose: text(spec.purpose),
    entry: [text(entry.root), text(entry.entry)].filter(Boolean).join("/"),
    pages: textList(design.pages),
    interactions: textList(design.interactions),
    deliverables: textList(delivery.artifacts),
  };
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** 包的 `namespace.name@version`；命名空间允许含点、包名不含点。 */
export function specIdentity(spec: Record<string, unknown>): string {
  const pkg = spec.package;
  const parts =
    pkg && typeof pkg === "object" && !Array.isArray(pkg)
      ? [
          text((pkg as Record<string, unknown>).namespace),
          text((pkg as Record<string, unknown>).name),
        ]
      : [];
  const version =
    pkg && typeof pkg === "object" && !Array.isArray(pkg)
      ? text((pkg as Record<string, unknown>).version)
      : "";
  const name = parts.filter(Boolean).join(".");
  const versioned = version && name ? `${name}@${version}` : name;
  const key = text(spec.key);
  return [versioned, key].filter(Boolean).join(" · ");
}

export function specDocument(
  spec: Record<string, unknown>,
  kind: WorkshopArtifactKind | null,
): SpecDocument {
  if (kind === null) {
    return { view: "raw", title: text(spec.title) || text(asRecord(spec.metadata).title) };
  }
  if (kind === "operation") {
    const example = (spec.example ?? {}) as Record<string, unknown>;
    const list = (value: unknown): string =>
      Array.isArray(value) ? value.map(String).join(", ") : text(value);
    return {
      view: "fields",
      kind: "operation",
      title: text(spec.title),
      identity: specIdentity(spec),
      example: {
        input: JSON.stringify(example.input ?? {}, null, 2),
        output: JSON.stringify(example.output ?? {}, null, 2),
      },
      fields: [
        { key: "recipe", label: "recipe", value: text(spec.recipe) },
        { key: "summary", label: "summary", value: text(spec.summary) },
        { key: "input", label: "input", value: list(spec.input) },
        { key: "output", label: "output", value: list(spec.output) },
        { key: "tags", label: "tags", value: list(spec.tags) },
      ],
    };
  }
  if (kind === "agent_template") {
    // 模板的标题在 metadata.title（Spec 就是 author_template 的 template 对象本身）。
    const model = templatePreviewModel(spec);
    return { view: "template", kind: "agent_template", title: model.title, model };
  }
  if (kind === "app") {
    const design = appSpecDesign(spec);
    const template = appTemplateOf(spec);
    return {
      view: "app",
      kind: "app",
      title: design.title,
      design,
      model: templatePreviewModel(template),
    };
  }
  const tags = Array.isArray(spec.tags) ? spec.tags.map(String) : [];
  return {
    view: "document",
    kind: "skill",
    title: text(spec.title),
    identity: specIdentity(spec),
    description: text(spec.description),
    tags,
    body: text(spec.body),
  };
}

/** 用户在 Spec 页能改的部分。没出现在这里的东西（模型配置等）原样保留。 */
export interface SpecEdits {
  namespace: string;
  name: string;
  version: string;
  key: string;
  title: string;
  description: string;
  body: string;
}

function nonBlank(value: string): string | null {
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * 把表单里的修改拼回 Spec：只覆盖用户能改且填了内容的字段，其余原样保留，所以 Spec 里
 * 多出来的任何键都不会在往返中丢失。空串视为「没改」，防止误把内容清空。
 * 包信息（namespace/name/version）只在三项都填了时才整体覆盖。
 */
export function applySpecEdits(
  spec: Record<string, unknown>,
  edits: SpecEdits,
): Record<string, unknown> {
  if (spec.kind === "app") {
    const next: Record<string, unknown> = { ...spec };
    const metadata = { ...asRecord(spec.metadata) };
    const prompt = { ...asRecord(asRecord(spec.agent_template).prompt) };
    const title = nonBlank(edits.title);
    if (title) metadata.title = title;
    const description = nonBlank(edits.description);
    if (description) metadata.description = description;
    const systemPrompt = nonBlank(edits.body);
    if (systemPrompt) prompt.system_prompt = systemPrompt;
    next.metadata = metadata;
    next.agent_template = { ...asRecord(spec.agent_template), prompt };
    return next;
  }
  // Agent 模板的可编辑字段住在嵌套对象里（metadata.title/description、prompt.system_prompt），
  // 顶层没有这些键——走顶层写入会平白污染模板请求体。嵌套对象必须拷贝覆盖，不突变输入。
  if (spec.metadata !== undefined && spec.available_members !== undefined) {
    const next: Record<string, unknown> = { ...spec };
    const metadata = { ...asRecord(spec.metadata) };
    const prompt = { ...asRecord(spec.prompt) };
    const title = nonBlank(edits.title);
    if (title) metadata.title = title;
    const description = nonBlank(edits.description);
    if (description) metadata.description = description;
    const systemPrompt = nonBlank(edits.body);
    if (systemPrompt) prompt.system_prompt = systemPrompt;
    next.metadata = metadata;
    next.prompt = prompt;
    return next;
  }
  const next: Record<string, unknown> = { ...spec };
  const namespace = nonBlank(edits.namespace);
  const name = nonBlank(edits.name);
  const version = nonBlank(edits.version);
  if (namespace && name && version) {
    next.package = { namespace, name, version };
  }
  const key = nonBlank(edits.key);
  if (key) next.key = key;
  const title = nonBlank(edits.title);
  if (title) next.title = title;
  const summary = nonBlank(edits.description);
  if (summary) {
    // Operation 的这段文字叫 summary，Skill 叫 description。
    if (next.kind === "operation") next.summary = summary;
    else next.description = summary;
  }
  const body = nonBlank(edits.body);
  if (body) next.body = body;
  return next;
}

function appTemplateOf(spec: Record<string, unknown>): Record<string, unknown> {
  const template = asRecord(spec.agent_template);
  const metadata = { ...asRecord(template.metadata), ...asRecord(spec.metadata) };
  const prompt = asRecord(template.prompt);
  return {
    ...template,
    metadata,
    prompt,
    available_members: template.available_members ?? [],
  };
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
      return { status: "invalid", raw: latest, error: "Spec must be a JSON object" };
    }
    const record = value as Record<string, unknown>;
    return { status: "valid", raw: latest, value: record, kind: specPreviewKind(record) };
  } catch (error) {
    return {
      status: "invalid",
      raw: latest,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function extractLatestSpec(
  nodes: readonly ActionNode[],
  messages: readonly WorkshopMessageInput[] = [],
  sessionId = "",
): SpecParseResult {
  // 节点正文与 Room 文本投影都可能是 Spec 载体：节点承载构造 Agent 的起草，
  // Room 承载用户回发的手改版。两边按统一时间戳（epoch 毫秒）排序后取时间上
  // 最后一份 ghrah-spec 代码块——只认节点会让用户编辑版永远被旧起草盖住。
  // session 任务不按时间猜归属：能反查到 session 的必须有同一个 session；
  // 还没被消费的输入没有 turn/session，它是当前激活 session 的待处理输入，先放行。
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
    // 节点历史已由上游裁剪；Room 投影覆盖全部历史。session 任务按 turn→session 归属过滤。
    // 没有 sessionId 的旧记录不做时间推断，这是 session 隔离落地前留下的降级形态。
    if (sessionId) {
      if (message.sessionId && message.sessionId !== sessionId) continue;
      if (!message.sessionId && message.turnId) continue;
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
  const tool =
    kind === "agent_template" || kind === "app" ? "author_template" : "validate_artifact";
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
  const generatedFiles = events
    .filter(
      (event) =>
        event.outcome === "success" &&
        (event.tool === "write_file" || event.tool === "edit_file") &&
        typeof (event.data.file_path ?? event.data.path) === "string",
    )
    .map((event) => ({
      path: String(event.data.file_path ?? event.data.path),
      member: "",
      tool: event.tool,
    }))
    .filter(({ path }) => Boolean(path));
  const build = successData(latestEvent(events, "build_package"));
  const buildFiles = Array.isArray(build?.files)
    ? build.files.filter((item): item is string => typeof item === "string")
    : [];
  const files = [
    ...new Set(
      [
        ...buildFiles,
        ...generatedFiles.map((item) => item.path),
        ...authoredFiles.map((item) => item.path),
      ]
        .filter(Boolean)
        .filter((path) => !/(^|\/)node_modules(\/|$)/u.test(path))
        .filter((path) => !/(^|\/)(?:pnpm-lock\.yaml|\.DS_Store)$/u.test(path)),
    ),
  ];
  // 应用由工作区文件构建，不会产生能力包草稿的 build_package 回执。
  const manifest = generatedFiles
    .slice()
    .reverse()
    .find(({ path }) => path === "agent.yaml" || path.endsWith("/agent.yaml"));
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
    appPackage: manifest
      ? { package_root: manifest.path.slice(0, -"agent.yaml".length).replace(/\/$/u, "") || "." }
      : build,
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
  const taskNodes = input.sessionId
    ? orderedNodes.filter((node) => node.session_id === input.sessionId)
    : nodesAfterBoundary(orderedNodes, input.boundary);
  const effectiveNodes = nodesAfterMarker(taskNodes, input.progress.invalidateAfterNodeId);
  const events = collectEvents(effectiveNodes);
  const spec = extractLatestSpec(taskNodes, input.messages ?? [], input.sessionId ?? "");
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

/** 一条待审批请求里，自动批准判定用得到的字段。 */
export interface WorkshopHitlCandidate {
  promiseId: string;
  projectId: string;
  agentId: string;
  abilityName: string;
  toolArgs: Record<string, unknown>;
}

/**
 * 判断一条待审批请求是不是用户在审阅页点「安装」触发的那一次，是则返回 promise_id。
 *
 * 用户点「安装」即视为对这次安装的确认：构造 Agent 随后调 `install_package` 时，运行时
 * 仍会照常发 HITL，由前端替用户批准，用户不必再点一次。四个条件缺一不可，核不上就返回
 * null，请求照旧留给审批条由用户亲自处理：
 * - 是本项目的构造 Agent 发起的；
 * - 工具是 `install_package`；
 * - 装的是本次任务的草稿（`draft_id` 逐字相同）；
 * - 用户确实在审阅页点了「安装」且这次安装尚未获批（`awaitedDraftId` 非空）。
 */
export function matchedInstallApproval(
  request: WorkshopHitlCandidate,
  expected: { projectId: string; builderAgentId: string; awaitedDraftId: string | null },
): string | null {
  if (!expected.awaitedDraftId) return null;
  if (request.projectId !== expected.projectId) return null;
  if (request.agentId !== expected.builderAgentId) return null;
  // 只认最后一段，且前面必须是分隔点：`force_reinstall_package` 这类只是结尾碰巧相同的不算。
  const ability = request.abilityName;
  const isInstall = ability === "install_package" || ability.endsWith(".install_package");
  if (!isInstall) return null;
  const draftId = request.toolArgs.draft_id;
  return draftId === expected.awaitedDraftId ? request.promiseId : null;
}

/**
 * Agent Template 链路的保存/创建审批是否该由页面替用户批准。
 *
 * 与安装同理：用户在审阅页点「保存并创建」就是对这两个步骤的确认，构造 Agent 随后调
 * `save_template` / `instantiate_agent` 时运行时照常发 HITL，页面替用户批准，
 * 不必再各点一次审批条。两个步骤各批一次（one-shot），由调用方维护的旗标决定
 * 哪一步还在等批准；旗标只放内存，刷新后不替用户批任何请求。
 *
 * 只认构造 Agent 本人发出的、能力名精确匹配（或点分隔后缀）的请求；
 * `force_save_template` 这类结尾碰巧相同的不算。
 */
export function matchedTemplateApproval(
  request: WorkshopHitlCandidate,
  expected: { projectId: string; builderAgentId: string; step: "save" | "instantiate" },
): string | null {
  if (request.projectId !== expected.projectId) return null;
  if (request.agentId !== expected.builderAgentId) return null;
  const ability = request.abilityName;
  const suffix = expected.step === "save" ? "save_template" : "instantiate_agent";
  if (ability !== suffix && !ability.endsWith(`.${suffix}`)) return null;
  return request.promiseId;
}

/**
 * 一条测试用例就是一段自然语言。用例本来多为口语描述（「帮我找近一年的论文，列 10 篇」），
 * 硬拆成 must_call / expected_output 这些字段并不增加信息，所以不再分列。
 *
 * - `content`：用例全文，也是点「开始测试」时原样发给被测 Agent 的话。
 * - `turnId`：这一条跑过之后对应被测 Agent 的那一轮，用来看执行过程；没跑过没有。
 * - 页面不自动判通过或失败，结论由用户自己看执行过程下（用户 2026-12-10 决定）。
 */
export interface WorkshopTestCase {
  id: string;
  content: string;
  turnId?: string;
  /** agent = 构造 Agent 链节点自动同步；manual/upload = 用户手写或文件导入。 */
  origin?: "agent" | "manual" | "upload";
  /** 自动同步进来时的原始正文。用户后来改了正文也保留它，防止原正文再次被当成新用例。 */
  sourceContent?: string;
}

/** 用例代码块的语言标记。构造 Agent 每条用例单独一个这样的代码块。 */
export const TEST_CASE_FENCE = "test-case";

/**
 * 从一段聊天文字里取出所有用例代码块，一个块一条用例。块里的内容原样保留（去掉首尾空白），
 * 空块跳过。
 *
 * 换行统一成 `\n`：后面要把用例原样发给被测 Agent，再用「开头发的那句话」逐字比对找到它对应的
 * 那一轮，残留的 `\r` 会让这两处对不上。
 */
export function parseTestCaseBlocks(text: string): WorkshopTestCase[] {
  const pattern = new RegExp("```" + TEST_CASE_FENCE + "[^\\S\\r\\n]*\\r?\\n([\\s\\S]*?)```", "g");
  const cases: WorkshopTestCase[] = [];
  for (const match of text.matchAll(pattern)) {
    const content = (match[1] ?? "").replace(/\r\n?/g, "\n").trim();
    if (!content) continue;
    cases.push({ id: `case-${cases.length + 1}`, content });
  }
  return cases;
}

/** 从多条聊天文字里取用例（按顺序），并重新编号。 */
export function parseTestCaseTexts(texts: readonly string[]): WorkshopTestCase[] {
  const cases: WorkshopTestCase[] = [];
  for (const text of texts) cases.push(...parseTestCaseBlocks(text));
  return cases.map((item, index) => ({ ...item, id: `case-${index + 1}` }));
}

/** 用例归属/去重用的正文键：块解析已经 trim，这里再统一一次，避免手写时空白差异造成重复。 */
export function testCaseContentKey(content: string): string {
  return content.trim();
}

/** 从一串链节点里取构造 Agent 自己发出的文本（只认 ai；用户/工具转发的话不是用例来源）。 */
export function aiTextsFromActionNodes(nodes: readonly ActionNode[]): string[] {
  const texts: string[] = [];
  for (const node of sortActionNodes(nodes)) {
    for (const message of node.messages_delta ?? []) {
      if (message.role !== "ai") continue;
      const text = wireMessageText(message);
      if (text.trim()) texts.push(text);
    }
  }
  return texts;
}

/** 稳定 id：同一份自动用例内容无论第几次同步都是同一个 id，不依赖扫描时的序号。 */
export function syncedTestCaseId(content: string): string {
  let hash = 5381;
  for (const char of content) hash = ((hash << 5) + hash + char.codePointAt(0)!) >>> 0;
  return `agent-case-${hash.toString(16)}`;
}

/**
 * 把构造 Agent 链节点里同步到的用例并入当前表。
 *
 * 保留人工修改/删除的关键在两层键：
 * - 已占用键优先取 `sourceContent`（自动用例的原始正文），用户把正文改了之后，
 *   原始正文仍算已处理，不会作为「新用例」再插入一遍；
 * - `suppressedContents` 记录用户删掉过的正文，之后同一正文再出现在链里也不恢复。
 */
export function mergeSyncedTestCases(input: {
  current: readonly WorkshopTestCase[];
  synced: readonly WorkshopTestCase[];
  suppressedContents: readonly string[];
}): { cases: WorkshopTestCase[]; added: WorkshopTestCase[] } {
  const suppressed = new Set(input.suppressedContents.map(testCaseContentKey));
  const occupied = new Set(
    input.current.map((item) => testCaseContentKey(item.sourceContent ?? item.content)),
  );
  const added: WorkshopTestCase[] = [];
  for (const item of input.synced) {
    const key = testCaseContentKey(item.sourceContent ?? item.content);
    if (!key || suppressed.has(key) || occupied.has(key)) continue;
    occupied.add(key);
    added.push({
      ...item,
      id: syncedTestCaseId(key),
      content: key,
      origin: "agent",
      sourceContent: key,
    });
  }
  return { cases: [...input.current, ...added], added };
}

/**
 * 把存过的用例（可能是旧格式）规整成当前格式。
 *
 * 旧格式的用例分五列（`input` / `must_call` / `forbid_call` / `expected_output` / `reply_requirement`），
 * 还带自动判定的 `result`。这里只留正文，其他丢弃；旧记录里已经跑过的轮次保留，仍能看执行过程。
 */
export function coerceTestCase(value: unknown, index: number): WorkshopTestCase | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const content =
    typeof row.content === "string" ? row.content : typeof row.input === "string" ? row.input : "";
  if (!content.trim()) return null;
  const item: WorkshopTestCase = { id: `case-${index + 1}`, content };
  if (typeof row.id === "string" && row.id) item.id = row.id;
  if (typeof row.turnId === "string" && row.turnId) item.turnId = row.turnId;
  return item;
}

/** 一轮存过的用例（`WorkshopTestRoundSnapshot` 的形状，只用到这两项）。 */
export interface StoredTestRound {
  id?: string;
  cases: readonly unknown[];
}

/**
 * 决定环境测试页此刻应该显示哪些用例。
 *
 * 用例只存在页面内存里，刷新一次就没了；页面又不自动判定，用户要靠这些用例对照执行过程，
 * 所以要把当前任务最近一轮存过的用例读回来。三条规则：
 *
 * - **换了任务就清空**：不能把上一个任务的用例带进新任务，再按新任务决定要不要恢复。
 * - **只在环境测试节点、且表为空时恢复**：不覆盖用户这一页已经导入或手写的用例。
 * - **恢复的是最近一轮**：记录里可能是旧格式的用例，用 `coerceTestCase` 规整。
 *
 * 返回 `null` 表示用例表不用动。
 */
export function syncCasesForTask(input: {
  /** 用例表现在属于哪个任务；页面刚打开时是 null。 */
  ownerTaskId: string | null;
  cases: readonly WorkshopTestCase[];
  taskId: string | null;
  node: string;
  /** 当前任务最近一轮存过的用例；没有就是 null。 */
  lastRound: StoredTestRound | null;
}): { ownerTaskId: string | null; cases: WorkshopTestCase[] } | null {
  // 1. 换了任务：先清空。之后无论能不能恢复，归属都要改成新任务。
  const switched = input.ownerTaskId !== input.taskId;
  const current = switched ? [] : input.cases;
  if (!switched && input.node !== "testing") return null;

  // 2. 表里已经有用例：保留，不覆盖用户这一页导入或手写的。
  if (current.length > 0) {
    return switched ? { ownerTaskId: input.taskId, cases: [...current] } : null;
  }

  // 3. 表是空的：在环境测试节点、且有存过的用例时，恢复最近一轮；否则只清空。
  const canRestore = input.node === "testing" && Boolean(input.taskId) && Boolean(input.lastRound);
  const restored = canRestore
    ? input
        .lastRound!.cases.map((raw, index) => coerceTestCase(raw, index))
        .filter((item): item is WorkshopTestCase => item !== null)
    : [];
  return switched || restored.length > 0 ? { ownerTaskId: input.taskId, cases: restored } : null;
}

/**
 * 解析上传的用例文件，兼容三种写法，按文件内容自动判断：
 * - 一个用例文件：里面是若干 ```` ```test-case ```` 代码块；
 * - 纯文本 / Markdown：每个非空段落算一条（段落之间空行隔开）；
 * - 旧格式 JSON：字符串数组，或对象数组（取 `content`，没有则取 `input`）。
 */
/** 用例文件读不出来的原因。带 `code`，由页面翻译成文案；解析器不写界面文案。 */
export type TestCaseFileError =
  | { code: "empty-file" }
  | { code: "json-shape" }
  | { code: "no-paragraphs" }
  | { code: "row-empty"; index: number }
  | { code: "json-invalid"; detail: string };

export function parseTestCasesFile(text: string): {
  cases: WorkshopTestCase[];
  errors: TestCaseFileError[];
} {
  const trimmed = text.trim();
  if (!trimmed) return { cases: [], errors: [{ code: "empty-file" }] };
  const blocks = parseTestCaseBlocks(trimmed);
  if (blocks.length > 0) return { cases: blocks, errors: [] };
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const rows = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === "object" &&
            Array.isArray((parsed as { cases?: unknown }).cases)
          ? (parsed as { cases: unknown[] }).cases
          : null;
      if (!rows) return { cases: [], errors: [{ code: "json-shape" }] };
      const cases: WorkshopTestCase[] = [];
      const errors: TestCaseFileError[] = [];
      rows.forEach((row, index) => {
        const content =
          typeof row === "string"
            ? row
            : row &&
                typeof row === "object" &&
                typeof (row as Record<string, unknown>).content === "string"
              ? ((row as Record<string, unknown>).content as string)
              : row &&
                  typeof row === "object" &&
                  typeof (row as Record<string, unknown>).input === "string"
                ? ((row as Record<string, unknown>).input as string)
                : "";
        if (content.trim()) cases.push({ id: `case-${index + 1}`, content });
        else errors.push({ code: "row-empty", index: index + 1 });
      });
      return { cases, errors };
    } catch (error) {
      return {
        cases: [],
        errors: [
          { code: "json-invalid", detail: error instanceof Error ? error.message : String(error) },
        ],
      };
    }
  }
  // 纯文本 / Markdown：空行分段，一段一条。
  const paragraphs = trimmed
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (paragraphs.length === 0) return { cases: [], errors: [{ code: "no-paragraphs" }] };
  return {
    cases: paragraphs.map((content, index) => ({ id: `case-${index + 1}`, content })),
    errors: [],
  };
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

/**
 * 用最新测试轮次修复用例簿的轨迹归属。
 *
 * 页面可能在逐条用例运行中刷新或丢失内存状态，但 `testRounds` 已保存了当轮结果。
 * 这里只在同一用例正文缺少 `turnId` 时回填，不覆盖用户编辑、不恢复已删除用例；
 * 返回 null 表示无需写回，避免循环水合时反复推进 `caseBook.updatedAt`。
 */
export function reconcileCaseBookWithRound(input: {
  cases: readonly WorkshopTestCase[];
  suppressedContents: readonly string[];
  round: StoredTestRound | null;
}): WorkshopTestCase[] | null {
  if (!input.round) return null;
  const suppressed = new Set(input.suppressedContents.map(testCaseContentKey));
  let changed = false;
  const roundCases = input.round.cases
    .map((raw) => coerceTestCase(raw, 0))
    .filter((item): item is WorkshopTestCase => item !== null)
    .filter((item) => !suppressed.has(testCaseContentKey(item.content)));
  if (roundCases.length === 0) return null;

  const cases = input.cases.map((item) => {
    if (item.turnId || !item.content.trim()) return item;
    const matched = roundCases.find(
      (roundCase) => testCaseContentKey(roundCase.content) === testCaseContentKey(item.content),
    );
    if (!matched?.turnId) return item;
    changed = true;
    return { ...item, turnId: matched.turnId };
  });
  return changed ? cases : null;
}

/**
 * 把最近轮次按 opener 正文逐字归属到缺失轨迹的用例。
 *
 * 只处理还没有 `turnId` 的用例，避免把历史轮次覆盖到后来手改过的正文；
 * 同一 turn 只消费一次，防止完全相同的用例互相抢轨迹。
 */
export function attributeMissingCasesToTurns(input: {
  cases: readonly WorkshopTestCase[];
  turnDetails: ReadonlyArray<{ turnId: string; nodes: readonly ActionNode[] }>;
}): WorkshopTestCase[] | null {
  const pending = input.cases.filter((item) => !item.turnId && item.content.trim());
  if (pending.length === 0 || input.turnDetails.length === 0) return null;
  const consumed = new Set<string>();
  const attributed = new Map<string, string>();
  for (const item of pending) {
    const matched = input.turnDetails.find(
      (turn) =>
        !consumed.has(turn.turnId) &&
        !input.cases.some((entry) => entry.turnId === turn.turnId) &&
        turnNodesOpenWithInput(turn.nodes, item.content),
    );
    if (!matched) continue;
    consumed.add(matched.turnId);
    attributed.set(item.id, matched.turnId);
  }
  if (attributed.size === 0) return null;
  return input.cases.map((item) => {
    const turnId = attributed.get(item.id);
    return turnId ? { ...item, turnId } : item;
  });
}
