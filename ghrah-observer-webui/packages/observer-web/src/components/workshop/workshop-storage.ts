// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import type { WorkshopArtifactKind, WorkshopNodeKey } from "./workshop-nodes";
import type { ValidationCheck, WorkshopTestCase } from "./workshop-state";

export interface WorkshopTaskRecord {
  version: 1;
  taskId: string;
  projectId: string;
  kind: WorkshopArtifactKind;
  startAfterNodeId: string | null;
  startedAt: string;
  currentNode: WorkshopNodeKey;
  furthestNode: WorkshopNodeKey;
  specConfirmed: boolean;
  reviewActionRequested: boolean;
  testingFinished: boolean;
  deliveryFinished: boolean;
  packageDownloaded: boolean;
  invalidateAfterNodeId: string | null;
  updatedAt: string;
}

export interface WorkshopSpecSnapshot {
  id: string;
  createdAt: string;
  source: "agent" | "user";
  raw: string;
  valid: boolean;
  error?: string;
}

export interface WorkshopFileSnapshot {
  id: string;
  path: string;
  createdAt: string;
  source: "agent" | "user" | "backup";
  content: string;
}

export interface WorkshopValidationSnapshot {
  id: string;
  createdAt: string;
  attempt: number;
  passed: boolean;
  checks: ValidationCheck[];
}

export interface WorkshopTestRoundSnapshot {
  id: string;
  createdAt: string;
  cases: WorkshopTestCase[];
}

export interface WorkshopTaskSnapshots {
  taskId: string;
  specVersions: WorkshopSpecSnapshot[];
  fileVersions: WorkshopFileSnapshot[];
  validations: WorkshopValidationSnapshot[];
  installReceipts: Record<string, unknown>[];
  templateVersions: Record<string, unknown>[];
  testRounds: WorkshopTestRoundSnapshot[];
  delivery: Record<string, unknown> | null;
}

export type WorkshopSnapshotMap = Record<string, WorkshopTaskSnapshots>;

export function workshopTaskStorageKey(projectId: string): string {
  return `ghrah:ability-workshop:v1:${projectId}:task`;
}

export function workshopSnapshotsStorageKey(projectId: string): string {
  return `ghrah:ability-workshop:v1:${projectId}:snapshots`;
}

function isNode(value: unknown): value is WorkshopNodeKey {
  return (
    value === "requirements" ||
    value === "spec" ||
    value === "generation" ||
    value === "review" ||
    value === "testing" ||
    value === "delivery"
  );
}

function isKind(value: unknown): value is WorkshopArtifactKind {
  return value === "skill" || value === "operation" || value === "agent_template";
}

function parseTask(value: unknown, projectId: string): WorkshopTaskRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (
    typeof row.taskId !== "string" ||
    !isKind(row.kind) ||
    !isNode(row.currentNode) ||
    !isNode(row.furthestNode)
  ) {
    return null;
  }
  return {
    version: 1,
    taskId: row.taskId,
    projectId,
    kind: row.kind,
    startAfterNodeId: typeof row.startAfterNodeId === "string" ? row.startAfterNodeId : null,
    startedAt: typeof row.startedAt === "string" ? row.startedAt : new Date(0).toISOString(),
    currentNode: row.currentNode,
    furthestNode: row.furthestNode,
    specConfirmed: row.specConfirmed === true,
    reviewActionRequested: row.reviewActionRequested === true,
    testingFinished: row.testingFinished === true,
    deliveryFinished: row.deliveryFinished === true,
    packageDownloaded: row.packageDownloaded === true,
    invalidateAfterNodeId:
      typeof row.invalidateAfterNodeId === "string" ? row.invalidateAfterNodeId : null,
    updatedAt: typeof row.updatedAt === "string" ? row.updatedAt : new Date(0).toISOString(),
  };
}

export function blankTaskSnapshots(taskId: string): WorkshopTaskSnapshots {
  return {
    taskId,
    specVersions: [],
    fileVersions: [],
    validations: [],
    installReceipts: [],
    templateVersions: [],
    testRounds: [],
    delivery: null,
  };
}

function parseSnapshots(value: unknown): WorkshopSnapshotMap {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: WorkshopSnapshotMap = {};
  for (const [taskId, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    out[taskId] = {
      taskId,
      specVersions: Array.isArray(row.specVersions)
        ? (row.specVersions as WorkshopSpecSnapshot[])
        : [],
      fileVersions: Array.isArray(row.fileVersions)
        ? (row.fileVersions as WorkshopFileSnapshot[])
        : [],
      validations: Array.isArray(row.validations)
        ? (row.validations as WorkshopValidationSnapshot[])
        : [],
      installReceipts: Array.isArray(row.installReceipts)
        ? (row.installReceipts as Record<string, unknown>[])
        : [],
      templateVersions: Array.isArray(row.templateVersions)
        ? (row.templateVersions as Record<string, unknown>[])
        : [],
      testRounds: Array.isArray(row.testRounds)
        ? (row.testRounds as WorkshopTestRoundSnapshot[])
        : [],
      delivery:
        row.delivery && typeof row.delivery === "object" && !Array.isArray(row.delivery)
          ? (row.delivery as Record<string, unknown>)
          : null,
    };
  }
  return out;
}

function readJson(storage: Storage, key: string): unknown {
  try {
    const raw = storage.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

function writeJson(storage: Storage, key: string, value: unknown): void {
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // 隐私模式或配额失败时保留内存态；界面仍以当次会话为准。
  }
}

export function loadWorkshopTask(storage: Storage, projectId: string): WorkshopTaskRecord | null {
  return parseTask(readJson(storage, workshopTaskStorageKey(projectId)), projectId);
}

export function saveWorkshopTask(storage: Storage, task: WorkshopTaskRecord): void {
  writeJson(storage, workshopTaskStorageKey(task.projectId), {
    ...task,
    updatedAt: new Date().toISOString(),
  });
}

export function clearWorkshopTask(storage: Storage, projectId: string): void {
  try {
    storage.removeItem(workshopTaskStorageKey(projectId));
  } catch {
    // 同上，忽略存储不可用。
  }
}

export function loadWorkshopSnapshots(storage: Storage, projectId: string): WorkshopSnapshotMap {
  return parseSnapshots(readJson(storage, workshopSnapshotsStorageKey(projectId)));
}

export function saveWorkshopSnapshots(
  storage: Storage,
  projectId: string,
  snapshots: WorkshopSnapshotMap,
): void {
  writeJson(storage, workshopSnapshotsStorageKey(projectId), snapshots);
}

export function createTaskRecord(input: {
  projectId: string;
  kind: WorkshopArtifactKind;
  startAfterNodeId: string | null;
  taskId: string;
  now?: string;
}): WorkshopTaskRecord {
  const now = input.now ?? new Date().toISOString();
  return {
    version: 1,
    taskId: input.taskId,
    projectId: input.projectId,
    kind: input.kind,
    startAfterNodeId: input.startAfterNodeId,
    startedAt: now,
    currentNode: "requirements",
    furthestNode: "requirements",
    specConfirmed: false,
    reviewActionRequested: false,
    testingFinished: false,
    deliveryFinished: false,
    packageDownloaded: false,
    invalidateAfterNodeId: null,
    updatedAt: now,
  };
}

export function advanceTaskNode(
  task: WorkshopTaskRecord,
  next: WorkshopNodeKey,
): WorkshopTaskRecord {
  const order: WorkshopNodeKey[] = [
    "requirements",
    "spec",
    "generation",
    "review",
    "testing",
    "delivery",
  ];
  const furthest =
    order.indexOf(next) > order.indexOf(task.furthestNode) ? next : task.furthestNode;
  return {
    ...task,
    currentNode: next,
    furthestNode: furthest,
    updatedAt: new Date().toISOString(),
  };
}
