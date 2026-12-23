<!--
SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>

SPDX-License-Identifier: Apache-2.0
-->

<script setup lang="ts">
import {
  useActionChainsStore,
  useAgentsStore,
  useBranchesStore,
  useConnectionStore,
  useHitlStore,
  useProjectsStore,
  useRoomsStore,
  useSessionsStore,
  useTranscriptStore,
  type AgentTarget,
} from "@ghrah/observer-core";
import type { ActionNode, RoomInfoPayload, TurnDetailView } from "@ghrah/protocol";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import ChatPanel from "@/components/chat/chat-panel.vue";
import TemplatePreview from "./template-preview.vue";
import NodeRow from "@/components/room/node-row.vue";
import WorkshopRecordReplay from "./workshop-record-replay.vue";
import TurnCard from "@/components/room/turn-card.vue";
import StageStepper from "@/components/ui/stage-stepper.vue";
import type { StageStepperNode } from "@/components/ui/stage-stepper";
import UiButton from "@/components/ui/button.vue";
import UiTextField from "@/components/ui/text-field.vue";
import { useQualityCheck } from "@/composables/useQualityCheck";
import WorkshopAgentTargetBar from "./workshop-agent-target-bar.vue";
import WorkshopArtifactTree from "./workshop-artifact-tree.vue";
import WorkshopColumnResizer from "./workshop-column-resizer.vue";
import WorkshopEvolutionDialog from "./workshop-evolution-dialog.vue";
import WorkshopQualityDialog from "./workshop-quality-dialog.vue";
import WorkshopTestCasesPanel from "./workshop-test-cases-panel.vue";
import {
  WORKSHOP_CHAT_WIDTH_MIN_REM,
  WORKSHOP_COLUMN_GAP_REM,
  WORKSHOP_COLUMN_WIDTH_STEP_REM,
  WORKSHOP_MAIN_WIDTH_MIN_REM,
  WORKSHOP_TREE_WIDTH_MIN_REM,
  cancelWorkshopChatWidthPreview,
  cancelWorkshopTreeWidthPreview,
  previewWorkshopChatWidth,
  previewWorkshopTreeWidth,
  resetWorkshopChatWidth,
  resetWorkshopTreeWidth,
  setWorkshopChatWidth,
  setWorkshopTreeWidth,
  workshopChatWidthRem,
  workshopTreeWidthRem,
} from "@/composables/useWorkshopColumnWidths";
import {
  buildWorkshopArtifactTree,
  defaultArtifactForNode,
  findArtifactNode,
  type WorkshopArtifactNode,
} from "./workshop-artifacts";
import { useObserver } from "@/composables/useObserver";
import { useMarkdown } from "@/composables/useMarkdown";
import { useComponentActive, useDocumentHidden } from "@/composables/useUiActive";
import { readWorkspaceFile } from "@ghrah/observer-core";
import {
  agentAppBundleExportPath,
  agentBundleExportPath,
  agentTemplatesApi,
  BUILDER_AGENT_NAME,
  createProjectAgent,
  downloadWorkshopExport,
  fetchHubStatus,
  publishPackageToHub,
  type HubPublishResultView,
  type HubStatusView,
  fetchBuilderTemplate,
  getEvolutionTask,
  listWorkshopEvolutionTasks,
  listAgentTurns,
  listProjectAgents,
  packageExportPath,
  readAgentAbilityTree,
  readAgentTurnDetail,
  readAbilityPackageDigests,
  readDraftFile,
  registerTestTarget,
  writeDraftFile,
  readWorkshopDocuments,
  type WorkshopEvolutionTask,
  writeWorkshopDocument,
} from "./workshop-api";
import {
  buildEvolutionVersionRows,
  canAutoAssociate,
  evolutionBaseVersion,
  evolutionSourceSessions,
  isEvolvedVersionSelectable,
  isTerminalEvolutionStatus,
  memberKeyOf,
  packageAliasOfMember,
  packageFullNameOfMember,
  validRetestForVersion,
  verifyMountedMembers,
  type AbilityTreeEntryLike,
} from "./workshop-evolution";
import { turnDetailCacheKey, writeLruCache } from "./workshop-turn-cache";
import {
  WORKSHOP_NODE_KEYS,
  type WorkshopArtifactKind,
  type WorkshopNodeKey,
} from "./workshop-nodes";
import {
  applySpecEdits,
  aiTextsFromActionNodes,
  candidateCaseTurnIds,
  coerceTestCase,
  deriveWorkshopState,
  isTerminalTurnStatus,
  matchedInstallApproval,
  matchedTemplateApproval,
  mergeSyncedTestCases,
  parseGhrahSpecTexts,
  parseTestCaseTexts,
  parseTestCasesFile,
  attributeMissingCasesToTurns,
  reconcileCaseBookWithRound,
  specDocument,
  syncCasesForTask,
  templatePreviewModel,
  testCaseContentKey,
  turnNodesOpenWithInput,
  type SpecEdits,
  type SpecParseResult,
  type WorkshopTestCase,
} from "./workshop-state";
import {
  advanceTaskNode,
  blankTaskSnapshots,
  createTaskRecord,
  hydrateWorkshopStore,
  loadWorkshopSnapshots,
  loadWorkshopTasks,
  renameTask,
  saveWorkshopSnapshots,
  saveWorkshopTasks,
  upsertWorkshopTask,
  workshopStoreSyncErrors,
  type WorkshopEnvMount,
  type WorkshopSnapshotMap,
  type WorkshopSpecSnapshot,
  type WorkshopTaskIndex,
  type WorkshopTaskRecord,
} from "./workshop-storage";

const props = defineProps<{ projectId: string }>();
const emit = defineEmits<{
  openQualityCheck: [target: { projectId: string; checkId: string }];
  openEvolutionCheck: [target: { projectId: string; taskId: string }];
}>();

const { t } = useI18n();
const observer = useObserver();
const connection = useConnectionStore();
const projects = useProjectsStore();
const agents = useAgentsStore();
const rooms = useRoomsStore();
const sessions = useSessionsStore();
const branches = useBranchesStore();
const actionChains = useActionChainsStore();
const storeReady = ref(false);
const componentActive = useComponentActive();
const documentHidden = useDocumentHidden();
const workshopActive = computed(
  () => componentActive.value && !documentHidden.value && storeReady.value,
);
const transcript = useTranscriptStore();
const hitl = useHitlStore();
// Spec 正文按 Markdown 渲染，和聊天消息用同一个渲染器（已禁原始 HTML、限制链接协议）。
const { render: renderMarkdown } = useMarkdown();
const workshopGridEl = ref<HTMLElement | null>(null);
const workshopGridWidthRem = ref(0);

let workshopGridObserver: ResizeObserver | null = null;

function measureWorkshopGridWidth() {
  const element = workshopGridEl.value;
  if (!element) return;
  const root = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  const scale = Number.isFinite(root) && root > 0 ? 1 / root : 1 / 16;
  workshopGridWidthRem.value = Math.max(0, element.clientWidth * scale);
}

onMounted(() => {
  measureWorkshopGridWidth();
  if (typeof ResizeObserver === "function") {
    workshopGridObserver = new ResizeObserver(measureWorkshopGridWidth);
    if (workshopGridEl.value) workshopGridObserver.observe(workshopGridEl.value);
  }
});

onBeforeUnmount(() => {
  workshopGridObserver?.disconnect();
  workshopGridObserver = null;
});

function workshopTreeMaxWidthRem(): number | null {
  if (workshopGridWidthRem.value <= 0) return null;
  return Math.max(
    WORKSHOP_TREE_WIDTH_MIN_REM,
    workshopGridWidthRem.value -
      workshopChatWidthRem.value -
      WORKSHOP_COLUMN_GAP_REM -
      WORKSHOP_MAIN_WIDTH_MIN_REM,
  );
}

function workshopChatMaxWidthRem(): number | null {
  if (workshopGridWidthRem.value <= 0) return null;
  return Math.max(
    WORKSHOP_CHAT_WIDTH_MIN_REM,
    workshopGridWidthRem.value -
      workshopTreeWidthRem.value -
      WORKSHOP_COLUMN_GAP_REM -
      WORKSHOP_MAIN_WIDTH_MIN_REM,
  );
}

const roomId = ref("");
const roomError = ref("");
const creatingBuilder = ref(false);
const builderError = ref("");
const task = ref<WorkshopTaskRecord | null>(null);
const snapshots = ref<WorkshopSnapshotMap>({});
const viewNode = ref<WorkshopNodeKey>("requirements");
/**
 * 中间工作区正在显示的对象（产物树里的 id）。viewNode 仍管业务流程：
 * readonlyView、主按钮语义和节点推进都看它；selectedArtifactId 只管中间看什么。
 */
const selectedArtifactId = ref("");
/** 用户主动选过对象（点击树/用例）：默认对象解析不再抢回。 */
const artifactUserPicked = ref(false);
const editingSpec = ref(false);
const specEditError = ref("");
const fileContent = ref("");
const fileLoading = ref(false);
const fileError = ref("");
let fileReadGeneration = 0;
const editingFile = ref(false);
const fileDraft = ref("");
const agentName = ref("");
/** 用户手改过名字后不再被预填覆盖；换任务时复位。 */
const agentNameDirty = ref(false);
/** 名字校验错误就近显示在输入框旁（不挤页面顶部的通栏错误）。 */
const agentNameError = ref("");
const agentNameInput = ref<{ element?: HTMLInputElement | HTMLTextAreaElement | null } | null>(
  null,
);
const cases = ref<WorkshopTestCase[]>([]);
/** 用户删掉过的用例正文键：构造 Agent 链里之后再次出现同一正文，也不自动加回。 */
const suppressedCaseContents = ref<Set<string>>(new Set());
const testingBusy = ref(false);
const testingError = ref("");
const skipWarning = ref(false);
const TURN_DETAIL_CACHE_LIMIT = 20;
const turnDetails = ref<ReadonlyMap<string, TurnDetailView>>(new Map());
const selectedCaseId = ref("");
const selectedTurnOverride = ref<{ caseId: string; turnId: string } | null>(null);

function cacheTurnDetail(target: AgentTarget, turnId: string, detail: TurnDetailView): void {
  const key = turnDetailCacheKey(target.projectId, target.agentId, turnId);
  turnDetails.value = writeLruCache(turnDetails.value, key, detail, TURN_DETAIL_CACHE_LIMIT);
}

function cachedTurnDetail(target: AgentTarget, turnId: string): TurnDetailView | null {
  return (
    turnDetails.value.get(turnDetailCacheKey(target.projectId, target.agentId, turnId)) ?? null
  );
}

/** 当前任务最近一轮存过的用例快照；没有就是 null。 */
const lastTestRoundId = computed(() => {
  const taskId = task.value?.taskId;
  return taskId ? (snapshots.value[taskId]?.testRounds.at(-1)?.id ?? null) : null;
});

/** 这些用例属于哪个任务：换任务时要清空，不能把上一个任务的用例带过来。 */
const casesOwnerTaskId = ref<string | null>(null);

/**
 * 环境测试页的用例表跟着当前任务走：换任务就清空，刚进环境测试页且表为空时把最近一轮存过的
 * 用例读回来。规则在纯函数 `syncCasesForTask` 里，测试直接测那个函数。
 *
 * 监听源带上最近一轮的 id：快照是挂载后异步加载的，页面一进来就在环境测试节点时，
 * 第一次触发快照还是空的，要等它加载完再同步一次。
 */
watch(
  () =>
    [
      task.value?.taskId ?? null,
      task.value?.currentNode ?? "",
      lastTestRoundId.value,
      task.value?.taskId ? (snapshots.value[task.value.taskId]?.caseBook?.updatedAt ?? null) : null,
    ] as const,
  ([taskId, node]) => {
    const book = taskId ? (snapshots.value[taskId]?.caseBook ?? null) : null;
    if (casesOwnerTaskId.value !== taskId) {
      suppressedCaseContents.value = new Set(book?.suppressedContents ?? []);
    }
    const next = syncCasesForTask({
      ownerTaskId: casesOwnerTaskId.value,
      cases: cases.value,
      taskId,
      node,
      // 有用例簿就以它为准；旧任务没有用例簿时仍按最近一轮测试快照恢复。
      lastRound: book
        ? { id: `case-book-${book.updatedAt}`, cases: book.cases }
        : taskId
          ? (snapshots.value[taskId]?.testRounds.at(-1) ?? null)
          : null,
    });
    if (next) {
      // 换了任务时选中项也要清掉，否则右栏还指着上一个任务的那一轮。
      if (casesOwnerTaskId.value !== taskId) selectedCaseId.value = "";
      casesOwnerTaskId.value = next.ownerTaskId;
      cases.value = next.cases;
    }
    // 用例簿是任务级草稿，最近测试轮次是运行结果；页面刷新或并发写导致
    // 二者短暂分叉时，只按正文回填缺失的 turnId，不覆盖用户编辑/删除。
    const snap = taskId ? (snapshots.value[taskId] ?? null) : null;
    const reconciled = reconcileCaseBookWithRound({
      cases: cases.value,
      suppressedContents: [...suppressedCaseContents.value],
      round: snap?.testRounds.at(-1) ?? null,
    });
    if (!reconciled || casesOwnerTaskId.value !== taskId) return;
    cases.value = reconciled;
    persistCaseBook();
  },
  { immediate: true },
);

/** 用例表是任务级草稿：编辑、删除、自动同步追加后都落进快照，刷新后仍保留用户改过的版本。 */
function persistCaseBook() {
  const taskId = task.value?.taskId;
  if (!taskId || casesOwnerTaskId.value !== taskId) return;
  const snap = taskSnapshots();
  if (!snap) return;
  snap.caseBook = {
    cases: JSON.parse(JSON.stringify(cases.value)) as WorkshopTestCase[],
    suppressedContents: [...suppressedCaseContents.value],
    updatedAt: new Date().toISOString(),
  };
  saveWorkshopSnapshots(storage(), props.projectId, snapshots.value);
}
watch(cases, persistCaseBook, { deep: true });
const downloadBusy = ref(false);
const actionError = ref("");
const createConfirmationSent = ref(false);

const builder = computed(() =>
  agents.agentsForProject(props.projectId).find((agent) => agent.agentName === BUILDER_AGENT_NAME),
);
const project = computed(() => projects.projects.get(props.projectId));
const workspaceId = computed(() => {
  const mounts = project.value?.workspaces;
  return (mounts?.find((item) => item.default_for_agents) ?? mounts?.[0])?.workspace_id ?? "";
});
const appPackageRoot = computed(() => {
  const build = derived.value.artifacts.appPackage;
  const value = build?.package_root ?? build?.path;
  return typeof value === "string" && value.trim() ? value.trim() : "";
});
const roomTarget = computed(() =>
  roomId.value ? { projectId: props.projectId, roomId: roomId.value } : null,
);

/** 右侧 Room 聊天当前手动消息的收件人。页面程序化消息不读它，仍固定发给构造 Agent。 */
const chatTargets = ref<string[]>([]);

/** 右栏聊天视角聚焦：单选一个目标时只看与它相关的对话（它说的/@它的/人类广播）。
 *  房间事实不变——这只是视角过滤，解决「切构造/测试目标时聊天记录一模一样」的困惑。 */
const chatFocusAgentId = computed(() =>
  chatTargets.value.length === 1 ? chatTargets.value[0] : undefined,
);

function resetChatTargetsToBuilder() {
  chatTargets.value = builder.value?.agentId ? [builder.value.agentId] : [];
}

watch(
  () => builder.value?.agentId ?? "",
  (agentId, previousAgentId) => {
    if (!agentId) {
      chatTargets.value = [];
      return;
    }
    if (chatTargets.value.length === 0 || previousAgentId !== agentId) {
      chatTargets.value = [agentId];
    }
  },
  { immediate: true },
);

function selectChatTarget(agentId: string) {
  chatTargets.value = [agentId];
}

function storage(): Storage {
  return globalThis.localStorage;
}

/** 服务端写穿失败的事实：非空时面板顶部出 banner（不阻断操作，下次写成功自动消失）。 */
const storeSyncError = computed(() => workshopStoreSyncErrors[props.projectId] ?? "");

/** 当前项目下所有工坊任务（做过的每个能力一条），`task` 指向其中「当前在做」的那个。 */
const taskIndex = ref<WorkshopTaskIndex>({
  version: 2,
  currentTaskId: null,
  currentTaskAt: null,
  tasks: {},
});

function persistTask(next: WorkshopTaskRecord, options: { setCurrent?: boolean } = {}) {
  const saved = { ...next, updatedAt: new Date().toISOString() };
  // 默认绝不移动当前指针。只有用户显式新建/打开任务时才传 setCurrent；
  // 这样任何异步晚回包即使误用了 persistTask，也不能把页面抢回旧任务。
  const setCurrent = options.setCurrent ?? false;
  if (setCurrent || task.value?.taskId === saved.taskId) task.value = saved;
  taskIndex.value = upsertWorkshopTask(storage(), props.projectId, taskIndex.value, saved, {
    setCurrent,
  });
}

function persistSnapshots() {
  saveWorkshopSnapshots(storage(), props.projectId, snapshots.value);
}

function snapshotsForTask(taskId: string) {
  snapshots.value[taskId] ??= blankTaskSnapshots(taskId);
  return snapshots.value[taskId];
}

function taskSnapshots() {
  if (!task.value) return null;
  return snapshotsForTask(task.value.taskId);
}

function loadLocalState() {
  taskIndex.value = loadWorkshopTasks(storage(), props.projectId);
  snapshots.value = loadWorkshopSnapshots(storage(), props.projectId);
  const current = taskIndex.value.currentTaskId;
  task.value = current ? (taskIndex.value.tasks[current] ?? null) : null;
  if (task.value) navigateToNode(task.value.currentNode);
  // 刷新/重开页面后继续补齐已声明但还没建出来的新任务 session；旧任务没有
  // sessionName，不会被误补建（保持「旧任务不管」的决定）。
  for (const record of Object.values(taskIndex.value.tasks)) {
    if (record.sessionName && !record.sessionId) void ensureTaskSession(record);
  }
}

const builderTarget = computed<AgentTarget | null>(() => {
  const current = builder.value;
  if (!current) return null;
  return {
    projectId: current.projectId,
    agentId: current.agentId,
    agentName: current.agentName,
  };
});

const builderChainTarget = computed(() => {
  const target = builderTarget.value;
  if (!target) return null;
  const sessionId =
    task.value?.sessionId ??
    sessions.activeSessionId(target) ??
    sessions.sessionsForAgent(target)[0]?.target.sessionId;
  if (!sessionId) return null;
  const sessionTarget = { ...target, sessionId };
  const branchId =
    branches.activeBranchId(sessionTarget) ??
    branches.branchesForSession(sessionTarget)[0]?.target.branchId;
  return branchId ? { ...sessionTarget, branchId } : null;
});

const orderedBuilderNodes = computed(() => {
  const target = builderTarget.value;
  if (!target) return [];
  const chain = builderChainTarget.value;
  if (chain) return actionChains.getChain(chain);
  return [...actionChains.chains.values()]
    .filter(
      (chain) =>
        chain.target.projectId === target.projectId && chain.target.agentId === target.agentId,
    )
    .flatMap((chain) => chain.nodes);
});
const latestNodeId = computed(() => {
  const nodes = deriveWorkshopState({
    nodes: orderedBuilderNodes.value,
    boundary: null,
    progress: progressForDerive(),
    kind: task.value?.kind ?? "skill",
  }).orderedNodes;
  return nodes.at(-1)?.id ?? null;
});

const roomMessages = computed(() => {
  const target = roomTarget.value;
  if (!target) return [];
  const turnSession = new Map(
    transcript.turnsOf(target).map((turn) => [turn.turn_id, turn.session_id] as const),
  );
  return transcript.entriesOf(target).map((entry) => ({
    content: entry.content,
    author: entry.author,
    authorType: entry.author_type,
    timestamp: entry.timestamp,
    nodeId: entry.node_id,
    turnId: entry.turn_id,
    sessionId: entry.turn_id ? (turnSession.get(entry.turn_id) ?? null) : null,
  }));
});

function progressForDerive() {
  return {
    currentNode: task.value?.currentNode ?? "requirements",
    specConfirmed: task.value?.specConfirmed ?? false,
    testingFinished: task.value?.testingFinished ?? false,
    deliveryFinished: task.value?.deliveryFinished ?? false,
    invalidateAfterNodeId: task.value?.invalidateAfterNodeId ?? null,
  };
}

/**
 * 当前任务的节点窗口。session 才是新任务的隔离事实；这个结构边界只给
 * 没有 sessionId 的旧记录做尽力裁剪，并用「下一个任务的开始点」补出结束边界。
 */
const currentTaskBoundary = computed(() => {
  const current = task.value;
  if (!current) return null;
  const orderedTasks = Object.values(taskIndex.value.tasks).sort((left, right) => {
    const byTime = left.startedAt.localeCompare(right.startedAt);
    return byTime || left.taskId.localeCompare(right.taskId);
  });
  const index = orderedTasks.findIndex((item) => item.taskId === current.taskId);
  const next = index >= 0 ? orderedTasks[index + 1] : undefined;
  return {
    startAfterNodeId: current.startAfterNodeId,
    endAtNodeId: next?.startAfterNodeId ?? null,
  };
});

/**
 * 新任务已声明专属 session、但 session 还没 reconcile 出来时，派生输入必须为空。
 * 否则在这个短暂窗口里会退化成「无 session 旧任务」语义，把上一任务/更早全链的
 * Spec、产物和用例快照进当前任务，等 sessionId 就位后污染也撤不掉。
 */
const derivationNodes = computed(() =>
  taskSessionPending(task.value) ? [] : orderedBuilderNodes.value,
);
const derivationMessages = computed(() =>
  taskSessionPending(task.value) ? [] : roomMessages.value,
);

const derived = computed(() =>
  deriveWorkshopState({
    nodes: derivationNodes.value,
    messages: derivationMessages.value,
    boundary: currentTaskBoundary.value,
    sessionId: task.value?.sessionId ?? null,
    progress: progressForDerive(),
    kind: task.value?.kind ?? "skill",
  }),
);

/** 最近一次写文件/打包完成节点的稳定键：新成功结果出现时变化，驱动文件预览重新读草稿。 */
const latestFileWriteKey = computed(() => {
  const writeTools = new Set([
    "author_skill",
    "author_operation",
    "build_package",
    "write_file",
    "edit_file",
  ]);
  for (let index = derived.value.taskNodes.length - 1; index >= 0; index -= 1) {
    const node = derived.value.taskNodes[index];
    const hit = node.action_results.find((item) => {
      const tool = item.ability_name.split(".").at(-1) ?? item.ability_name;
      return item.action_result?.outcome === "success" && writeTools.has(tool);
    });
    if (hit) return `${node.id}:${node.timestamp ?? ""}:${hit.ability_name}`;
  }
  return "";
});

const stepperNodes = computed<StageStepperNode[]>(() =>
  WORKSHOP_NODE_KEYS.map((key, index) => ({
    key,
    state: derived.value.states[key],
    glyph: derived.value.states[key] === "done" ? "✓" : String(index + 1),
    label: t(`workshop.nodes.${key}`),
    note: nodeNote(key),
  })),
);

function nodeNote(key: WorkshopNodeKey): string {
  if (key === "requirements")
    return derived.value.spec.status === "none"
      ? t("workshop.note.chatting")
      : t("workshop.note.specFound");
  if (key === "spec")
    return task.value?.specConfirmed
      ? t("workshop.note.confirmed")
      : t("workshop.note.awaitingConfirm");
  if (key === "generation")
    return derived.value.validation.attempts
      ? t("workshop.note.attempt", { n: derived.value.validation.attempts })
      : t("workshop.note.waitingTools");
  if (key === "review")
    return hitlWaiting.value
      ? t("workshop.note.waitingApproval")
      : task.value?.invalidateAfterNodeId
        ? t("workshop.note.modified")
        : t("workshop.note.review");
  if (key === "testing") return t("workshop.note.cases", { n: cases.value.length });
  return task.value?.deliveryFinished ? t("workshop.note.finished") : t("workshop.note.delivery");
}

const furthestIndex = computed(() =>
  WORKSHOP_NODE_KEYS.indexOf(task.value?.furthestNode ?? "requirements"),
);
const selectableNodeKeys = computed(() =>
  WORKSHOP_NODE_KEYS.filter((_, index) => index <= furthestIndex.value),
);
const readonlyView = computed(() => viewNode.value !== task.value?.currentNode);

/* ───────────────── IDE Shell：产物树与对象导航 ───────────────── */

/** 左侧产物树：五个固定分区，阶段门控在构建时算进 selectable。 */
const artifactTree = computed<WorkshopArtifactNode[]>(() =>
  buildWorkshopArtifactTree({
    files: derived.value.artifacts.files,
    kind: task.value?.kind ?? "skill",
    currentNode: task.value?.currentNode ?? "requirements",
    furthestNode: task.value?.furthestNode ?? "requirements",
  }),
);

/** 中间工作区当前对象；解析不到（含用户清空）时为 null。 */
const selectedArtifact = computed<WorkshopArtifactNode | null>(() => {
  const id = selectedArtifactId.value;
  if (!id) return null;
  const node = findArtifactNode(artifactTree.value, id);
  // 树变了以后选中对象可能不存在（文件被重建）：当作没选，回落默认。
  if (node && (node.selectable || node.id === "spec:current")) return node;
  return null;
});

/** 文件对象的路径派生：selectedArtifact 是文件时才有值。 */
const selectedPath = computed(() =>
  selectedArtifact.value?.kind === "file" ? (selectedArtifact.value.path ?? "") : "",
);

/**
 * 节点切换唯一入口：切 viewNode 并把中间对象重置到该节点默认对象。
 * 调用点必须全部走这里（selectNode/startTask/saveSpecEdit/confirmSpec/goReview/
 * reviewComplete watcher/finishTesting/clickNext/currentNode watcher），
 * 否则任务推进后中间还停着旧对象。
 */
function navigateToNode(key: WorkshopNodeKey, options: { keepSelection?: boolean } = {}) {
  viewNode.value = key;
  if (options.keepSelection) return;
  artifactUserPicked.value = false;
  selectedArtifactId.value = defaultArtifactForNode(
    key,
    task.value?.kind ?? "skill",
    derived.value.artifacts.files,
  );
}

/**
 * 用户点树：选中对象。校验/测试/交付叶子是阶段别名、Spec 文档归 requirements/spec 上下文，
 * 这四类点击等于切到归属阶段（spec:current 是从后期阶段回到 spec 上下文的入口，见既有回归测试）；
 * 文件/模板是纯产物——任何阶段都该能点开看，但点击不搬动业务流程，
 * 对象不属于当前阶段时顶部给预览横幅和返回入口（与测试阶段既有的 peek 同一模式，泛化到全阶段）。
 */
function selectArtifact(node: WorkshopArtifactNode) {
  if (!node.selectable) return;
  selectedArtifactId.value = node.id;
  artifactUserPicked.value = true;
  const navigatesHome =
    node.kind === "validation" ||
    node.kind === "testing" ||
    node.kind === "delivery" ||
    node.kind === "spec";
  if (navigatesHome && node.stage && selectableNodeKeys.value.includes(node.stage)) {
    viewNode.value = node.stage;
  }
}

/** 正在临时查看不属于当前阶段的对象（业务流程停在原处，中间只读预览）。 */
const isPeekingArtifact = computed(
  () => Boolean(selectedArtifact.value?.stage) && selectedArtifact.value?.stage !== viewNode.value,
);

/** 回到当前阶段的默认对象：返回入口的落点与阶段语义保持一致。 */
function backToStageDefault() {
  artifactUserPicked.value = false;
  selectedArtifactId.value = defaultArtifactForNode(
    viewNode.value,
    task.value?.kind ?? "skill",
    derived.value.artifacts.files,
  );
}

/** 文件编辑仍只在 review 节点上下文且非 readonly 时出现（对象可展示，权限不放大）。 */
const canEditFile = computed(
  () =>
    viewNode.value === "review" &&
    !readonlyView.value &&
    selectedArtifact.value?.kind === "file" &&
    selectedArtifact.value.editable === true,
);

/** 底部面板回传的用例编辑：用例表仍是父组件所有，子组件只发事件。 */
function updateCaseContent(id: string, content: string) {
  const item = cases.value.find((entry) => entry.id === id);
  if (item) item.content = content;
}

/** 底部面板收起/展开。 */
function toggleTestPanel() {
  testPanelCollapsed.value = !testPanelCollapsed.value;
}

function selectNode(key: string) {
  if (WORKSHOP_NODE_KEYS.includes(key as WorkshopNodeKey)) navigateToNode(key as WorkshopNodeKey);
}

/** ChatPanel 的发送闸门：发给构造 Agent（或未显式定向、可能广播到它）时必须等本任务 session 就位/激活；只发测试 Agent 不受这个闸门影响。 */
async function prepareWorkshopChatSend(targets: readonly string[] = []): Promise<void> {
  const builderId = builder.value?.agentId;
  const reachesBuilder = targets.length === 0 || (builderId ? targets.includes(builderId) : true);
  if (!reachesBuilder) return;
  if (taskSessionPending(task.value)) {
    if (task.value) void ensureTaskSession(task.value);
    throw new Error(t("workshop.errors.sessionPending"));
  }
  if (task.value?.sessionId && !(await activateTaskSession())) {
    throw new Error(t("workshop.errors.sessionActivateFailed"));
  }
}

async function sendWorkshopMessage(
  content: string,
  owner: WorkshopTaskRecord | null = task.value,
): Promise<boolean> {
  const target = roomTarget.value;
  const current = builder.value;
  const ownerTaskId = owner?.taskId ?? null;
  if (!target) throw new Error(t("workshop.errors.noRoom"));
  if (!current) throw new Error(t("workshop.noBuilder"));
  if (ownerTaskId && task.value?.taskId !== ownerTaskId) return false;
  const ownerRecord = ownerTaskId ? (taskIndex.value.tasks[ownerTaskId] ?? owner) : owner;
  if (taskSessionPending(ownerRecord)) {
    if (ownerRecord) void ensureTaskSession(ownerRecord);
    throw new Error(t("workshop.errors.sessionPending"));
  }
  // 工坊消息只发给构造 Agent。Room 里后续还会有测试 Agent / 业务 Agent，
  // 不传 targets 时后端会默认投递给整室 Agent，造成串任务和误触发。
  const send = () =>
    observer.roomSend(target, Date.now(), content, [current.agentId], undefined, {
      targetSessionId: ownerRecord?.sessionId ?? undefined,
    });
  let result: Awaited<ReturnType<typeof observer.roomSend>>;
  if (ownerRecord?.sessionId) {
    const activation = beginActivation(
      {
        projectId: current.projectId,
        agentId: current.agentId,
        agentName: current.agentName,
      },
      ownerRecord.sessionId,
    );
    // 激活与发送必须占同一条会话队列：否则切任务触发的 activate 可能插在
    // 两者之间，把旧任务的确认消息发进新任务的激活 session。
    const outcome = await queuedSessionCommand(async () => {
      if (task.value?.taskId !== ownerTaskId) return { kind: "switched" as const };
      const active = await runActivation(activation);
      if (
        task.value?.taskId !== ownerTaskId ||
        activation.generation !== activationGeneration ||
        activation.key !== activationKey
      ) {
        return { kind: "switched" as const };
      }
      if (!active) return { kind: "failed" as const };
      return { kind: "sent" as const, result: await send() };
    });
    if (outcome.kind === "switched") return false;
    if (outcome.kind === "failed") {
      throw new Error(t("workshop.errors.sessionActivateFailed"));
    }
    result = outcome.result;
  } else {
    result = await send();
  }
  if (!result?.success) throw new Error(result?.error || t("workshop.errors.sendFailed"));
  return true;
}

let roomSetup: Promise<void> | undefined;

function ensureRoom() {
  const current = builder.value;
  // client 在首轮同步结束后才可用，此时才能判断有没有可复用的房间。
  if (!storeReady.value || !observer.ready.value || !current || roomId.value) return;
  roomSetup ??= setupRoom(current).finally(() => {
    roomSetup = undefined;
  });
  return roomSetup;
}

async function setupRoom(current: NonNullable<typeof builder.value>) {
  roomError.value = "";
  try {
    const roomName = task.value?.sessionName || t("workshop.roomName");
    const existing = rooms
      .roomsForProject(props.projectId)
      .filter((room) => room.name === roomName)
      .sort((left, right) => right.created_at.localeCompare(left.created_at))[0];
    if (existing) {
      roomId.value = existing.room_id;
    } else {
      const created = await observer.createRoom(props.projectId, roomName);
      const room = (created?.data as { room?: RoomInfoPayload } | null)?.room;
      if (!created?.success || !room)
        throw new Error(created?.error || t("workshop.errors.roomFailed"));
      const joined = await observer.joinRoom(
        room.room_id,
        current.agentId,
        "agent",
        current.agentName,
      );
      if (!joined?.success) throw new Error(joined?.error || t("workshop.errors.joinFailed"));
      roomId.value = room.room_id;
    }
    await observer.loadTranscript(roomId.value);
  } catch (error) {
    roomError.value = error instanceof Error ? error.message : String(error);
  }
}

async function createBuilder() {
  if (creatingBuilder.value) return;
  creatingBuilder.value = true;
  builderError.value = "";
  try {
    const template = await fetchBuilderTemplate();
    const version = project.value?.version;
    if (version === undefined) throw new Error(t("workshop.errors.projectVersion"));
    await createProjectAgent({
      projectId: props.projectId,
      expectedRevision: version,
      name: BUILDER_AGENT_NAME,
      templateId: template.template_id,
      revision: template.revision,
      initialBindings: null,
    });
    await observer.listAgents(props.projectId);
  } catch (error) {
    builderError.value = error instanceof Error ? error.message : String(error);
  } finally {
    creatingBuilder.value = false;
  }
}

/**
 * activate 在 Core 端不做排队：runner busy 时直接失败（已在真机 verify-a/verify-b 上核到）。
 * 工坊语义是「切换允许，activate 等当前轮结束」，所以页面侧串行重试。所有激活调用先过
 * 同一条 promise 链，避免切任务时两个 activate 并发发出、后到的旧会话把新会话盖掉。
 */
const ACTIVATE_RETRY_MS = 1000;
let activationGeneration = 0;
let activationKey = "";
let activationInFlight: Promise<boolean> | null = null;
let activationCallChain: Promise<void> = Promise.resolve();
interface ActivationState {
  target: AgentTarget;
  sessionId: string;
  key: string;
  generation: number;
}

function sessionFailureIsBusy(value: unknown): boolean {
  let text: string;
  if (value instanceof Error) text = value.message;
  else if (typeof value === "string") text = value;
  else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  return (
    text.includes("Cannot activate session while agent runner is busy") ||
    text.includes("Cannot create a session during an iteration") ||
    text.includes("runner is busy")
  );
}

function queuedSessionCommand<T>(operation: () => Promise<T>): Promise<T> {
  const call = activationCallChain.then(operation);
  activationCallChain = call.then(
    () => undefined,
    () => undefined,
  );
  return call;
}

function beginActivation(target: AgentTarget, sessionId: string): ActivationState {
  const key = `${target.projectId}:${target.agentId}:${sessionId}`;
  activationGeneration += 1;
  activationKey = key;
  return { target, sessionId, key, generation: activationGeneration };
}

async function runActivation(state: ActivationState): Promise<boolean> {
  while (activationGeneration === state.generation && activationKey === state.key) {
    let busy: boolean;
    try {
      const result = await observer.activateSession({
        projectId: state.target.projectId,
        agentId: state.target.agentId,
        agentName: state.target.agentName,
        sessionId: state.sessionId,
      });
      // useObserver 的 withClient 在传输失败时返回 null；这不是激活成功。
      if (result && result.success !== false) {
        return activationGeneration === state.generation && activationKey === state.key;
      }
      busy = sessionFailureIsBusy(result);
    } catch (error) {
      busy = sessionFailureIsBusy(error);
    }
    if (!busy) return false;
    await sleep(ACTIVATE_RETRY_MS);
  }
  return false;
}

/** 激活当前任务绑定的构造 Agent session；busy 时排队重试，直到任务切换/组件卸载取消。 */
async function activateTaskSession(
  current: { sessionId?: string | null } | null = task.value,
): Promise<boolean> {
  const target = builder.value;
  const sessionId = current?.sessionId;
  if (!target || !sessionId) return true;
  const key = `${target.projectId}:${target.agentId}:${sessionId}`;
  if (activationInFlight && activationKey === key) return activationInFlight;
  const state = beginActivation(target, sessionId);
  const promise = queuedSessionCommand(() => runActivation(state));
  activationInFlight = promise;
  void promise.finally(() => {
    if (activationInFlight === promise) activationInFlight = null;
  });
  return promise;
}

/** 页面打开/刷新后，把构造 Agent 的运行上下文切回当前任务自己的 session。 */
const taskSessionWatchKey = computed(
  () =>
    `${builder.value?.agentId ?? ""}:${task.value?.taskId ?? ""}:${task.value?.sessionId ?? ""}`,
);
watch(
  taskSessionWatchKey,
  () => {
    void activateTaskSession();
  },
  { immediate: true },
);

/** 按 taskId 更新任务记录；若它正好是当前任务，同步更新响应式 task。 */
function patchTaskRecord(
  taskId: string,
  patch: Partial<WorkshopTaskRecord>,
): WorkshopTaskRecord | null {
  const existing = taskIndex.value.tasks[taskId];
  if (!existing) return null;
  const next = { ...existing, ...patch, updatedAt: new Date().toISOString() };
  taskIndex.value = {
    version: 2,
    currentTaskId: taskIndex.value.currentTaskId,
    currentTaskAt: taskIndex.value.currentTaskAt,
    tasks: { ...taskIndex.value.tasks, [taskId]: next },
  };
  saveWorkshopTasks(storage(), props.projectId, taskIndex.value);
  if (task.value?.taskId === taskId) task.value = next;
  return next;
}

function sessionIdFromCreateResult(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const row = result as { success?: boolean; data?: unknown };
  if (row.success === false || !row.data || typeof row.data !== "object") return null;
  const sessionId = (row.data as Record<string, unknown>).session_id;
  return typeof sessionId === "string" && sessionId ? sessionId : null;
}

function sessionIdFromListResult(result: unknown, sessionName: string): string | null {
  if (!result || typeof result !== "object") return null;
  const data = (result as { data?: unknown }).data;
  if (!data || typeof data !== "object") return null;
  const rows = (data as Record<string, unknown>).sessions;
  if (!Array.isArray(rows)) return null;
  for (const raw of rows) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    if (row.name !== sessionName || row.lifecycle === "archived") continue;
    if (typeof row.session_id === "string" && row.session_id) return row.session_id;
  }
  return null;
}

/**
 * 新任务的 session 必须存在后才允许发第一句话。创建本身在 Core 端也会因 busy
 * 失败（真机实测 `Cannot create a session during an iteration`），所以这里按
 * 稳定 sessionName 在页面侧 reconcile：先查是否已建出，再补建；busy/断线/刷新
 * 后继续重试。用稳定名字兜底，避免请求超时但服务端实际创建成功时重复建 session。
 */
const sessionEnsureTasks = new Set<string>();
let sessionEnsureGeneration = 0;

async function ensureTaskSession(record: WorkshopTaskRecord): Promise<void> {
  const sessionName = record.sessionName;
  if (!sessionName || record.sessionId || sessionEnsureTasks.has(record.taskId)) return;
  sessionEnsureTasks.add(record.taskId);
  const generation = sessionEnsureGeneration;
  try {
    while (sessionEnsureGeneration === generation) {
      const target = builder.value;
      if (target) {
        const agentTarget = {
          projectId: target.projectId,
          agentId: target.agentId,
          agentName: target.agentName,
        };
        let sessionId: string | null = null;
        try {
          const listed = await queuedSessionCommand(() => observer.listSessions(agentTarget));
          sessionId = sessionIdFromListResult(listed, sessionName);
        } catch {
          sessionId = null;
        }
        if (builder.value?.agentId !== target.agentId) continue;
        if (!sessionId) {
          const createTarget = builder.value;
          if (!createTarget || createTarget.agentId !== target.agentId) continue;
          // 真正发起创建前再读当前构造 Agent 的提示词，避免 listSessions 期间
          // 模板热更新后仍把旧提示词带进新 session。
          const builderSystemPrompt = createTarget.config?.system_prompt;
          try {
            const created = await queuedSessionCommand(() =>
              observer.createSession(
                {
                  projectId: createTarget.projectId,
                  agentId: createTarget.agentId,
                  agentName: createTarget.agentName,
                },
                {
                  name: sessionName,
                  ...(typeof builderSystemPrompt === "string"
                    ? { systemPrompt: builderSystemPrompt }
                    : {}),
                },
              ),
            );
            sessionId = sessionIdFromCreateResult(created);
          } catch {
            sessionId = null;
          }
        }
        if (sessionId) {
          patchTaskRecord(record.taskId, { sessionId });
          return;
        }
      }
      await sleep(ACTIVATE_RETRY_MS);
    }
  } finally {
    sessionEnsureTasks.delete(record.taskId);
  }
}

function taskSessionPending(current: WorkshopTaskRecord | null): boolean {
  return Boolean(current?.sessionName && !current.sessionId);
}

function taskHasContent(task: WorkshopTaskRecord): boolean {
  const snap = snapshots.value[task.taskId];
  return Boolean(
    task.title ||
    task.specConfirmed ||
    task.reviewActionRequested ||
    task.testingFinished ||
    task.deliveryFinished ||
    snap?.specVersions.length ||
    snap?.fileVersions.length ||
    snap?.validations.length ||
    snap?.installReceipts.length ||
    snap?.templateVersions.length ||
    snap?.testRounds.length ||
    snap?.caseBook?.cases.length ||
    snap?.envMounts.length ||
    snap?.delivery,
  );
}

/**
 * 当前任务的产物类型还没定。用户点「新建能力」时不说类型，由构造 Agent 按需求判断；
 * Spec 出来之前页面上所有和类型有关的判断都还用不到，所以 `kind` 先占位，
 * 等解析出 Spec 再按 Spec 回填（见下方 watcher）。
 */
const kindPending = ref(false);

/**
 * 换任务时复位所有编辑态与选中对象：编辑中的 Spec/文件草稿、选中文件、
 * 用例选中项和底部面板状态都不能把上一任务的内容带进新任务。
 */
function resetTaskEditingState() {
  editingSpec.value = false;
  specEditError.value = "";
  editingFile.value = false;
  fileDraft.value = "";
  fileContent.value = "";
  fileError.value = "";
  fileLoading.value = false;
  specForm.value = emptySpecForm();
  selectedArtifactId.value = "";
  artifactUserPicked.value = false;
  selectedCaseId.value = "";
  selectedTurnOverride.value = null;
  resetChatTargetsToBuilder();
}

/**
 * 开始一次新的构造。`kind` 省略表示用户没指定类型（「新建能力」入口），
 * 由构造 Agent 按需求判断。旧任务原样留在记录里，不会被覆盖。
 */
async function startTask(kind?: WorkshopArtifactKind) {
  const current = task.value;
  // 还没开始的任务直接复用，避免连续点击产生一串未命名空记录。
  // 显式选择类型也复用同一个空任务并回填类型；一旦有快照内容就按真正换任务处理。
  if (current && !taskHasContent(current)) {
    if (kind && current.kind !== kind) {
      kindPending.value = false;
      persistTask({ ...current, kind, endedAt: null });
    }
    if (current.sessionName && !current.sessionId) void ensureTaskSession(current);
    return;
  }
  // 点了当前任务已选中的类型：什么都不做，不然会无声地丢掉进度。
  if (kind && current && current.kind === kind && !kindPending.value) return;
  // 上一个任务还停在审阅页、正等审批：换任务后不再替用户批它的安装/保存/创建。
  awaitedInstallDraftId.value = null;
  autoApproveTemplateSteps.value = { save: false, instantiate: false };
  const now = new Date().toISOString();
  // 点击只关闭上一任务（记录用的结束时间）。第一句话必须由用户自己发，
  // 页面不再替用户说「我想做一个 Skill/Operation」，否则任务起点会被这句自动消息弄糊。
  if (current && !current.endedAt) {
    const closed = { ...current, endedAt: now, updatedAt: now };
    taskIndex.value = {
      version: 2,
      currentTaskId: taskIndex.value.currentTaskId,
      currentTaskAt: taskIndex.value.currentTaskAt,
      tasks: { ...taskIndex.value.tasks, [closed.taskId]: closed },
    };
    saveWorkshopTasks(storage(), props.projectId, taskIndex.value);
  }
  const taskId = globalThis.crypto?.randomUUID?.() ?? `task-${Date.now()}`;
  const sessionName = `task-${taskId.slice(0, 8)}`;
  const next = createTaskRecord({
    projectId: props.projectId,
    // 类型待定时先用 skill 占位，Spec 出来后回填。
    kind: kind ?? "skill",
    startAfterNodeId: latestNodeId.value,
    sessionId: null,
    sessionName,
    taskId,
    now,
  });
  kindPending.value = !kind;
  persistTask(next, { setCurrent: true });
  taskSnapshots();
  persistSnapshots();
  // 换任务清空编辑残留与上一任务的选中对象：不能把旧任务的文件或 Spec 视图带过来。
  resetTaskEditingState();
  navigateToNode("requirements");
  roomSetup = undefined;
  roomId.value = "";
  // 新任务重开停止点确认链路：上一任务的「确认创建」已发标记不能带过来，
  // 否则第二个 agent_template 任务永远等不到补发。
  createConfirmationSent.value = false;
  // 只确保 Room 和聊天记录就绪，不向构造 Agent 发任何开场消息。
  await ensureRoom();
  // session 创建可能排在构造 Agent 当前轮之后；先把任务切出来，后台 reconcile 完再写 sessionId。
  void ensureTaskSession(next);
}

/** Spec 页给人看的部分：Skill 是文档，Operation 是字段表，Agent 模板保持原样。 */
const specDoc = computed(() =>
  derived.value.spec.status === "valid"
    ? specDocument(derived.value.spec.value, derived.value.spec.kind)
    : null,
);
// 模板里按形态分支：vue-tsc 无法在 v-else-if 里收窄联合类型，这里拆成三个独立的计算属性。
const specSkillDoc = computed(() => (specDoc.value?.view === "document" ? specDoc.value : null));
const specFieldDoc = computed(() => (specDoc.value?.view === "fields" ? specDoc.value : null));
const specTemplateDoc = computed(() => (specDoc.value?.view === "template" ? specDoc.value : null));
const specAppDoc = computed(() => (specDoc.value?.view === "app" ? specDoc.value : null));

const specTitle = computed(() => {
  const doc = specDoc.value;
  return doc ? doc.title : "";
});
/** Spec 里声明的产物类型；Spec 还没起草或解析不了时为 null。 */
const specKind = computed<WorkshopArtifactKind | null>(() => {
  const spec = derived.value.spec;
  return spec.status === "valid" ? spec.kind : null;
});

/**
 * Spec 出来或被修改后，同步两样东西到任务记录：
 * - 类型：「新建能力」开始时类型待定，按 Spec 回填一次；
 * - 标题：记录列表靠它显示名字，Spec 改了标题就跟着改。
 */
watch(
  () => [specKind.value, specTitle.value] as const,
  ([parsedKind, title]) => {
    const current = task.value;
    if (!current) return;
    const nextKind = kindPending.value && parsedKind ? parsedKind : current.kind;
    const next = renameTask({ ...current, kind: nextKind }, title);
    if (parsedKind) kindPending.value = false;
    // 类型或标题都没变时不写盘。
    if (next.title === current.title && nextKind === current.kind) return;
    persistTask(next);
  },
);
const emptySpecForm = (): SpecEdits => ({
  namespace: "",
  name: "",
  version: "",
  key: "",
  title: "",
  description: "",
  body: "",
});

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function specPackageOf(spec: Record<string, unknown>): {
  namespace: string;
  name: string;
  version: string;
} {
  const pkg = spec.package;
  const record =
    pkg && typeof pkg === "object" && !Array.isArray(pkg) ? (pkg as Record<string, unknown>) : {};
  return {
    namespace: typeof record.namespace === "string" ? record.namespace : "",
    name: typeof record.name === "string" ? record.name : "",
    version: typeof record.version === "string" ? record.version : "",
  };
}

/** 编辑表单：只装用户能改的字段。Operation 的摘要在 Spec 里叫 summary，这里统一放 description。 */
const specForm = ref<SpecEdits>(emptySpecForm());

function beginEditSpec() {
  const spec = derived.value.spec;
  if (spec.status !== "valid") return;
  specEditError.value = "";
  const value = spec.value;
  const pkg = specPackageOf(value);
  if (spec.kind === "agent_template" || spec.kind === "app") {
    // 模板的可编辑字段住在嵌套对象里：标题/描述在 metadata，正文对应 prompt.system_prompt。
    const metadata =
      value.metadata && typeof value.metadata === "object" && !Array.isArray(value.metadata)
        ? (value.metadata as Record<string, unknown>)
        : {};
    const rawPrompt = value.kind === "app" ? recordOf(value.agent_template).prompt : value.prompt;
    const prompt = recordOf(rawPrompt);
    specForm.value = {
      ...emptySpecForm(),
      title: typeof metadata.title === "string" ? metadata.title : "",
      description: typeof metadata.description === "string" ? metadata.description : "",
      body: typeof prompt.system_prompt === "string" ? prompt.system_prompt : "",
    };
    editingSpec.value = true;
    return;
  }
  specForm.value = {
    ...pkg,
    key: typeof value.key === "string" ? value.key : "",
    title: typeof value.title === "string" ? value.title : "",
    description:
      typeof value[spec.kind === "operation" ? "summary" : "description"] === "string"
        ? String(value[spec.kind === "operation" ? "summary" : "description"])
        : "",
    body: typeof value.body === "string" ? value.body : "",
  };
  editingSpec.value = true;
}

async function saveSpecEdit() {
  const spec = derived.value.spec;
  const current = task.value;
  if (spec.status !== "valid" || !current) return;
  try {
    // 只覆盖用户改了的字段，Spec 里其余内容原样保留。
    const next = applySpecEdits(spec.value, specForm.value);
    const compact = JSON.stringify(next, null, 2);
    const sent = await sendWorkshopMessage(
      `${t("workshop.messages.revisedSpec")}\n\n\`\`\`ghrah-spec\n${compact}\n\`\`\``,
      current,
    );
    if (!sent) return;
    // 发送成功才落快照、关表单：快照和节点推进都绑定发起时的 taskId。
    // 用户中途切走时只补旧任务自己的记录，不把新任务的数据或当前指针抢走。
    snapshotsForTask(current.taskId).specVersions.push({
      id: globalThis.crypto?.randomUUID?.() ?? `spec-${Date.now()}`,
      createdAt: new Date().toISOString(),
      source: "user",
      raw: compact,
      valid: true,
    });
    persistSnapshots();
    const latest = taskIndex.value.tasks[current.taskId] ?? current;
    patchTaskRecord(
      current.taskId,
      advanceTaskNode({ ...latest, specConfirmed: true }, "generation"),
    );
    if (task.value?.taskId === current.taskId) {
      editingSpec.value = false;
      navigateToNode("generation");
    }
  } catch (error) {
    if (task.value?.taskId === current.taskId) {
      specEditError.value = error instanceof Error ? error.message : String(error);
    }
  }
}

function cancelEditSpec() {
  editingSpec.value = false;
  specEditError.value = "";
}

async function confirmSpec() {
  const current = task.value;
  if (derived.value.spec.status !== "valid" || !current) return;
  actionError.value = "";
  try {
    const sent = await sendWorkshopMessage("\u786e\u8ba4 Spec", current);
    if (!sent) return;
    // 确认已经发给旧任务时，节点推进也记在旧任务上；只有还停在旧任务才搬动中间面板。
    const latest = taskIndex.value.tasks[current.taskId] ?? current;
    patchTaskRecord(
      current.taskId,
      advanceTaskNode({ ...latest, specConfirmed: true }, "generation"),
    );
    if (task.value?.taskId === current.taskId) navigateToNode("generation");
  } catch (error) {
    if (task.value?.taskId === current.taskId) {
      actionError.value = error instanceof Error ? error.message : String(error);
    }
  }
}

function goReview() {
  if (!task.value || !derived.value.validation.passed) return;
  persistTask(advanceTaskNode(task.value, "review"));
  navigateToNode("review");
}

/** 文件对象出现时：用户没主动选过别的对象才补默认选中（原「自动选第一个文件」归并于此）。 */
watch(
  () => [derived.value.artifacts.files.join("\n"), derived.value.artifacts.draftId],
  () => {
    if (artifactUserPicked.value) return;
    // review 默认对象在文件列表首次出现时才可解析（模板任务另有 agent-template 默认）。
    if (task.value && task.value.kind === "app" && viewNode.value === "review") {
      selectedArtifactId.value = defaultArtifactForNode(
        "review",
        task.value.kind,
        derived.value.artifacts.files,
      );
    }
  },
  { immediate: true },
);

/** 文件内容加载：以选中 file 对象 + draftId 为前提；构造 Agent 再次写文件/打包后也重新读取。 */
watch(
  () =>
    [
      task.value?.taskId ?? "",
      selectedPath.value,
      derived.value.artifacts.draftId,
      latestFileWriteKey.value,
    ] as const,
  async ([taskId, path, draftId]) => {
    const generation = ++fileReadGeneration;
    fileError.value = "";
    if (!path) {
      fileContent.value = "";
      fileLoading.value = false;
      return;
    }
    // 正在手改时不用后台生成内容覆盖用户草稿；保存/取消后下次依赖变化仍会刷新。
    if (editingFile.value) {
      fileLoading.value = false;
      return;
    }
    fileLoading.value = true;
    try {
      const content =
        draftId && task.value?.kind !== "agent_template" && task.value?.kind !== "app"
          ? (await readDraftFile(draftId, path)).content
          : await (async () => {
              if (!workspaceId.value) throw new Error(t("workshop.errors.noWorkspace"));
              const result = await readWorkspaceFile(props.projectId, workspaceId.value, path);
              return new TextDecoder().decode(result.bytes);
            })();
      if (
        generation === fileReadGeneration &&
        task.value?.taskId === taskId &&
        selectedPath.value === path &&
        derived.value.artifacts.draftId === draftId &&
        !editingFile.value
      ) {
        fileContent.value = content;
      }
    } catch (error) {
      if (generation === fileReadGeneration && task.value?.taskId === taskId) {
        fileError.value = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (generation === fileReadGeneration) fileLoading.value = false;
    }
  },
  { immediate: true },
);

function beginEditFile() {
  fileDraft.value = fileContent.value;
  editingFile.value = true;
}

/**
 * 进入审阅页后，把这次生成的文件各存一份到记录里。
 * 快照原本只在用户手改时才存文件，构造 Agent 生成的内容从不落快照，
 * 记录里就看不到当时生成了什么。按内容去重：某个文件的最新一版内容和磁盘上相同
 * 就不重复存；构造 Agent 重新生成了不同的内容，就追加一版。
 */
watch(
  () => [viewNode.value, derived.value.artifacts.draftId, derived.value.artifacts.files.join("\n")],
  async () => {
    const currentTask = task.value;
    const draftId = derived.value.artifacts.draftId;
    const files = derived.value.artifacts.files;
    if (!currentTask || viewNode.value !== "review" || currentTask.kind !== "app") return;
    if (!workspaceId.value) return;
    for (const path of files) {
      try {
        const result = await readWorkspaceFile(props.projectId, workspaceId.value, path);
        // 异步读完可能已经换了任务或草稿，不再写回。
        if (
          task.value?.taskId !== currentTask.taskId ||
          derived.value.artifacts.draftId !== draftId
        ) {
          return;
        }
        const snap = snapshotsForTask(currentTask.taskId);
        const latest = snap.fileVersions.filter((item) => item.path === path).at(-1);
        const content = new TextDecoder().decode(result.bytes);
        if (latest?.content !== content) {
          snap.fileVersions.push({
            id: globalThis.crypto?.randomUUID?.() ?? `file-${Date.now()}`,
            path,
            createdAt: new Date().toISOString(),
            source: "agent",
            content,
          });
          persistSnapshots();
        }
      } catch {
        // 读不到就不存（草稿目录可能已被清理），不影响审阅页本身。
      }
    }
  },
  { immediate: true },
);

async function saveFileEdit() {
  const current = task.value;
  const path = selectedPath.value;
  const draftId = derived.value.artifacts.draftId;
  if (!current || !path || !draftId) return;
  const content = fileDraft.value;
  const invalidateAfterNodeId = latestNodeId.value;
  try {
    await writeDraftFile(draftId, path, content);
    snapshotsForTask(current.taskId).fileVersions.push({
      id: globalThis.crypto?.randomUUID?.() ?? `file-${Date.now()}`,
      path,
      createdAt: new Date().toISOString(),
      source: "user",
      content,
    });
    persistSnapshots();
    patchTaskRecord(current.taskId, { invalidateAfterNodeId });
    if (task.value?.taskId !== current.taskId) {
      // 文件已经按旧任务的 draft 写进去了，但通知消息不能再发：此刻发送会激活
      // 新任务 session，反而把「我改了旧任务文件」说成新任务的输入。用户回到
      // 旧任务后仍可显式要求重校验。
      return;
    }
    fileContent.value = content;
    editingFile.value = false;
    await sendWorkshopMessage(t("workshop.messages.fileEdited", { path }), current);
  } catch (error) {
    if (task.value?.taskId === current.taskId) {
      fileError.value = error instanceof Error ? error.message : String(error);
    }
  }
}

async function requestRevalidation() {
  const current = task.value;
  if (!current) return;
  try {
    await sendWorkshopMessage(t("workshop.messages.revalidate"), current);
  } catch (error) {
    if (task.value?.taskId === current.taskId) {
      actionError.value = error instanceof Error ? error.message : String(error);
    }
  }
}

const hitlWaiting = computed(() => {
  const current = builder.value;
  if (!current) return false;
  return hitl.requests.some(
    (request) =>
      request.projectId === props.projectId &&
      request.agentId === current.agentId &&
      [
        "install_package",
        "save_template",
        "instantiate_agent",
        "update_template",
        "recreate_agent",
      ].some((name) => request.abilityName.endsWith(name)),
  );
});

/**
 * 用户在审阅页点「安装」后，等待自动批准的那份草稿 id。
 *
 * 点「安装」即视为对这次安装的确认：构造 Agent 随后调 `install_package` 时运行时照常发
 * HITL，由页面替用户批准（见下方 watcher），不必再点一次审批条。只记草稿 id，
 * 判定在 `matchedInstallApproval`（构造 Agent 本人 + install_package + 同一份草稿）。
 * 只放在内存里：刷新页面后用户没有「刚点过安装」这回事，不该替他批任何请求。
 */
const awaitedInstallDraftId = ref<string | null>(null);

/**
 * Agent Template 链路的一步一次自动批准旗标：用户在审阅页点「保存并创建」时两格都置位，
 * `save_template` 和 `instantiate_agent` 的审批各被页面代批一次后各自清除。
 * 只放内存：刷新后用户没有「刚点过确认」这回事，不替他批任何请求。
 */
const autoApproveTemplateSteps = ref({ save: false, instantiate: false });

async function confirmReviewAction() {
  const current = task.value;
  if (!current) return;
  actionError.value = "";
  agentNameError.value = "";
  try {
    if (current.kind === "agent_template" || current.kind === "app") {
      if (!agentName.value.trim()) {
        // 报错就近：名字输入框旁显示并聚焦，不再只挤在页面顶部（真机上根本找不到输入框）。
        agentNameError.value = t("workshop.errors.agentNameRequired");
        agentNameInput.value?.element?.focus();
        return;
      }
      autoApproveTemplateSteps.value = { save: true, instantiate: true };
      const sent = await sendWorkshopMessage(t("workshop.messages.confirmSave"), current);
      if (!sent) return;
    } else {
      const draftId = derived.value.artifacts.draftId;
      // 先记下要等的草稿再发消息：构造 Agent 可能在消息回执返回前就触发审批。
      if (draftId) awaitedInstallDraftId.value = draftId;
      const sent = await sendWorkshopMessage("\u786e\u8ba4\u5b89\u88c5", current);
      if (!sent) return;
    }
    // 模板链路把最终采用的名字写进任务记录：刷新后「确认创建」自动补发仍用同一个名字。
    // 用户中途切任务时也只补发起任务自己的记录，不抢当前指针。
    const confirmedName =
      current.kind === "agent_template" || current.kind === "app" ? agentName.value.trim() : null;
    patchTaskRecord(current.taskId, {
      reviewActionRequested: true,
      ...(confirmedName ? { agentName: confirmedName } : {}),
    });
  } catch (error) {
    if (task.value?.taskId === current.taskId) {
      awaitedInstallDraftId.value = null;
      // 发送失败 = 用户那次「确认」没生效，one-shot 代批旗标一并复位：
      // 否则日后构造 Agent 的任何保存/创建审批会被页面在用户没点过确认的情况下静默代批。
      autoApproveTemplateSteps.value = { save: false, instantiate: false };
      actionError.value = error instanceof Error ? error.message : String(error);
    }
  }
}

watch(
  () => hitl.requests.map((request) => request.promiseId).join("\n"),
  () => {
    const current = builder.value;
    const awaitedDraftId = awaitedInstallDraftId.value;
    const templatePending =
      autoApproveTemplateSteps.value.save || autoApproveTemplateSteps.value.instantiate;
    if (!current || (!awaitedDraftId && !templatePending)) return;
    for (const request of hitl.requests) {
      const promiseId = matchedInstallApproval(request, {
        projectId: props.projectId,
        builderAgentId: current.agentId,
        awaitedDraftId,
      });
      if (!promiseId) continue;
      // 一条请求只批一次；先清标记再发，避免 watcher 重入时重复响应。
      awaitedInstallDraftId.value = null;
      observer.sendHitlResponse(promiseId, true).catch((error: unknown) => {
        // 批准没送达：请求仍留在审批条里，由用户亲自处理，这里只说明原因。
        actionError.value = error instanceof Error ? error.message : String(error);
      });
      return;
    }
    // Agent Template 链路：save_template / instantiate_agent 各代批一次（one-shot）。
    if (task.value?.kind === "agent_template" || task.value?.kind === "app") {
      const steps = autoApproveTemplateSteps.value;
      for (const request of hitl.requests) {
        for (const step of ["save", "instantiate"] as const) {
          if (!steps[step]) continue;
          const promiseId = matchedTemplateApproval(request, {
            projectId: props.projectId,
            builderAgentId: current.agentId,
            step,
          });
          if (!promiseId) continue;
          steps[step] = false;
          observer.sendHitlResponse(promiseId, true).catch((error: unknown) => {
            actionError.value = error instanceof Error ? error.message : String(error);
          });
          return;
        }
      }
    }
  },
);

/** 发「确认创建」：停止点协议靠前缀咬合，名字只能后缀拼接；Builder 按它填 instantiate 的 name。 */
async function sendCreateConfirmation() {
  const current = task.value;
  createConfirmationSent.value = true;
  const createdName = agentName.value.trim();
  // 用的是哪个名字就持久化哪个：用户点了「保存并创建」之后又改名的，
  // 刷新后自动补发要用这条真正发出去的名字，不是点按钮那一刻的旧名。
  if (current && createdName && current.agentName !== createdName) {
    patchTaskRecord(current.taskId, { agentName: createdName });
  }
  const confirmMessage = createdName
    ? `\u786e\u8ba4\u521b\u5efa\u3002\u65b0 Agent \u540d\u5b57\u53eb\u300c${createdName}\u300d\u3002`
    : "\u786e\u8ba4\u521b\u5efa";
  await sendWorkshopMessage(confirmMessage, current)
    .then((sent) => {
      if (!sent && task.value?.taskId === current?.taskId) createConfirmationSent.value = false;
    })
    .catch((error: unknown) => {
      if (task.value?.taskId === current?.taskId) {
        createConfirmationSent.value = false;
        actionError.value = error instanceof Error ? error.message : String(error);
      }
    });
}

/** 构造 Agent 当前有没有挂起的保存/创建审批（按能力后缀精确匹配，与 matchedTemplateApproval 同规则）。 */
const templateHitlPending = computed(() => {
  const current = builder.value;
  const empty = { save: false, instantiate: false };
  if (!current) return empty;
  const pending = (suffix: string) =>
    hitl.requests.some(
      (request) =>
        request.projectId === props.projectId &&
        request.agentId === current.agentId &&
        (request.abilityName === suffix || request.abilityName.endsWith(`.${suffix}`)),
    );
  return { save: pending("save_template"), instantiate: pending("instantiate_agent") };
});

/**
 * 审阅停止点状态条的阶段。只陈述可观察事实，不做「卡死自动检测」：
 * 审批超时消失与正在执行在这组输入下不可区分，而构造 Agent 会把失败说在聊天里——
 * 用户要的是「现在到哪一步」的可见性加一个永远可用的重试入口。
 */
const reviewStage = computed(() => {
  const artifacts = derived.value.artifacts;
  if (artifacts.createdAgent) return "done";
  // 用户没点过「保存并创建」时，构造 Agent 就算抢跑触发了审批/保存，页面也不会替他批、
  // 不会自动补发——那些「进行中/会代批」的文案全是谎话，归并回 idle（审批由审批条处理）。
  if (!task.value?.reviewActionRequested) return "idle";
  if (templateHitlPending.value.instantiate) return "createPending";
  if (artifacts.savedTemplate) {
    return createConfirmationSent.value ? "creating" : "awaitCreate";
  }
  if (templateHitlPending.value.save) return "savePending";
  return "saving";
});

/** 重试入口：保存还没成功过时重跑完整确认流（重新武装 one-shot 代批）；
 * 保存已成功过则只重发创建确认，不让构造 Agent 重复保存攒出新修订。 */
async function retryReviewAction() {
  if (!task.value) return;
  if (derived.value.artifacts.savedTemplate) {
    await sendCreateConfirmation();
  } else {
    await confirmReviewAction();
  }
}

watch(
  () => derived.value.artifacts.savedTemplate,
  async (saved) => {
    if (
      saved &&
      (task.value?.kind === "agent_template" || task.value?.kind === "app") &&
      task.value.reviewActionRequested &&
      !derived.value.artifacts.createdAgent &&
      !createConfirmationSent.value
    ) {
      await sendCreateConfirmation();
    }
  },
);

/**
 * 审阅完成（安装成功）后推进到环境测试。
 *
 * 监听源带上当前任务 id 和链节点数：只盯 `reviewComplete` 的值的话，刷新页面后它一开始
 * 就是 true、从不「变化」，用户会停在早就做完的审阅页、再点一次安装。链历史是异步补齐的，
 * 所以要等节点到了再判断，而不是只在挂载时看一眼。
 */
watch(
  () =>
    [
      derived.value.reviewComplete,
      task.value?.taskId ?? null,
      orderedBuilderNodes.value.length,
    ] as const,
  ([complete]) => {
    if (!complete || !task.value || task.value.currentNode !== "review") return;
    const install = derived.value.artifacts.install;
    if (install) {
      // 回执按「包全名 + 版本」去重，刷新页面或链补齐时不会重复追加。
      const snap = taskSnapshots();
      const key = `${String(install.full_name ?? "")}@${String(install.version ?? "")}`;
      const recorded = snap?.installReceipts.some(
        (item) => `${String(item.full_name ?? "")}@${String(item.version ?? "")}` === key,
      );
      if (snap && !recorded) {
        snap.installReceipts.push(install);
        persistSnapshots();
      }
    }
    // 这次安装已经完成，之后构造 Agent 再触发安装审批（例如调优重装）要用户亲自批。
    awaitedInstallDraftId.value = null;
    persistTask(advanceTaskNode(task.value, "testing"));
    navigateToNode("testing");
  },
);

const testTarget = computed<AgentTarget | null>(() => {
  if (task.value?.kind === "agent_template" || task.value?.kind === "app") {
    const id = derived.value.artifacts.createdAgent?.agent_id;
    const name = derived.value.artifacts.createdAgent?.agent_name;
    if (typeof id === "string" && typeof name === "string") {
      return { projectId: props.projectId, agentId: id, agentName: name };
    }
  }
  // 每任务专属测试 Agent 优先（用户 2026-12-11 决定：每任务新建 test-<能力名>，
  // 避免固定 testagent 上多个相似能力互相混淆）；本任务还没创建时回退到固定
  // testagent——那通常是创建流程还没跑完的短暂窗口。
  const perTask = task.value?.testAgent;
  if (perTask?.agentId && perTask?.agentName) {
    return { projectId: props.projectId, agentId: perTask.agentId, agentName: perTask.agentName };
  }
  const target = agents
    .agentsForProject(props.projectId)
    .find((agent) => agent.agentName === "testagent" || agent.agentName === "test-agent");
  return target
    ? { projectId: target.projectId, agentId: target.agentId, agentName: target.agentName }
    : null;
});

// 测试目标换人/消失时，聊天目标不能再停留在旧测试 Agent 上：回构造 Agent。
// @mention 只是单条消息的临时收件人，不会写进 chatTargets，因此不会污染这里。
watch(
  () => testTarget.value?.agentId ?? "",
  (agentId, previousAgentId) => {
    if (agentId === previousAgentId) return;
    const builderId = builder.value?.agentId;
    if (chatTargets.value.some((id) => id !== builderId)) resetChatTargetsToBuilder();
  },
);

watch(
  () => [storeReady.value, task.value?.taskId ?? null, testTarget.value?.agentId ?? null] as const,
  ([ready, taskId, agentId]) => {
    if (!ready || !taskId || !agentId) return;
    void repairMissingCaseTurns();
  },
  { immediate: true },
);

/**
 * 每任务测试 Agent：进入环境测试节点时页面自动创建 `test-<能力名>`。
 * 模板用出厂内置的 `ghrah.ability_tester`（Subject 启动期种入，干净、无预挂成员），
 * 创建后直接 start，随后「准备环境」把本次产物成员挂上去。
 * 创建通道与挂载通道同为页面自己的实体命令通道：点击/进入即授权，无模型参与。
 *
 * 自愈：记录里的测试 Agent 可能已被用户删除或随实例重置消失（stale）。每次
 * 进入先鲜查项目 Agent 列表——确认不在就清掉记录重建；查不到（网络错误等
 * 不确定情况）按仍有效处理，避免抖动网络下重复建 Agent。
 */
const testAgentsCreating = ref<Set<string>>(new Set());
const testAgentCreating = computed(() =>
  task.value ? testAgentsCreating.value.has(task.value.taskId) : false,
);

function markTestAgentCreating(taskId: string, creating: boolean) {
  const next = new Set(testAgentsCreating.value);
  if (creating) next.add(taskId);
  else next.delete(taskId);
  testAgentsCreating.value = next;
}

function testAgentBaseName(record: WorkshopTaskRecord | null = task.value): string {
  const member = artifactMemberRecords()[0]?.member ?? "";
  const key = (member.split(".").pop() ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (key) return `test-${key}`.slice(0, 48);
  return `test-${(record?.taskId ?? "artifact").replace(/[^a-z0-9]/gi, "").slice(0, 8)}`;
}

/** 鲜查项目 Agent 列表确认测试 Agent 是否仍在：true 在 / false 确认不在 / null 查不准。 */
async function testAgentExists(agentId: string): Promise<boolean | null> {
  const list = await listProjectAgents(props.projectId).catch(() => null);
  if (!list) return null;
  return list.agents.some((agent) => agent.specification.agent_id === agentId);
}

async function ensureTestAgent() {
  const record = task.value;
  if (!record || record.kind === "agent_template") return;
  if (testAgentsCreating.value.has(record.taskId)) return;
  const client = observer.client.value;
  if (!client) return;
  const draftIdAtStart = derived.value.artifacts.draftId;
  const base = testAgentBaseName(record);
  const reportError = (message: string) => {
    if (task.value?.taskId === record.taskId) testingError.value = message;
  };
  markTestAgentCreating(record.taskId, true);
  try {
    if (record.testAgent?.agentId) {
      const exists = await testAgentExists(record.testAgent.agentId);
      if (exists !== false) return;
      // 确认已被删除/实例已重置：只清本任务这一个字段，不能用开始时的整份旧记录回写。
      patchTaskRecord(record.taskId, { testAgent: null });
    }
    const list = await agentTemplatesApi().list({ namespace: "ghrah", name: "ability_tester" });
    const tpl = list.templates.find((item) => item.is_latest) ?? list.templates[0];
    if (!tpl) {
      reportError(t("workshop.testing.noTestTemplate"));
      return;
    }
    const existing = new Set(
      agents.agentsForProject(props.projectId).map((agent) => agent.agentName),
    );
    const name = existing.has(base) ? `${base}-${record.taskId.slice(0, 4)}` : base;
    const created = await client.createAgentEntity({
      project_id: props.projectId,
      name,
      start: true,
      template_id: tpl.template_id,
      revision: tpl.revision,
    });
    if (!created?.success) {
      reportError(
        t("workshop.testing.createAgentFailed", {
          detail: created?.error ?? t("workshop.testing.notRun.noReceipt"),
        }),
      );
      return;
    }
    // 创建回执不直接给 agent_id：按名字从项目 agents 里认领（创建后即刻可查）。
    let found: { agentId: string; agentName: string } | null = null;
    for (let attempt = 0; attempt < 10 && !found; attempt += 1) {
      const list = await listProjectAgents(props.projectId).catch(() => null);
      const hit = list?.agents.find((agent) => agent.specification.name === name);
      const id = hit?.specification.agent_id;
      if (typeof id === "string" && id) found = { agentId: id, agentName: name };
      if (!found) await sleep(500);
    }
    if (!found) {
      reportError(
        t("workshop.testing.createAgentFailed", {
          detail: t("workshop.testing.createAgentNotVisible"),
        }),
      );
      return;
    }
    // 登记被测对象到草稿：构造 Agent 的 read_trace 不填 agent_id 时由宿主
    // 代填这里记录的测试 Agent——不依赖浏览器，构造 Agent 不用猜名字。
    const draftId = draftIdAtStart;
    if (draftId) {
      try {
        await registerTestTarget(draftId, {
          testAgentId: found.agentId,
          testAgentName: found.agentName,
          ...(roomId.value ? { roomId: roomId.value } : {}),
        });
      } catch (error) {
        console.warn("workshop: register test target failed", error);
      }
    }
    patchTaskRecord(record.taskId, { testAgent: found });
  } catch (error) {
    reportError(
      t("workshop.testing.createAgentFailed", {
        detail: error instanceof Error ? error.message : String(error),
      }),
    );
  } finally {
    markTestAgentCreating(record.taskId, false);
  }
}

// 任务实际推进到环境测试节点时自动创建本任务的测试 Agent（幂等：已创建直接返回）。
// 这里不看 viewNode：IDE Shell 中用户可以在 testing 阶段临时查看文件/校验对象，底部测试面板仍需可用。
watch(
  () => task.value?.currentNode,
  (node) => {
    if (node === "testing") void ensureTestAgent();
  },
  { immediate: true },
);

/* ───────────────── 测试 Agent 入房（共享 Room 定向聊天的前提） ─────────────────
   右侧要复用同一条 Room 消息流对测试 Agent 定向发话，测试 Agent 必须是 Room 成员。
   后端 room_join 幂等，重复 join 安全；前端用 per-room/per-agent 记录避免每次
   render 重放。失败清掉 key，状态变化后可重试；错误不打断测试主流程。 */
const joinedTestAgents = new Set<string>();

watch(
  () => [roomId.value, testTarget.value?.agentId ?? null] as const,
  ([currentRoomId, agentId]) => {
    if (!currentRoomId || !agentId) return;
    // Agent Template 任务的 createdAgent 就是测试目标，同样入房。
    const key = `${currentRoomId}|${agentId}`;
    if (joinedTestAgents.has(key)) return;
    joinedTestAgents.add(key);
    observer
      .joinRoom(currentRoomId, agentId, "agent", testTarget.value?.agentName ?? "")
      .catch(() => {
        // join 失败：清 key 允许后续重试；目标栏显示不可用即可，不弹全局错误。
        joinedTestAgents.delete(key);
      });
  },
  { immediate: true },
);

/* ───────────────── 底部测试用例面板状态 ───────────────── */

/** 面板收起/展开与高度：组件生命周期内保留（第一版不写 localStorage）。 */
const testPanelCollapsed = ref(true);
const testPanelHeightRem = ref(22);
/** 进入 testing 节点自动展开一次（含刷新后直接落在 testing 的场景）；离开不强制收起。 */
watch(
  () => task.value?.currentNode,
  (node, previous) => {
    if (node === "testing" && previous !== "testing") testPanelCollapsed.value = false;
  },
  { immediate: true },
);

function onSelectTestCase(id: string) {
  selectedCaseId.value = id;
  selectedTurnOverride.value = null;
  // 点击已运行用例同时把中间切到执行轨迹；未运行用例不抢轨迹窗口。
  const item = cases.value.find((entry) => entry.id === id);
  if (item?.turnId) {
    selectedArtifactId.value = "testing:trace";
    artifactUserPicked.value = true;
  }
}

/** 非模板产物（Skill/Operation）测的是"加载了该成员的测试 Agent"，
 * 不是产物本身——进入测试节点必须提示用户先让构造 Agent 准备环境。 */
const showEnvPrepareHint = computed(
  () => task.value !== null && task.value.kind !== "agent_template" && task.value.kind !== "app",
);

/** 本次产物要挂载的成员与版本：安装回执的 member_records 是权威（含版本），
 * 没有回执时按 authoredFiles 的成员名 + 包装版本兜底。 */
function artifactMemberRecords(): Array<{ member: string; version: string }> {
  const install = derived.value.artifacts.install;
  const testVersion = task.value?.selectedTestVersion;
  const selectedVersion = testVersion === install?.version ? undefined : testVersion;
  const records = Array.isArray(install?.member_records) ? install.member_records : [];
  const pairs = records
    .map((record) => {
      const row = record as { member?: unknown; version?: unknown };
      return typeof row.member === "string" && typeof row.version === "string"
        ? { member: row.member, version: row.version }
        : null;
    })
    .filter((pair): pair is { member: string; version: string } => pair !== null);
  if (pairs.length > 0) {
    const seen = new Map<string, { member: string; version: string }>();
    for (const pair of pairs) {
      seen.set(pair.member, {
        member: pair.member,
        version: selectedVersion || pair.version,
      });
    }
    return [...seen.values()];
  }
  const fallbackVersion =
    typeof install?.version === "string" ? install.version : (packageInfo.value?.version ?? "");
  return [
    ...new Set(derived.value.artifacts.authoredFiles.map((item) => item.member).filter(Boolean)),
  ].map((member) => ({ member, version: selectedVersion || fallbackVersion }));
}

const prepareEnvBusy = ref(false);

/** 成员全名的包段：ns.pkg.key → ns.pkg。别名冲突是按包发生的，不按成员。 */
function packageOfMember(member: string): string {
  const parts = member.split(".");
  return parts.length >= 3 ? parts.slice(0, 2).join(".") : member;
}

/**
 * 准备测试环境：页面作为中控直接把本次产物的成员挂载到测试 Agent 上。
 * 不经构造 Agent 代挂——实体操作是用户自己的命令通道，点击按钮即授权，
 * 没有模型参与也就没有「它到底挂没挂」的确认问题。挂载是幂等的
 * （已挂过回 already_mounted），重复点击安全；agent_busy 时提示用户稍后再点。
 *
 * 产物升版迭代时先卸后挂：同一包别名在同一时刻只能被一个版本占用，
 * 挂着 0.1.0 直接挂 0.2.0 会被宿主以 alias_conflict 拒绝。卸载对象的版本号
 * 取自本页面自己的挂载回执快照——同一测试 Agent 的挂载本来就由这里发起，
 * 它是唯一覆盖主路径的数据源（实体快照不暴露成员版本）。
 */
async function prepareTestEnv(): Promise<AgentTarget | null> {
  if (prepareEnvBusy.value) return null;
  const current = task.value;
  if (!current) return null;
  const members = artifactMemberRecords();
  const initialTarget = testTarget.value;
  const envMountsAtStart = [...envMounts.value];
  const eventsAtStart = [...derived.value.events];
  if (members.length === 0) {
    actionError.value = t("workshop.testing.envNoMembers");
    return null;
  }
  // 自愈（用户 2026-12-17 决定）：没有测试 Agent、或记录里的已被删除时，
  // 先补建再挂载——不再出现「点了没反应」。ensureTestAgent 幂等且含 stale
  // 校验；创建失败时具体原因已写进 testingError，这里只兜底一句。
  await ensureTestAgent();
  // 挂载可能跨越用户切任务：目标必须仍属于发起任务。优先读发起任务记录里
  // ensure 刚补建好的 per-task Agent；模板链路或补建失败才退回开始时的目标。
  const latestRecord = taskIndex.value.tasks[current.taskId] ?? current;
  const perTask = latestRecord.testAgent;
  const target = perTask?.agentId
    ? { projectId: props.projectId, agentId: perTask.agentId, agentName: perTask.agentName }
    : initialTarget;
  if (!target) {
    if (!testingError.value && task.value?.taskId === current.taskId) {
      actionError.value = t("workshop.testing.envNoTestAgent");
    }
    return null;
  }
  const client = observer.client.value;
  if (!client) {
    if (task.value?.taskId === current.taskId) actionError.value = t("workshop.errors.noRoom");
    return null;
  }
  prepareEnvBusy.value = true;
  actionError.value = "";
  const results: WorkshopEnvMount[] = [];
  const failures: string[] = [];
  const unmountedKeys = new Set<string>();
  try {
    // 0. 升版迭代先卸后挂：同一包别名同一时刻只能被一个版本占用，挂着 0.1.0 直接挂
    //    0.2.0 会被宿主以 alias_conflict 拒绝。卸载候选的版本号来自两个互不依赖的
    //    数据源，取并集：
    //    a) 本页面的挂载回执快照——覆盖「挂过但链上安装回执已被裁剪/失效」；
    //    b) 构造链上全部历史 install_package 回执的 member_records——服务端数据，
    //       覆盖快照丢失/换浏览器后旧版本仍占别名（实测复现过这个盲区）。
    //    后端对错版本卸载是幂等 no-op（changed:false，已对运行实例实测），所以
    //    候选宁宽勿漏：多卸一个没挂过的版本没有任何副作用。失败不中止——后续挂载
    //    若因此撞上 alias_conflict，错误照样展示给用户，语义不变。
    const incomingVersionByPackage = new Map<string, string>();
    for (const item of members) {
      incomingVersionByPackage.set(packageOfMember(item.member), item.version);
    }
    const candidateVersions = new Map<string, Set<string>>(); // member -> versions
    const noteVersion = (member: string, version: string) => {
      if (!incomingVersionByPackage.has(packageOfMember(member))) return;
      const set = candidateVersions.get(member) ?? new Set<string>();
      set.add(version);
      candidateVersions.set(member, set);
    };
    for (const mount of envMountsAtStart) {
      if (mount.agentId === target.agentId) noteVersion(mount.member, mount.version);
    }
    for (const event of eventsAtStart) {
      const records = (event.data as { member_records?: unknown }).member_records;
      if (!Array.isArray(records)) continue;
      for (const record of records) {
        const row = record as { member?: unknown; version?: unknown };
        if (typeof row.member === "string" && typeof row.version === "string") {
          noteVersion(row.member, row.version);
        }
      }
    }
    const unmountPlan: Array<{ member: string; version: string }> = [];
    for (const [member, versions] of candidateVersions) {
      const incoming = incomingVersionByPackage.get(packageOfMember(member));
      for (const version of versions) {
        if (version !== incoming) unmountPlan.push({ member, version });
      }
    }
    for (const old of unmountPlan) {
      const key = `${old.member}@${old.version}`;
      try {
        await client
          .agent(target.projectId, target.agentId)
          .members.unmount(old.member, old.version);
        unmountedKeys.add(key);
      } catch {
        // 卸载失败时挂载结果会如实反映（多半仍挂着旧版而冲突），不在这里放大错误面。
      }
    }
    for (const item of members) {
      try {
        const receipt = await client
          .agent(target.projectId, target.agentId)
          .members.mount(item.member, item.version);
        results.push({
          member: item.member,
          version: item.version,
          status: typeof receipt.status === "string" ? receipt.status : "unknown",
          error: "",
          at: new Date().toISOString(),
          agentId: target.agentId,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({
          member: item.member,
          version: item.version,
          status: "error",
          error: message,
          at: new Date().toISOString(),
          agentId: target.agentId,
        });
        failures.push(`${item.member}: ${message}`);
      }
    }
    // 按 member 去重写入快照：同成员的旧记录被本次覆盖，刷新页面后状态还在。
    // 被卸载的旧版本记录一并清除，否则刷新后快照还声称旧版本挂着。
    const snap = snapshotsForTask(current.taskId);
    const rest = snap.envMounts.filter(
      (old) =>
        !results.some((item) => item.member === old.member) &&
        !unmountedKeys.has(`${old.member}@${old.version}`),
    );
    snap.envMounts = [...rest, ...results];
    persistSnapshots();
    if (failures.length > 0 && task.value?.taskId === current.taskId) {
      actionError.value = t("workshop.testing.envMountFailed", {
        detail: failures.join("; "),
      });
    }
    const ok = new Set(["mounted", "already_mounted", "mounted_unbound"]);
    const ready = members.every((item) =>
      results.some(
        (receipt) =>
          receipt.member === item.member &&
          receipt.version === item.version &&
          receipt.error === "" &&
          ok.has(receipt.status),
      ),
    );
    return ready ? target : null;
  } finally {
    prepareEnvBusy.value = false;
  }
}

/** 本次产物成员在测试 Agent 上的挂载状态（取自快照回执）。 */
const envMounts = computed(() => {
  const id = task.value?.taskId;
  return id ? (snapshots.value[id]?.envMounts ?? []) : [];
});

/** 环境是否就绪：每个待挂成员都有成功回执（mounted/already_mounted/mounted_unbound）。 */
const envReady = computed(() => {
  const members = artifactMemberRecords();
  if (members.length === 0) return false;
  const ok = new Set(["mounted", "already_mounted", "mounted_unbound"]);
  const targetAgentId = testTarget.value?.agentId;
  return members.every((item) => {
    const receipt = envMounts.value.find(
      (mount) =>
        mount.member === item.member &&
        mount.version === item.version &&
        // 回执只对挂载时那个 Agent 有效：换目标后旧回执不算数（无 agentId 的
        // 旧快照一律视为过期，宁可让用户重挂也不虚报就绪）。
        targetAgentId !== undefined &&
        mount.agentId === targetAgentId,
    );
    return receipt !== undefined && receipt.error === "" && ok.has(receipt.status);
  });
});

function addCase() {
  const added: WorkshopTestCase = {
    id: globalThis.crypto?.randomUUID?.() ?? `case-${Date.now()}`,
    content: "",
    origin: "manual",
  };
  cases.value.push(added);
  selectedCaseId.value = added.id;
  selectedTurnOverride.value = null;
}

function removeCase(id: string) {
  const removed = cases.value.find((item) => item.id === id);
  const key = removed ? testCaseContentKey(removed.sourceContent ?? removed.content) : "";
  if (key) suppressedCaseContents.value = new Set([...suppressedCaseContents.value, key]);
  cases.value = cases.value.filter((item) => item.id !== id);
  if (selectedCaseId.value === id) {
    selectedCaseId.value = "";
    selectedTurnOverride.value = null;
  }
}

async function uploadCases(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  const current = task.value;
  if (!file || !current) return;
  const text = await file.text();
  const parsed = parseTestCasesFile(text);
  const imported: WorkshopTestCase[] = parsed.cases.map((item) => ({
    ...item,
    id: globalThis.crypto?.randomUUID?.() ?? `case-${Date.now()}-${item.id}`,
    origin: "upload",
  }));
  if (task.value?.taskId === current.taskId) {
    cases.value = [...cases.value, ...imported];
  } else if (imported.length > 0) {
    // 文件读取可能跨越切任务：上传动作属于发起任务，不能把用例倒进新任务。
    const snap = snapshotsForTask(current.taskId);
    const book = snap.caseBook;
    snap.caseBook = {
      cases: [...(book?.cases ?? []), ...imported],
      suppressedContents: book?.suppressedContents ?? [],
      updatedAt: new Date().toISOString(),
    };
    persistSnapshots();
  }
  const reasons = parsed.errors.map((error) => {
    switch (error.code) {
      case "row-empty":
        return t("workshop.testing.fileErrors.rowEmpty", { n: error.index });
      case "json-invalid":
        return t("workshop.testing.fileErrors.jsonInvalid", { detail: error.detail });
      default:
        return t(`workshop.testing.fileErrors.${error.code}`);
    }
  });
  // 读出了用例就只报具体哪几条有问题；一条都没读出来才说文件读不懂。
  if (task.value?.taskId === current.taskId) {
    testingError.value = imported.length ? reasons.join("; ") : (reasons[0] ?? "");
  }
  input.value = "";
}

/** 构造 Agent 用例同步轮询间隔。链节点才是用例事实源，Room 聊天只是展示投影。 */
const CASE_SYNC_INTERVAL_MS = 3000;
let caseSyncTimer: ReturnType<typeof globalThis.setInterval> | null = null;
let caseSyncInFlight = false;
let caseSyncQueued = false;
let caseSyncGeneration = 0;
/** 终态 turn 的用例内容不可再变，缓存起来避免每次轮询都重读 detail。 */
const caseTurnCache = new Map<string, WorkshopTestCase[]>();
let caseSyncTargetKey = "";

function stopCaseSync() {
  if (caseSyncTimer) globalThis.clearInterval(caseSyncTimer);
  caseSyncTimer = null;
  caseSyncQueued = false;
  caseSyncGeneration += 1;
}

async function syncCasesFromBuilderTurnsOnce() {
  if (!workshopActive.value || task.value?.currentNode !== "testing") {
    return;
  }
  const target = builder.value;
  const taskId = task.value?.taskId ?? null;
  if (!target || !taskId) return;
  // 新任务 session 还没就位时不能按全量构造链扫：那会把上一任务的用例抢进当前任务。
  if (taskSessionPending(task.value)) return;
  const generation = caseSyncGeneration;
  try {
    const sessionId = task.value?.sessionId ?? null;
    const list = sessionId
      ? await listAgentTurns(props.projectId, target.agentId, 50, sessionId)
      : await listAgentTurns(props.projectId, target.agentId, 50);
    const turns = [...(list?.items ?? [])].sort(
      (a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at),
    );
    const turnIdsInWindow = new Set(turns.map((turn) => turn.turn_id));
    for (const turnId of caseTurnCache.keys()) {
      if (!turnIdsInWindow.has(turnId)) caseTurnCache.delete(turnId);
    }
    const texts: string[] = [];
    for (const turn of turns) {
      if (generation !== caseSyncGeneration || !workshopActive.value) return;
      let casesForTurn = caseTurnCache.get(turn.turn_id);
      if (!casesForTurn) {
        const detail = await readAgentTurnDetail(props.projectId, target.agentId, turn.turn_id);
        casesForTurn = parseTestCaseTexts(aiTextsFromActionNodes(detail.nodes));
        if (isTerminalTurnStatus(detail.turn.status)) caseTurnCache.set(turn.turn_id, casesForTurn);
      }
      texts.push(...casesForTurn.map((item) => item.content));
    }
    // 写入前重新确认任务/对象没有切换；异步返回晚到时绝不能串任务。
    if (
      generation !== caseSyncGeneration ||
      !workshopActive.value ||
      task.value?.taskId !== taskId ||
      builder.value?.agentId !== target.agentId
    ) {
      return;
    }
    const merged = mergeSyncedTestCases({
      current: cases.value,
      synced: texts.map((content) => ({ id: "", content })),
      suppressedContents: [...suppressedCaseContents.value],
    });
    if (merged.added.length > 0) cases.value = merged.cases;
  } catch {
    // 自动同步失败不打断环境测试页；下一轮轮询会重试。
  }
}

/** 用例同步串行化；运行期间到来的 tick/恢复合并成一次尾随补读。 */
async function syncCasesFromBuilderTurns() {
  if (!workshopActive.value || task.value?.currentNode !== "testing") return;
  if (caseSyncInFlight) {
    caseSyncQueued = true;
    return;
  }
  caseSyncInFlight = true;
  try {
    do {
      caseSyncQueued = false;
      await syncCasesFromBuilderTurnsOnce();
    } while (caseSyncQueued && workshopActive.value);
  } finally {
    caseSyncInFlight = false;
  }
}

watch(
  [
    workshopActive,
    () => task.value?.currentNode ?? "",
    () => builder.value?.agentId ?? "",
    () => task.value?.taskId ?? "",
    () => task.value?.sessionId ?? "",
  ] as const,
  ([active, node, agentId, taskId, sessionId]) => {
    const key = `${taskId}:${agentId}:${sessionId}`;
    if (key !== caseSyncTargetKey) {
      caseSyncTargetKey = key;
      caseTurnCache.clear();
    }
    stopCaseSync();
    if (!active || node !== "testing" || !agentId || !taskId) return;
    void syncCasesFromBuilderTurns();
    caseSyncTimer = globalThis.setInterval(
      () => void syncCasesFromBuilderTurns(),
      CASE_SYNC_INTERVAL_MS,
    );
  },
  { immediate: true },
);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });
}

/** 单条用例的轮询预算：每 2 秒查一次轮次列表，最长 120 秒。 */
const CASE_POLL_INTERVAL_MS = 2000;
const CASE_POLL_BUDGET_MS = 120_000;

/**
 * 一条用例这次没跑成的原因。页面不判通过或失败（那是用户的结论），这里只记
 * 「页面自己没把这条跑起来」的客观情况：发送失败、找不到对应的执行过程、超时。
 */
function noteCaseNotRun(item: WorkshopTestCase, reason: string, ownerTaskId: string) {
  if (task.value?.taskId === ownerTaskId) {
    testingError.value = `${item.id}：${reason}`;
  }
}

/** 每跑完一轮就把当轮的用例和各自对应的轮次追加进 testRounds 快照，刷新页面不丢。 */
function appendTestRoundSnapshot(taskId: string, roundCases: readonly WorkshopTestCase[]) {
  const ran = roundCases.some((item) => item.turnId);
  if (!ran) return;
  const serialized = JSON.parse(JSON.stringify(roundCases)) as WorkshopTestCase[];
  const snap = snapshotsForTask(taskId);
  const last = snap.testRounds.at(-1);
  if (last && JSON.stringify(last.cases) === JSON.stringify(serialized)) return;
  const round = {
    id: globalThis.crypto?.randomUUID?.() ?? `round-${Date.now()}`,
    createdAt: new Date().toISOString(),
    cases: serialized,
  };
  snap.testRounds.push(round);
  persistSnapshots();
  return round;
}

/**
 * 把一条用例发到工坊房间并 @ 被测 Agent，等它跑完，记下对应的轮次。
 *
 * 走房间不走直发私聊：测试 Agent 本来就坐在工坊房间里，测试问答留在房间
 * transcript 里，用户和构造 Agent 都看得见——「跟房间里成员的对话不在房间里」
 * 是反直觉的（用户 2026-12-15 决定）。归属核验不受通道影响：房间触发的轮次
 * 开场用户消息同样逐字保存原文（实测 metadata 带 room_ids，正文无 mention 污染）。
 *
 * 页面替用户发用例、替用户找回它对应的执行过程，但不替用户下「通过 / 失败」的结论：
 * 用户自己看右栏的执行过程判断（用户 2026-12-10 决定）。
 */
async function runOneCase(
  target: AgentTarget,
  item: WorkshopTestCase,
  consumedTurnIds: Set<string>,
  ownerTaskId: string,
) {
  // 1. 发送前记录最新轮次作 baseline：之后的「新轮次」才可能是本用例的。
  let baselineTurnId: string | null;
  try {
    const before = await listAgentTurns(target.projectId, target.agentId, 1);
    baselineTurnId = before.items[0]?.turn_id ?? null;
  } catch (error) {
    noteCaseNotRun(
      item,
      t("workshop.testing.notRun.baseline", {
        detail: error instanceof Error ? error.message : String(error),
      }),
      ownerTaskId,
    );
    return;
  }
  // 2. 发送回执分两种失败：服务端明确拒绝（success:false）就是没发出去；
  //    客户端层超时/异常（ws 60s 硬上限早于 Core 通讯超时）不代表发送失败——
  //    轮次可能已在服务端正常执行，继续走归属核验，核验不上再报。
  let sendInconclusive = false;
  if (!roomId.value) {
    noteCaseNotRun(item, t("workshop.errors.noRoom"), ownerTaskId);
    return;
  }
  try {
    // 与构造对话同一条发送路径（observer.roomSend 封装）：回执一致、transcript 失效刷新，
    // 测试问答实时出现在右栏房间视图里。clientSeq 没有对应的 pending 气泡——
    // 测试用例不是用户手敲的消息，不进气泡队列，Date.now() 只是占位关联 id。
    const sent = await observer.roomSend(
      { projectId: target.projectId, roomId: roomId.value },
      Date.now(),
      item.content,
      [target.agentId],
    );
    if (!sent?.success) {
      noteCaseNotRun(
        item,
        t("workshop.testing.notRun.sendFailed", {
          detail: sent?.error ?? t("workshop.testing.notRun.noReceipt"),
        }),
        ownerTaskId,
      );
      return;
    }
  } catch {
    sendInconclusive = true;
  }
  // 3. 归属核验：直发回执不带轮次身份，位置（baseline 后的新轮次）只够当候选；
  //    必须读候选轮次的开头用户消息、与本用例正文逐字命中才认。核验不上宁可报没跑成，
  //    绝不把并发轮次（用户手动聊的）的执行过程错当成这条用例的。
  const deadline = Date.now() + CASE_POLL_BUDGET_MS;
  let detail: Awaited<ReturnType<typeof readAgentTurnDetail>> | null = null;
  let attributedTurnId: string | null = null;
  while (Date.now() < deadline && !attributedTurnId) {
    await sleep(CASE_POLL_INTERVAL_MS);
    try {
      const page = await listAgentTurns(target.projectId, target.agentId, 20);
      const candidates = candidateCaseTurnIds(
        page.items.map((turn) => ({ turnId: turn.turn_id, status: turn.status })),
        baselineTurnId,
        consumedTurnIds,
      );
      for (const candidateId of candidates) {
        const candidateDetail = await readAgentTurnDetail(
          target.projectId,
          target.agentId,
          candidateId,
        );
        if (turnNodesOpenWithInput(candidateDetail.nodes, item.content)) {
          attributedTurnId = candidateId;
          detail = candidateDetail;
          consumedTurnIds.add(candidateId);
          break;
        }
      }
    } catch {
      // 单次轮询失败不消耗结论，预算耗尽自然超时。
    }
  }
  if (!attributedTurnId || !detail) {
    noteCaseNotRun(
      item,
      sendInconclusive
        ? t("workshop.testing.notRun.notFoundInconclusive")
        : t("workshop.testing.notRun.notFound"),
      ownerTaskId,
    );
    return;
  }
  // 4. 等归属轮次到终态（房间发送回执只证明入库、不等回复，终态靠这段轮询等到）。
  while (!isTerminalTurnStatus(detail.turn.status) && Date.now() < deadline) {
    await sleep(CASE_POLL_INTERVAL_MS);
    try {
      detail = await readAgentTurnDetail(target.projectId, target.agentId, attributedTurnId);
    } catch {
      // 单次轮询失败不消耗结论。
    }
  }
  item.turnId = attributedTurnId;
  try {
    if (task.value?.taskId === ownerTaskId) {
      cacheTurnDetail(target, attributedTurnId, detail);
      selectedCaseId.value = item.id;
      selectedTurnOverride.value = null;
      // 归属成功后把中间切到执行轨迹：用户跑完测试不该还停在其它对象上看不到结果。
      selectedArtifactId.value = "testing:trace";
      artifactUserPicked.value = true;
    }
  } catch {
    // 轮次已记下，右栏读不到详情时仍可重试。
  }
  return isTerminalTurnStatus(detail.turn.status);
}

/** 「挂载并重跑用例」全程锁：与通用测试互斥，飞行中不允许改选中版本。 */
const evolutionRerunBusy = ref(false);

/**
 * 按当前测试栏顺序逐条跑用例的共享执行体：通用「开始测试」与
 * 「挂载并重跑用例」共用。右栏视角切到被测 Agent（测试问答以它为收件人）。
 */
async function runCasesInOrder(
  target: AgentTarget,
  roundCases: WorkshopTestCase[],
  ownerTaskId: string,
) {
  testingBusy.value = true;
  caseTurnRepairSignature = `${ownerTaskId}:running`;
  for (const item of roundCases) item.turnId = undefined;
  // 用户点了「运行」就是要看测试过程；用户想跟构造说话可随时切回。
  if (task.value?.taskId === ownerTaskId) chatTargets.value = [target.agentId];
  // 本轮内已被归属的轮次：后续用例核验候选时排除，防止相同输入的用例重复认领同一轮。
  const consumedTurnIds = new Set<string>();
  const runnableCases = roundCases.filter((item) => item.content.trim());
  let completedCases = 0;
  try {
    for (const item of runnableCases) {
      try {
        if (await runOneCase(target, item, consumedTurnIds, ownerTaskId)) completedCases += 1;
      } catch (error) {
        noteCaseNotRun(item, error instanceof Error ? error.message : String(error), ownerTaskId);
      }
    }
  } finally {
    testingBusy.value = false;
  }
  const round = appendTestRoundSnapshot(ownerTaskId, roundCases);
  return completedCases > 0 && completedCases === runnableCases.length ? round?.id : undefined;
}

async function runTests() {
  const current = task.value;
  if (!current || testingBusy.value || evolutionRerunBusy.value) return;
  const roundCases = cases.value;
  const evolutionVersion = selectedEvolutionVersion.value;
  const evolutionTaskId =
    evolutionVersions.value.find((item) => item.version === evolutionVersion)?.evolutionTaskId ??
    "";
  const membersAtStart = artifactMemberRecords();
  testingError.value = "";
  // 被测 Agent 必须先挂着本次产物，否则测的是旧产物。准备是否成功用本次调用的
  // 返回值判断：用户中途切走时，不能拿新任务的 envReady 误杀/误放行旧任务这一轮。
  const target = envReady.value ? testTarget.value : await prepareTestEnv();
  if (!target) {
    if (task.value?.taskId === current.taskId) {
      testingError.value = t("workshop.testing.envBlockedRun");
    }
    return;
  }
  const roundId = await runCasesInOrder(target, roundCases, current.taskId);
  // 通用入口的复测归属只看跑后权威核验：目标版本仍独占挂载才记，核验不上不记。
  // 通用运行行为本身不受核验影响（保留既有入口语义）。
  void maybeRecordEvolutionRetest(
    current.taskId,
    target,
    evolutionVersion,
    evolutionTaskId,
    membersAtStart,
    roundId,
  );
}

/**
 * 仅登记当次执行产生的复测轮次，并确认目标版本仍独占挂载。
 */
async function maybeRecordEvolutionRetest(
  ownerTaskId: string,
  target: AgentTarget,
  version: string,
  evolutionTaskId: string,
  members: Array<{ member: string; version: string }>,
  roundId: string | undefined,
) {
  if (!evolutionTaskId || !version || members.length === 0 || !roundId) return;
  const snap = snapshotsForTask(ownerTaskId);
  if (snap.evolutionTestRuns.some((run) => run.testRoundId === roundId)) return;
  const verified = await verifyMountedVersionAuthority(target, version, members)
    .then((result) => result.ok)
    .catch(() => false);
  if (!verified) {
    if (task.value?.taskId === ownerTaskId) {
      testingError.value = t("workshop.testing.evolution.retestUnverified");
    }
    return;
  }
  snap.evolutionTestRuns.push({
    evolutionTaskId,
    version,
    testRoundId: roundId,
    at: new Date().toISOString(),
  });
  persistSnapshots();
  // 任务级复测轮次索引（用户确认的存储契约字段）；版本/任务 → 轮次映射本体在快照。
  const record = taskIndex.value.tasks[ownerTaskId];
  if (record) {
    const ids = new Set(record.postEvolutionTestRunIds ?? []);
    if (!ids.has(roundId)) {
      ids.add(roundId);
      patchTaskRecord(ownerTaskId, { postEvolutionTestRunIds: [...ids] });
    }
  }
}

/**
 * 显式「挂载并重跑用例」：权威核验驱动的闭环——
 * 1. 先读权威挂载视图（能力树）与包目录 digest，确定谁占着这个包的别名；
 * 2. 卸载同包旧版本在权威视图里的全部获授成员，再挂载所选版本的产物成员；
 * 3. 重新读权威状态确认只剩所选版本，核验不过绝不开跑；
 * 4. 按当前测试栏顺序重跑；跑后再次核验通过才登记复测。
 * 失败/超时/并发切换都如实报错且不误标；选择版本本身绝不触发换挂。
 */
async function mountSelectedVersionAndRerun(versionOverride?: string) {
  const current = task.value;
  if (!current || evolutionRerunBusy.value || testingBusy.value || prepareEnvBusy.value) return;
  if (current.currentNode !== "testing") return;
  const version = versionOverride ?? selectedEvolutionVersion.value;
  if (!version) return;
  const row = evolutionVersions.value.find((item) => item.version === version);
  if (!row || !row.selectable) return;
  const roundCases = cases.value;
  if (!roundCases.some((item) => item.content.trim())) {
    // 空用例保持未验证：提示补充用例，不挂不跑。
    testingError.value = t("workshop.testing.evolution.emptyCases");
    return;
  }
  testingError.value = "";
  const ownerTaskId = current.taskId;
  evolutionRerunBusy.value = true;
  try {
    await ensureTestAgent();
    const latestRecord = taskIndex.value.tasks[ownerTaskId] ?? current;
    const perTask = latestRecord.testAgent;
    const target = perTask?.agentId
      ? { projectId: props.projectId, agentId: perTask.agentId, agentName: perTask.agentName }
      : testTarget.value;
    const client = observer.client.value;
    if (!target || !client) {
      if (task.value?.taskId === ownerTaskId) {
        testingError.value = t("workshop.testing.envNoTestAgent");
      }
      return;
    }
    // 终态提醒等入口带显式版本：先把选择落盘，保持「挂载的就是选中的」这一心智。
    if (version !== selectedEvolutionVersion.value && task.value?.taskId === ownerTaskId) {
      patchTaskRecord(ownerTaskId, { selectedTestVersion: version });
    }
    const members = artifactMemberRecords().map((item) => ({ ...item, version }));
    if (members.length === 0) {
      if (task.value?.taskId === ownerTaskId) {
        testingError.value = t("workshop.testing.envNoMembers");
      }
      return;
    }
    const reportError = (message: string) => {
      if (task.value?.taskId === ownerTaskId) testingError.value = message;
    };
    // 1. 权威预读：确认当前谁占着别名。读不到权威状态时不卸、不挂、不跑。
    let preState: Awaited<ReturnType<typeof readAuthorityState>>;
    try {
      preState = await readAuthorityState(target, members);
    } catch (error) {
      reportError(
        t("workshop.testing.evolution.authorityReadFailed", {
          detail: error instanceof Error ? error.message : String(error),
        }),
      );
      return;
    }
    const preCheck = preState.verify(version);
    if (preCheck.unknownOccupier) {
      reportError(t("workshop.testing.evolution.unknownOccupier"));
      return;
    }
    // 2. 卸载同包旧版本的全部获授成员（键取自权威树，覆盖多成员/残留授权）。
    //    单个卸载失败不中止——后置核验会把残留如实挡下。
    const packageFullName = packageFullNameOfMember(members[0]?.member ?? "");
    const unmountFailures: string[] = [];
    for (const entry of preState.entries) {
      const digest = typeof entry.version_digest === "string" ? entry.version_digest : "";
      const entryVersion = digest ? preState.digestToVersion.get(digest) : undefined;
      if (!entryVersion || entryVersion === version) continue;
      const keys = new Set<string>();
      for (const item of entry.skills ?? []) {
        if (typeof item?.key === "string" && item.key) keys.add(item.key);
      }
      for (const item of entry.operations ?? []) {
        if (typeof item?.key === "string" && item.key) keys.add(item.key);
      }
      for (const key of keys) {
        try {
          await client
            .agent(target.projectId, target.agentId)
            .members.unmount(`${packageFullName}.${key}`, entryVersion);
        } catch (error) {
          unmountFailures.push(
            `${key}@${entryVersion}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    // 3. 挂载所选版本的全部产物成员；任何一个失败都中止——绝不在残缺环境上开跑。
    const results: WorkshopEnvMount[] = [];
    const failures: string[] = [];
    for (const item of members) {
      try {
        const receipt = await client
          .agent(target.projectId, target.agentId)
          .members.mount(item.member, item.version);
        results.push({
          member: item.member,
          version: item.version,
          status: typeof receipt.status === "string" ? receipt.status : "unknown",
          error: "",
          at: new Date().toISOString(),
          agentId: target.agentId,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({
          member: item.member,
          version: item.version,
          status: "error",
          error: message,
          at: new Date().toISOString(),
          agentId: target.agentId,
        });
        failures.push(`${item.member}: ${message}`);
      }
    }
    // 挂载回执落快照：与通用入口共用同一份环境事实。本次按成员覆盖；
    // 同包非目标版本的旧回执全部作废——权威卸载已执行，留着会虚报就绪。
    const snap = snapshotsForTask(ownerTaskId);
    const rest = snap.envMounts.filter(
      (old) =>
        !results.some((item) => item.member === old.member) &&
        !(packageFullNameOfMember(old.member) === packageFullName && old.version !== version),
    );
    snap.envMounts = [...rest, ...results];
    persistSnapshots();
    if (failures.length > 0) {
      reportError(t("workshop.testing.envMountFailed", { detail: failures.join("; ") }));
      return;
    }
    if (unmountFailures.length > 0) {
      // 卸载失败不直接致命（后置核验裁决），但要能让用户看见。
      reportError(
        t("workshop.testing.evolution.unmountFailed", { detail: unmountFailures.join("; ") }),
      );
    }
    // 4. 重新读权威状态：只剩所选版本且成员齐全才开跑。
    let postCheck: ReturnType<typeof verifyMountedMembers>;
    try {
      postCheck = (await readAuthorityState(target, members)).verify(version);
    } catch (error) {
      reportError(
        t("workshop.testing.evolution.authorityReadFailed", {
          detail: error instanceof Error ? error.message : String(error),
        }),
      );
      return;
    }
    if (!postCheck.ok) {
      reportError(
        t("workshop.testing.evolution.verifyFailed", {
          detail: verifyFailureDetail(postCheck),
        }),
      );
      return;
    }
    // 5. 核验通过，按当前测试栏顺序重跑；跑后由 maybeRecordEvolutionRetest
    //    再核验一次才登记复测（防运行途中被换挂误标）。
    const roundId = await runCasesInOrder(target, roundCases, ownerTaskId);
    await maybeRecordEvolutionRetest(
      ownerTaskId,
      target,
      version,
      row.evolutionTaskId,
      members,
      roundId,
    );
  } finally {
    evolutionRerunBusy.value = false;
    void refreshMountedVersion();
  }
}

/** 核验失败细节的一句话摘要（冲突版本/缺失成员/未知占用）。 */
function verifyFailureDetail(check: ReturnType<typeof verifyMountedMembers>): string {
  const parts: string[] = [];
  if (check.conflictingVersions.length > 0) {
    parts.push(
      t("workshop.testing.evolution.verifyConflicts", {
        versions: check.conflictingVersions.join(", "),
      }),
    );
  }
  if (check.unknownOccupier) parts.push(t("workshop.testing.evolution.unknownOccupierShort"));
  if (check.missingKeys.length > 0) {
    parts.push(
      t("workshop.testing.evolution.verifyMissing", { keys: check.missingKeys.join(", ") }),
    );
  }
  if (parts.length === 0 && !check.mountedVersion) {
    parts.push(t("workshop.testing.evolution.verifyAbsent"));
  }
  return parts.join("; ");
}

/** 权威状态读面：能力树条目 + 包目录 digest 反查表 + 针对指定成员的核验函数。 */
async function readAuthorityState(
  target: AgentTarget,
  members: Array<{ member: string; version: string }>,
) {
  const firstMember = members[0]?.member ?? "";
  const packageFullName = packageFullNameOfMember(firstMember);
  const [tree, digestRows] = await Promise.all([
    readAgentAbilityTree(target.projectId, target.agentId),
    readAbilityPackageDigests(packageFullName),
  ]);
  const versionDigests: Record<string, string[]> = {};
  const digestToVersion = new Map<string, string>();
  for (const row of digestRows) {
    versionDigests[row.version] = [...row.digests];
    for (const digest of row.digests) {
      if (digest && !digestToVersion.has(digest)) digestToVersion.set(digest, row.version);
    }
  }
  const packageAlias = packageAliasOfMember(firstMember);
  const entries = ((tree.abilities ?? []) as AbilityTreeEntryLike[]).filter(
    (entry) => entry?.alias === packageAlias,
  );
  const memberKeys = members.map((item) => memberKeyOf(item.member));
  return {
    entries,
    digestToVersion,
    verify: (targetVersion: string) =>
      verifyMountedMembers({
        treeAbilities: (tree.abilities ?? []) as AbilityTreeEntryLike[],
        versionDigests,
        packageAlias,
        memberKeys,
        targetVersion,
      }),
  };
}

const selectedCase = computed(() =>
  selectedCaseId.value
    ? (cases.value.find((item) => item.id === selectedCaseId.value) ?? null)
    : null,
);

/** 已按权威轮次恢复过一次的任务签名，避免每次轮询重复读全部 turn 详情。 */
let caseTurnRepairSignature = "";

/**
 * 页面在逐条测试中刷新/重载时，后几个轮次可能已经完成但用例簿还没写入。
 * 用被测 Agent 最近轮次的 opener 逐字匹配来补登记；不发送、不判通过、不覆盖编辑。
 */
async function repairMissingCaseTurns() {
  const ownerTaskId = task.value?.taskId ?? null;
  const target = testTarget.value;
  if (!ownerTaskId || task.value?.currentNode !== "testing" || !target) return;
  const pending = cases.value.filter((item) => !item.turnId && item.content.trim());
  if (testingBusy.value || evolutionRerunBusy.value) return;
  const signature = `${ownerTaskId}:${target.agentId}:${pending.map((item) => item.id).join(",")}`;
  if (pending.length === 0 || caseTurnRepairSignature === signature) return;
  // 已有测试记录时先走本地快照修复；只有快照修复不了才扫权威轮次，
  // 避免没有跑过测试的任务在挂载时发起一轮无意义的详情读取。
  const snapshotRound = snapshots.value[ownerTaskId]?.testRounds.at(-1) ?? null;
  const snapshotReconciled = reconcileCaseBookWithRound({
    cases: cases.value,
    suppressedContents: [...suppressedCaseContents.value],
    round: snapshotRound,
  });
  if (snapshotReconciled) {
    cases.value = snapshotReconciled;
    persistCaseBook();
  }
  caseTurnRepairSignature = signature;
  if (!cases.value.some((item) => !item.turnId && item.content.trim())) return;
  try {
    const page = await listAgentTurns(target.projectId, target.agentId, 20);
    const turnIds = (page.items ?? [])
      .map((turn) => turn.turn_id)
      .filter((turnId): turnId is string => typeof turnId === "string" && turnId.length > 0);
    const turnDetails = await Promise.all(
      turnIds.map(async (turnId) => {
        try {
          const detail = await readAgentTurnDetail(target.projectId, target.agentId, turnId);
          return { turnId, nodes: detail.nodes };
        } catch {
          return null;
        }
      }),
    );
    if (task.value?.taskId !== ownerTaskId || testTarget.value?.agentId !== target.agentId) return;
    const matchedTurnDetails = turnDetails.flatMap((item) => {
      if (item === null) return [];
      return [{ turnId: item.turnId, nodes: item.nodes as readonly ActionNode[] }];
    });
    const reconciled = attributeMissingCasesToTurns({
      cases: cases.value,
      turnDetails: matchedTurnDetails,
    });
    if (!reconciled) return;
    cases.value = reconciled;
    persistCaseBook();
  } catch {
    // 服务端暂时不可读时下一次进入 testing 再试，不阻塞页面。
  }
}

/**
 * 右栏要显示的那一轮。跑的时候存进 `turnDetails`；刷新页面后用例恢复了、详情却没了，
 * 所以缓存里没有而这条用例又跑过时，按 `turnId` 重新拉一次。
 */
const selectedTurnId = computed(() => {
  const item = selectedCase.value;
  if (!item?.turnId) return null;
  const override = selectedTurnOverride.value;
  return override?.caseId === item.id ? override.turnId : item.turnId;
});

const selectedTurnDetail = computed(() => {
  const target = testTarget.value;
  const turnId = selectedTurnId.value;
  return target && turnId ? cachedTurnDetail(target, turnId) : null;
});

/**
 * 右栏实时窗口：没有被显式选中的用例时，显示被测 Agent 的最新一轮执行，
 * 不管是谁触发的（页面「开始测试」、用户手动聊、或别的入口）。
 * 用户 2026-12-11 真机反馈：右栏只在页面自己发的路径下有用是设计缺陷。
 */
const latestTurnDetail = ref<TurnDetailView | null>(null);
let tracePollTimer: ReturnType<typeof setInterval> | null = null;
const tracePollsInFlight = new Set<string>();
const tracePollsQueued = new Set<string>();
let tracePollGeneration = 0;

async function pollLatestTurnOnce() {
  const target = testTarget.value;
  const ownerTaskId = task.value?.taskId ?? null;
  if (!target || !ownerTaskId || !workshopActive.value) return;
  const generation = tracePollGeneration;
  const stillCurrent = () =>
    generation === tracePollGeneration &&
    workshopActive.value &&
    task.value?.taskId === ownerTaskId &&
    testTarget.value?.projectId === target.projectId &&
    testTarget.value?.agentId === target.agentId;
  try {
    const page = await listAgentTurns(target.projectId, target.agentId, 1);
    if (!stillCurrent()) return;
    const latest = page.items[0];
    if (!latest) {
      latestTurnDetail.value = null;
      return;
    }
    // 同一轮已到终态就不重拉；仍在跑或出现了新轮次才刷新详情。
    const current = latestTurnDetail.value;
    if (
      current &&
      current.turn.turn_id === latest.turn_id &&
      isTerminalTurnStatus(current.turn.status)
    )
      return;
    const detail = await readAgentTurnDetail(target.projectId, target.agentId, latest.turn_id);
    if (stillCurrent()) latestTurnDetail.value = detail;
  } catch {
    // 单次轮询失败静默：被测 Agent 可能还没跑过任何轮次，下一轮再试。
  }
}

async function pollLatestTurn() {
  const target = testTarget.value;
  const ownerTaskId = task.value?.taskId ?? null;
  if (!target || !ownerTaskId) return;
  const pollKey = `${ownerTaskId}:${target.projectId}:${target.agentId}`;
  if (tracePollsInFlight.has(pollKey)) {
    tracePollsQueued.add(pollKey);
    return;
  }
  tracePollsInFlight.add(pollKey);
  try {
    do {
      tracePollsQueued.delete(pollKey);
      await pollLatestTurnOnce();
    } while (
      tracePollsQueued.has(pollKey) &&
      workshopActive.value &&
      task.value?.taskId === ownerTaskId &&
      testTarget.value?.projectId === target.projectId &&
      testTarget.value?.agentId === target.agentId
    );
  } finally {
    tracePollsInFlight.delete(pollKey);
  }
}

function startTracePolling() {
  if (tracePollTimer !== null) return;
  void pollLatestTurn();
  tracePollTimer = setInterval(() => void pollLatestTurn(), 4000);
}

function stopTracePolling() {
  if (tracePollTimer !== null) clearInterval(tracePollTimer);
  tracePollTimer = null;
  tracePollsQueued.clear();
  tracePollGeneration += 1;
}

watch(
  [
    workshopActive,
    () => task.value?.taskId ?? null,
    () => viewNode.value,
    () => testTarget.value?.agentId ?? null,
  ] as const,
  ([active, taskId, node, agentId], previous) => {
    if (previous && previous[1] !== taskId) latestTurnDetail.value = null;
    stopTracePolling();
    if (active && node === "testing" && agentId) startTracePolling();
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  stopTracePolling();
  stopCaseSync();
  // 让还在等待 busy 结束的 activate 队列退出，组件销毁后不再切构造 Agent 的会话。
  activationGeneration += 1;
  activationKey = "";
  sessionEnsureGeneration += 1;
  sessionEnsureTasks.clear();
});

/** 右栏实际展示的轮次：显式选中用例时看用例那一轮，否则看实时最新一轮。 */
const traceDisplay = computed(() => selectedTurnDetail.value ?? latestTurnDetail.value);
/** 是否正盯着一个用例的历史轮次（此时提供「回到实时」出口）。 */
const tracePinnedToCase = computed(
  () => selectedTurnDetail.value !== null && selectedCase.value !== null,
);

/** 跑过的用例（有对应轮次的）——右栏切换器只在它们之间翻页。 */
const ranCases = computed(() => cases.value.filter((item) => Boolean(item.turnId)));
const ranTestTurnIds = computed(() => [
  ...new Set(ranCases.value.flatMap((item) => (item.turnId ? [item.turnId] : []))),
]);
/** 当前钉住的用例在已跑用例里的序号（0 起）；没钉住或钉的还没跑时为 -1。 */
const pinnedRanIndex = computed(() =>
  ranCases.value.findIndex((item) => item.id === selectedCaseId.value),
);

/** 右栏切换器翻页：在已跑用例间夹紧移动（到边界按钮 disable，不循环）。 */
function stepPinnedCase(direction: -1 | 1) {
  const list = ranCases.value;
  const index = pinnedRanIndex.value;
  const next = index + direction;
  if (index < 0 || next < 0 || next >= list.length) return;
  selectedCaseId.value = list[next].id;
  selectedTurnOverride.value = null;
}

watch(
  () => task.value?.taskId ?? null,
  (taskId, previousTaskId) => {
    if (taskId === previousTaskId) return;
    turnDetails.value = new Map();
    selectedTurnOverride.value = null;
  },
);

watch(
  [
    workshopActive,
    () => task.value?.taskId ?? null,
    () => selectedCaseId.value,
    () => selectedTurnId.value,
  ] as const,
  async ([active, taskId, , turnId]) => {
    const item = selectedCase.value;
    const target = testTarget.value;
    if (!active || !item || !turnId || !target || cachedTurnDetail(target, turnId)) return;
    try {
      const detail = await readAgentTurnDetail(target.projectId, target.agentId, turnId);
      // 异步读完可能已经换了选中项；只在仍是这条时写回。
      if (
        workshopActive.value &&
        task.value?.taskId === taskId &&
        selectedCaseId.value === item.id &&
        selectedTurnId.value === turnId
      ) {
        cacheTurnDetail(target, turnId, detail);
      }
    } catch {
      // 读不到就让右栏显示「没有执行过程」，不弹错。
    }
  },
  { immediate: true },
);
const templatePreview = computed(() => {
  if (derived.value.artifacts.template) return derived.value.artifacts.template;
  return derived.value.spec.status === "valid" ? derived.value.spec.value : null;
});
const reviewTemplateModel = computed(() =>
  templatePreview.value ? templatePreviewModel(templatePreview.value) : null,
);

// 换任务时水合名字：任务记录里存过（用户确认过）就用存的，否则清空等预填。
watch(
  () => task.value?.taskId ?? null,
  (id, prev) => {
    if (id === prev) return;
    agentName.value = task.value?.agentName ?? "";
    agentNameDirty.value = false;
    agentNameError.value = "";
    // 上一个任务没保存的编辑草稿不带进新任务。
    editingSpec.value = false;
  },
  { immediate: true },
);

/**
 * 名字预填：默认名由构造 Agent 起草（用户 2026-12-14 拍板），页面从模板 metadata 抽出、
 * 与项目里现有 Agent 撞名时加 -2/-3 后缀。用户手改过（dirty）或记录里已有确认名就不动。
 * agents 列表没加载完时可能漏重——后果是后端报 agent_name_exists、构造 Agent 多说一轮，可接受。
 */
watch(
  () => [task.value?.taskId ?? null, reviewTemplateModel.value] as const,
  () => {
    if (task.value?.kind !== "agent_template" && task.value?.kind !== "app") return;
    if (agentNameDirty.value || agentName.value.trim()) return;
    const model = reviewTemplateModel.value;
    if (!model) return;
    const base = model.title.trim() || model.identity.split(".").at(-1)?.trim() || "";
    if (!base) return;
    const taken = new Set(agents.agentsForProject(props.projectId).map((agent) => agent.agentName));
    if (!taken.has(base)) {
      agentName.value = base;
      return;
    }
    for (let index = 2; index < 100; index += 1) {
      const candidate = `${base}-${index}`;
      if (!taken.has(candidate)) {
        agentName.value = candidate;
        return;
      }
    }
  },
  { immediate: true },
);
const artifactKinds: WorkshopArtifactKind[] = ["skill", "operation", "agent_template", "app"];

/** 所有非空用例都跑过一轮（各自对应到一轮执行）才算测完。 */
const testingComplete = computed(() => {
  const active = cases.value.filter((item) => item.content.trim().length > 0);
  return active.length > 0 && active.every((item) => Boolean(item.turnId));
});

function finishTesting() {
  if (!task.value || !testingComplete.value) return;
  if (cases.value.length === 0 && !skipWarning.value) {
    skipWarning.value = true;
    return;
  }
  // runTests 每轮已追加快照；这里兜底（用户跑完后又手改了用例）。
  // appendTestRoundSnapshot 按内容去重，不会重复记录同一轮。
  appendTestRoundSnapshot(task.value.taskId, cases.value);
  persistTask(advanceTaskNode({ ...task.value, testingFinished: true }, "delivery"));
  navigateToNode("delivery");
}

const packageInfo = computed(() => {
  // 安装回执是权威事实：调优升版本再装之后，Spec 里的旧版本号会让下载路径 404。
  // 优先取最后一次成功安装的 full_name/version，Spec 只作兜底。
  const install = derived.value.artifacts.install;
  const fullName = typeof install?.full_name === "string" ? install.full_name : "";
  const installVersion = typeof install?.version === "string" ? install.version : "";
  const cut = fullName.lastIndexOf(".");
  if (cut > 0 && installVersion) {
    // 命名空间允许含点、包名不含点，最后一段是包名。
    return {
      namespace: fullName.slice(0, cut),
      name: fullName.slice(cut + 1),
      version: installVersion,
    };
  }
  const spec = derived.value.spec;
  if (spec.status === "valid" && (spec.kind === "skill" || spec.kind === "operation")) {
    return (spec.value.package as { namespace?: string; name?: string; version?: string }) ?? {};
  }
  return derived.value.artifacts.packageInfo as {
    namespace?: string;
    name?: string;
    version?: string;
  } | null;
});
const exportTarget = computed(() => {
  if (task.value?.kind === "app") {
    const saved = derived.value.artifacts.savedTemplate;
    const id = saved?.template_id;
    if (typeof id !== "string" || !id || !appPackageRoot.value) return null;
    const metadata = recordOf(templatePreview.value?.metadata);
    const namespace = typeof metadata.namespace === "string" ? metadata.namespace : "";
    const name = typeof metadata.name === "string" ? metadata.name : "";
    const revision = typeof saved?.revision === "number" ? saved.revision : 1;
    const version = `0.1.${Math.max(revision - 1, 0)}`;
    const filename =
      namespace && name ? `${namespace}.${name}-${version}.zip` : `agent-app-${id}.zip`;
    return {
      path: agentAppBundleExportPath(props.projectId, id, appPackageRoot.value),
      filename,
    };
  }
  if (task.value?.kind === "agent_template") {
    const saved = derived.value.artifacts.savedTemplate;
    const id = saved?.template_id;
    if (typeof id !== "string" || !id) return null;
    // 文件名与能力包对齐 `namespace.name-版本.zip`：包版本按 0.1.<revision-1> 合成
    // （与后端 build_agent_bundle 同一规则），拿不到模板身份时退回 id 文件名。
    const metadata = templatePreview.value?.metadata;
    const record =
      metadata && typeof metadata === "object" && !Array.isArray(metadata)
        ? (metadata as Record<string, unknown>)
        : null;
    const namespace = typeof record?.namespace === "string" ? record.namespace : "";
    const name = typeof record?.name === "string" ? record.name : "";
    const revision = typeof saved?.revision === "number" ? saved.revision : 1;
    const version = `0.1.${Math.max(revision - 1, 0)}`;
    const filename =
      namespace && name ? `${namespace}.${name}-${version}.zip` : `agent-bundle-${id}.zip`;
    return { path: agentBundleExportPath(id), filename };
  }
  const info = packageInfo.value;
  if (!info?.namespace || !info.name || !info.version) return null;
  return {
    path: packageExportPath(info.namespace, info.name, info.version),
    filename: `${info.namespace}.${info.name}-${info.version}.zip`,
  };
});

async function downloadExport() {
  const target = exportTarget.value;
  const current = task.value;
  if (!target || !current || downloadBusy.value) return;
  downloadBusy.value = true;
  actionError.value = "";
  try {
    await downloadWorkshopExport(target.path, target.filename);
    patchTaskRecord(current.taskId, { packageDownloaded: true });
  } catch (error) {
    if (task.value?.taskId === current.taskId) {
      actionError.value = error instanceof Error ? error.message : String(error);
    }
  } finally {
    downloadBusy.value = false;
  }
}

// ── 上传到 Hub（TASK-20）──
// Hub 地址是实例级配置：进交付节点时查一次状态，未配置则按钮禁用并提示，
// 不会出现点了报错。打包与「下载 zip」同字节（后端同一 build_package_archive）。
// 上传结果只保存在页面运行态：重进交付页看不到上次结果，但 Hub 幂等
// （同字节重传返回 already_registered），重点无害——持久化展示留作后续。
const hubStatus = ref<HubStatusView | null>(null);
const hubStatusLoading = ref(false);
const hubPublishBusy = ref(false);
const hubPublishResult = ref<HubPublishResultView | null>(null);
const hubPublishError = ref("");

async function ensureHubStatus() {
  if (hubStatus.value || hubStatusLoading.value) return;
  hubStatusLoading.value = true;
  try {
    hubStatus.value = await fetchHubStatus();
  } catch {
    hubStatus.value = null;
  } finally {
    hubStatusLoading.value = false;
  }
}

watch(
  () => viewNode.value,
  (node) => {
    if (node === "delivery") void ensureHubStatus();
  },
  { immediate: true },
);

/** 上传入口只对能力包任务开放：agent_template 交付的是模板包，不是 Hub 能力包格式。 */
const hubUploadAvailable = computed(
  () => task.value !== null && task.value.kind === "skill" && packageInfo.value != null,
);

async function uploadToHub() {
  const info = packageInfo.value;
  if (!info?.namespace || !info.name || !info.version) return;
  if (hubPublishBusy.value) return;
  hubPublishBusy.value = true;
  hubPublishError.value = "";
  hubPublishResult.value = null;
  try {
    hubPublishResult.value = await publishPackageToHub(info.namespace, info.name, info.version);
  } catch (error) {
    const code =
      error instanceof Error && "code" in error ? String((error as { code?: unknown }).code) : "";
    const detail = error instanceof Error ? error.message : String(error);
    if (code === "hub_unconfigured") {
      hubPublishError.value = t("workshop.delivery.hubUnconfigured");
    } else if (code === "hub_unreachable" || code === "hub_error") {
      hubPublishError.value = t("workshop.delivery.hubUnreachable", { detail });
    } else if (code === "hub_conflict") {
      hubPublishError.value = t("workshop.delivery.hubConflict", { detail });
    } else {
      hubPublishError.value = t("workshop.delivery.hubFailed", { detail });
    }
  } finally {
    hubPublishBusy.value = false;
  }
}

function finishDelivery() {
  if (!task.value) return;
  const snap = taskSnapshots();
  if (snap) {
    snap.delivery = {
      package: packageInfo.value,
      install: derived.value.artifacts.install,
      template: derived.value.artifacts.savedTemplate,
      agent: derived.value.artifacts.createdAgent,
      finishedAt: new Date().toISOString(),
    };
    persistSnapshots();
  }
  persistTask({ ...task.value, deliveryFinished: true, currentNode: "delivery" });
}

const nextLabel = computed(() => {
  if (!task.value) return "";
  const key = viewNode.value;
  if (key === "requirements") return t("workshop.actions.toSpec");
  if (key === "spec") return t("workshop.actions.confirmSpec");
  if (key === "generation") return t("workshop.actions.toReview");
  // 审阅页的主按钮就是这一步的「下一步」：Skill/Operation 是安装，模板是保存并创建。
  if (key === "review")
    return task.value.kind === "agent_template" || task.value.kind === "app"
      ? t("workshop.review.saveAndCreate")
      : t("workshop.review.install");
  if (key === "testing") return t("workshop.actions.finishTesting");
  if (key === "delivery") return t("workshop.actions.finishDelivery");
  return "";
});

/* ───────────── 审阅页的质检与自动进化入口 ───────────── */

const qualityDialogOpen = ref(false);
const evolutionDialogOpen = ref(false);
const quality = useQualityCheck({ pollOnConnect: false });

const draftQualityCheckId = computed(() => {
  const draftId = derived.value.artifacts.draftId;
  if (!draftId) return null;
  return (
    quality.tasks.value.find((check) => check.package.split(/[/\\]/).at(-1) === `draft-${draftId}`)
      ?.check_id ?? null
  );
});
const currentQualityCheckId = computed(
  () => task.value?.qualityCheckId ?? draftQualityCheckId.value,
);

function openQualityCheck(checkId: string) {
  qualityDialogOpen.value = false;
  emit("openQualityCheck", { projectId: props.projectId, checkId });
}

function openCreatedQualityCheck(checkId: string) {
  if (task.value) patchTaskRecord(task.value.taskId, { qualityCheckId: checkId });
  openQualityCheck(checkId);
}

watch(
  [workshopActive, () => connection.state, () => derived.value.artifacts.draftId],
  ([active, state, draftId]) => {
    if (active && state === "connected" && draftId) {
      void quality.connect(props.projectId).catch(() => undefined);
    }
  },
  { immediate: true },
);

const reviewReached = computed(() => furthestIndex.value >= WORKSHOP_NODE_KEYS.indexOf("review"));

/* ───────────── 自动进化结果与测试环境 ───────────── */

const evolutionTasks = ref<WorkshopEvolutionTask[]>([]);
const evolutionError = ref("");
let evolutionPollTimer: ReturnType<typeof setInterval> | null = null;
let evolutionPollInFlight = false;
let evolutionPollQueued = false;
let evolutionPollGeneration = 0;

const abilityFullName = computed(() => {
  const info = packageInfo.value;
  const namespace = typeof info?.namespace === "string" ? info.namespace : "";
  const name = typeof info?.name === "string" ? info.name : "";
  return namespace && name ? `${namespace}.${name}` : "";
});

const taskEvolutionTasks = computed(() => {
  const ids = new Set(task.value?.evolutionTaskIds ?? []);
  return evolutionTasks.value.filter((item) => ids.has(item.task_id));
});

/** 同能力但还没关联进本任务的 Evolution 任务：提供显式关联入口，绝不自动误认。 */
const unlinkedEvolutionTasks = computed(() => {
  const ids = new Set(task.value?.evolutionTaskIds ?? []);
  return evolutionTasks.value.filter((item) => !ids.has(item.task_id));
});

function evolutionTaskSort(left: WorkshopEvolutionTask, right: WorkshopEvolutionTask): number {
  return (
    (right.created_at ?? "").localeCompare(left.created_at ?? "") ||
    right.task_id.localeCompare(left.task_id)
  );
}

const evolutionTaskRows = computed(() => [...taskEvolutionTasks.value].sort(evolutionTaskSort));
const unlinkedEvolutionTaskRows = computed(() =>
  [...unlinkedEvolutionTasks.value].sort(evolutionTaskSort),
);

const baseArtifactVersion = computed(() =>
  typeof packageInfo.value?.version === "string" ? packageInfo.value.version : "",
);

const evolutionVersions = computed(() =>
  buildEvolutionVersionRows(taskEvolutionTasks.value, baseArtifactVersion.value),
);

const selectedEvolutionVersion = computed(
  () => task.value?.selectedTestVersion ?? baseArtifactVersion.value,
);

/** 每个版本仍有效的复测记录（version → run）：空跑/未归属/轮次丢失都不算。 */
const evolutionRetests = computed(() => {
  const snap = task.value ? snapshots.value[task.value.taskId] : null;
  const rounds = snap?.testRounds ?? [];
  const runs = snap?.evolutionTestRuns ?? [];
  const map: Record<string, (typeof runs)[number]> = {};
  for (const row of evolutionVersions.value) {
    const run = validRetestForVersion(row.version, runs, rounds);
    if (run) map[row.version] = run;
  }
  return map;
});

/** 已有有效复测的版本清单（给用例面板渲染徽标用）。 */
const evolutionRetestedVersions = computed(() => Object.keys(evolutionRetests.value));

async function loadEvolutionTasksOnce(): Promise<void> {
  if (!workshopActive.value || !task.value || !abilityFullName.value) return;
  const generation = evolutionPollGeneration;
  const ownerTaskId = task.value.taskId;
  const ability = abilityFullName.value;
  try {
    // 过滤在服务端做（进化库是唯一事实源）；前端不再拉全量后本地筛。
    const items = await listWorkshopEvolutionTasks(ability);
    if (
      generation !== evolutionPollGeneration ||
      !workshopActive.value ||
      task.value?.taskId !== ownerTaskId ||
      abilityFullName.value !== ability
    ) {
      return;
    }
    evolutionTasks.value = items;
    evolutionError.value = "";
    void maybeDiscoverEvolutionAssociations();
  } catch (cause) {
    if (generation === evolutionPollGeneration && workshopActive.value) {
      evolutionError.value = cause instanceof Error ? cause.message : String(cause);
    }
  }
}

/** 进化列表轮询串行化；运行期间到来的 tick/恢复合并成一次尾随补读。 */
async function loadEvolutionTasks(): Promise<void> {
  if (!workshopActive.value || !task.value || !abilityFullName.value) return;
  if (evolutionPollInFlight) {
    evolutionPollQueued = true;
    return;
  }
  evolutionPollInFlight = true;
  try {
    do {
      evolutionPollQueued = false;
      await loadEvolutionTasksOnce();
    } while (evolutionPollQueued && workshopActive.value);
  } finally {
    evolutionPollInFlight = false;
  }
}

const evolutionRunning = computed(() =>
  taskEvolutionTasks.value.some((item) => !isTerminalEvolutionStatus(item.status)),
);

/* ── 终态提醒：最新一条进入终态的关联任务；用户可显式关掉（内存态，不落地）。 ── */

const dismissedEvolutionNoticeId = ref("");

const evolutionNotice = computed(() => {
  const latest = evolutionTaskRows.value.find((item) => isTerminalEvolutionStatus(item.status));
  if (!latest || latest.task_id === dismissedEvolutionNoticeId.value) return null;
  const version =
    (typeof latest.adopted_version === "string" && latest.adopted_version) ||
    (typeof latest.result_version === "string" && latest.result_version) ||
    "";
  const selectable = isEvolvedVersionSelectable(latest);
  return {
    taskId: latest.task_id,
    status: latest.status,
    decision: latest.decision ?? "",
    version,
    selectable,
    retested: version !== "" && evolutionRetests.value[version] !== undefined,
  };
});

function dismissEvolutionNotice() {
  const notice = evolutionNotice.value;
  if (notice) dismissedEvolutionNoticeId.value = notice.taskId;
}

/* ── 旧任务归属发现：项目 + 基线版本 + 源会话用例正文三重证据齐备才自动关联。 ── */

let associationAttemptSignature = "";

function workshopCaseTexts(taskId: string): Set<string> {
  const snap = snapshots.value[taskId];
  const texts = new Set<string>();
  for (const item of snap?.caseBook?.cases ?? []) {
    if (item.content.trim()) texts.add(item.content.trim());
  }
  for (const round of snap?.testRounds ?? []) {
    for (const item of round.cases) {
      if (item.content.trim()) texts.add(item.content.trim());
    }
  }
  return texts;
}

/** 源会话里是否存在以本任务用例正文开场用户消息的轮次。逐字匹配，不模糊。 */
async function evolutionSourceHasCaseContent(
  sessionIds: readonly string[],
  caseTexts: ReadonlySet<string>,
): Promise<boolean> {
  if (sessionIds.length === 0 || caseTexts.size === 0) return false;
  const wantedSessions = new Set(sessionIds);
  let agents: Array<{ agent_id?: string; specification?: { agent_id?: string } }>;
  try {
    const list = await listProjectAgents(props.projectId);
    agents = (list.agents ?? []) as Array<{
      agent_id?: string;
      specification?: { agent_id?: string };
    }>;
  } catch {
    return false;
  }
  for (const agent of agents) {
    if (!workshopActive.value) return false;
    // 线形以 specification.agent_id 为权威（与 testAgentExists 同一事实源）；
    // 顶层 agent_id 只是防御性兼容。
    const agentId =
      (typeof agent.specification?.agent_id === "string" && agent.specification.agent_id) ||
      (typeof agent.agent_id === "string" ? agent.agent_id : "");
    if (!agentId) continue;
    let turns: Awaited<ReturnType<typeof listAgentTurns>>;
    try {
      turns = await listAgentTurns(props.projectId, agentId, 100);
    } catch {
      continue;
    }
    const candidates = (turns.items ?? []).filter((turn) =>
      wantedSessions.has((turn as { session_id?: string }).session_id ?? ""),
    );
    // 细节读取有界：一个会话的取证最多读 8 条候选轮次，超了也不 deepen。
    for (const turn of candidates.slice(0, 8)) {
      if (!workshopActive.value) return false;
      const turnId = (turn as { turn_id?: string }).turn_id ?? "";
      if (!turnId) continue;
      try {
        const detail = await readAgentTurnDetail(props.projectId, agentId, turnId);
        for (const text of caseTexts) {
          if (turnNodesOpenWithInput(detail.nodes, text)) return true;
        }
      } catch {
        // 单条读失败不消耗结论；其它候选继续。
      }
    }
  }
  return false;
}

/**
 * 扫描同能力未关联任务，三重证据（源项目一致 + 基线版本就是本任务产出版本 +
 * 源会话轮次正文逐字命中本任务用例）齐备且唯一命中时才自动写关联。
 * 任何一项不成立都留在「未关联」列表里等用户显式操作——宁可漏认，也不错认。
 * 每个（任务 × 未关联集合）签名只扫一次，轮询不反复放大读取成本。
 */
async function maybeDiscoverEvolutionAssociations(): Promise<void> {
  const current = task.value;
  const ability = abilityFullName.value;
  if (!current || !ability || !workshopActive.value) return;
  const unlinked = unlinkedEvolutionTasks.value.filter((item) =>
    isTerminalEvolutionStatus(item.status),
  );
  if (unlinked.length === 0) return;
  const signature = `${current.taskId}:${ability}:${unlinked
    .map((item) => item.task_id)
    .sort()
    .join(",")}`;
  if (signature === associationAttemptSignature) return;
  const caseTexts = workshopCaseTexts(current.taskId);
  if (caseTexts.size === 0) return;
  const baseVersion = baseArtifactVersion.value;
  const matches: string[] = [];
  // 传输层失败不消耗一次性签名：签名防的是「稳定不命中」的反复取证成本，
  // 暂时性读失败必须允许下一轮重试，否则一次网络抖动就永远漏认。
  let scanIncomplete = false;
  for (const candidate of unlinked) {
    if (!workshopActive.value) return;
    try {
      const detail = await getEvolutionTask(candidate.task_id);
      const sessions = evolutionSourceSessions(detail);
      const projectMatches = sessions.some((item) => item.projectId === props.projectId);
      const baseVersionMatches = baseVersion !== "" && evolutionBaseVersion(detail) === baseVersion;
      if (!projectMatches || !baseVersionMatches) continue;
      const contentMatches = await evolutionSourceHasCaseContent(
        sessions.filter((item) => item.projectId === props.projectId).map((item) => item.sessionId),
        caseTexts,
      );
      if (
        canAutoAssociate({
          projectMatches,
          baseVersionMatches,
          caseContentMatches: contentMatches,
        })
      ) {
        matches.push(candidate.task_id);
      }
    } catch {
      // 取证失败按不命中处理；任务仍留在未关联列表里。
      scanIncomplete = true;
    }
  }
  // 扫描结束已经切走/隐藏/切任务时不写关联，也不消耗一次性签名；
  // 恢复活跃后下一轮会重新取证并补做这次唯一命中。
  if (!workshopActive.value || task.value?.taskId !== current.taskId) return;
  if (!scanIncomplete) associationAttemptSignature = signature;
  // 任务可能已切换；只有仍停留在发起任务且唯一命中时才写关联。
  if (matches.length === 1) {
    const latest = taskIndex.value.tasks[current.taskId];
    if (latest) {
      const ids = new Set(latest.evolutionTaskIds ?? []);
      if (!ids.has(matches[0]!)) {
        ids.add(matches[0]!);
        patchTaskRecord(current.taskId, { evolutionTaskIds: [...ids] });
      }
    }
  }
}

/** 用户显式把一条未关联任务并入本任务——手动操作本身就是最权威的归属证据。 */
function linkEvolutionTask(taskId: string) {
  const current = task.value;
  if (!current) return;
  const ids = new Set(current.evolutionTaskIds ?? []);
  if (ids.has(taskId)) return;
  ids.add(taskId);
  patchTaskRecord(current.taskId, { evolutionTaskIds: [...ids] });
}

function unlinkEvolutionTask(taskId: string) {
  const current = task.value;
  if (!current) return;
  const ids = (current.evolutionTaskIds ?? []).filter((id) => id !== taskId);
  patchTaskRecord(current.taskId, { evolutionTaskIds: ids });
}

function startEvolutionPolling() {
  if (evolutionPollTimer !== null) return;
  evolutionPollTimer = setInterval(() => void loadEvolutionTasks(), 4000);
}

function stopEvolutionPolling() {
  if (evolutionPollTimer !== null) clearInterval(evolutionPollTimer);
  evolutionPollTimer = null;
  evolutionPollQueued = false;
  evolutionPollGeneration += 1;
}

watch(
  [workshopActive, () => connection.state, () => task.value?.taskId, abilityFullName],
  ([active, state, taskId, ability], previous) => {
    if (previous && previous[2] !== taskId) associationAttemptSignature = "";
    if (active && state === "connected" && taskId && ability) {
      void loadEvolutionTasks();
      startEvolutionPolling();
      return;
    }
    stopEvolutionPolling();
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  stopCaseSync();
  stopTracePolling();
  stopEvolutionPolling();
  stopMountedPolling();
});

/* ── 实际挂载版本（权威能力树）与选中目标的区分高亮 ── */

const mountedVersionAuthority = ref<string | null>(null);
/** 权威读面是否成功回答过；失败/未读时高亮隐藏而不是乱指。 */
const mountedVersionKnown = ref(false);

function artifactPackageFullName(): string {
  const first = artifactMemberRecords()[0]?.member ?? "";
  return first ? packageFullNameOfMember(first) : "";
}

/** 读权威挂载视图 + 包目录 digest，核验目标版本是否独占挂载。 */
async function verifyMountedVersionAuthority(
  target: AgentTarget,
  targetVersion: string,
  members?: Array<{ member: string; version: string }>,
): Promise<ReturnType<typeof verifyMountedMembers>> {
  const effective = members ?? artifactMemberRecords();
  return (await readAuthorityState(target, effective)).verify(targetVersion);
}

/** 周期性/事件驱动地刷新「实际挂载的是哪个版本」；读失败按未知处理，不乱指。 */
const mountedPollsInFlight = new Set<string>();
const mountedPollsQueued = new Set<string>();
let mountedPollGeneration = 0;

async function refreshMountedVersionOnce(target: AgentTarget, ownerTaskId: string): Promise<void> {
  if (!workshopActive.value) return;
  const generation = mountedPollGeneration;
  const stillCurrent = () =>
    generation === mountedPollGeneration &&
    workshopActive.value &&
    task.value?.taskId === ownerTaskId &&
    testTarget.value?.projectId === target.projectId &&
    testTarget.value?.agentId === target.agentId;
  try {
    // 目标版本对高亮无关（只看谁占着别名），传当前选中即可。
    const result = await verifyMountedVersionAuthority(target, selectedEvolutionVersion.value);
    if (!stillCurrent()) return;
    mountedVersionAuthority.value = result.mountedVersion;
    mountedVersionKnown.value = true;
  } catch {
    if (!stillCurrent()) return;
    mountedVersionAuthority.value = null;
    mountedVersionKnown.value = false;
  }
}

async function refreshMountedVersion(): Promise<void> {
  const target = testTarget.value;
  const ownerTaskId = task.value?.taskId ?? null;
  if (!target || artifactMemberRecords().length === 0 || !artifactPackageFullName()) {
    mountedVersionAuthority.value = null;
    mountedVersionKnown.value = false;
    return;
  }
  if (!ownerTaskId || !workshopActive.value) return;
  const pollKey = `${ownerTaskId}:${target.projectId}:${target.agentId}`;
  if (mountedPollsInFlight.has(pollKey)) {
    mountedPollsQueued.add(pollKey);
    return;
  }
  mountedPollsInFlight.add(pollKey);
  try {
    do {
      mountedPollsQueued.delete(pollKey);
      await refreshMountedVersionOnce(target, ownerTaskId);
    } while (
      mountedPollsQueued.has(pollKey) &&
      workshopActive.value &&
      task.value?.taskId === ownerTaskId &&
      testTarget.value?.projectId === target.projectId &&
      testTarget.value?.agentId === target.agentId
    );
  } finally {
    mountedPollsInFlight.delete(pollKey);
  }
}

let mountedPollTimer: ReturnType<typeof setInterval> | null = null;

function startMountedPolling() {
  if (mountedPollTimer !== null) return;
  void refreshMountedVersion();
  // 权威树比进化列表贵：10 秒一拍，只在测试节点活跃时跑。
  mountedPollTimer = setInterval(() => void refreshMountedVersion(), 10000);
}

function stopMountedPolling() {
  if (mountedPollTimer !== null) clearInterval(mountedPollTimer);
  mountedPollTimer = null;
  mountedPollsQueued.clear();
  mountedPollGeneration += 1;
}

watch(
  [
    workshopActive,
    () => task.value?.taskId ?? null,
    () => viewNode.value,
    () => testTarget.value?.agentId ?? null,
    () => artifactPackageFullName(),
  ] as const,
  ([active, taskId, node, agentId]) => {
    stopMountedPolling();
    if (!active || !taskId || node !== "testing" || !agentId) return;
    startMountedPolling();
  },
  { immediate: true },
);
onBeforeUnmount(stopMountedPolling);

function selectEvolutionVersion(version: string) {
  if (!task.value || version === selectedEvolutionVersion.value) return;
  // 挂载/复跑在飞时不允许改目标：选择只是意图，绝不隐式换挂（用户确认的行为契约）。
  if (evolutionRerunBusy.value || testingBusy.value) return;
  patchTaskRecord(task.value.taskId, { selectedTestVersion: version });
}

function openEvolutionTask(taskId: string) {
  emit("openEvolutionCheck", { projectId: props.projectId, taskId });
}

/** 版本行的「本轮轨迹」：选中该轮第一条有轨迹的用例，右栏切到执行过程。 */
function openEvolutionRetestRound(version: string) {
  const run = evolutionRetests.value[version];
  const snap = task.value ? snapshots.value[task.value.taskId] : null;
  if (!run || !snap) return;
  const round = snap.testRounds.find((item) => item.id === run.testRoundId);
  const roundCase = round?.cases.find((item) => typeof item.turnId === "string" && item.turnId);
  const roundTurnId = roundCase?.turnId;
  if (!roundCase || typeof roundTurnId !== "string" || !roundTurnId) return;
  const current =
    cases.value.find((item) => item.id === roundCase.id) ??
    cases.value.find((item) => item.turnId === roundCase.turnId);
  if (current) {
    selectedCaseId.value = current.id;
    selectedTurnOverride.value = { caseId: current.id, turnId: roundTurnId };
    selectedArtifactId.value = "testing:trace";
    artifactUserPicked.value = true;
  }
}

function onEvolutionCreated(taskId: string) {
  if (!task.value) return;
  const ids = new Set(task.value.evolutionTaskIds ?? []);
  ids.add(taskId);
  patchTaskRecord(task.value.taskId, { evolutionTaskIds: [...ids] });
  evolutionDialogOpen.value = false;
  void loadEvolutionTasks();
}

/** 安装前检查当前构造草稿，安装后按回执定位已安装版本。 */
const qualityTarget = computed(() => {
  if (task.value?.kind !== "skill") return null;
  const artifacts = derived.value.artifacts;
  const draftId = artifacts.install ? null : artifacts.draftId;
  if (!artifacts.install && !draftId) return null;
  const info = draftId ? (artifacts.packageInfo ?? packageInfo.value) : packageInfo.value;
  const namespace = typeof info?.namespace === "string" ? info.namespace : "";
  const name = typeof info?.name === "string" ? info.name : "";
  const version = typeof info?.version === "string" ? info.version : "";
  if (!namespace || !name || !version) return null;
  const member = draftId
    ? artifacts.authoredFiles.filter((file) => file.tool === "author_skill").at(-1)
    : artifactMemberRecords()[0];
  const skill = member?.member.split(".").pop() ?? "";
  if (!skill) return null;
  return { ability: `${namespace}.${name}`, version, skill, draftId };
});

/** 进化入口目标：能力全名（不含版本，按包目录最新解析）。 */
const evolutionTarget = computed(() => {
  if (!task.value || (task.value.kind !== "skill" && task.value.kind !== "operation")) return null;
  const info = packageInfo.value;
  const namespace = typeof info?.namespace === "string" ? info.namespace : "";
  const name = typeof info?.name === "string" ? info.name : "";
  if (!namespace || !name) return null;
  return `${namespace}.${name}`;
});

async function readTestTurnDetail(turnId: string) {
  const target = testTarget.value;
  if (!target) throw new Error(t("workshop.testing.envNoTarget"));
  return readAgentTurnDetail(target.projectId, target.agentId, turnId);
}

const nextEnabled = computed(() => {
  if (!task.value || readonlyView.value) return false;
  const key = viewNode.value;
  if (key === "requirements") return derived.value.spec.status !== "none";
  if (key === "spec") return derived.value.spec.status === "valid";
  if (key === "generation") return derived.value.validation.passed;
  if (key === "review") return !hitlWaiting.value;
  if (key === "testing") return testingComplete.value;
  if (key === "delivery") return true;
  return false;
});

async function clickNext() {
  const key = viewNode.value;
  if (key === "review") await confirmReviewAction();
  if (key === "requirements" && task.value) {
    persistTask(advanceTaskNode(task.value, "spec"));
    navigateToNode("spec");
  } else if (key === "spec") await confirmSpec();
  else if (key === "generation") goReview();
  else if (key === "testing") finishTesting();
  else if (key === "delivery") finishDelivery();
}

watch(
  () => derived.value.spec,
  (spec) => {
    if (spec.status === "none" || !task.value) return;
    const snap = taskSnapshots();
    if (!snap || snap.specVersions.some((item) => item.raw === spec.raw)) return;
    snap.specVersions.push({
      id: globalThis.crypto?.randomUUID?.() ?? `spec-${Date.now()}`,
      createdAt: new Date().toISOString(),
      source: "agent",
      raw: spec.raw,
      valid: spec.status === "valid",
      error: spec.status === "invalid" ? spec.error : undefined,
    });
    persistSnapshots();
  },
  { deep: true },
);

watch(
  () => [derived.value.validation.attempts, derived.value.validation.passed],
  () => {
    const validation = derived.value.validation;
    if (!validation.attempted || !task.value) return;
    const snap = taskSnapshots();
    const key = `${validation.attempts}:${validation.passed}`;
    if (!snap || snap.validations.some((item) => item.id.endsWith(key))) return;
    snap.validations.push({
      id: `${task.value.taskId}:${key}`,
      createdAt: new Date().toISOString(),
      attempt: validation.attempts,
      passed: validation.passed,
      checks: validation.checks,
    });
    persistSnapshots();
  },
);

/* ───────────────────────── 记录：做过的能力 ─────────────────────────
   只读回看。数据全部来自本地快照（snapshots[taskId]），不请求实例。 */

/** 页面在流水线还是记录里：`flow` = 六节点流水线，`records` = 记录列表，`record` = 某条记录。 */
const panelView = ref<"flow" | "records" | "record">("flow");
const openedRecordId = ref("");
/** 记录里用户选中的 Spec 版本（默认最新一版）。 */
const recordSpecIndex = ref<number | null>(null);

interface RecordRow {
  task: WorkshopTaskRecord;
  title: string;
  specCount: number;
  fileCount: number;
  hasInstall: boolean;
  testRoundCount: number;
}

function displayTaskTitle(task: WorkshopTaskRecord): string {
  return task.title || t("workshop.records.draftTitle", { time: formatTime(task.startedAt) });
}

/** 新的在前；没有更新时间的排最后。 */
const recordRows = computed<RecordRow[]>(() => {
  const rows = Object.values(taskIndex.value.tasks).map((task) => {
    const snap = snapshots.value[task.taskId];
    return {
      task,
      title: displayTaskTitle(task),
      specCount: snap?.specVersions.length ?? 0,
      fileCount: snap?.fileVersions.length ?? 0,
      hasInstall: Boolean(snap?.installReceipts.length),
      testRoundCount: snap?.testRounds.length ?? 0,
    };
  });
  return rows.sort((left, right) => right.task.updatedAt.localeCompare(left.task.updatedAt));
});

function openRecords() {
  panelView.value = "records";
}

function openRecord(taskId: string) {
  const record = taskIndex.value.tasks[taskId];
  if (!record) return;
  if (!record.sessionId && !record.sessionName) {
    openRecordHistory(taskId);
    return;
  }
  const next = { ...record, endedAt: null, updatedAt: new Date().toISOString() };
  taskIndex.value = {
    version: 2,
    currentTaskId: record.taskId,
    currentTaskAt: new Date().toISOString(),
    tasks: { ...taskIndex.value.tasks, [record.taskId]: next },
  };
  saveWorkshopTasks(storage(), props.projectId, taskIndex.value);
  task.value = next;
  resetTaskEditingState();
  awaitedInstallDraftId.value = null;
  autoApproveTemplateSteps.value = { save: false, instantiate: false };
  createConfirmationSent.value = false;
  navigateToNode(next.currentNode);
  roomSetup = undefined;
  roomId.value = "";
  if (next.sessionName && !next.sessionId) void ensureTaskSession(next);
  void activateTaskSession(next);
  void ensureRoom();
}

function openRecordHistory(taskId: string) {
  openedRecordId.value = taskId;
  recordSpecIndex.value = null;
  panelView.value = "record";
}

/** 从记录回到流水线。当前没有任务时回到空白页。 */
function backToFlow() {
  panelView.value = "flow";
  openedRecordId.value = "";
}

/**
 * 只在「换成了另一个任务」时回到流水线。不能监听 task 本身：推进节点也会更新 task，
 * 那样用户每走一步都会被从记录页踢回来。
 */
watch(
  () => task.value?.taskId ?? null,
  () => {
    panelView.value = "flow";
    openedRecordId.value = "";
  },
);

const openedRecord = computed(() => {
  const id = openedRecordId.value;
  return id ? (taskIndex.value.tasks[id] ?? null) : null;
});

const openedSnapshots = computed(() =>
  openedRecord.value
    ? (snapshots.value[openedRecord.value.taskId] ?? blankTaskSnapshots(openedRecord.value.taskId))
    : null,
);

/** 用户选中的那一版 Spec；没选就看最新一版。 */
const openedSpecVersions = computed(() => openedSnapshots.value?.specVersions ?? []);
const openedSpec = computed(() => {
  const versions = openedSpecVersions.value;
  if (versions.length === 0) return null;
  const index = recordSpecIndex.value === null ? versions.length - 1 : recordSpecIndex.value;
  return versions[index] ?? versions.at(-1) ?? null;
});

/** 记录里的 Spec 用同一套文档式展示：能解析就渲染，解析不了就显示原文。 */
const openedSpecParsed = computed<SpecParseResult>(() => {
  const raw = openedSpec.value?.raw ?? "";
  // 快照里存的是代码块里的内容，按对话里的格式包回去再解析。
  return raw ? parseGhrahSpecTexts([`\`\`\`ghrah-spec\n${raw}\n\`\`\``]) : { status: "none" };
});
const openedSpecDoc = computed(() =>
  openedSpecParsed.value.status === "valid"
    ? specDocument(openedSpecParsed.value.value, openedSpecParsed.value.kind)
    : null,
);
const openedSpecSkillDoc = computed(() =>
  openedSpecDoc.value?.view === "document" ? openedSpecDoc.value : null,
);
const openedSpecFieldDoc = computed(() =>
  openedSpecDoc.value?.view === "fields" ? openedSpecDoc.value : null,
);
const openedSpecTemplateDoc = computed(() =>
  openedSpecDoc.value?.view === "template" ? openedSpecDoc.value : null,
);

function formatTime(iso: string): string {
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? iso : parsed.toLocaleString();
}

/** 记录里 Spec 版本号后面的标注：用户手改过的版本标出来。 */
function specVersionSuffix(version: WorkshopSpecSnapshot): string {
  return version.source === "user" ? ` · ${t("workshop.records.userEdited")}` : "";
}

watch(
  [() => props.projectId, () => builder.value?.agentId, observer.ready, () => storeReady.value],
  () => void ensureRoom(),
  { immediate: true },
);

watch(
  [
    workshopActive,
    () => connection.state,
    () => task.value?.taskId,
    () => builderTarget.value?.agentId,
  ],
  ([active, state, taskId]) => {
    const target = builderTarget.value;
    if (active && state === "connected" && taskId && target) {
      void actionChains.readCatalog(target).catch(() => undefined);
    }
  },
  { immediate: true },
);

watch(
  [
    workshopActive,
    () => connection.state,
    () => task.value?.taskId,
    () => builderChainTarget.value?.agentId,
    () => builderChainTarget.value?.sessionId,
    () => builderChainTarget.value?.branchId,
  ],
  ([active, state, taskId]) => {
    const chain = builderChainTarget.value;
    if (active && state === "connected" && taskId && chain) {
      void actionChains.readHistory(chain).catch(() => undefined);
    }
  },
  { immediate: true },
);

watch(
  () => task.value?.currentNode,
  (node) => {
    // 任务推进（构造 Agent 侧的自动推进）后中间不留在旧对象上。
    if (node) navigateToNode(node);
  },
);

/**
 * 启动顺序（TASK-12b 水合门）：先完成服务端水合（含 localStorage 遗留迁移），
 * 再加载本地状态。倒过来会让 ensureTaskSession 这类即时写落在空镜像上，
 * 水合覆盖后丢失。水合失败（服务端不可达）降级为 localStorage 模式，
 * 行为同旧版，下次挂载自愈。
 */
onMounted(async () => {
  await hydrateWorkshopStore(storage(), props.projectId, {
    readDocuments: readWorkshopDocuments,
    writeDocument: writeWorkshopDocument,
  });
  loadLocalState();
  await repairMissingCaseTurns();
  storeReady.value = true;
});
</script>

<template>
  <section class="workshop-panel" :data-project-id="projectId">
    <p v-if="storeSyncError" class="workshop-sync-error" role="alert">
      {{ t("workshop.syncError", { detail: storeSyncError }) }}
    </p>
    <div v-if="!storeReady" class="workshop-store-loading">
      <h2>{{ t("workshop.title") }}</h2>
      <p class="workshop-muted">{{ t("workshop.storeLoading") }}</p>
    </div>
    <div v-else-if="!builder" class="workshop-empty-builder">
      <h2>{{ t("workshop.title") }}</h2>
      <p>{{ t("workshop.noBuilder") }}</p>
      <p v-if="builderError" class="workshop-error" role="alert">{{ builderError }}</p>
      <UiButton variant="primary" :disabled="creatingBuilder" @click="createBuilder">
        {{ creatingBuilder ? t("workshop.creatingBuilder") : t("workshop.createBuilder") }}
      </UiButton>
    </div>

    <template v-else>
      <header class="workshop-head">
        <div>
          <h2>{{ t("workshop.title") }}</h2>
        </div>
        <div class="workshop-type-picker" role="group" :aria-label="t('workshop.typeLabel')">
          <UiButton variant="primary" size="sm" @click="startTask()">
            {{ t("workshop.newTask") }}
          </UiButton>
          <span class="workshop-type-divider" aria-hidden="true">|</span>
          <UiButton
            v-for="kind in artifactKinds"
            :key="kind"
            variant="secondary"
            size="sm"
            :class="{ 'workshop-kind-active': task?.kind === kind && !kindPending }"
            @click="startTask(kind)"
          >
            {{ t(`workshop.kinds.${kind}`) }}
          </UiButton>
          <UiButton
            variant="ghost"
            size="sm"
            :disabled="recordRows.length === 0 && panelView === 'flow'"
            @click="panelView === 'flow' ? openRecords() : backToFlow()"
          >
            {{ panelView === "flow" ? t("workshop.records.open") : t("workshop.records.back") }}
          </UiButton>
        </div>
      </header>

      <p v-if="roomError && panelView === 'flow'" class="workshop-error" role="alert">
        {{ roomError }}
      </p>
      <p v-if="actionError && panelView === 'flow'" class="workshop-error" role="alert">
        {{ actionError }}
      </p>

      <template v-if="panelView === 'flow'">
        <div v-if="!task" class="workshop-start">
          <h3>{{ t("workshop.start.title") }}</h3>
          <p>{{ t("workshop.chooseType") }}</p>
          <UiButton variant="primary" size="md" @click="startTask()">
            {{ t("workshop.newTask") }}
          </UiButton>
        </div>

        <template v-else>
          <header class="workshop-ide-topbar">
            <div class="workshop-ide-topbar-row">
              <StageStepper
                :nodes="stepperNodes"
                :selectable-keys="selectableNodeKeys"
                :aria-label="t('workshop.progress')"
                compact
                @select="selectNode"
              />
              <UiButton
                v-if="qualityTarget && reviewReached"
                class="workshop-quality-action"
                variant="secondary"
                size="sm"
                @click="qualityDialogOpen = true"
              >
                {{ t("workshop.quality.button") }}
              </UiButton>
              <UiButton
                v-if="currentQualityCheckId"
                class="workshop-quality-action"
                variant="secondary"
                size="sm"
                @click="openQualityCheck(currentQualityCheckId)"
              >
                {{ t("workshop.quality.viewReport") }}
              </UiButton>
              <UiButton
                v-if="evolutionTarget && (reviewReached || viewNode === 'generation')"
                class="workshop-quality-action"
                variant="secondary"
                size="sm"
                @click="evolutionDialogOpen = true"
              >
                {{ t("workshop.evolution.button") }}
              </UiButton>
              <UiButton
                v-if="nextLabel"
                class="workshop-primary-action"
                variant="primary"
                size="sm"
                :disabled="!nextEnabled"
                @click="clickNext"
              >
                {{ nextLabel }}
              </UiButton>
            </div>
            <p v-if="readonlyView" class="workshop-ide-status-line">
              {{ t("workshop.readonlyPast") }}
            </p>
            <p
              v-else-if="task.currentNode === 'testing' && skipWarning"
              class="workshop-ide-status-line workshop-warning"
            >
              {{ t("workshop.testing.skipWarning") }}
            </p>
            <p
              v-else-if="task.invalidateAfterNodeId && viewNode !== 'spec'"
              class="workshop-ide-status-line workshop-warning"
            >
              {{ t("workshop.staleSnapshot") }}
            </p>
          </header>

          <div class="workshop-ide-shell">
            <div ref="workshopGridEl" class="workshop-ide-main">
              <WorkshopColumnResizer
                side="tree"
                :width="workshopTreeWidthRem"
                :min="WORKSHOP_TREE_WIDTH_MIN_REM"
                :max="workshopTreeMaxWidthRem()"
                :step="WORKSHOP_COLUMN_WIDTH_STEP_REM"
                @preview="previewWorkshopTreeWidth"
                @commit="setWorkshopTreeWidth"
                @cancel="cancelWorkshopTreeWidthPreview"
                @reset="resetWorkshopTreeWidth"
              />
              <WorkshopColumnResizer
                side="chat"
                :width="workshopChatWidthRem"
                :min="WORKSHOP_CHAT_WIDTH_MIN_REM"
                :max="workshopChatMaxWidthRem()"
                :step="WORKSHOP_COLUMN_WIDTH_STEP_REM"
                @preview="previewWorkshopChatWidth"
                @commit="setWorkshopChatWidth"
                @cancel="cancelWorkshopChatWidthPreview"
                @reset="resetWorkshopChatWidth"
              />
              <aside class="workshop-ide-artifacts" :aria-label="t('workshop.ide.artifacts')">
                <h3 class="workshop-ide-artifacts-title">{{ t("workshop.ide.artifacts") }}</h3>
                <WorkshopArtifactTree
                  :nodes="artifactTree"
                  :selected-id="selectedArtifactId"
                  @select="selectArtifact"
                />
              </aside>

              <section class="workshop-main-pane">
                <div v-if="isPeekingArtifact" class="workshop-peek-banner" role="status">
                  <span class="workshop-peek-badge">{{ t("workshop.ide.previewBadge") }}</span>
                  <span class="workshop-peek-label">{{
                    selectedArtifact?.labelKey
                      ? t(selectedArtifact.labelKey)
                      : selectedArtifact?.label
                  }}</span>
                  <UiButton size="xs" variant="ghost" @click="backToStageDefault">
                    {{ t("workshop.ide.backToTrace") }}
                  </UiButton>
                </div>
                <template v-if="selectedArtifact?.kind === 'spec'">
                  <h3>{{ t("workshop.spec.title") }}</h3>
                  <p v-if="derived.spec.status === 'none'" class="workshop-muted">
                    {{ t("workshop.spec.empty") }}
                  </p>
                  <template v-else-if="derived.spec.status === 'invalid'">
                    <p class="workshop-error" role="alert">
                      {{ t("workshop.spec.invalid", { error: derived.spec.error }) }}
                    </p>
                    <pre>{{ derived.spec.raw }}</pre>
                  </template>
                  <template v-else-if="specSkillDoc">
                    <!-- Skill 的 Spec 是一份文档：标题 + 标识 + 渲染后的 Markdown 正文，不展示 JSON。 -->
                    <template v-if="editingSpec">
                      <div class="workshop-spec-form">
                        <label>
                          <span>{{ t("workshop.spec.field.title") }}</span>
                          <UiTextField v-model="specForm.title" />
                        </label>
                        <label>
                          <span>{{ t("workshop.spec.field.namespace") }}</span>
                          <UiTextField v-model="specForm.namespace" />
                        </label>
                        <label>
                          <span>{{ t("workshop.spec.field.name") }}</span>
                          <UiTextField v-model="specForm.name" />
                        </label>
                        <label>
                          <span>{{ t("workshop.spec.field.version") }}</span>
                          <UiTextField v-model="specForm.version" />
                        </label>
                        <label>
                          <span>{{ t("workshop.spec.field.key") }}</span>
                          <UiTextField v-model="specForm.key" />
                        </label>
                        <label class="workshop-spec-form-wide">
                          <span>{{ t("workshop.spec.field.description") }}</span>
                          <textarea
                            v-model="specForm.description"
                            rows="2"
                            class="workshop-editor"
                          />
                        </label>
                        <label class="workshop-spec-form-wide">
                          <span>{{ t("workshop.spec.field.body") }}</span>
                          <textarea
                            v-model="specForm.body"
                            class="workshop-editor workshop-spec-body-editor"
                            rows="18"
                            spellcheck="false"
                          />
                        </label>
                      </div>
                    </template>
                    <template v-else>
                      <article class="workshop-spec-doc">
                        <header class="workshop-spec-doc-head">
                          <h4>{{ specSkillDoc?.title }}</h4>
                          <p v-if="specSkillDoc?.identity" class="workshop-spec-identity">
                            {{ specSkillDoc.identity }}
                          </p>
                          <p v-if="specSkillDoc?.tags.length" class="workshop-spec-identity">
                            {{ specSkillDoc.tags.join(" · ") }}
                          </p>
                        </header>
                        <p v-if="specSkillDoc?.description" class="workshop-spec-lead">
                          {{ specSkillDoc.description }}
                        </p>
                        <!-- markdown-it 已关闭原始 HTML 并限制链接协议（与聊天消息同一套）。 -->
                        <div
                          class="markdown-body"
                          v-html="renderMarkdown(specSkillDoc?.body ?? '')"
                        />
                      </article>
                    </template>
                    <p v-if="specEditError" class="workshop-error">{{ specEditError }}</p>
                    <div v-if="!readonlyView" class="workshop-inline-actions">
                      <UiButton
                        v-if="!editingSpec"
                        variant="secondary"
                        size="sm"
                        @click="beginEditSpec"
                        >{{ t("workshop.spec.edit") }}</UiButton
                      >
                      <template v-else>
                        <UiButton variant="primary" size="sm" @click="saveSpecEdit">{{
                          t("workshop.spec.save")
                        }}</UiButton>
                        <UiButton variant="ghost" size="sm" @click="cancelEditSpec">{{
                          t("common.cancel")
                        }}</UiButton>
                      </template>
                    </div>
                  </template>
                  <template v-else-if="specFieldDoc">
                    <!-- Operation 没有大段正文：字段表 + 输入输出例子。 -->
                    <template v-if="editingSpec">
                      <div class="workshop-spec-form">
                        <label>
                          <span>{{ t("workshop.spec.field.title") }}</span>
                          <UiTextField v-model="specForm.title" />
                        </label>
                        <label>
                          <span>{{ t("workshop.spec.field.namespace") }}</span>
                          <UiTextField v-model="specForm.namespace" />
                        </label>
                        <label>
                          <span>{{ t("workshop.spec.field.name") }}</span>
                          <UiTextField v-model="specForm.name" />
                        </label>
                        <label>
                          <span>{{ t("workshop.spec.field.version") }}</span>
                          <UiTextField v-model="specForm.version" />
                        </label>
                        <label>
                          <span>{{ t("workshop.spec.field.key") }}</span>
                          <UiTextField v-model="specForm.key" />
                        </label>
                        <label class="workshop-spec-form-wide">
                          <span>{{ t("workshop.spec.field.summary") }}</span>
                          <textarea
                            v-model="specForm.description"
                            rows="2"
                            class="workshop-editor"
                          />
                        </label>
                      </div>
                    </template>
                    <template v-else>
                      <article class="workshop-spec-doc">
                        <header class="workshop-spec-doc-head">
                          <h4>{{ specFieldDoc.title }}</h4>
                          <p v-if="specFieldDoc.identity" class="workshop-spec-identity">
                            {{ specFieldDoc.identity }}
                          </p>
                        </header>
                        <dl class="workshop-spec-fields">
                          <template v-for="field in specFieldDoc.fields" :key="field.key">
                            <dt>{{ field.label }}</dt>
                            <dd>{{ field.value || "—" }}</dd>
                          </template>
                        </dl>
                        <div class="workshop-spec-example">
                          <h4>{{ t("workshop.spec.example") }}</h4>
                          <pre class="workshop-code">{{ specFieldDoc.example.input }}</pre>
                          <p class="workshop-spec-arrow">→</p>
                          <pre class="workshop-code">{{ specFieldDoc.example.output }}</pre>
                        </div>
                      </article>
                    </template>
                    <p v-if="specEditError" class="workshop-error">{{ specEditError }}</p>
                    <div v-if="!readonlyView" class="workshop-inline-actions">
                      <UiButton
                        v-if="!editingSpec"
                        variant="secondary"
                        size="sm"
                        @click="beginEditSpec"
                        >{{ t("workshop.spec.edit") }}</UiButton
                      >
                      <template v-else>
                        <UiButton variant="primary" size="sm" @click="saveSpecEdit">{{
                          t("workshop.spec.save")
                        }}</UiButton>
                        <UiButton variant="ghost" size="sm" @click="cancelEditSpec">{{
                          t("common.cancel")
                        }}</UiButton>
                      </template>
                    </div>
                  </template>
                  <template v-else-if="specAppDoc">
                    <article class="workshop-spec-doc">
                      <header class="workshop-spec-doc-head">
                        <h4>{{ specAppDoc.title }}</h4>
                        <p v-if="specAppDoc.design.entry" class="workshop-spec-identity">
                          {{ specAppDoc.design.entry }}
                        </p>
                      </header>
                      <p v-if="specAppDoc.design.description" class="workshop-spec-lead">
                        {{ specAppDoc.design.description }}
                      </p>
                      <dl class="workshop-spec-fields">
                        <dt>{{ t("workshop.spec.app.purpose") }}</dt>
                        <dd>{{ specAppDoc.design.purpose || "—" }}</dd>
                        <template v-if="specAppDoc.design.pages.length">
                          <dt>{{ t("workshop.spec.app.pages") }}</dt>
                          <dd>{{ specAppDoc.design.pages.join(" · ") }}</dd>
                        </template>
                        <template v-if="specAppDoc.design.interactions.length">
                          <dt>{{ t("workshop.spec.app.interactions") }}</dt>
                          <dd>{{ specAppDoc.design.interactions.join(" · ") }}</dd>
                        </template>
                        <template v-if="specAppDoc.design.deliverables.length">
                          <dt>{{ t("workshop.spec.app.deliverables") }}</dt>
                          <dd>{{ specAppDoc.design.deliverables.join(" · ") }}</dd>
                        </template>
                      </dl>
                      <TemplatePreview :model="specAppDoc.model" />
                    </article>
                    <p v-if="specEditError" class="workshop-error">{{ specEditError }}</p>
                    <div v-if="!readonlyView" class="workshop-inline-actions">
                      <UiButton
                        v-if="!editingSpec"
                        variant="secondary"
                        size="sm"
                        @click="beginEditSpec"
                        >{{ t("workshop.spec.edit") }}</UiButton
                      >
                      <template v-else>
                        <UiButton variant="primary" size="sm" @click="saveSpecEdit">{{
                          t("workshop.spec.save")
                        }}</UiButton>
                        <UiButton variant="ghost" size="sm" @click="cancelEditSpec">{{
                          t("common.cancel")
                        }}</UiButton>
                      </template>
                    </div>
                  </template>
                  <template v-else-if="specTemplateDoc">
                    <!-- Agent 模板与 Skill/Operation 同一形态：结构化预览 + 分字段编辑
                       （标题/描述/系统提示词可改，成员列表只读——改成员让构造 Agent 重挑）。 -->
                    <template v-if="editingSpec">
                      <div class="workshop-spec-form">
                        <label>
                          <span>{{ t("workshop.spec.field.title") }}</span>
                          <UiTextField v-model="specForm.title" />
                        </label>
                        <label class="workshop-spec-form-wide">
                          <span>{{ t("workshop.spec.field.description") }}</span>
                          <textarea
                            v-model="specForm.description"
                            rows="2"
                            class="workshop-editor"
                          />
                        </label>
                        <label class="workshop-spec-form-wide">
                          <span>{{ t("workshop.spec.field.systemPrompt") }}</span>
                          <textarea
                            v-model="specForm.body"
                            rows="10"
                            class="workshop-editor workshop-spec-body-editor"
                          />
                        </label>
                      </div>
                    </template>
                    <template v-else>
                      <TemplatePreview :model="specTemplateDoc.model" />
                    </template>
                    <p v-if="specEditError" class="workshop-error">{{ specEditError }}</p>
                    <div v-if="!readonlyView" class="workshop-inline-actions">
                      <UiButton
                        v-if="!editingSpec"
                        variant="secondary"
                        size="sm"
                        @click="beginEditSpec"
                        >{{ t("workshop.spec.edit") }}</UiButton
                      >
                      <template v-else>
                        <UiButton variant="primary" size="sm" @click="saveSpecEdit">{{
                          t("workshop.spec.save")
                        }}</UiButton>
                        <UiButton variant="ghost" size="sm" @click="cancelEditSpec">{{
                          t("common.cancel")
                        }}</UiButton>
                      </template>
                    </div>
                  </template>
                  <pre v-else class="workshop-code">{{ derived.spec.raw }}</pre>
                </template>

                <template v-else-if="selectedArtifact?.kind === 'agent-template'">
                  <h3>{{ t("workshop.review.title") }}</h3>
                  <p v-if="hitlWaiting" class="workshop-warning">
                    {{ t("workshop.review.waitingOtherHitl") }}
                  </p>
                  <div class="workshop-review-stage" data-testid="review-stage">
                    <span class="workshop-review-stage-label">{{
                      t(`workshop.review.stage.${reviewStage}`)
                    }}</span>
                    <UiButton
                      v-if="!readonlyView && task.reviewActionRequested && reviewStage !== 'done'"
                      variant="ghost"
                      size="xs"
                      @click="retryReviewAction"
                      >{{ t("workshop.review.stage.retry") }}</UiButton
                    >
                  </div>
                  <TemplatePreview v-if="reviewTemplateModel" :model="reviewTemplateModel" />
                  <p v-else class="workshop-muted">{{ t("workshop.review.noTemplate") }}</p>
                  <div
                    v-if="!readonlyView && (task.kind === 'agent_template' || task.kind === 'app')"
                    class="workshop-review-action"
                  >
                    <label class="workshop-review-name">
                      <span class="workshop-review-name-label">{{
                        t("workshop.review.agentNameLabel")
                      }}</span>
                      <UiTextField
                        ref="agentNameInput"
                        v-model="agentName"
                        :placeholder="t('workshop.review.agentName')"
                        @input="
                          agentNameDirty = true;
                          agentNameError = '';
                        "
                      />
                      <span class="workshop-review-name-hint">{{
                        t("workshop.review.agentNameHint")
                      }}</span>
                      <span v-if="agentNameError" class="workshop-error" role="alert">{{
                        agentNameError
                      }}</span>
                    </label>
                  </div>
                </template>

                <template v-else-if="selectedArtifact?.kind === 'file'">
                  <h3>{{ selectedArtifact.label }}</h3>
                  <p v-if="fileLoading" class="workshop-muted">{{ t("common.loading") }}</p>
                  <p v-if="fileError" class="workshop-error">{{ fileError }}</p>
                  <div>
                    <textarea
                      v-if="editingFile"
                      v-model="fileDraft"
                      class="workshop-editor"
                      rows="18"
                      spellcheck="false"
                    />
                    <article
                      v-else-if="selectedArtifact.format === 'markdown'"
                      class="workshop-markdown-file"
                    >
                      <div class="markdown-body" v-html="renderMarkdown(fileContent)" />
                    </article>
                    <pre v-else class="workshop-code">{{ fileContent }}</pre>
                  </div>
                  <div v-if="canEditFile" class="workshop-inline-actions">
                    <UiButton
                      v-if="!editingFile"
                      variant="secondary"
                      size="sm"
                      @click="beginEditFile"
                      >{{ t("workshop.review.editFile") }}</UiButton
                    >
                    <template v-else>
                      <UiButton variant="primary" size="sm" @click="saveFileEdit">{{
                        t("workshop.review.saveFile")
                      }}</UiButton>
                      <UiButton variant="ghost" size="sm" @click="editingFile = false">{{
                        t("common.cancel")
                      }}</UiButton>
                    </template>
                    <UiButton
                      v-if="task.invalidateAfterNodeId"
                      variant="secondary"
                      size="sm"
                      @click="requestRevalidation"
                      >{{ t("workshop.review.revalidate") }}</UiButton
                    >
                  </div>
                  <p v-if="selectedArtifact.format === 'unknown'" class="workshop-muted">
                    {{ t("workshop.ide.unknownFormat") }}
                  </p>
                </template>

                <template v-else-if="selectedArtifact?.kind === 'validation'">
                  <h3>{{ t("workshop.generation.title") }}</h3>
                  <div v-if="derived.validation.passed" class="workshop-success">
                    {{ t("workshop.generation.passed") }}
                  </div>
                  <div v-if="derived.validation.failed" class="workshop-error">
                    {{ t("workshop.generation.failed", { n: derived.validation.attempts }) }}
                  </div>
                  <div class="workshop-live-list">
                    <NodeRow
                      v-for="node in derived.taskNodes"
                      :key="node.id"
                      :node="node"
                      :project-id="projectId"
                    />
                    <p v-if="derived.taskNodes.length === 0" class="workshop-muted">
                      {{ t("workshop.generation.empty") }}
                    </p>
                  </div>
                  <section class="workshop-checks">
                    <h4>{{ t("workshop.generation.checks") }}</h4>
                    <p v-if="!derived.validation.attempted" class="workshop-muted">
                      {{ t("workshop.generation.noChecks") }}
                    </p>
                    <ul v-else>
                      <li
                        v-for="check in derived.validation.checks"
                        :key="check.name"
                        :class="check.ok ? 'workshop-check-pass' : 'workshop-check-fail'"
                      >
                        <strong>{{ check.ok ? "✓" : "✕" }} {{ check.name }}</strong>
                        <span>{{ check.detail }}</span>
                      </li>
                    </ul>
                  </section>
                </template>

                <template v-else-if="selectedArtifact?.kind === 'testing'">
                  <header class="workshop-trace-head">
                    <span v-if="!tracePinnedToCase && traceDisplay" class="workshop-trace-live">{{
                      t("workshop.testing.traceLive")
                    }}</span>
                    <span
                      v-if="tracePinnedToCase && pinnedRanIndex >= 0"
                      class="workshop-trace-nav"
                    >
                      <UiButton
                        size="xs"
                        variant="ghost"
                        :disabled="pinnedRanIndex === 0"
                        :aria-label="t('workshop.testing.tracePrevCase')"
                        @click="stepPinnedCase(-1)"
                        >‹</UiButton
                      >
                      <span class="workshop-trace-nav-label">{{
                        t("workshop.testing.traceCasePosition", {
                          n: pinnedRanIndex + 1,
                          total: ranCases.length,
                        })
                      }}</span>
                      <UiButton
                        size="xs"
                        variant="ghost"
                        :disabled="pinnedRanIndex >= ranCases.length - 1"
                        :aria-label="t('workshop.testing.traceNextCase')"
                        @click="stepPinnedCase(1)"
                        >›</UiButton
                      >
                    </span>
                    <UiButton
                      v-if="tracePinnedToCase"
                      size="xs"
                      variant="ghost"
                      @click="selectedCaseId = ''"
                      >{{ t("workshop.testing.traceBackToLive") }}</UiButton
                    >
                  </header>
                  <TurnCard
                    v-if="traceDisplay && roomId"
                    :room-id="roomId"
                    :project-id="projectId"
                    :turn="traceDisplay.turn"
                    :detail="traceDisplay"
                    :agent-display-name="testTarget?.agentName"
                    :default-expanded="true"
                  />
                  <p v-else class="workshop-muted">{{ t("workshop.testing.noTrace") }}</p>
                </template>

                <template v-else-if="selectedArtifact?.kind === 'delivery'">
                  <h3>{{ t("workshop.delivery.title") }}</h3>
                  <dl class="workshop-summary">
                    <div>
                      <dt>{{ t("workshop.delivery.package") }}</dt>
                      <dd>
                        {{ packageInfo?.namespace }}.{{ packageInfo?.name }}@{{
                          packageInfo?.version
                        }}
                      </dd>
                    </div>
                    <div v-if="derived.artifacts.savedTemplate">
                      <dt>{{ t("workshop.delivery.template") }}</dt>
                      <dd>
                        {{ derived.artifacts.savedTemplate.template_id }} · r{{
                          derived.artifacts.savedTemplate.revision
                        }}
                      </dd>
                    </div>
                    <div v-if="derived.artifacts.createdAgent">
                      <dt>{{ t("workshop.delivery.agent") }}</dt>
                      <dd>{{ derived.artifacts.createdAgent.agent_id }}</dd>
                    </div>
                    <div>
                      <dt>{{ t("workshop.delivery.tests") }}</dt>
                      <dd>{{ cases.length }}</dd>
                    </div>
                  </dl>
                  <div class="workshop-delivery-actions">
                    <UiButton
                      variant="primary"
                      :disabled="!exportTarget || downloadBusy"
                      @click="downloadExport"
                    >
                      {{
                        downloadBusy
                          ? t("workshop.delivery.downloading")
                          : t("workshop.delivery.download")
                      }}
                    </UiButton>
                    <UiButton
                      v-if="hubUploadAvailable"
                      variant="secondary"
                      :disabled="hubPublishBusy || hubStatus?.configured !== true"
                      :title="
                        hubStatus?.configured === true
                          ? undefined
                          : t('workshop.delivery.hubNotConfiguredHint')
                      "
                      @click="uploadToHub"
                    >
                      {{
                        hubPublishBusy
                          ? t("workshop.delivery.hubUploading")
                          : t("workshop.delivery.uploadToHub")
                      }}
                    </UiButton>
                  </div>
                  <div v-if="hubPublishResult" class="workshop-delivery-hub-result">
                    <p>
                      {{
                        hubPublishResult.already_registered
                          ? t("workshop.delivery.hubAlreadyRegistered")
                          : t("workshop.delivery.hubUploaded")
                      }}
                    </p>
                    <p class="workshop-muted">
                      {{ hubPublishResult.namespace }}.{{ hubPublishResult.name }}@{{
                        hubPublishResult.version
                      }}
                      · sha256 {{ hubPublishResult.sha256.slice(0, 16) }}… ·
                      <a :href="hubPublishResult.hub_page_url" target="_blank" rel="noopener">
                        {{ t("workshop.delivery.hubOpenPage") }}
                      </a>
                    </p>
                  </div>
                  <p v-if="hubPublishError" class="workshop-error" role="alert">
                    {{ hubPublishError }}
                  </p>
                  <p class="workshop-muted">{{ t("workshop.delivery.installedNote") }}</p>
                </template>

                <template v-else>
                  <p class="workshop-muted">{{ t("workshop.ide.noSelection") }}</p>
                </template>
              </section>

              <aside class="workshop-ide-chat" :aria-label="t('workshop.roomName')">
                <WorkshopAgentTargetBar
                  :builder-agent-id="builder?.agentId ?? ''"
                  :builder-agent-name="builder?.agentName ?? ''"
                  :test-agent-id="testTarget?.agentId ?? ''"
                  :test-agent-name="testTarget?.agentName ?? ''"
                  :targets="chatTargets"
                  @select="selectChatTarget"
                />
                <ChatPanel
                  v-if="roomId"
                  class="workshop-ide-chat-panel"
                  :project-id="projectId"
                  :room-id="roomId"
                  :before-send="prepareWorkshopChatSend"
                  :selected-targets="chatTargets"
                  :focus-agent-id="chatFocusAgentId"
                  :hide-target-menu="true"
                  @update:selected-targets="chatTargets = $event"
                />
              </aside>
            </div>

            <WorkshopTestCasesPanel
              :collapsed="testPanelCollapsed"
              :height-rem="testPanelHeightRem"
              :cases="cases"
              :selected-case-id="selectedCaseId"
              :testing-busy="testingBusy"
              :testing-error="testingError"
              :test-target-available="Boolean(testTarget)"
              :testing-active="task.currentNode === 'testing'"
              :test-agent-creating="testAgentCreating"
              :show-env-prepare-hint="showEnvPrepareHint"
              :env-ready="envReady"
              :env-mounts="envMounts"
              :prepare-env-busy="prepareEnvBusy"
              :evolution-enabled="Boolean(evolutionTarget)"
              :evolution-tasks="evolutionTaskRows"
              :unlinked-evolution-tasks="unlinkedEvolutionTaskRows"
              :evolution-versions="evolutionVersions"
              :selected-evolution-version="selectedEvolutionVersion"
              :mounted-evolution-version="mountedVersionAuthority ?? ''"
              :retested-versions="evolutionRetestedVersions"
              :evolution-running="evolutionRunning"
              :evolution-rerun-busy="evolutionRerunBusy"
              :evolution-notice="evolutionNotice"
              :evolution-error="evolutionError"
              @toggle-collapse="toggleTestPanel"
              @update-height="testPanelHeightRem = $event"
              @update-case="updateCaseContent"
              @select-case="onSelectTestCase"
              @add-case="addCase"
              @remove-case="removeCase"
              @upload-cases="uploadCases"
              @run-tests="runTests"
              @prepare-env="prepareTestEnv"
              @select-evolution-version="selectEvolutionVersion"
              @open-evolution-task="openEvolutionTask"
              @mount-rerun="mountSelectedVersionAndRerun"
              @open-retest-round="openEvolutionRetestRound"
              @link-evolution-task="linkEvolutionTask"
              @unlink-evolution-task="unlinkEvolutionTask"
              @dismiss-evolution-notice="dismissEvolutionNotice"
            />
          </div>
        </template>
      </template>

      <!-- 记录列表：做过的每个能力一条，只读。 -->
      <section v-else-if="panelView === 'records'" class="workshop-records">
        <h3>{{ t("workshop.records.title") }}</h3>
        <p v-if="recordRows.length === 0" class="workshop-muted">
          {{ t("workshop.records.empty") }}
        </p>
        <ul v-else class="workshop-record-list">
          <li v-for="row in recordRows" :key="row.task.taskId">
            <div class="workshop-record-row">
              <button
                type="button"
                class="workshop-record-resume"
                :data-task-id="row.task.taskId"
                @click="openRecord(row.task.taskId)"
              >
                <span class="workshop-record-main">
                  <strong>{{ row.title }}</strong>
                  <span class="workshop-record-meta">
                    {{ t(`workshop.kinds.${row.task.kind}`) }}
                    ·
                    {{
                      t("workshop.records.reached", {
                        node: t(`workshop.nodes.${row.task.furthestNode}`),
                      })
                    }}
                    <template v-if="row.specCount">· Spec ×{{ row.specCount }}</template>
                    <template v-if="row.fileCount">
                      · {{ t("workshop.records.fileCount", { n: row.fileCount }) }}
                    </template>
                  </span>
                </span>
                <span class="workshop-record-side">
                  <span
                    :class="
                      row.task.deliveryFinished ? 'workshop-record-done' : 'workshop-record-active'
                    "
                    >{{
                      row.task.deliveryFinished
                        ? t("workshop.records.finished")
                        : t("workshop.records.current")
                    }}</span
                  >
                  <time>{{ formatTime(row.task.updatedAt) }}</time>
                </span>
              </button>
              <button
                type="button"
                class="workshop-record-replay-button"
                @click="openRecordHistory(row.task.taskId)"
              >
                {{ t("workshop.records.replay") }}
              </button>
            </div>
          </li>
        </ul>
      </section>

      <!-- 记录详情：回看当时的 Spec、文件、校验、安装回执、测试结果。 -->
      <section v-else class="workshop-record-detail">
        <template v-if="openedRecord && openedSnapshots">
          <header class="workshop-record-detail-head">
            <div>
              <h3>{{ displayTaskTitle(openedRecord) }}</h3>
              <p class="workshop-muted">
                {{ t(`workshop.kinds.${openedRecord.kind}`) }}
                ·
                {{ t("workshop.records.startedAt", { time: formatTime(openedRecord.startedAt) }) }}
                ·
                {{
                  t("workshop.records.reached", {
                    node: t(`workshop.nodes.${openedRecord.furthestNode}`),
                  })
                }}
              </p>
            </div>
          </header>

          <div class="workshop-record-grid">
            <section class="workshop-record-card workshop-record-card-wide">
              <h4>{{ t("workshop.records.spec") }}</h4>
              <p v-if="!openedSpec" class="workshop-muted">
                {{ t("workshop.records.specEmpty") }}
              </p>
              <template v-else>
                <div v-if="openedSpecVersions.length > 1" class="workshop-record-tabs">
                  <span class="workshop-muted">{{
                    t("workshop.records.specVersions", { n: openedSpecVersions.length })
                  }}</span>
                  <button
                    v-for="(version, index) in openedSpecVersions"
                    :key="version.id"
                    type="button"
                    :class="{ 'workshop-record-tab-active': openedSpec?.id === version.id }"
                    @click="recordSpecIndex = index"
                  >
                    v{{ index + 1 }}{{ specVersionSuffix(version) }}
                  </button>
                </div>
                <article v-if="openedSpecSkillDoc" class="workshop-spec-doc">
                  <header class="workshop-spec-doc-head">
                    <h5>{{ openedSpecSkillDoc.title }}</h5>
                    <p v-if="openedSpecSkillDoc.identity" class="workshop-spec-identity">
                      {{ openedSpecSkillDoc.identity }}
                    </p>
                  </header>
                  <div class="markdown-body" v-html="renderMarkdown(openedSpecSkillDoc.body)" />
                </article>
                <article v-else-if="openedSpecFieldDoc" class="workshop-spec-doc">
                  <header class="workshop-spec-doc-head">
                    <h5>{{ openedSpecFieldDoc.title }}</h5>
                    <p v-if="openedSpecFieldDoc.identity" class="workshop-spec-identity">
                      {{ openedSpecFieldDoc.identity }}
                    </p>
                  </header>
                  <dl class="workshop-spec-fields">
                    <template v-for="field in openedSpecFieldDoc.fields" :key="field.key">
                      <dt>{{ field.label }}</dt>
                      <dd>{{ field.value || "—" }}</dd>
                    </template>
                  </dl>
                </article>
                <TemplatePreview
                  v-else-if="openedSpecTemplateDoc"
                  :model="openedSpecTemplateDoc.model"
                />
                <pre v-else class="workshop-code">{{ openedSpec.raw }}</pre>
              </template>
            </section>

            <section class="workshop-record-card">
              <h4>{{ t("workshop.records.validations") }}</h4>
              <p v-if="openedSnapshots.validations.length === 0" class="workshop-muted">
                {{ t("workshop.records.validationsEmpty") }}
              </p>
              <ul v-else class="workshop-record-checks">
                <li v-for="item in openedSnapshots.validations" :key="item.id">
                  <span :class="item.passed ? 'workshop-check-pass' : 'workshop-check-fail'">
                    {{ item.passed ? "✓" : "✕" }}
                    {{ t("workshop.note.attempt", { n: item.attempt }) }}
                  </span>
                  <span class="workshop-muted">{{ formatTime(item.createdAt) }}</span>
                  <ul>
                    <li v-for="check in item.checks" :key="check.name">
                      {{ check.ok ? "✓" : "✕" }} {{ check.name }}
                      <span class="workshop-muted">{{ check.detail }}</span>
                    </li>
                  </ul>
                </li>
              </ul>
            </section>

            <section class="workshop-record-card">
              <h4>{{ t("workshop.records.install") }}</h4>
              <p v-if="openedSnapshots.installReceipts.length === 0" class="workshop-muted">
                {{ t("workshop.records.installEmpty") }}
              </p>
              <ul v-else class="workshop-record-receipts">
                <li v-for="(receipt, index) in openedSnapshots.installReceipts" :key="index">
                  <code>{{ receipt.full_name }}@{{ receipt.version }}</code>
                  <span class="workshop-muted">{{
                    receipt.already_installed
                      ? t("workshop.records.installReused")
                      : t("workshop.records.installFresh")
                  }}</span>
                </li>
              </ul>
            </section>

            <section class="workshop-record-card">
              <h4>{{ t("workshop.records.tests") }}</h4>
              <p v-if="openedSnapshots.testRounds.length === 0" class="workshop-muted">
                {{ t("workshop.records.testsEmpty") }}
              </p>
              <ul v-else class="workshop-record-tests">
                <li v-for="(round, index) in openedSnapshots.testRounds" :key="round.id">
                  <strong>{{ t("workshop.records.testsRound", { n: index + 1 }) }}</strong>
                  <span class="workshop-muted">
                    {{ t("workshop.records.caseCount", { n: round.cases.length }) }}
                    · {{ formatTime(round.createdAt) }}
                  </span>
                  <ul>
                    <!-- 记录里可能存着旧格式的用例（分五列、带自动判定），这里只显示正文。 -->
                    <li v-for="(raw, caseIndex) in round.cases" :key="caseIndex">
                      <span
                        v-if="coerceTestCase(raw, caseIndex)?.turnId"
                        class="workshop-case-ran-mark"
                        >{{ t("workshop.testing.ran") }}</span
                      >
                      <span class="workshop-record-case">{{
                        coerceTestCase(raw, caseIndex)?.content
                      }}</span>
                    </li>
                  </ul>
                </li>
              </ul>
            </section>

            <section class="workshop-record-card">
              <h4>{{ t("workshop.records.files") }}</h4>
              <p v-if="openedSnapshots.fileVersions.length === 0" class="workshop-muted">
                {{ t("workshop.records.filesEmpty") }}
              </p>
              <details
                v-for="(file, index) in openedSnapshots.fileVersions"
                :key="file.id ?? index"
                class="workshop-record-file"
              >
                <summary>
                  <code>{{ file.path }}</code>
                  <span class="workshop-muted">{{ formatTime(file.createdAt) }}</span>
                </summary>
                <pre class="workshop-code">{{ file.content }}</pre>
              </details>
            </section>

            <section class="workshop-record-card workshop-record-card-wide">
              <h4>{{ t("workshop.records.replay") }}</h4>
              <WorkshopRecordReplay
                v-if="builder"
                :project-id="projectId"
                :room-id="roomId"
                :agent-id="builder.agentId"
                :agent-display-name="builder.agentName"
                :session-id="openedRecord.sessionId ?? null"
              />
              <p v-else class="workshop-muted">{{ t("workshop.records.replayNoBuilder") }}</p>
            </section>
          </div>
        </template>
        <p v-else class="workshop-muted">{{ t("workshop.records.notFound") }}</p>
      </section>
    </template>

    <WorkshopQualityDialog
      v-if="qualityDialogOpen && qualityTarget"
      :ability="qualityTarget.ability"
      :ability-version="qualityTarget.version"
      :draft-id="qualityTarget.draftId"
      :skill="qualityTarget.skill"
      :project-id="props.projectId"
      @close="qualityDialogOpen = false"
      @created="openCreatedQualityCheck"
    />
    <WorkshopEvolutionDialog
      v-if="evolutionDialogOpen && evolutionTarget"
      :ability-full-name="evolutionTarget"
      :test-turn-ids="ranTestTurnIds"
      :read-turn-detail="readTestTurnDetail"
      @created="onEvolutionCreated"
      @close="evolutionDialogOpen = false"
    />
  </section>
</template>

<style scoped>
.workshop-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  padding: var(--spacing-2) var(--spacing-3);
  gap: var(--spacing-2);
  overflow: hidden;
}

.workshop-empty-builder,
.workshop-start {
  margin: auto;
  max-width: 34rem;
  text-align: center;
}

.workshop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-2);
  flex-shrink: 0;
}

.workshop-head h2 {
  margin: 0;
  font-size: var(--font-ui-body);
  font-weight: 600;
  line-height: var(--leading-tight);
}

.workshop-muted {
  color: var(--color-text-muted);
  font-size: var(--font-ui-note);
}

.workshop-type-picker,
.workshop-inline-actions {
  display: flex;
  align-items: center;
  gap: var(--spacing-2);
  flex-wrap: wrap;
}

.workshop-kind-active {
  border-color: var(--color-action);
}

.workshop-error {
  color: var(--color-danger);
}

.workshop-warning {
  color: var(--color-warn);
}

.workshop-endpoint-note {
  margin: 0;
  color: var(--color-text-muted);
  font-size: var(--font-ui-note);
}

/* Spec 文档：标题 + 标识 + 渲染后的 Markdown 正文 */
.workshop-spec-doc {
  max-width: 46rem;
}

.workshop-spec-doc-head h4 {
  margin: 0;
  font-size: var(--font-ui-eyebrow);
  font-weight: 600;
}

.workshop-spec-identity,
.workshop-spec-lead {
  margin: 0.25rem 0 0;
}

.workshop-spec-identity {
  color: var(--color-text-muted);
  font-size: var(--font-ui-note);
  overflow-wrap: anywhere;
}

.workshop-spec-lead {
  font-size: var(--font-ui-body);
}

/* 正文按 Markdown 渲染。聊天里的同名样式是 scoped 的，这里要自己写一份；
   写法照 entry-content.vue（UnoCSS preflight 会重置列表样式，需恢复）。 */
.workshop-spec-doc :deep(.markdown-body) {
  margin-top: var(--spacing-3);
}

.workshop-spec-doc :deep(.markdown-body > :first-child) {
  margin-top: 0;
}

.workshop-spec-doc :deep(.markdown-body p) {
  margin: 0.25rem 0;
}

.workshop-spec-doc :deep(.markdown-body h1),
.workshop-spec-doc :deep(.markdown-body h2),
.workshop-spec-doc :deep(.markdown-body h3),
.workshop-spec-doc :deep(.markdown-body h4) {
  font-weight: 600;
  margin: 0.75rem 0 0.25rem;
}

.workshop-spec-doc :deep(.markdown-body h1) {
  font-size: 1.125rem;
}

.workshop-spec-doc :deep(.markdown-body h2) {
  font-size: 1rem;
}

.workshop-spec-doc :deep(.markdown-body h3),
.workshop-spec-doc :deep(.markdown-body h4) {
  font-size: 0.9375rem;
}

.workshop-spec-doc :deep(.markdown-body ul) {
  margin: 0.25rem 0;
  padding-left: 1.25rem;
  list-style-type: disc;
}

.workshop-spec-doc :deep(.markdown-body ol) {
  margin: 0.25rem 0;
  padding-left: 1.25rem;
  list-style-type: decimal;
}

.workshop-spec-doc :deep(.markdown-body li) {
  margin: 0.125rem 0;
}

.workshop-spec-doc :deep(.markdown-body pre) {
  background: var(--color-surface-2);
  padding: 0.25rem 0.5rem;
  border-radius: var(--radius-md);
  overflow-x: auto;
}

.workshop-spec-doc :deep(.markdown-body code) {
  background: var(--color-surface-2);
  border-radius: var(--radius-md);
  padding: 0 0.25rem;
  font-family: var(--font-ui-code);
  font-size: var(--font-ui-note);
}

.workshop-spec-doc :deep(.markdown-body pre code) {
  background: transparent;
  padding: 0;
}

.workshop-spec-doc :deep(.markdown-body blockquote) {
  margin: 0.25rem 0;
  padding-left: 0.5rem;
  border-left: 3px solid var(--color-border);
}

.workshop-spec-doc :deep(.markdown-body a) {
  text-decoration: underline;
}

.workshop-spec-doc :deep(.markdown-body table) {
  border-collapse: collapse;
  margin: 0.25rem 0;
}

.workshop-spec-doc :deep(.markdown-body th),
.workshop-spec-doc :deep(.markdown-body td) {
  border: 1px solid var(--color-border);
  padding: 0.125rem 0.375rem;
}

/* Operation 的 Spec：字段表 + 输入输出例子 */
.workshop-spec-fields {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 0.25rem var(--spacing-3);
  margin: var(--spacing-3) 0 0;
}

.workshop-spec-fields dt {
  color: var(--color-text-muted);
  font-family: var(--font-ui-code);
  font-size: var(--font-ui-note);
}

.workshop-spec-fields dd {
  margin: 0;
  overflow-wrap: anywhere;
}

.workshop-spec-example {
  margin-top: var(--spacing-3);
}

.workshop-spec-example h4 {
  margin: 0 0 0.25rem;
  font-weight: 600;
}

.workshop-spec-arrow {
  margin: 0.25rem 0;
  color: var(--color-text-muted);
}

.workshop-spec-example .workshop-code {
  max-height: none;
}

/* Spec 编辑表单 */
.workshop-spec-form {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--spacing-2);
}

.workshop-spec-form label {
  display: grid;
  gap: 0.25rem;
  min-width: 0;
}

.workshop-spec-form label > span {
  color: var(--color-text-muted);
  font-size: var(--font-ui-note);
}

.workshop-spec-form-wide {
  grid-column: 1 / -1;
}

.workshop-spec-form .workshop-editor {
  padding: 0.25rem var(--spacing-2);
}

.workshop-spec-body-editor {
  min-height: 18rem;
  line-height: 1.5;
}

@media (max-width: 48rem) {
  .workshop-spec-form {
    grid-template-columns: minmax(0, 1fr);
  }
}

.workshop-success {
  padding: var(--spacing-2);
  border: 1px solid var(--color-success);
  border-radius: var(--radius-md);
  color: var(--color-success);
}

/* ───────── IDE Shell 布局 ─────────
   顶栏（紧凑进度 + 主操作 + 状态行）+ 三栏主区（产物树 | 对象工作区 | 聊天）
   + 底部测试用例面板。所有滚动区自己滚动，.workshop-panel 整体不溢出。 */
.workshop-ide-shell {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: var(--spacing-2);
  container-name: workshop-shell;
  container-type: inline-size;
}

.workshop-ide-topbar {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  padding: var(--spacing-2) var(--spacing-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
}

.workshop-ide-topbar-row {
  display: flex;
  align-items: center;
  gap: var(--spacing-3);
}

/* StageStepper 是多根 fragment 组件：根节点不继承本组件的 scoped 属性，
 * 普通 scoped 选择器打不中它，必须 :deep() 穿透——否则宽度约束不生效，
 * 步骤条缩成内容宽度（350px），六个步骤挤成一团、标签互相叠字。 */
.workshop-ide-topbar-row :deep(.stage-stepper) {
  flex: 1 1 auto;
  max-width: 44rem;
  min-width: 0;
  margin-inline: auto;
}

.workshop-ide-status-line {
  margin: 0;
  color: var(--color-text-muted);
  font-size: var(--font-ui-note);
}

.workshop-ide-main {
  flex: 1;
  min-height: 0;
  display: grid;
  position: relative;
  /* 左树 | 中间弹性 | 右侧聊天。两列宽度优先取用户拖出来的偏好（--workshop-*-width，
     挂在根元素上）；没有偏好时回落到容器级 fallback，fallback 随工坊自身可用宽度响应式调整，
     且必须解析为【长度】——手柄位置的 calc 靠它推算列边缘，minmax 弹性区间会对不上。 */
  --workshop-tree-width-fallback: clamp(10.5rem, 12cqi, 11rem);
  --workshop-chat-width-fallback: clamp(24rem, 40cqi, 32rem);
  grid-template-columns:
    var(--workshop-tree-width, var(--workshop-tree-width-fallback)) minmax(0, 1fr)
    var(--workshop-chat-width, var(--workshop-chat-width-fallback));
  gap: var(--spacing-2);
}

.workshop-ide-artifacts {
  min-height: 0;
  min-width: 0;
  overflow: auto;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  padding: var(--spacing-2);
}

.workshop-ide-artifacts-title {
  margin: 0 0 var(--spacing-2);
  padding-inline: 0.25rem;
  font-size: var(--font-ui-note);
  font-weight: 600;
  color: var(--color-text-muted);
}

.workshop-ide-chat {
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
}

.workshop-ide-chat-panel {
  flex: 1;
  min-height: 0;
}

.workshop-main-pane {
  min-height: 0;
  min-width: 0;
  overflow: auto;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  padding: var(--spacing-3);
}

.workshop-main-pane h3 {
  margin: 0 0 var(--spacing-2);
  font-size: var(--font-ui-body);
  font-weight: 600;
  color: var(--color-text);
}

.workshop-peek-banner {
  display: flex;
  align-items: center;
  gap: var(--spacing-2);
  margin: 0 0 var(--spacing-2);
  padding: 0.375rem var(--spacing-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-2);
  font-size: var(--font-ui-note);
}

.workshop-peek-badge {
  display: inline-flex;
  align-items: center;
  height: 1.25rem;
  padding-inline: var(--spacing-2);
  border-radius: 999px;
  background: var(--color-selected);
  color: var(--color-text);
  font-size: var(--font-ui-eyebrow);
  font-weight: 600;
  flex-shrink: 0;
}

.workshop-peek-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-muted);
}

.workshop-markdown-file {
  min-width: 0;
}

.workshop-markdown-file :deep(.markdown-body) {
  max-width: 100%;
}

.workshop-editor {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-2);
  color: var(--color-text);
  font-family: var(--font-ui-code);
  font-size: var(--font-ui-note);
}

.workshop-code {
  overflow: auto;
  max-height: 55vh;
  padding: var(--spacing-2);
  border-radius: var(--radius-md);
  background: var(--color-surface-2);
  font-family: var(--font-ui-code);
  font-size: var(--font-ui-note);
}

.workshop-live-list {
  display: grid;
  gap: var(--spacing-2);
  margin-block: var(--spacing-3);
}

.workshop-checks ul {
  padding-inline-start: var(--spacing-4);
}

.workshop-check-pass {
  color: var(--color-success);
}

.workshop-check-fail {
  color: var(--color-danger);
}

.workshop-review-action {
  display: flex;
  gap: var(--spacing-2);
  align-items: center;
  margin-top: var(--spacing-3);
}

.workshop-review-stage {
  display: flex;
  align-items: center;
  gap: var(--spacing-2);
  margin: 0 0 var(--spacing-2);
  padding: var(--spacing-2);
  background: var(--color-surface-2);
  border-radius: var(--radius-md);
}

.workshop-review-stage-label {
  flex: 1;
  font-size: var(--font-ui-note);
}

.workshop-review-name {
  display: grid;
  gap: 0.25rem;
  max-width: 24rem;
  flex: 1;
}

.workshop-review-name-label {
  font-weight: 600;
}

.workshop-review-name-hint {
  color: var(--color-text-muted);
  font-size: var(--font-ui-note);
}

.workshop-trace-nav {
  display: flex;
  align-items: center;
  gap: 0.25rem;
}

.workshop-trace-nav-label {
  font-size: var(--font-ui-note);
  color: var(--color-text-muted);
  white-space: nowrap;
}

/* 跑过的用例：框的标题行有个「已运行」标记，点它右栏显示执行过程。页面不标通过或失败。 */
.workshop-trace-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-2);
}

.workshop-trace-head h3 {
  margin: 0;
}

.workshop-trace-live {
  color: var(--color-success);
  font-size: var(--font-ui-note);
  white-space: nowrap;
}

.workshop-case-ran-mark {
  color: var(--color-success);
  font-size: var(--font-ui-note);
  white-space: nowrap;
}

.workshop-summary {
  display: grid;
  gap: var(--spacing-2);
}

.workshop-summary div {
  display: grid;
  grid-template-columns: 9rem 1fr;
  gap: var(--spacing-2);
}

.workshop-summary dt {
  color: var(--color-text-muted);
}

/* 工坊自身过窄时退回单列堆叠；不看视口，收起/展开全局侧栏后判断仍准确。
   54rem 约等于树列下限 10.5rem + 聊天列下限 24rem + 中间工作区 18rem + 两条间距。 */
@container workshop-shell (max-width: 54rem) {
  .workshop-ide-main {
    grid-template-columns: 1fr;
    overflow: auto;
  }

  /* 单列时三块纵向排队。不能把每块都钉到 18rem：1024px 档聊天会完全落到
     滚动区外，用户看不到还有第三块。树可以矮一些，工作区/聊天保留可操作的最低高度。 */
  .workshop-ide-artifacts {
    min-height: 12rem;
  }

  .workshop-main-pane,
  .workshop-ide-chat {
    min-height: 16rem;
  }
}

/* ───────── 记录：做过的能力 ───────── */
.workshop-type-divider {
  color: var(--color-text-muted);
}

.workshop-records,
.workshop-record-detail {
  flex: 1;
  min-height: 0;
  overflow: auto;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  padding: var(--spacing-3);
}

.workshop-record-list {
  list-style: none;
  margin: var(--spacing-2) 0 0;
  padding: 0;
  display: grid;
  gap: 0.25rem;
}

.workshop-record-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-2);
  width: 100%;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  padding: var(--spacing-2);
  color: var(--color-text);
}

.workshop-record-resume {
  appearance: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--color-text);
  cursor: pointer;
  text-align: left;
}

.workshop-record-resume:hover,
.workshop-record-replay-button:hover {
  border-color: var(--color-action);
}

.workshop-record-main {
  display: grid;
  gap: 0.25rem;
  min-width: 0;
}

.workshop-record-meta,
.workshop-record-side {
  color: var(--color-text-muted);
  font-size: var(--font-ui-note);
}

.workshop-record-side {
  display: grid;
  gap: 0.25rem;
  text-align: right;
  flex-shrink: 0;
}

.workshop-record-done {
  color: var(--color-success);
}

.workshop-record-active {
  color: var(--color-action);
}

.workshop-record-replay-button {
  appearance: none;
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-md);
  background: var(--color-surface-2);
  color: var(--color-text-muted);
  cursor: pointer;
  font-size: var(--font-ui-eyebrow);
  padding: 0.25rem var(--spacing-2);
  flex-shrink: 0;
}

/* 记录详情 */
.workshop-record-detail-head {
  display: flex;
  justify-content: space-between;
  gap: var(--spacing-3);
}

.workshop-record-detail-head h3 {
  margin: 0;
}

.workshop-record-detail-head p {
  margin: 0.25rem 0 0;
}

.workshop-record-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--spacing-2);
  margin-top: var(--spacing-3);
  align-items: start;
}

.workshop-record-card {
  padding: var(--spacing-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  min-width: 0;
}

.workshop-record-card-wide {
  grid-column: 1 / -1;
}

.workshop-record-card h4,
.workshop-record-card h5 {
  margin: 0 0 0.25rem;
  font-weight: 600;
}

.workshop-record-card > ul {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: var(--spacing-2);
}

.workshop-record-card p {
  margin: 0;
}

.workshop-record-tabs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.25rem;
  margin-bottom: var(--spacing-2);
}

.workshop-record-tabs button {
  padding: 0 var(--spacing-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  color: var(--color-text);
  cursor: pointer;
}

.workshop-record-tab-active {
  border-color: var(--color-action);
}

.workshop-record-checks li,
.workshop-record-tests li {
  display: grid;
  gap: 0.25rem;
}

.workshop-record-checks ul ul,
.workshop-record-tests ul ul {
  list-style: none;
  margin: 0;
  padding-left: var(--spacing-2);
  display: grid;
  gap: 0.25rem;
}

.workshop-record-receipts li {
  display: flex;
  flex-wrap: wrap;
  gap: var(--spacing-2);
}

.workshop-record-case {
  overflow-wrap: anywhere;
}

.workshop-record-file summary {
  cursor: pointer;
  display: flex;
  flex-wrap: wrap;
  gap: var(--spacing-2);
  margin-bottom: 0.25rem;
}

.workshop-record-file .workshop-code {
  max-height: none;
}

@media (max-width: 64rem) {
  .workshop-record-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

.workshop-delivery-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-2);
}

.workshop-delivery-hub-result {
  padding: var(--spacing-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-2);
  font-size: var(--font-ui-note);
}

.workshop-delivery-hub-result p {
  margin: 0;
}

.workshop-sync-error {
  margin: 0 0 var(--spacing-2);
  padding: var(--spacing-2) var(--spacing-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-2);
  color: var(--color-text);
  font-size: var(--font-ui-note);
}
</style>
