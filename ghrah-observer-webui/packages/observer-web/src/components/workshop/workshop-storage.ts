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
  /** 本任务发起或显式关联的 Evolution 任务；报告本体仍以 Evolution DB 为准。 */
  evolutionTaskIds?: string[];
  /** 用户选择挂到测试 Agent 的目标版本；未选择时用产物原始版本。 */
  selectedTestVersion?: string | null;
  /** 该任务在进化版本上完成复测的测试轮次 id；版本/任务映射仍以快照 evolutionTestRuns 为准。 */
  postEvolutionTestRunIds?: string[];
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
  /** 当前任务指针最近一次由用户显式切换的时间；普通任务更新绝不能刷新它。 */
  currentTaskAt: string | null;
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

export interface WorkshopEvolutionTestRun {
  evolutionTaskId: string;
  version: string;
  testRoundId: string;
  at: string;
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
  /** 用户选定的 Evolution 版本被挂载并复测后的验证记录。 */
  evolutionTestRuns: WorkshopEvolutionTestRun[];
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
  return (
    value === "skill" || value === "operation" || value === "agent_template" || value === "app"
  );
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
    ...(Array.isArray(row.evolutionTaskIds)
      ? {
          evolutionTaskIds: row.evolutionTaskIds.filter(
            (id): id is string => typeof id === "string",
          ),
        }
      : {}),
    // 读兼容：旧记录把选中的测试版本写在 evolutionTestVersion；新写入只落 canonical 字段。
    ...(typeof row.selectedTestVersion === "string"
      ? { selectedTestVersion: row.selectedTestVersion }
      : typeof row.evolutionTestVersion === "string"
        ? { selectedTestVersion: row.evolutionTestVersion }
        : {}),
    ...(Array.isArray(row.postEvolutionTestRunIds)
      ? {
          postEvolutionTestRunIds: row.postEvolutionTestRunIds.filter(
            (id): id is string => typeof id === "string",
          ),
        }
      : {}),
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

const emptyTaskIndex = (): WorkshopTaskIndex => ({
  version: 2,
  currentTaskId: null,
  currentTaskAt: null,
  tasks: {},
});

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
  index.currentTaskAt =
    index.currentTaskId && typeof row.currentTaskAt === "string" ? row.currentTaskAt : null;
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
    evolutionTestRuns: [],
    delivery: null,
  };
}

/** 读兼容：历史记录里的 evolutionTestRuns 沿用同一形状，逐项校验后再使用。 */
function parseEvolutionTestRuns(value: unknown): WorkshopEvolutionTestRun[] {
  if (!Array.isArray(value)) return [];
  const out: WorkshopEvolutionTestRun[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    if (
      typeof row.evolutionTaskId === "string" &&
      typeof row.version === "string" &&
      typeof row.testRoundId === "string" &&
      typeof row.at === "string"
    ) {
      out.push({
        evolutionTaskId: row.evolutionTaskId,
        version: row.version,
        testRoundId: row.testRoundId,
        at: row.at,
      });
    }
  }
  return out;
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
      evolutionTestRuns: parseEvolutionTestRuns(row.evolutionTestRuns),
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
  if (state?.hydrated && !state.releaseRequested) {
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
  options: { setCurrent: boolean } = { setCurrent: true },
): WorkshopTaskIndex {
  const now = new Date().toISOString();
  const next: WorkshopTaskIndex = {
    version: 2,
    currentTaskId: options.setCurrent ? task.taskId : index.currentTaskId,
    currentTaskAt: options.setCurrent ? now : (index.currentTaskAt ?? null),
    tasks: { ...index.tasks, [task.taskId]: { ...task, updatedAt: now } },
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
  if (state?.hydrated && !state.releaseRequested) {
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
  writeDocument(
    projectId: string,
    docKey: string,
    payload: unknown,
    expectedUpdatedAt: string | null,
  ): Promise<string>;
}

type WorkshopDocKey = "tasks" | "snapshots";

interface ProjectStoreState {
  io: WorkshopStoreIO | null;
  hydrated: boolean;
  mirrorTasks: WorkshopTaskIndex | null;
  mirrorSnapshots: WorkshopSnapshotMap | null;
  docVersions: Partial<Record<WorkshopDocKey, string>>;
  pushTimers: Partial<Record<WorkshopDocKey, ReturnType<typeof setTimeout>>>;
  pushChains: Partial<Record<WorkshopDocKey, Promise<void>>>;
  dirtyDocs: Partial<Record<WorkshopDocKey, boolean>>;
  writeErrors: Partial<Record<WorkshopDocKey, string>>;
  releaseRequested: boolean;
  releasePromise: Promise<boolean> | null;
  hydrationChain: Promise<void>;
  closeGeneration: number;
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
      docVersions: {},
      pushTimers: {},
      pushChains: {},
      dirtyDocs: {},
      writeErrors: {},
      releaseRequested: false,
      releasePromise: null,
      hydrationChain: Promise.resolve(),
      closeGeneration: 0,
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
 *  只在一边出现的任务直接保留。当前任务指针有独立切换时间戳：谁是最新的
 *  显式切换谁赢；缺失时间戳的旧数据没有证据能力，不能把已证实的切换盖掉。 */
function mergeTaskIndexes(server: WorkshopTaskIndex, local: WorkshopTaskIndex): WorkshopTaskIndex {
  const tasks: Record<string, WorkshopTaskRecord> = { ...server.tasks };
  for (const [taskId, localTask] of Object.entries(local.tasks)) {
    const serverTask = tasks[taskId];
    if (!serverTask || localTask.updatedAt > serverTask.updatedAt) {
      tasks[taskId] = localTask;
    }
  }
  const candidate = (index: WorkshopTaskIndex) =>
    index.currentTaskId && tasks[index.currentTaskId]
      ? { id: index.currentTaskId, at: index.currentTaskAt ?? null }
      : null;
  const serverCurrent = candidate(server);
  const localCurrent = candidate(local);
  const time = (value: string | null) => {
    if (!value) return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  let current = serverCurrent ?? localCurrent;
  if (serverCurrent && localCurrent) {
    const serverTime = time(serverCurrent.at);
    const localTime = time(localCurrent.at);
    if (serverTime === null && localTime !== null) current = localCurrent;
    else if (serverTime !== null && localTime !== null && localTime > serverTime) {
      current = localCurrent;
    }
  }
  return {
    version: 2,
    currentTaskId: current?.id ?? null,
    currentTaskAt: current?.at ?? null,
    tasks,
  };
}

function mergeUniqueByKey<T>(
  server: readonly T[],
  local: readonly T[],
  keyOf: (item: T) => string,
  timeOf?: (item: T) => string,
): T[] {
  const out = new Map<string, T>();
  for (const item of [...server, ...local]) {
    const key = keyOf(item);
    if (!out.has(key)) out.set(key, item);
  }
  const values = [...out.values()];
  if (timeOf) values.sort((left, right) => timeOf(left).localeCompare(timeOf(right)));
  return values;
}

function snapshotObjectKey(item: unknown): string {
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const id = (item as { id?: unknown }).id;
    if (typeof id === "string" && id) return `id:${id}`;
  }
  return `json:${JSON.stringify(item)}`;
}

function snapshotTime(item: unknown): string {
  if (!item || typeof item !== "object" || Array.isArray(item)) return "";
  const at = (item as { createdAt?: unknown }).createdAt;
  return typeof at === "string" ? at : "";
}

function mergeCaseBooks(
  server: WorkshopTestCaseBook | null,
  local: WorkshopTestCaseBook | null,
  preferLocal: boolean,
): WorkshopTestCaseBook | null {
  if (!server) return local;
  if (!local) return server;
  if (local.updatedAt === server.updatedAt) return preferLocal ? local : server;
  return local.updatedAt > server.updatedAt ? local : server;
}

function mergeEnvMounts(
  server: readonly WorkshopEnvMount[],
  local: readonly WorkshopEnvMount[],
  preferLocal: boolean,
): WorkshopEnvMount[] {
  const out = new Map<string, WorkshopEnvMount>();
  for (const item of [...server, ...local]) {
    const key = item.member;
    const existing = out.get(key);
    if (!existing || item.at > existing.at || (item.at === existing.at && preferLocal)) {
      out.set(key, item);
    }
  }
  return [...out.values()];
}

/** 快照按 taskId 合并：追加型历史按稳定键求并集；当前态按各自的时间证据取舍。 */
function mergeSnapshots(
  server: WorkshopSnapshotMap,
  local: WorkshopSnapshotMap,
  options: { preferLocal?: boolean } = {},
): WorkshopSnapshotMap {
  const preferLocal = options.preferLocal === true;
  const out: WorkshopSnapshotMap = { ...local };
  for (const [taskId, serverSnap] of Object.entries(server)) {
    const localSnap = out[taskId];
    if (!localSnap) {
      out[taskId] = serverSnap;
      continue;
    }
    out[taskId] = {
      taskId,
      specVersions: mergeUniqueByKey(
        serverSnap.specVersions,
        localSnap.specVersions,
        snapshotObjectKey,
        snapshotTime,
      ),
      fileVersions: mergeUniqueByKey(
        serverSnap.fileVersions,
        localSnap.fileVersions,
        snapshotObjectKey,
        snapshotTime,
      ),
      validations: mergeUniqueByKey(
        serverSnap.validations,
        localSnap.validations,
        snapshotObjectKey,
        snapshotTime,
      ),
      installReceipts: mergeUniqueByKey(
        serverSnap.installReceipts,
        localSnap.installReceipts,
        snapshotObjectKey,
      ),
      templateVersions: mergeUniqueByKey(
        serverSnap.templateVersions,
        localSnap.templateVersions,
        snapshotObjectKey,
      ),
      testRounds: mergeUniqueByKey(
        serverSnap.testRounds,
        localSnap.testRounds,
        snapshotObjectKey,
        snapshotTime,
      ),
      caseBook: mergeCaseBooks(serverSnap.caseBook, localSnap.caseBook, preferLocal),
      envMounts: mergeEnvMounts(serverSnap.envMounts, localSnap.envMounts, preferLocal),
      evolutionTestRuns: mergeUniqueByKey(
        serverSnap.evolutionTestRuns,
        localSnap.evolutionTestRuns,
        (item) => `${item.evolutionTaskId}:${item.testRoundId}`,
        (item) => item.at,
      ),
      delivery: preferLocal
        ? (localSnap.delivery ?? serverSnap.delivery)
        : (serverSnap.delivery ?? localSnap.delivery),
    };
  }
  return out;
}

async function readServerDocuments(
  projectId: string,
  io: WorkshopStoreIO,
): Promise<Record<string, { payload: unknown; updated_at: string }>> {
  const response = await io.readDocuments(projectId);
  return response.documents ?? {};
}

/** 冲突重合并后的镜像尽量原位更新：面板持有的是同一份对象的响应式代理，
 *  整对象替换会让界面继续看旧对象，直到下次刷新。 */
function replaceMirrorTasks(state: ProjectStoreState, merged: WorkshopTaskIndex): void {
  if (!state.mirrorTasks) {
    state.mirrorTasks = merged;
    return;
  }
  state.mirrorTasks.currentTaskId = merged.currentTaskId;
  state.mirrorTasks.currentTaskAt = merged.currentTaskAt;
  state.mirrorTasks.tasks = merged.tasks;
}

function replaceMirrorSnapshots(state: ProjectStoreState, merged: WorkshopSnapshotMap): void {
  if (!state.mirrorSnapshots) {
    state.mirrorSnapshots = merged;
    return;
  }
  for (const taskId of Object.keys(state.mirrorSnapshots)) {
    if (!(taskId in merged)) delete state.mirrorSnapshots[taskId];
  }
  for (const [taskId, snapshot] of Object.entries(merged)) {
    state.mirrorSnapshots[taskId] = snapshot;
  }
}

async function writeWithMerge(
  projectId: string,
  docKey: WorkshopDocKey,
  payload: unknown,
  state: ProjectStoreState,
): Promise<boolean> {
  let payloadToWrite = payload;
  let expectedUpdatedAt = state.docVersions[docKey] ?? null;
  let merged = false;
  let lastConflict: unknown = null;

  // 两个标签页可能同时走到「重读后再写」：一轮合并不够，最多重试 3 次。
  // 仍冲突就交给 syncError 和下一次本地写，不用无限循环拖住页面。
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const updated = await state.io!.writeDocument(
        projectId,
        docKey,
        payloadToWrite,
        expectedUpdatedAt,
      );
      state.docVersions[docKey] = updated;
      return merged;
    } catch (error) {
      const conflict =
        typeof error === "object" &&
        error !== null &&
        (error as { status?: unknown }).status === 409;
      if (!conflict) throw error;
      lastConflict = error;
    }

    const documents = await readServerDocuments(projectId, state.io!);
    expectedUpdatedAt = documents[docKey]?.updated_at ?? null;
    if (docKey === "tasks") {
      const server = parseTaskIndex(documents.tasks?.payload ?? null, projectId);
      const local = parseTaskIndex(JSON.parse(JSON.stringify(payloadToWrite)), projectId);
      const mergedWithServer = mergeTaskIndexes(server, local);
      // 写第一趟在空中时用户可能又改了两笔：这些变更已经在内存镜像里，
      // 不能被「冲突前的 payload」盖掉。再与当前镜像合并一次；同任务
      // 按 updatedAt 取舍，未改的字段仍让服务端赢。
      const pending = state.mirrorTasks ?? mergedWithServer;
      const mergedWithPending = mergeTaskIndexes(mergedWithServer, pending);
      replaceMirrorTasks(state, mergedWithPending);
      payloadToWrite = mergedWithPending;
    } else {
      const server = parseSnapshots(documents.snapshots?.payload ?? null);
      const local = parseSnapshots(JSON.parse(JSON.stringify(payloadToWrite)));
      const mergedWithServer = mergeSnapshots(server, local, { preferLocal: true });
      const pending = state.mirrorSnapshots ?? mergedWithServer;
      const mergedWithPending = mergeSnapshots(mergedWithServer, pending, { preferLocal: true });
      replaceMirrorSnapshots(state, mergedWithPending);
      payloadToWrite = mergedWithPending;
    }
    merged = true;
  }

  throw lastConflict instanceof Error ? lastConflict : new Error("workshop document conflict");
}

/**
 * 水合：服务端 → 内存镜像的唯一入口。幂等，重复调用重新拉取合并。
 * 同一项目的水合串行执行，避免 close/reopen 竞速时旧水合覆盖新镜像。
 * 成功返回 true；服务端不可达返回 false（调用方走降级路径）。
 */
export async function hydrateWorkshopStore(
  storage: Storage,
  projectId: string,
  io: WorkshopStoreIO,
): Promise<boolean> {
  const state = stateFor(projectId);
  const closeGeneration = state.closeGeneration;
  const run = state.hydrationChain.then(async () => {
    if (closeGeneration !== state.closeGeneration) return false;
    if (state.releasePromise) await state.releasePromise;
    if (closeGeneration !== state.closeGeneration) return false;
    state.releasePromise = null;
    state.releaseRequested = false;
    return hydrateWorkshopStoreExclusive(storage, projectId, io, state, closeGeneration);
  });
  state.hydrationChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function hydrateWorkshopStoreExclusive(
  storage: Storage,
  projectId: string,
  io: WorkshopStoreIO,
  state: ProjectStoreState,
  closeGeneration: number,
): Promise<boolean> {
  state.io = io;
  let serverDocuments: Record<string, { payload: unknown; updated_at: string }>;
  try {
    serverDocuments = await readServerDocuments(projectId, io);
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

  let mergedTasks = mergeTaskIndexes(serverTasks, localTasks);
  let mergedSnapshots = mergeSnapshots(serverSnapshots, localSnapshots);
  const pendingTasks = state.dirtyDocs.tasks ? state.mirrorTasks : null;
  const pendingSnapshots = state.dirtyDocs.snapshots ? state.mirrorSnapshots : null;
  if (pendingTasks) mergedTasks = mergeTaskIndexes(mergedTasks, pendingTasks);
  if (pendingSnapshots) {
    mergedSnapshots = mergeSnapshots(mergedSnapshots, pendingSnapshots, { preferLocal: true });
  }

  // 本地有任何服务端不知道的内容都要上传收敛。判据从简：本地非空即推
  // （合并结果幂等，多推一次全量无副作用）；服务端是唯一权威，本地键
  // 上传后删除——此后写路径只有内存镜像 + 写穿。
  let tasksRemerged = false;
  let snapshotsRemerged = false;
  const hasPendingData = localHadData || pendingTasks !== null || pendingSnapshots !== null;
  if (hasPendingData) {
    try {
      state.docVersions.tasks = serverDocuments.tasks?.updated_at;
      state.docVersions.snapshots = serverDocuments.snapshots?.updated_at;
      tasksRemerged = await writeWithMerge(projectId, "tasks", mergedTasks, state);
      state.dirtyDocs.tasks = false;
      delete state.writeErrors.tasks;
      snapshotsRemerged = await writeWithMerge(projectId, "snapshots", mergedSnapshots, state);
      state.dirtyDocs.snapshots = false;
      delete state.writeErrors.snapshots;
      syncWriteErrorState(projectId, state);
      try {
        storage.removeItem(workshopTaskIndexStorageKey(projectId));
        storage.removeItem(workshopSnapshotsStorageKey(projectId));
        storage.removeItem(workshopTaskStorageKey(projectId));
      } catch {
        // 本地键删不掉无害：下次水合再合并一次，结果幂等。
      }
    } catch (error) {
      state.dirtyDocs.tasks = true;
      state.dirtyDocs.snapshots = true;
      state.writeErrors.tasks = error instanceof Error ? error.message : String(error);
      state.writeErrors.snapshots = state.writeErrors.tasks;
      syncWriteErrorState(projectId, state);
      console.warn("[workshop-store] migration upload failed, hydrating from server state", error);
    }
  }

  // close 可能发生在首次水合途中：flush 已经把内存镜像释放，水合收尾
  // 不得再把大对象装回去。迁移写要么已落服务端，要么仍保留在 localStorage，
  // 下次重开会重新合并，因此这里不需要保留 dirty mirror。
  if (state.releaseRequested || closeGeneration !== state.closeGeneration) {
    state.io = null;
    state.mirrorTasks = null;
    state.mirrorSnapshots = null;
    state.docVersions = {};
    state.dirtyDocs = {};
    state.writeErrors = {};
    syncWriteErrorState(projectId, state);
    return false;
  }

  // 冲突重合并发生时，writeWithMerge 已把「服务端新事实 + 本地待写事实」
  // 原位放进镜像；水合收尾不能再用迁移前的旧合并结果盖回去。
  state.mirrorTasks = tasksRemerged && state.mirrorTasks ? state.mirrorTasks : mergedTasks;
  state.mirrorSnapshots =
    snapshotsRemerged && state.mirrorSnapshots ? state.mirrorSnapshots : mergedSnapshots;
  state.docVersions.tasks ??= serverDocuments.tasks?.updated_at;
  state.docVersions.snapshots ??= serverDocuments.snapshots?.updated_at;
  state.hydrated = true;
  return true;
}

/** 水合后按文档键写穿：防抖 + 串行链，失败只记 banner。 */
function syncWriteErrorState(projectId: string, state: ProjectStoreState): void {
  const firstError = state.writeErrors.tasks ?? state.writeErrors.snapshots;
  if (firstError) workshopStoreSyncErrors[projectId] = firstError;
  else delete workshopStoreSyncErrors[projectId];
}

function enqueuePush(projectId: string, docKey: WorkshopDocKey): Promise<void> {
  const state = storeStates.get(projectId);
  if (!state?.hydrated || !state.io) return Promise.resolve();
  const payload = docKey === "tasks" ? state.mirrorTasks : state.mirrorSnapshots;
  if (payload === null) return Promise.resolve();
  const chain = state.pushChains[docKey] ?? Promise.resolve();
  const next = chain.then(async () => {
    try {
      // 序列化此刻的镜像快照：写间继续发生的变更由下一次写穿携带，
      // 本次推送的语义是「推送开始时刻的全量状态」。
      const snapshot = JSON.parse(JSON.stringify(payload)) as unknown;
      const merged = await writeWithMerge(projectId, docKey, snapshot, state);
      if (merged) {
        schedulePush(projectId, docKey);
      }
      state.dirtyDocs[docKey] = false;
      delete state.writeErrors[docKey];
    } catch (error) {
      console.warn(`[workshop-store] ${docKey} write-through failed`, error);
      state.dirtyDocs[docKey] = true;
      state.writeErrors[docKey] = error instanceof Error ? error.message : String(error);
    } finally {
      syncWriteErrorState(projectId, state);
    }
  });
  state.pushChains[docKey] = next;
  void next.then(() => {
    if (state.pushChains[docKey] === next) delete state.pushChains[docKey];
  });
  return next;
}

function schedulePush(projectId: string, docKey: WorkshopDocKey): void {
  const state = storeStates.get(projectId);
  // 水合门：未水合（或水合失败降级）时不写穿；内容在 localStorage/内存里，
  // 下次成功水合时经合并自愈。
  if (!state?.hydrated || !state.io) return;
  const timers = state.pushTimers;
  const existing = timers[docKey];
  if (existing) clearTimeout(existing);
  timers[docKey] = setTimeout(() => {
    delete timers[docKey];
    void enqueuePush(projectId, docKey);
  }, 300);
}

async function drainPushQueue(projectId: string, state: ProjectStoreState): Promise<void> {
  for (let round = 0; round < 12; round += 1) {
    for (const docKey of ["tasks", "snapshots"] as const) {
      const timer = state.pushTimers[docKey];
      if (!timer) continue;
      clearTimeout(timer);
      delete state.pushTimers[docKey];
      void enqueuePush(projectId, docKey);
    }
    const pending = Object.values(state.pushChains);
    if (pending.length === 0) return;
    await Promise.all(pending);
  }
  throw new Error("workshop write-through queue did not settle");
}

/**
 * 关闭项目工坊时的写穿收尾：先把防抖/串行队列全部落地，再释放内存镜像。
 * 写不落地宁可保留 dirty mirror，也不能用释放制造数据丢失。
 */
export async function flushAndReleaseWorkshopStore(projectId: string): Promise<boolean> {
  const state = storeStates.get(projectId);
  if (!state) return true;
  state.closeGeneration += 1;
  if (state.releasePromise) return state.releasePromise;
  state.releaseRequested = true;
  state.releasePromise = (async () => {
    let released = false;
    try {
      await drainPushQueue(projectId, state);
      if (state.dirtyDocs.tasks || state.dirtyDocs.snapshots) {
        for (const docKey of ["tasks", "snapshots"] as const) {
          if (state.dirtyDocs[docKey]) void enqueuePush(projectId, docKey);
        }
        await drainPushQueue(projectId, state);
      }
      if (state.dirtyDocs.tasks || state.dirtyDocs.snapshots) return false;
      state.hydrated = false;
      state.io = null;
      state.mirrorTasks = null;
      state.mirrorSnapshots = null;
      state.docVersions = {};
      delete workshopStoreSyncErrors[projectId];
      released = true;
      return true;
    } catch (error) {
      console.warn("[workshop-store] flush before release failed", error);
      return false;
    } finally {
      if (!released) state.releaseRequested = false;
    }
  })();
  return state.releasePromise;
}
