// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import { reactive } from "vue";
import type { WorkshopArtifactKind, WorkshopNodeKey } from "./workshop-nodes";
import type { ValidationCheck, WorkshopTestCase } from "./workshop-state";

export interface WorkshopTaskRecord {
  version: 1;
  taskId: string;
  projectId: string;
  kind: WorkshopArtifactKind;
  startAfterNodeId: string | null;
  /** 构造 Agent 侧本任务专属 session；旧任务没有此字段时只剩节点边界尽力裁剪。 */
  sessionId?: string | null;
  /** 专属 session 的稳定命名。sessionId 还没 reconcile 出来时，用它防止 busy/刷新后重复创建。 */
  sessionName?: string | null;
  startedAt: string;
  /** 下一条任务创建时写上的结束时间；还在进行的任务为 null。 */
  endedAt: string | null;
  currentNode: WorkshopNodeKey;
  furthestNode: WorkshopNodeKey;
  specConfirmed: boolean;
  reviewActionRequested: boolean;
  testingFinished: boolean;
  deliveryFinished: boolean;
  packageDownloaded: boolean;
  qualityCheckId?: string;
  invalidateAfterNodeId: string | null;
  /** 记录列表里显示的名字：Spec 的标题；还没起草 Spec 时为空。 */
  title: string;
  /** 本任务专属的测试 Agent：进入环境测试节点时页面自动创建（每任务一个，
   * 用户 2026-12-11 决定），创建前为 null/undefined（旧记录没有此字段）。 */
  testAgent?: { agentId: string; agentName: string } | null;
  /** 用户在审阅页确认过的新 Agent 名字：点「保存并创建」时写入。
   * 持久化是为了刷新后「确认创建」的自动补发仍用同一个名字，不会退回预填默认值。 */
  agentName?: string | null;
  updatedAt: string;
}

/** 一个项目下所有工坊任务：按 taskId 存，另记一个「当前在做」的指针。 */
export interface WorkshopTaskIndex {
  version: 2;
  currentTaskId: string | null;
  tasks: Record<string, WorkshopTaskRecord>;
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

/** 当前用例表的可恢复事实：自动同步结果 + 用户编辑/删除标记。 */
export interface WorkshopTestCaseBook {
  cases: WorkshopTestCase[];
  /** 用户删除过的正文键；之后自动同步再扫到同一正文也不恢复。 */
  suppressedContents: string[];
  updatedAt: string;
}

/** 一次环境准备挂载的结果：member+version 与底层回执 status（mounted/already_mounted 等）。 */
export interface WorkshopEnvMount {
  member: string;
  version: string;
  status: string;
  error: string;
  at: string;
  /** 挂载发生在哪个 Agent 上：每任务专属测试 Agent 之后，回执只对同一个
   * Agent 有效——换了目标（新建/重建）旧回执不能算数。 */
  agentId?: string;
}

export interface WorkshopTaskSnapshots {
  taskId: string;
  specVersions: WorkshopSpecSnapshot[];
  fileVersions: WorkshopFileSnapshot[];
  validations: WorkshopValidationSnapshot[];
  installReceipts: Record<string, unknown>[];
  templateVersions: Record<string, unknown>[];
  testRounds: WorkshopTestRoundSnapshot[];
  caseBook: WorkshopTestCaseBook | null;
  /** 环境准备的挂载回执（按 member 去重，最新一条覆盖同成员旧记录）。 */
  envMounts: WorkshopEnvMount[];
  delivery: Record<string, unknown> | null;
}

export type WorkshopSnapshotMap = Record<string, WorkshopTaskSnapshots>;

export function workshopTaskStorageKey(projectId: string): string {
  return `ghrah:ability-workshop:v1:${projectId}:task`;
}

export function workshopSnapshotsStorageKey(projectId: string): string {
  return `ghrah:ability-workshop:v1:${projectId}:snapshots`;
}

/** 所有任务的索引（v2 起）。旧的 `:task` 键只存一个任务，读取时自动并入这里。 */
export function workshopTaskIndexStorageKey(projectId: string): string {
  return `ghrah:ability-workshop:v2:${projectId}:tasks`;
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
    sessionId: typeof row.sessionId === "string" ? row.sessionId : null,
    sessionName: typeof row.sessionName === "string" ? row.sessionName : null,
    startedAt: typeof row.startedAt === "string" ? row.startedAt : new Date(0).toISOString(),
    endedAt: typeof row.endedAt === "string" ? row.endedAt : null,
    currentNode: row.currentNode,
    furthestNode: row.furthestNode,
    specConfirmed: row.specConfirmed === true,
    reviewActionRequested: row.reviewActionRequested === true,
    testingFinished: row.testingFinished === true,
    deliveryFinished: row.deliveryFinished === true,
    packageDownloaded: row.packageDownloaded === true,
    ...(typeof row.qualityCheckId === "string" ? { qualityCheckId: row.qualityCheckId } : {}),
    invalidateAfterNodeId:
      typeof row.invalidateAfterNodeId === "string" ? row.invalidateAfterNodeId : null,
    // v2 之前没有这个字段；旧记录没有名字是正常的，不编造。
    title: typeof row.title === "string" ? row.title : "",
    testAgent:
      row.testAgent &&
      typeof row.testAgent === "object" &&
      !Array.isArray(row.testAgent) &&
      typeof (row.testAgent as Record<string, unknown>).agentId === "string" &&
      typeof (row.testAgent as Record<string, unknown>).agentName === "string"
        ? {
            agentId: (row.testAgent as Record<string, unknown>).agentId as string,
            agentName: (row.testAgent as Record<string, unknown>).agentName as string,
          }
        : null,
    agentName: typeof row.agentName === "string" ? row.agentName : null,
    updatedAt: typeof row.updatedAt === "string" ? row.updatedAt : new Date(0).toISOString(),
  };
}

const emptyTaskIndex = (): WorkshopTaskIndex => ({ version: 2, currentTaskId: null, tasks: {} });

function parseTaskIndex(value: unknown, projectId: string): WorkshopTaskIndex {
  const index = emptyTaskIndex();
  if (!value || typeof value !== "object" || Array.isArray(value)) return index;
  const row = value as Record<string, unknown>;
  if (row.tasks && typeof row.tasks === "object" && !Array.isArray(row.tasks)) {
    for (const raw of Object.values(row.tasks as Record<string, unknown>)) {
      const task = parseTask(raw, projectId);
      // 以记录自己的 taskId 为准，键名不可信。
      if (task) index.tasks[task.taskId] = task;
    }
  }
  const current = typeof row.currentTaskId === "string" ? row.currentTaskId : null;
  index.currentTaskId = current !== null && index.tasks[current] ? current : null;
  return index;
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
    caseBook: null,
    envMounts: [],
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
      caseBook:
        row.caseBook && typeof row.caseBook === "object" && !Array.isArray(row.caseBook)
          ? (row.caseBook as WorkshopTestCaseBook)
          : null,
      envMounts: Array.isArray(row.envMounts) ? (row.envMounts as WorkshopEnvMount[]) : [],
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

/**
 * 读出项目下所有任务。v2 之前只有一个 `:task` 键存单个任务；这里把它并进索引并设为
 * 当前任务，所以升级后用户正在做的任务不会丢。
 *
 * 顺序是「先把索引写回，再删旧键」：写回失败时旧键还在，下次读取会再迁移一次，
 * 任务不会两头落空。索引写入用独立的 try，失败不代表没迁移成功。
 */
/** 纯 localStorage 读取（含 v1 旧键并迁）：迁移源/降级路径专用，绕过内存镜像。 */
function readLocalWorkshopTasks(storage: Storage, projectId: string): WorkshopTaskIndex {
  const index = parseTaskIndex(
    readJson(storage, workshopTaskIndexStorageKey(projectId)),
    projectId,
  );
  const legacyKey = workshopTaskStorageKey(projectId);
  const legacy = parseTask(readJson(storage, legacyKey), projectId);
  if (legacy) {
    // 索引里已有同 id 的记录时以索引为准（说明迁移过一半，旧键是残留）。
    index.tasks[legacy.taskId] ??= legacy;
    if (!index.currentTaskId) index.currentTaskId = legacy.taskId;
    try {
      storage.setItem(
        workshopTaskIndexStorageKey(projectId),
        JSON.stringify(index satisfies WorkshopTaskIndex),
      );
      // 索引落盘之后才删旧键。
      storage.removeItem(legacyKey);
    } catch {
      // 写不进去：保留旧键，下次再迁移；本次仍返回合并后的结果供界面使用。
    }
  }
  return index;
}

export function loadWorkshopTasks(storage: Storage, projectId: string): WorkshopTaskIndex {
  // 水合后内存镜像即服务端权威副本，直接返回它（同一对象身份：
  // 面板的响应式变更就是镜像变更，写穿推送的正是这个对象）。
  const mirror = storeStates.get(projectId)?.mirrorTasks;
  if (mirror) return mirror;
  return readLocalWorkshopTasks(storage, projectId);
}

export function saveWorkshopTasks(
  storage: Storage,
  projectId: string,
  index: WorkshopTaskIndex,
): void {
  const state = storeStates.get(projectId);
  if (state?.hydrated) {
    // 已水合：内存镜像是唯一写目标（服务端经写穿收敛，localStorage 已退出
    // 写路径）。镜像与面板响应式对象同身份时这里是同对象赋值，无害。
    state.mirrorTasks = index;
    schedulePush(projectId, "tasks");
    return;
  }
  writeJson(storage, workshopTaskIndexStorageKey(projectId), index);
}

/** 保存或更新一个任务，并把它设为当前任务。 */
export function upsertWorkshopTask(
  storage: Storage,
  projectId: string,
  index: WorkshopTaskIndex,
  task: WorkshopTaskRecord,
): WorkshopTaskIndex {
  const next: WorkshopTaskIndex = {
    version: 2,
    currentTaskId: task.taskId,
    tasks: { ...index.tasks, [task.taskId]: { ...task, updatedAt: new Date().toISOString() } },
  };
  saveWorkshopTasks(storage, projectId, next);
  return next;
}

function readLocalWorkshopSnapshots(storage: Storage, projectId: string): WorkshopSnapshotMap {
  return parseSnapshots(readJson(storage, workshopSnapshotsStorageKey(projectId)));
}

export function loadWorkshopSnapshots(storage: Storage, projectId: string): WorkshopSnapshotMap {
  const mirror = storeStates.get(projectId)?.mirrorSnapshots;
  if (mirror) return mirror;
  return readLocalWorkshopSnapshots(storage, projectId);
}

export function saveWorkshopSnapshots(
  storage: Storage,
  projectId: string,
  snapshots: WorkshopSnapshotMap,
): void {
  const state = storeStates.get(projectId);
  if (state?.hydrated) {
    state.mirrorSnapshots = snapshots;
    schedulePush(projectId, "snapshots");
    return;
  }
  writeJson(storage, workshopSnapshotsStorageKey(projectId), snapshots);
}

export function createTaskRecord(input: {
  projectId: string;
  kind: WorkshopArtifactKind;
  startAfterNodeId: string | null;
  sessionId?: string | null;
  sessionName?: string | null;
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
    sessionId: input.sessionId ?? null,
    sessionName: input.sessionName ?? null,
    startedAt: now,
    endedAt: null,
    currentNode: "requirements",
    furthestNode: "requirements",
    specConfirmed: false,
    reviewActionRequested: false,
    testingFinished: false,
    deliveryFinished: false,
    packageDownloaded: false,
    invalidateAfterNodeId: null,
    title: "",
    updatedAt: now,
  };
}

/** 更新记录的名字（Spec 起草后用它的标题）；空串不改，避免把已有的名字抹掉。 */
export function renameTask(task: WorkshopTaskRecord, title: string): WorkshopTaskRecord {
  const trimmed = title.trim();
  if (!trimmed || task.title === trimmed) return task;
  return { ...task, title: trimmed, updatedAt: new Date().toISOString() };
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

/* ════════════════════════════════════════════════════════════════════
 * 服务端权威 + 内存镜像写穿层（2026-12-17，TASK-12b）
 *
 * 记录本体已从浏览器 localStorage 挪到实例服务端（sqlite opaque blob）：
 * 换浏览器/清缓存记录仍在。本模块的运行模型：
 *
 * - 水合（hydrateWorkshopStore）：面板挂载时一次性拉服务端全量 → 合并
 *   localStorage 遗留（逐任务 updatedAt 取新；服务端缺的补传）→ 上传合并
 *   结果 → 删除本地键 → 填充内存镜像。此后 localStorage 只是迁移源，
 *   不再是写目标。
 * - 读：水合后 load* 读内存镜像（同步签名不变，面板零改动）。
 * - 写（写穿）：写内存镜像 + 防抖 300ms 后 PUT 全量文档到服务端。PUT 是
 *   全量替换而非增量，失败不需要重试队列——下一次写自然带上完整状态；
 *   推送按文档键串行（promise 链），杜绝乱序覆盖。失败只记错误 banner，
 *   不阻断界面。
 * - 水合门：hydrated 之前不写穿。水合本身合并了 localStorage（含水合前
 *   的降级写入），门内写入不会丢。
 * - 水合失败（服务端不可达）：降级 localStorage 模式，行为同旧版；
 *   下次挂载重新水合时自愈。
 * ════════════════════════════════════════════════════════════════════ */

/** 服务端读写面：由调用方（面板）注入，避免本模块反向依赖 HTTP 层。 */
export interface WorkshopStoreIO {
  readDocuments(
    projectId: string,
  ): Promise<{ documents: Record<string, { payload: unknown; updated_at: string }> }>;
  writeDocument(projectId: string, docKey: string, payload: unknown): Promise<unknown>;
}

type WorkshopDocKey = "tasks" | "snapshots";

interface ProjectStoreState {
  io: WorkshopStoreIO | null;
  hydrated: boolean;
  mirrorTasks: WorkshopTaskIndex | null;
  mirrorSnapshots: WorkshopSnapshotMap | null;
  pushTimers: Partial<Record<WorkshopDocKey, ReturnType<typeof setTimeout>>>;
  pushChains: Partial<Record<WorkshopDocKey, Promise<void>>>;
}

const storeStates = new Map<string, ProjectStoreState>();

/** 写穿失败的事实（响应式）：面板读取并展示 banner。键是 projectId。 */
export const workshopStoreSyncErrors = reactive<Record<string, string>>({});

function stateFor(projectId: string): ProjectStoreState {
  let state = storeStates.get(projectId);
  if (!state) {
    state = {
      io: null,
      hydrated: false,
      mirrorTasks: null,
      mirrorSnapshots: null,
      pushTimers: {},
      pushChains: {},
    };
    storeStates.set(projectId, state);
  }
  return state;
}

/** 测试隔离：清掉项目的全部镜像/水合/推送状态。 */
export function resetWorkshopStoreState(projectId: string): void {
  const state = storeStates.get(projectId);
  if (state) {
    for (const timer of Object.values(state.pushTimers)) clearTimeout(timer);
  }
  storeStates.delete(projectId);
  delete workshopStoreSyncErrors[projectId];
}

export function workshopStoreHydrated(projectId: string): boolean {
  return storeStates.get(projectId)?.hydrated === true;
}

/** 逐任务合并：服务端与本地各是一份索引，按 updatedAt 取新的一方；
 *  只在一边出现的任务直接保留。currentTaskId 优先服务端，本地独有则用本地的。 */
function mergeTaskIndexes(server: WorkshopTaskIndex, local: WorkshopTaskIndex): WorkshopTaskIndex {
  const tasks: Record<string, WorkshopTaskRecord> = { ...server.tasks };
  for (const [taskId, localTask] of Object.entries(local.tasks)) {
    const serverTask = tasks[taskId];
    if (!serverTask || localTask.updatedAt > serverTask.updatedAt) {
      tasks[taskId] = localTask;
    }
  }
  const currentTaskId =
    server.currentTaskId && tasks[server.currentTaskId]
      ? server.currentTaskId
      : local.currentTaskId && tasks[local.currentTaskId]
        ? local.currentTaskId
        : server.currentTaskId;
  return { version: 2, currentTaskId, tasks };
}

/** 快照按 taskId 合并：快照内部没有时间戳，同任务冲突时服务端为准。 */
function mergeSnapshots(
  server: WorkshopSnapshotMap,
  local: WorkshopSnapshotMap,
): WorkshopSnapshotMap {
  const out: WorkshopSnapshotMap = { ...local, ...server };
  return out;
}

/**
 * 水合：服务端 → 内存镜像的唯一入口。幂等，重复调用重新拉取合并。
 * 成功返回 true；服务端不可达返回 false（调用方走降级路径）。
 */
export async function hydrateWorkshopStore(
  storage: Storage,
  projectId: string,
  io: WorkshopStoreIO,
): Promise<boolean> {
  const state = stateFor(projectId);
  state.io = io;
  let serverDocuments: Record<string, { payload: unknown; updated_at: string }>;
  try {
    const response = await io.readDocuments(projectId);
    serverDocuments = response.documents ?? {};
  } catch (error) {
    console.warn("[workshop-store] hydration failed, falling back to localStorage mode", error);
    return false;
  }

  // 服务端解析：payload 不透明但结构要过自己的校验器，坏数据按空处理。
  const serverTasks = parseTaskIndex(serverDocuments.tasks?.payload ?? null, projectId);
  const serverSnapshots = parseSnapshots(serverDocuments.snapshots?.payload ?? null);

  // 本地遗留：必须绕过镜像读 localStorage 本体（重复水合时镜像已存在，
  // 错读镜像会把"本地迁移源"和"服务端副本"混为一谈）。
  const localTasks = readLocalWorkshopTasks(storage, projectId);
  const localSnapshots = readLocalWorkshopSnapshots(storage, projectId);
  const localHadData =
    Object.keys(localTasks.tasks).length > 0 || Object.keys(localSnapshots).length > 0;

  const mergedTasks = mergeTaskIndexes(serverTasks, localTasks);
  const mergedSnapshots = mergeSnapshots(serverSnapshots, localSnapshots);

  // 本地有任何服务端不知道的内容都要上传收敛。判据从简：本地非空即推
  // （合并结果幂等，多推一次全量无副作用）；服务端是唯一权威，本地键
  // 上传后删除——此后写路径只有内存镜像 + 写穿。
  if (localHadData) {
    try {
      await io.writeDocument(projectId, "tasks", mergedTasks);
      await io.writeDocument(projectId, "snapshots", mergedSnapshots);
      try {
        storage.removeItem(workshopTaskIndexStorageKey(projectId));
        storage.removeItem(workshopSnapshotsStorageKey(projectId));
        storage.removeItem(workshopTaskStorageKey(projectId));
      } catch {
        // 本地键删不掉无害：下次水合再合并一次，结果幂等。
      }
    } catch (error) {
      console.warn("[workshop-store] migration upload failed, hydrating from server state", error);
    }
  }

  state.mirrorTasks = mergedTasks;
  state.mirrorSnapshots = mergedSnapshots;
  state.hydrated = true;
  return true;
}

/** 水合后按文档键写穿：防抖 + 串行链，失败只记 banner。 */
function schedulePush(projectId: string, docKey: WorkshopDocKey): void {
  const state = storeStates.get(projectId);
  // 水合门：未水合（或水合失败降级）时不写穿；内容在 localStorage/内存里，
  // 下次成功水合时经合并自愈。
  if (!state?.hydrated || !state.io) return;
  const io = state.io;
  const timers = state.pushTimers;
  const existing = timers[docKey];
  if (existing) clearTimeout(existing);
  timers[docKey] = setTimeout(() => {
    delete timers[docKey];
    const payload = docKey === "tasks" ? state.mirrorTasks : state.mirrorSnapshots;
    if (payload === null) return;
    const chain = state.pushChains[docKey] ?? Promise.resolve();
    state.pushChains[docKey] = chain.then(async () => {
      try {
        // 序列化此刻的镜像快照：写间继续发生的变更由下一次写穿携带，
        // 本次推送的语义是「推送开始时刻的全量状态」。
        const snapshot = JSON.parse(JSON.stringify(payload)) as unknown;
        await io.writeDocument(projectId, docKey, snapshot);
        delete workshopStoreSyncErrors[projectId];
      } catch (error) {
        console.warn(`[workshop-store] ${docKey} write-through failed`, error);
        workshopStoreSyncErrors[projectId] = error instanceof Error ? error.message : String(error);
      }
    });
  }, 300);
}
