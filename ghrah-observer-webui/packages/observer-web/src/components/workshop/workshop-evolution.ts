// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

/**
 * 工坊自进化闭环的纯逻辑：状态相位映射、版本可选判定、权威挂载核验、
 * 复测记录有效性与旧任务归属证据。不依赖 Vue，方便单测与面板复用。
 */

import type { WorkshopEvolutionTestRun, WorkshopTestRoundSnapshot } from "./workshop-storage";

/** Evolution 任务摘要（后端 list_task_summaries 的线形状）。 */
export interface WorkshopEvolutionTaskSummary {
  task_id: string;
  status: string;
  error_code?: string | null;
  ability?: { full_name?: string | null; version?: string | null };
  created_at?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  duration_ms?: number | null;
  result_version?: string | null;
  decision?: string | null;
  candidate_version?: string | null;
  patch_count?: number | null;
  adopted_version?: string | null;
  verification_ok?: boolean | null;
  evaluation_summary?: Record<string, unknown> | null;
  eval_cases?: number | null;
  stage_statuses?: Record<string, string> | null;
}

export const EVOLUTION_TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "done",
  "rejected",
  "failed",
]);

/** 五相位映射：后端真实任务状态 → 用户可见的进化阶段。 */
export type EvolutionPhase =
  "ingest" | "analyze" | "synthesize" | "packaging" | "evaluate" | "terminal" | "unknown";

export function evolutionPhase(status: string): EvolutionPhase {
  switch (status) {
    case "created":
    case "queued":
    case "ingesting":
      return "ingest";
    case "analyzing":
      return "analyze";
    // 后端在成员补丁合成段把任务状态置为 running（见 core/tasks/pipeline.py）。
    case "running":
      return "synthesize";
    case "aggregating":
      return "packaging";
    case "evaluating":
      return "evaluate";
    case "done":
    case "rejected":
    case "failed":
      return "terminal";
    default:
      return "unknown";
  }
}

export function isTerminalEvolutionStatus(status: string): boolean {
  return EVOLUTION_TERMINAL_STATUSES.has(status);
}

/** 任务产出的新版本：优先采用安装落地版本，其次候选/结果版本。 */
export function evolvedVersionOf(task: WorkshopEvolutionTaskSummary): string {
  return (
    (typeof task.adopted_version === "string" && task.adopted_version) ||
    (typeof task.candidate_version === "string" && task.candidate_version) ||
    (typeof task.result_version === "string" && task.result_version) ||
    ""
  );
}

/**
 * 只有 done + adopt + 验证/安装成功的新版本才允许选择挂载。
 * verification_ok 必须显式为 true：后端字段缺失（旧实例/未跑到评测）
 * 时宁可不可选，也不把未验证产物挂进测试环境。
 */
export function isEvolvedVersionSelectable(task: WorkshopEvolutionTaskSummary): boolean {
  return (
    task.status === "done" &&
    task.decision === "adopt" &&
    task.verification_ok === true &&
    evolvedVersionOf(task) !== ""
  );
}

export interface EvolutionVersionRow {
  /** 原始版本行为空串；进化版本行是产出它的任务 id。 */
  evolutionTaskId: string;
  version: string;
  status: string;
  decision: string;
  createdAt: string;
  finishedAt: string;
  isOriginal: boolean;
  selectable: boolean;
}

/**
 * 版本单选列表：原始版本在最前，之后是按任务时间倒序的去重进化版本。
 * 同一版本被多个任务收敛产出时只保留最新任务那一行（归属用它打开报告/复测）。
 */
export function buildEvolutionVersionRows(
  tasks: readonly WorkshopEvolutionTaskSummary[],
  baseVersion: string,
): EvolutionVersionRow[] {
  if (!baseVersion) return [];
  const rows: EvolutionVersionRow[] = [
    {
      evolutionTaskId: "",
      version: baseVersion,
      status: "installed",
      decision: "",
      createdAt: "",
      finishedAt: "",
      isOriginal: true,
      selectable: true,
    },
  ];
  const seen = new Set([baseVersion]);
  const ordered = [...tasks].sort(
    (left, right) =>
      (right.created_at ?? "").localeCompare(left.created_at ?? "") ||
      right.task_id.localeCompare(left.task_id),
  );
  for (const item of ordered) {
    if (!isEvolvedVersionSelectable(item)) continue;
    const version = evolvedVersionOf(item);
    if (!version || seen.has(version)) continue;
    seen.add(version);
    rows.push({
      evolutionTaskId: item.task_id,
      version,
      status: item.status,
      decision: item.decision ?? "",
      createdAt: item.created_at ?? "",
      finishedAt: item.finished_at ?? "",
      isOriginal: false,
      selectable: true,
    });
  }
  return rows;
}

/* ───────────── 权威挂载核验 ───────────── */

/** 能力树里一个授权条目的最小形状（只取核验用得到的字段）。 */
export interface AbilityTreeEntryLike {
  alias?: string | null;
  instance_id?: string | null;
  version_digest?: string | null;
  skills?: Array<{ key?: string | null }> | null;
  operations?: Array<{ key?: string | null }> | null;
}

export interface MountedVersionVerification {
  /** 只剩目标版本且全部成员键都获授。 */
  ok: boolean;
  /** 当前占用该包别名的版本（核验失败时用于高亮/报错）；识别不出为 null。 */
  mountedVersion: string | null;
  /** 同包其它仍挂着的版本。 */
  conflictingVersions: string[];
  /** 目标版本实例里未获授的成员键。 */
  missingKeys: string[];
  /** 别名被无法识别版本的实例占用（保守视为冲突）。 */
  unknownOccupier: boolean;
}

/**
 * 用权威能力树 + 包目录 digest 核验「只剩所选版本挂载」。
 *
 * 身份链：包目录给出每个版本的内容 digest；能力树的授权条目带 version_digest
 * 与 instance 授予的成员子集。digest 是内容寻址的全局身份，不依赖别名拼写，
 * 因此即使同一时刻存在手工挂载/残留授权也能识别。别名相同但 digest 不在
 * 目录里的实例按未知占用者处理——宁可核验失败也不误放。
 */
export function verifyMountedMembers(input: {
  treeAbilities: readonly AbilityTreeEntryLike[];
  /** version → 该版本的全部可接受 digest（lock 记录值与实算值都可能被实例使用）。 */
  versionDigests: Readonly<Record<string, readonly string[]>>;
  /** 包授权别名（成员全名第二段；单层身份包时为命名空间段）。 */
  packageAlias: string;
  /** 目标版本必须获授的成员键。 */
  memberKeys: readonly string[];
  targetVersion: string;
}): MountedVersionVerification {
  const { treeAbilities, versionDigests, packageAlias, memberKeys, targetVersion } = input;
  const digestToVersion = new Map<string, string>();
  for (const [version, digests] of Object.entries(versionDigests)) {
    for (const digest of digests) {
      if (digest && !digestToVersion.has(digest)) digestToVersion.set(digest, version);
    }
  }
  const targetDigests = new Set(versionDigests[targetVersion] ?? []);
  const entries = treeAbilities.filter((entry) => entry?.alias === packageAlias);
  const conflictingVersions: string[] = [];
  let unknownOccupier = false;
  let mountedVersion: string | null = null;
  let targetEntry: AbilityTreeEntryLike | null = null;
  for (const entry of entries) {
    const digest = typeof entry.version_digest === "string" ? entry.version_digest : "";
    const version = digest ? (digestToVersion.get(digest) ?? null) : null;
    if (digest && targetDigests.has(digest)) {
      targetEntry = entry;
      mountedVersion = targetVersion;
      continue;
    }
    if (version) {
      if (!conflictingVersions.includes(version)) conflictingVersions.push(version);
      mountedVersion = mountedVersion ?? version;
      continue;
    }
    // 条目占着这个包的别名、digest 却对不上目录里任何版本：手工改包/残留都可能，
    // 无法证明它不是旧版本，保守按占用处理。
    unknownOccupier = true;
  }
  const covered = new Set<string>();
  if (targetEntry) {
    for (const item of targetEntry.skills ?? []) {
      if (typeof item?.key === "string" && item.key) covered.add(item.key);
    }
    for (const item of targetEntry.operations ?? []) {
      if (typeof item?.key === "string" && item.key) covered.add(item.key);
    }
  }
  const missingKeys = memberKeys.filter((key) => !covered.has(key));
  const ok =
    targetEntry !== null &&
    conflictingVersions.length === 0 &&
    !unknownOccupier &&
    missingKeys.length === 0;
  return { ok, mountedVersion, conflictingVersions, missingKeys, unknownOccupier };
}

/** 成员全名 → 授权别名（包名段）。``ns.pkg.key`` → ``pkg``；单层 ``ns.key`` → ``ns``。 */
export function packageAliasOfMember(member: string): string {
  const parts = member.split(".").filter(Boolean);
  if (parts.length < 2) return member;
  return parts.length === 2 ? parts[0]! : parts[1]!;
}

/** 成员全名 → 包全名。``ns.pkg.key`` → ``ns.pkg``；单层 ``ns.key`` → ``ns``。 */
export function packageFullNameOfMember(member: string): string {
  const parts = member.split(".").filter(Boolean);
  if (parts.length < 2) return member;
  return parts.length === 2 ? parts[0]! : parts.slice(0, 2).join(".");
}

/** 成员全名 → 成员键（键本身允许带点）。 */
export function memberKeyOf(member: string): string {
  const parts = member.split(".").filter(Boolean);
  if (parts.length < 2) return member;
  return parts.length === 2 ? parts[1]! : parts.slice(2).join(".");
}

/* ───────────── 复测记录有效性 ───────────── */

/**
 * 一条复测记录是否仍然有效：轮次快照必须还在，且当轮至少一条用例
 * 归属到了新轨迹（turnId）。旧轮次、空跑、未归属或整轮缺失都不算复测。
 */
export function isEvolutionRetestValid(
  run: WorkshopEvolutionTestRun,
  testRounds: readonly WorkshopTestRoundSnapshot[],
): boolean {
  if (!run.evolutionTaskId || !run.version || !run.testRoundId) return false;
  const round = testRounds.find((item) => item.id === run.testRoundId);
  if (!round) return false;
  return round.cases.some((item) => typeof item.turnId === "string" && item.turnId.length > 0);
}

/** 一个版本最近一条仍然有效的复测记录；没有则为 undefined。 */
export function validRetestForVersion(
  version: string,
  runs: readonly WorkshopEvolutionTestRun[],
  testRounds: readonly WorkshopTestRoundSnapshot[],
): WorkshopEvolutionTestRun | undefined {
  return [...runs]
    .reverse()
    .find((run) => run.version === version && isEvolutionRetestValid(run, testRounds));
}

/* ───────────── 旧任务归属证据 ───────────── */

export interface EvolutionAssociationEvidence {
  /** 源轨迹项目与当前工坊项目一致。 */
  projectMatches: boolean;
  /** 进化的基线版本就是本工坊任务产出的版本。 */
  baseVersionMatches: boolean;
  /** 源会话里有轮次的开场用户消息与本任务用例正文逐字一致。 */
  caseContentMatches: boolean;
}

/**
 * 自动归属门槛：三项证据全部成立才允许自动关联，缺任何一项都留人工入口。
 * 设计红线：宁可漏认（用户手动点关联），也不错认（污染任务事实）。
 */
export function canAutoAssociate(evidence: EvolutionAssociationEvidence): boolean {
  return evidence.projectMatches && evidence.baseVersionMatches && evidence.caseContentMatches;
}

/** 从 getEvolutionTask 详情提取源（project_id, session_id）对。 */
export function evolutionSourceSessions(detail: unknown): Array<{
  projectId: string;
  sessionId: string;
}> {
  if (!detail || typeof detail !== "object") return [];
  const pool = (detail as Record<string, unknown>).pool;
  if (!pool || typeof pool !== "object") return [];
  const refs = (pool as Record<string, unknown>).refs;
  if (!Array.isArray(refs)) return [];
  const out: Array<{ projectId: string; sessionId: string }> = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    if (!ref || typeof ref !== "object") continue;
    const projectId = (ref as Record<string, unknown>).project_id;
    const sessionId = (ref as Record<string, unknown>).session_id;
    if (typeof projectId !== "string" || typeof sessionId !== "string") continue;
    const key = `${projectId}/${sessionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ projectId, sessionId });
  }
  return out;
}

/** 进化详情里的基线版本（context.ability.version）。 */
export function evolutionBaseVersion(detail: unknown): string {
  if (!detail || typeof detail !== "object") return "";
  const ability = (detail as Record<string, unknown>).ability;
  if (!ability || typeof ability !== "object") return "";
  const version = (ability as Record<string, unknown>).version;
  return typeof version === "string" ? version : "";
}
