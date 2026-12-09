<!--
SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>

SPDX-License-Identifier: Apache-2.0
-->

<script setup lang="ts">
import {
  useActionChainsStore,
  useAgentsStore,
  useBranchesStore,
  useHitlStore,
  useProjectsStore,
  useRoomsStore,
  useSessionsStore,
  useTranscriptStore,
  type AgentTarget,
} from "@ghrah/observer-core";
import type { RoomInfoPayload, TurnDetailView } from "@ghrah/protocol";
import { computed, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import ChatPanel from "@/components/chat/chat-panel.vue";
import NodeRow from "@/components/room/node-row.vue";
import TurnCard from "@/components/room/turn-card.vue";
import StageStepper from "@/components/ui/stage-stepper.vue";
import type { StageStepperNode } from "@/components/ui/stage-stepper";
import UiButton from "@/components/ui/button.vue";
import UiTextField from "@/components/ui/text-field.vue";
import { useObserver } from "@/composables/useObserver";
import {
  agentBundleExportPath,
  BUILDER_AGENT_NAME,
  BuilderEndpointMissingError,
  createProjectAgent,
  downloadWorkshopExport,
  ensureBuilderTemplate,
  listAgentTurns,
  packageExportPath,
  readAgentTurnDetail,
  readDraftFile,
  writeDraftFile,
  type BuilderModelResolution,
} from "./workshop-api";
import {
  WORKSHOP_NODE_KEYS,
  type WorkshopArtifactKind,
  type WorkshopNodeKey,
} from "./workshop-nodes";
import {
  candidateCaseTurnIds,
  deriveWorkshopState,
  isTerminalTurnStatus,
  parseTestCasesCsv,
  parseTestCasesJson,
  turnNodesOpenWithInput,
  type WorkshopTestCase,
} from "./workshop-state";
import {
  advanceTaskNode,
  blankTaskSnapshots,
  createTaskRecord,
  loadWorkshopSnapshots,
  loadWorkshopTask,
  saveWorkshopSnapshots,
  saveWorkshopTask,
  type WorkshopSnapshotMap,
  type WorkshopTaskRecord,
} from "./workshop-storage";

const props = defineProps<{ projectId: string }>();

const { t } = useI18n();
const observer = useObserver();
const projects = useProjectsStore();
const agents = useAgentsStore();
const rooms = useRoomsStore();
const sessions = useSessionsStore();
const branches = useBranchesStore();
const actionChains = useActionChainsStore();
const transcript = useTranscriptStore();
const hitl = useHitlStore();

const roomId = ref("");
const roomError = ref("");
const creatingBuilder = ref(false);
const builderError = ref("");
const task = ref<WorkshopTaskRecord | null>(null);
const snapshots = ref<WorkshopSnapshotMap>({});
const viewNode = ref<WorkshopNodeKey>("requirements");
const editingSpec = ref(false);
const specDraft = ref("");
const specEditError = ref("");
const selectedPath = ref("");
const fileContent = ref("");
const fileLoading = ref(false);
const fileError = ref("");
const editingFile = ref(false);
const fileDraft = ref("");
const agentName = ref("");
const cases = ref<WorkshopTestCase[]>([]);
const testingBusy = ref(false);
const testingError = ref("");
const skipWarning = ref(false);
const turnDetails = ref<Record<string, TurnDetailView>>({});
const selectedCaseId = ref("");
const downloadBusy = ref(false);
const actionError = ref("");
const createConfirmationSent = ref(false);
/** 构造 Agent 实际使用的模型端点说明（创建结果透明化，会话内保留）。 */
const builderEndpointNote = ref("");

const builder = computed(() =>
  agents.agentsForProject(props.projectId).find((agent) => agent.agentName === BUILDER_AGENT_NAME),
);
const project = computed(() => projects.projects.get(props.projectId));
const roomTarget = computed(() =>
  roomId.value ? { projectId: props.projectId, roomId: roomId.value } : null,
);

function storage(): Storage {
  return globalThis.localStorage;
}

function persistTask(next: WorkshopTaskRecord) {
  task.value = { ...next, updatedAt: new Date().toISOString() };
  saveWorkshopTask(storage(), task.value);
}

function persistSnapshots() {
  saveWorkshopSnapshots(storage(), props.projectId, snapshots.value);
}

function taskSnapshots() {
  if (!task.value) return null;
  snapshots.value[task.value.taskId] ??= blankTaskSnapshots(task.value.taskId);
  return snapshots.value[task.value.taskId];
}

function loadLocalState() {
  task.value = loadWorkshopTask(storage(), props.projectId);
  snapshots.value = loadWorkshopSnapshots(storage(), props.projectId);
  if (task.value) viewNode.value = task.value.currentNode;
}

function builderNodes() {
  const current = builder.value;
  if (!current) return [];
  const target: AgentTarget = {
    projectId: current.projectId,
    agentId: current.agentId,
    agentName: current.agentName,
  };
  const sessionId =
    sessions.activeSessionId(target) ?? sessions.sessionsForAgent(target)[0]?.target.sessionId;
  if (sessionId) {
    const sessionTarget = { ...target, sessionId };
    const branchId =
      branches.activeBranchId(sessionTarget) ??
      branches.branchesForSession(sessionTarget)[0]?.target.branchId;
    if (branchId) return actionChains.getChain({ ...sessionTarget, branchId });
  }
  return [...actionChains.chains.values()]
    .filter(
      (chain) =>
        chain.target.projectId === target.projectId && chain.target.agentId === target.agentId,
    )
    .flatMap((chain) => chain.nodes);
}

const orderedBuilderNodes = computed(() => builderNodes());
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
  return transcript.entriesOf(target).map((entry) => ({
    content: entry.content,
    author: entry.author,
    authorType: entry.author_type,
    timestamp: entry.timestamp,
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

const derived = computed(() =>
  deriveWorkshopState({
    nodes: orderedBuilderNodes.value,
    messages: roomMessages.value,
    boundary: task.value
      ? { startAfterNodeId: task.value.startAfterNodeId, startedAt: task.value.startedAt }
      : null,
    progress: progressForDerive(),
    kind: task.value?.kind ?? "skill",
  }),
);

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

function selectNode(key: string) {
  if (WORKSHOP_NODE_KEYS.includes(key as WorkshopNodeKey)) viewNode.value = key as WorkshopNodeKey;
}

async function sendWorkshopMessage(content: string) {
  const target = roomTarget.value;
  if (!target) throw new Error(t("workshop.errors.noRoom"));
  const result = await observer.roomSend(target, Date.now(), content);
  if (!result?.success) throw new Error(result?.error || t("workshop.errors.sendFailed"));
}

async function ensureRoom() {
  const current = builder.value;
  if (!current || roomId.value) return;
  roomError.value = "";
  try {
    const existing = rooms
      .roomsForProject(props.projectId)
      .filter((room) =>
        room.members.some(
          (member) =>
            member.subject_type === "agent" &&
            (member.subject === current.agentId || member.subject === current.agentName),
        ),
      )
      .sort((left, right) => right.created_at.localeCompare(left.created_at))[0];
    if (existing) {
      roomId.value = existing.room_id;
    } else {
      const created = await observer.createRoom(props.projectId, t("workshop.roomName"));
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

function endpointNoteText(endpointName: string, resolution: BuilderModelResolution | null): string {
  if (!resolution) return t("workshop.builderEndpoint.existing", { endpoint: endpointName });
  if (resolution.source === "existing-agent") {
    return t("workshop.builderEndpoint.fromAgent", {
      endpoint: resolution.endpointName,
      agent: resolution.agentName ?? "",
    });
  }
  if (resolution.source === "single-endpoint") {
    return t("workshop.builderEndpoint.single", { endpoint: resolution.endpointName });
  }
  return t("workshop.builderEndpoint.first", {
    endpoint: resolution.endpointName,
    count: resolution.endpointCount ?? 0,
  });
}

async function createBuilder() {
  if (creatingBuilder.value) return;
  creatingBuilder.value = true;
  builderError.value = "";
  try {
    const ensured = await ensureBuilderTemplate(props.projectId);
    const endpointName = ensured.template.model.endpoint_name ?? "";
    if (endpointName)
      builderEndpointNote.value = endpointNoteText(endpointName, ensured.modelResolution);
    const version = project.value?.version;
    if (version === undefined) throw new Error(t("workshop.errors.projectVersion"));
    await createProjectAgent({
      projectId: props.projectId,
      expectedRevision: version,
      name: BUILDER_AGENT_NAME,
      templateId: ensured.template.template_id,
      revision: ensured.template.revision,
      initialBindings: null,
    });
    await observer.listAgents(props.projectId);
  } catch (error) {
    builderError.value =
      error instanceof BuilderEndpointMissingError
        ? t("workshop.errors.noEndpoint")
        : error instanceof Error
          ? error.message
          : String(error);
  } finally {
    creatingBuilder.value = false;
  }
}

async function startTask(kind: WorkshopArtifactKind, restart = false) {
  const current = task.value;
  // 点击当前已选中的产物类型是无操作：静默重置任务会丢掉边界与进度。
  if (!restart && current && current.kind === kind) return;
  if (
    current &&
    !current.deliveryFinished &&
    globalThis.confirm?.(t("workshop.confirmRestart")) === false
  ) {
    return;
  }
  const next = createTaskRecord({
    projectId: props.projectId,
    kind,
    startAfterNodeId: latestNodeId.value,
    taskId: globalThis.crypto?.randomUUID?.() ?? `task-${Date.now()}`,
  });
  persistTask(next);
  taskSnapshots();
  persistSnapshots();
  viewNode.value = "requirements";
  // 新任务重开停止点确认链路：上一任务的「确认创建」已发标记不能带过来，
  // 否则第二个 agent_template 任务永远等不到补发。
  createConfirmationSent.value = false;
  // 先等 Room 就绪再发起始消息；ensureRoom 由 watcher 异步触发，直接发会在开局竞态里静默失败。
  await ensureRoom();
  try {
    await sendWorkshopMessage(t(`workshop.startMessages.${kind}`));
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : String(error);
  }
}

function formattedSpec(): string {
  const spec = derived.value.spec;
  if (spec.status !== "valid") return "";
  return JSON.stringify(spec.value, null, 2);
}

function beginEditSpec() {
  specDraft.value =
    formattedSpec() || (derived.value.spec.status === "invalid" ? derived.value.spec.raw : "");
  specEditError.value = "";
  editingSpec.value = true;
}

async function saveSpecEdit() {
  try {
    const parsed = JSON.parse(specDraft.value) as unknown;
    const compact = JSON.stringify(parsed, null, 2);
    specDraft.value = compact;
    const snap = taskSnapshots();
    snap?.specVersions.push({
      id: globalThis.crypto?.randomUUID?.() ?? `spec-${Date.now()}`,
      createdAt: new Date().toISOString(),
      source: "user",
      raw: compact,
      valid: true,
    });
    persistSnapshots();
    editingSpec.value = false;
    await sendWorkshopMessage(
      `${t("workshop.messages.revisedSpec")}\n\n\`\`\`ghrah-spec\n${compact}\n\`\`\``,
    );
  } catch (error) {
    specEditError.value = error instanceof Error ? error.message : String(error);
  }
}

async function confirmSpec() {
  if (derived.value.spec.status !== "valid" || !task.value) return;
  actionError.value = "";
  try {
    await sendWorkshopMessage("\u786e\u8ba4 Spec");
    persistTask({
      ...advanceTaskNode({ ...task.value, specConfirmed: true }, "generation"),
      specConfirmed: true,
    });
    viewNode.value = "generation";
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : String(error);
  }
}

function goReview() {
  if (!task.value || !derived.value.validation.passed) return;
  persistTask(advanceTaskNode(task.value, "review"));
  viewNode.value = "review";
}

watch(
  () => [derived.value.artifacts.files.join("\n"), derived.value.artifacts.draftId],
  () => {
    const first = derived.value.artifacts.files[0];
    if (!selectedPath.value && first) selectedPath.value = first;
  },
  { immediate: true },
);

watch(
  () => [selectedPath.value, derived.value.artifacts.draftId, viewNode.value],
  async () => {
    fileError.value = "";
    fileContent.value = "";
    const path = selectedPath.value;
    const draftId = derived.value.artifacts.draftId;
    if (!path || !draftId || viewNode.value !== "review" || task.value?.kind === "agent_template")
      return;
    fileLoading.value = true;
    try {
      const result = await readDraftFile(draftId, path);
      if (selectedPath.value === path) fileContent.value = result.content;
    } catch (error) {
      fileError.value = error instanceof Error ? error.message : String(error);
    } finally {
      fileLoading.value = false;
    }
  },
  { immediate: true },
);

function beginEditFile() {
  fileDraft.value = fileContent.value;
  editingFile.value = true;
}

async function saveFileEdit() {
  if (!task.value || !selectedPath.value || !derived.value.artifacts.draftId) return;
  try {
    await writeDraftFile(derived.value.artifacts.draftId, selectedPath.value, fileDraft.value);
    taskSnapshots()?.fileVersions.push({
      id: globalThis.crypto?.randomUUID?.() ?? `file-${Date.now()}`,
      path: selectedPath.value,
      createdAt: new Date().toISOString(),
      source: "user",
      content: fileDraft.value,
    });
    persistSnapshots();
    fileContent.value = fileDraft.value;
    editingFile.value = false;
    persistTask({ ...task.value, invalidateAfterNodeId: latestNodeId.value });
    await sendWorkshopMessage(t("workshop.messages.fileEdited", { path: selectedPath.value }));
  } catch (error) {
    fileError.value = error instanceof Error ? error.message : String(error);
  }
}

async function requestRevalidation() {
  try {
    await sendWorkshopMessage(t("workshop.messages.revalidate"));
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : String(error);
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

async function confirmReviewAction() {
  if (!task.value) return;
  actionError.value = "";
  try {
    if (task.value.kind === "agent_template") {
      if (!agentName.value.trim()) {
        actionError.value = t("workshop.errors.agentNameRequired");
        return;
      }
      await sendWorkshopMessage("\u786e\u8ba4\u4fdd\u5b58");
    } else {
      await sendWorkshopMessage("\u786e\u8ba4\u5b89\u88c5");
    }
    persistTask({ ...task.value, reviewActionRequested: true });
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : String(error);
  }
}

watch(
  () => derived.value.artifacts.savedTemplate,
  async (saved) => {
    if (
      saved &&
      task.value?.kind === "agent_template" &&
      task.value.reviewActionRequested &&
      !derived.value.artifacts.createdAgent &&
      !createConfirmationSent.value
    ) {
      createConfirmationSent.value = true;
      // 停止点协议靠「确认创建」前缀咬合，名字只能后缀拼接；Builder 按它填 instantiate 的 name。
      const createdName = agentName.value.trim();
      const confirmMessage = createdName
        ? `\u786e\u8ba4\u521b\u5efa\u3002\u65b0 Agent \u540d\u5b57\u53eb\u300c${createdName}\u300d\u3002`
        : "\u786e\u8ba4\u521b\u5efa";
      await sendWorkshopMessage(confirmMessage).catch(() => {
        createConfirmationSent.value = false;
      });
    }
  },
);

watch(
  () => derived.value.reviewComplete,
  (complete) => {
    if (!complete || !task.value || task.value.currentNode !== "review") return;
    if (derived.value.artifacts.install) {
      taskSnapshots()?.installReceipts.push(derived.value.artifacts.install);
      persistSnapshots();
    }
    persistTask(advanceTaskNode(task.value, "testing"));
    viewNode.value = "testing";
  },
);

const testTarget = computed<AgentTarget | null>(() => {
  if (task.value?.kind === "agent_template") {
    const id = derived.value.artifacts.createdAgent?.agent_id;
    const name = derived.value.artifacts.createdAgent?.agent_name;
    if (typeof id === "string" && typeof name === "string") {
      return { projectId: props.projectId, agentId: id, agentName: name };
    }
  }
  const target = agents
    .agentsForProject(props.projectId)
    .find((agent) => agent.agentName === "testagent" || agent.agentName === "test-agent");
  return target
    ? { projectId: target.projectId, agentId: target.agentId, agentName: target.agentName }
    : null;
});

/** 非模板产物（Skill/Operation）测的是"加载了该成员的测试 Agent"，
 * 不是产物本身——进入测试节点必须提示用户先让构造 Agent 准备环境。 */
const showEnvPrepareHint = computed(
  () => task.value !== null && task.value.kind !== "agent_template",
);

function artifactMemberNames(): string[] {
  const install = derived.value.artifacts.install;
  const records = Array.isArray(install?.member_records) ? install.member_records : [];
  const fromReceipt = records
    .map((record) => (record as { member?: unknown }).member)
    .filter((member): member is string => typeof member === "string" && member.length > 0);
  if (fromReceipt.length > 0) return [...new Set(fromReceipt)];
  return [
    ...new Set(derived.value.artifacts.authoredFiles.map((item) => item.member).filter(Boolean)),
  ];
}

function prepareEnvMessage(): string {
  const kindLabel = task.value?.kind === "operation" ? "Operation" : "Skill";
  const info = packageInfo.value;
  const pkg =
    info?.namespace && info.name
      ? `${info.namespace}.${info.name}@${info.version ?? "?"}`
      : "\uFF08\u5305\u4fe1\u606f\u672a\u77e5\uFF09";
  const members = artifactMemberNames().join("\u3001") || "\uFF08\u672a\u77e5\u6210\u5458\uFF09";
  const agentName = testTarget.value?.agentName ?? "";
  if (agentName) {
    return `\u8bf7\u5e2e\u6211\u51c6\u5907\u6d4b\u8bd5\u73af\u5883\uff1a\u672c\u6b21\u4ea7\u7269\u662f ${kindLabel}\uff0c\u5305 ${pkg}\uff0c\u6210\u5458 ${members}\u3002\u8bf7\u628a\u8fd9\u4e9b\u6210\u5458\u52a0\u8f7d\u8fdb\u6d4b\u8bd5 Agent\u300c${agentName}\u300d\u7684\u6a21\u677f\uff08\u7528 update_template\uff09\uff0c\u518d\u7528 recreate_agent \u91cd\u5efa\u6d4b\u8bd5 Agent\uff0c\u5b8c\u6210\u540e\u544a\u8bc9\u6211\u3002`;
  }
  return `\u8bf7\u5e2e\u6211\u51c6\u5907\u6d4b\u8bd5\u73af\u5883\uff1a\u672c\u6b21\u4ea7\u7269\u662f ${kindLabel}\uff0c\u5305 ${pkg}\uff0c\u6210\u5458 ${members}\u3002\u5f53\u524d\u9879\u76ee\u91cc\u8fd8\u6ca1\u6709\u627e\u5230\u6d4b\u8bd5 Agent\uff0c\u8bf7\u5148\u5e2e\u6211\u521b\u5efa\u4e00\u4e2a\u540d\u4e3a testagent \u7684\u6d4b\u8bd5 Agent\uff0c\u628a\u8fd9\u4e9b\u6210\u5458\u52a0\u8f7d\u8fdb\u5b83\u7684\u6a21\u677f\uff08\u7528 update_template\uff09\u5e76\u91cd\u5efa\uff08\u7528 recreate_agent\uff09\uff0c\u5b8c\u6210\u540e\u544a\u8bc9\u6211\u3002`;
}

const prepareEnvBusy = ref(false);

async function prepareTestEnv() {
  if (prepareEnvBusy.value) return;
  prepareEnvBusy.value = true;
  actionError.value = "";
  try {
    await sendWorkshopMessage(prepareEnvMessage());
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : String(error);
  } finally {
    prepareEnvBusy.value = false;
  }
}

function addCase() {
  cases.value.push({
    id: globalThis.crypto?.randomUUID?.() ?? `case-${Date.now()}`,
    input: "",
    must_call: [],
    forbid_call: [],
    expected_output: "",
    reply_requirement: "",
    result: "",
  });
}

function removeCase(id: string) {
  cases.value = cases.value.filter((item) => item.id !== id);
}

function updateListCase(item: WorkshopTestCase, key: "must_call" | "forbid_call", value: string) {
  item[key] = value
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

async function uploadCases(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const text = await file.text();
  const parsed = file.name.endsWith(".csv") ? parseTestCasesCsv(text) : parseTestCasesJson(text);
  cases.value = [...cases.value, ...parsed.cases];
  testingError.value = parsed.errors.join("; ");
  input.value = "";
}

function importCasesFromChat() {
  const errors: string[] = [];
  const imported: WorkshopTestCase[] = [];
  for (const entry of transcript.entriesOf(roomTarget.value ?? { projectId: "", roomId: "" })) {
    for (const match of entry.content.matchAll(/```(?:ghrah-test-cases|json)\s*\n([\s\S]*?)```/g)) {
      const parsed = parseTestCasesJson(match[1]);
      imported.push(...parsed.cases);
      errors.push(...parsed.errors);
    }
  }
  cases.value = [...cases.value, ...imported];
  testingError.value = imported.length ? errors.join("; ") : t("workshop.errors.noCasesInChat");
}

function judgeTurn(item: WorkshopTestCase, detail: TurnDetailView): WorkshopTestCase {
  const tools = detail.nodes.flatMap((node) =>
    (node.action_results ?? []).map((result) => ({
      name: result.ability_name.split(".").at(-1) ?? result.ability_name,
      data: result.action_result?.data ?? {},
    })),
  );
  const names = new Set(tools.map((tool) => tool.name));
  const missing = item.must_call.filter(
    (name) => ![...names].some((tool) => tool === name || tool.endsWith(name)),
  );
  const forbidden = item.forbid_call.filter((name) =>
    [...names].some((tool) => tool === name || tool.endsWith(name)),
  );
  let failed = missing.length > 0 || forbidden.length > 0;
  if (!failed && item.expected_output.trim()) {
    const haystack = JSON.stringify(tools.map((tool) => tool.data));
    if (!haystack.includes(item.expected_output.trim())) failed = true;
  }
  const undecidable = item.reply_requirement.trim() !== "";
  return {
    ...item,
    turnId: detail.turn.turn_id,
    result: failed ? "fail" : undecidable ? "unknown" : "pass",
    resultDetail: [
      missing.length ? `missing: ${missing.join(",")}` : "",
      forbidden.length ? `forbidden: ${forbidden.join(",")}` : "",
      undecidable && !failed ? "reply requires builder judgment" : "",
    ]
      .filter(Boolean)
      .join("; "),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });
}

/** 单条用例的轮询预算：每 2 秒查一次轮次列表，最长 120 秒。 */
const CASE_POLL_INTERVAL_MS = 2000;
const CASE_POLL_BUDGET_MS = 120_000;

function markCase(item: WorkshopTestCase, result: WorkshopTestCase["result"], detail: string) {
  item.result = result;
  item.resultDetail = detail;
}

/** 每跑完一轮就把当轮结果追加进 testRounds 快照，刷新页面不丢当轮判定。 */
function appendTestRoundSnapshot() {
  if (!task.value) return;
  const judged = cases.value.some((item) => item.result || item.turnId);
  if (!judged) return;
  const serialized = JSON.parse(JSON.stringify(cases.value)) as WorkshopTestCase[];
  const snap = taskSnapshots();
  if (!snap) return;
  const last = snap.testRounds.at(-1);
  if (last && JSON.stringify(last.cases) === JSON.stringify(serialized)) return;
  snap.testRounds.push({
    id: globalThis.crypto?.randomUUID?.() ?? `round-${Date.now()}`,
    createdAt: new Date().toISOString(),
    cases: serialized,
  });
  persistSnapshots();
}

async function runOneCase(
  target: AgentTarget,
  item: WorkshopTestCase,
  consumedTurnIds: Set<string>,
) {
  // 1. 发送前记录最新轮次作 baseline：之后的「新轮次」才可能是本用例的。
  let baselineTurnId: string | null;
  try {
    const before = await listAgentTurns(target.projectId, target.agentId, 1);
    baselineTurnId = before.items[0]?.turn_id ?? null;
  } catch (error) {
    markCase(
      item,
      "unknown",
      `baseline unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  // 2. 发送回执分两种失败：服务端明确拒绝（success:false）即 unknown 不进入轮询；
  //    客户端层超时/异常（ws 60s 硬上限早于 Core 通讯超时）不代表发送失败——
  //    轮次可能已在服务端正常执行，继续走归属核验，核验不上自然判 unknown。
  let sendInconclusive = false;
  try {
    const sent = await observer.sendMessage(target, item.input);
    if (!sent?.success) {
      markCase(item, "unknown", `send failed: ${sent?.error ?? "no receipt"}`);
      return;
    }
  } catch {
    sendInconclusive = true;
  }
  // 3. 归属核验：直发回执不带轮次身份，位置（baseline 后的新轮次）只够当候选；
  //    必须读候选轮次的 opener 用户消息、与本用例输入逐字命中才认。核验不上
  //    宁判 unknown，绝不拿并发轮次（用户手动聊的）的轨迹误判。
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
        if (turnNodesOpenWithInput(candidateDetail.nodes, item.input)) {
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
    const reason = sendInconclusive
      ? "send outcome inconclusive (client timeout) and no turn with matching opener within 120s"
      : "attribution failed: no turn with matching opener within 120s";
    markCase(item, "unknown", reason);
    return;
  }
  // 4. 等归属轮次到终态（sendMessage 是 await_reply，通常第一轮取回已是终态）。
  while (!isTerminalTurnStatus(detail.turn.status) && Date.now() < deadline) {
    await sleep(CASE_POLL_INTERVAL_MS);
    try {
      detail = await readAgentTurnDetail(target.projectId, target.agentId, attributedTurnId);
    } catch {
      // 单次轮询失败不消耗结论。
    }
  }
  if (!isTerminalTurnStatus(detail.turn.status)) {
    markCase(item, "unknown", "timeout: attributed turn not terminal within 120s");
    return;
  }
  const terminalTurnId = attributedTurnId;
  try {
    const judged = judgeTurn(item, detail);
    Object.assign(item, judged);
    turnDetails.value = { ...turnDetails.value, [item.id]: detail };
    selectedCaseId.value = item.id;
  } catch (error) {
    markCase(
      item,
      "unknown",
      `turn detail unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  try {
    await sendWorkshopMessage(
      t("workshop.messages.judgeCase", {
        id: item.id,
        agent: target.agentName,
        agentId: target.agentId,
        turn: terminalTurnId,
      }),
    );
  } catch {
    // 给构造 Agent 的判定通知只是协作便利，发送失败不影响本条用例的判定结果。
  }
}

async function runTests() {
  const target = testTarget.value;
  if (!target || testingBusy.value) return;
  testingBusy.value = true;
  testingError.value = "";
  // 本轮内已被归属的轮次：后续用例核验候选时排除，防止相同输入的用例重复认领同一轮。
  const consumedTurnIds = new Set<string>();
  try {
    for (const item of cases.value) {
      if (!item.input.trim()) continue;
      try {
        await runOneCase(target, item, consumedTurnIds);
      } catch (error) {
        // 单条用例的意外失败标 unknown 并继续下一条，不中断整轮。
        markCase(item, "unknown", error instanceof Error ? error.message : String(error));
      }
    }
  } finally {
    testingBusy.value = false;
    appendTestRoundSnapshot();
  }
}

const selectedTurnDetail = computed(() =>
  selectedCaseId.value ? (turnDetails.value[selectedCaseId.value] ?? null) : null,
);
const templatePreview = computed(() => {
  if (derived.value.artifacts.template) return derived.value.artifacts.template;
  return derived.value.spec.status === "valid" ? derived.value.spec.value : null;
});
const artifactKinds: WorkshopArtifactKind[] = ["skill", "operation", "agent_template"];
const canRollback = computed(() => furthestIndex.value >= WORKSHOP_NODE_KEYS.indexOf("generation"));
function inputValue(event: Event): string {
  return (event.target as HTMLInputElement).value;
}

const testingComplete = computed(() => {
  // 所有非空用例都有判定（result 或 turnId）才算跑过一轮：
  // 「任一」会让只跑通一条的残缺轮次直接放行（聚合判据掩盖 per-instance 失败）。
  const active = cases.value.filter((item) => item.input.trim().length > 0);
  return active.every((item) => Boolean(item.result) || Boolean(item.turnId));
});

function finishTesting() {
  if (!task.value || !testingComplete.value) return;
  if (cases.value.length === 0 && !skipWarning.value) {
    skipWarning.value = true;
    return;
  }
  // runTests 每轮已追加快照；这里兜底（用户跑完后又手改了用例，或一键跳过）。
  // appendTestRoundSnapshot 按内容去重，不会重复记录同一轮。
  appendTestRoundSnapshot();
  persistTask(advanceTaskNode({ ...task.value, testingFinished: true }, "delivery"));
  viewNode.value = "delivery";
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
  if (spec.status === "valid" && spec.kind !== "agent_template") {
    return (spec.value.package as { namespace?: string; name?: string; version?: string }) ?? {};
  }
  return derived.value.artifacts.packageInfo as {
    namespace?: string;
    name?: string;
    version?: string;
  } | null;
});
const exportTarget = computed(() => {
  if (task.value?.kind === "agent_template") {
    const id = derived.value.artifacts.savedTemplate?.template_id;
    return typeof id === "string" && id
      ? { path: agentBundleExportPath(id), filename: `agent-bundle-${id}.zip` }
      : null;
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
  if (!target || !task.value || downloadBusy.value) return;
  downloadBusy.value = true;
  actionError.value = "";
  try {
    await downloadWorkshopExport(target.path, target.filename);
    persistTask({ ...task.value, packageDownloaded: true });
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : String(error);
  } finally {
    downloadBusy.value = false;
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

function rollbackToSpec() {
  if (!task.value || globalThis.confirm?.(t("workshop.confirmRollback")) === false) return;
  persistTask({
    ...task.value,
    currentNode: "spec",
    specConfirmed: false,
    reviewActionRequested: false,
    testingFinished: false,
    deliveryFinished: false,
    invalidateAfterNodeId: latestNodeId.value,
  });
  viewNode.value = "spec";
}

const nextLabel = computed(() => {
  if (!task.value) return "";
  const key = viewNode.value;
  if (key === "requirements") return t("workshop.actions.toSpec");
  if (key === "spec") return t("workshop.actions.confirmSpec");
  if (key === "generation") return t("workshop.actions.toReview");
  if (key === "testing") return t("workshop.actions.finishTesting");
  if (key === "delivery") return t("workshop.actions.finishDelivery");
  return "";
});
const nextEnabled = computed(() => {
  if (!task.value || readonlyView.value) return false;
  const key = viewNode.value;
  if (key === "requirements") return derived.value.spec.status !== "none";
  if (key === "spec") return derived.value.spec.status === "valid";
  if (key === "generation") return derived.value.validation.passed;
  if (key === "testing") return testingComplete.value;
  if (key === "delivery") return true;
  return false;
});

async function clickNext() {
  const key = viewNode.value;
  if (key === "requirements" && task.value) {
    persistTask(advanceTaskNode(task.value, "spec"));
    viewNode.value = "spec";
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

watch(
  () => [props.projectId, builder.value?.agentId],
  () => void ensureRoom(),
  { immediate: true },
);

watch(
  () => task.value?.currentNode,
  (node) => {
    if (node) viewNode.value = node;
  },
);

onMounted(loadLocalState);
</script>

<template>
  <section class="workshop-panel" :data-project-id="projectId">
    <div v-if="!builder" class="workshop-empty-builder">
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
          <p class="workshop-subtitle">{{ t("workshop.subtitle") }}</p>
        </div>
        <div class="workshop-type-picker" role="group" :aria-label="t('workshop.typeLabel')">
          <UiButton
            v-for="kind in artifactKinds"
            :key="kind"
            variant="secondary"
            size="sm"
            :class="{ 'workshop-kind-active': task?.kind === kind }"
            @click="startTask(kind)"
          >
            {{ t(`workshop.kinds.${kind}`) }}
          </UiButton>
          <UiButton
            variant="ghost"
            size="sm"
            :disabled="!task"
            @click="task && startTask(task.kind, true)"
          >
            {{ t("workshop.newTask") }}
          </UiButton>
        </div>
      </header>

      <p v-if="roomError" class="workshop-error" role="alert">{{ roomError }}</p>
      <p v-if="actionError" class="workshop-error" role="alert">{{ actionError }}</p>
      <p v-if="builderEndpointNote" class="workshop-endpoint-note" role="note">
        {{ builderEndpointNote }}
      </p>

      <div v-if="!task" class="workshop-start">
        <p>{{ t("workshop.chooseType") }}</p>
      </div>

      <template v-else>
        <StageStepper
          :nodes="stepperNodes"
          :selectable-keys="selectableNodeKeys"
          :aria-label="t('workshop.progress')"
          @select="selectNode"
        />

        <div class="workshop-body" :class="`workshop-layout-${viewNode}`">
          <template v-if="viewNode === 'requirements'">
            <div class="workshop-chat workshop-chat-full">
              <ChatPanel v-if="roomId" :project-id="projectId" :room-id="roomId" />
            </div>
          </template>

          <template v-else-if="viewNode === 'testing'">
            <section class="workshop-testing-cases" :aria-label="t('workshop.testing.cases')">
              <header class="workshop-section-head">
                <h3>{{ t("workshop.testing.cases") }}</h3>
                <UiButton size="xs" variant="secondary" @click="addCase">{{
                  t("workshop.testing.addCase")
                }}</UiButton>
              </header>
              <div v-if="showEnvPrepareHint" class="workshop-env-warning" role="note">
                <p>{{ t("workshop.testing.envWarning") }}</p>
                <UiButton
                  size="xs"
                  variant="secondary"
                  :disabled="prepareEnvBusy"
                  @click="prepareTestEnv"
                >
                  {{
                    prepareEnvBusy
                      ? t("workshop.testing.preparingEnv")
                      : t("workshop.testing.prepareEnv")
                  }}
                </UiButton>
              </div>
              <div class="workshop-case-actions">
                <UiButton size="xs" variant="ghost" @click="importCasesFromChat">{{
                  t("workshop.testing.importChat")
                }}</UiButton>
                <label class="workshop-upload">
                  {{ t("workshop.testing.upload") }}
                  <input
                    type="file"
                    accept=".json,.csv,application/json,text/csv"
                    @change="uploadCases"
                  />
                </label>
              </div>
              <p class="workshop-format-hint">{{ t("workshop.testing.formatHint") }}</p>
              <p v-if="testingError" class="workshop-error" role="alert">{{ testingError }}</p>
              <div class="workshop-case-list">
                <article
                  v-for="item in cases"
                  :key="item.id"
                  class="workshop-case"
                  :class="{ selected: selectedCaseId === item.id }"
                  @click="selectedCaseId = item.id"
                >
                  <div class="workshop-case-head">
                    <strong>{{ item.id }}</strong>
                    <span :class="`workshop-result-${item.result || 'pending'}`">{{
                      item.result
                        ? t(`workshop.results.${item.result}`)
                        : t("workshop.results.pending")
                    }}</span>
                    <UiButton size="xs" variant="ghost" @click.stop="removeCase(item.id)"
                      >×</UiButton
                    >
                  </div>
                  <textarea
                    v-model="item.input"
                    rows="2"
                    :placeholder="t('workshop.testing.input')"
                    @click.stop
                  />
                  <input
                    :value="item.must_call.join(',')"
                    :placeholder="t('workshop.testing.mustCall')"
                    @click.stop
                    @input="updateListCase(item, 'must_call', inputValue($event))"
                  />
                  <input
                    :value="item.forbid_call.join(',')"
                    :placeholder="t('workshop.testing.forbidCall')"
                    @click.stop
                    @input="updateListCase(item, 'forbid_call', inputValue($event))"
                  />
                  <input
                    v-model="item.expected_output"
                    :placeholder="t('workshop.testing.expectedOutput')"
                    @click.stop
                  />
                  <input
                    v-model="item.reply_requirement"
                    :placeholder="t('workshop.testing.replyRequirement')"
                    @click.stop
                  />
                  <p v-if="item.resultDetail">{{ item.resultDetail }}</p>
                </article>
                <p v-if="cases.length === 0" class="workshop-muted">
                  {{ t("workshop.testing.empty") }}
                </p>
              </div>
              <footer class="workshop-testing-actions">
                <UiButton
                  variant="primary"
                  :disabled="testingBusy || !testTarget || cases.length === 0"
                  @click="runTests"
                >
                  {{ testingBusy ? t("workshop.testing.running") : t("workshop.testing.run") }}
                </UiButton>
                <p v-if="!testTarget" class="workshop-warning">
                  {{ t("workshop.testing.noTarget") }}
                </p>
              </footer>
            </section>
            <div class="workshop-chat">
              <ChatPanel v-if="roomId" :project-id="projectId" :room-id="roomId" />
            </div>
            <section class="workshop-trace" :aria-label="t('workshop.testing.trace')">
              <h3>{{ t("workshop.testing.trace") }}</h3>
              <TurnCard
                v-if="selectedTurnDetail && roomId"
                :room-id="roomId"
                :project-id="projectId"
                :turn="selectedTurnDetail.turn"
                :detail="selectedTurnDetail"
              />
              <p v-else class="workshop-muted">{{ t("workshop.testing.noTrace") }}</p>
            </section>
          </template>

          <template v-else>
            <section class="workshop-main-pane">
              <template v-if="viewNode === 'spec'">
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
                <template v-else>
                  <div class="workshop-spec-meta">
                    {{ t(`workshop.kinds.${derived.spec.kind}`) }}
                  </div>
                  <textarea
                    v-if="editingSpec"
                    v-model="specDraft"
                    class="workshop-editor"
                    rows="18"
                    spellcheck="false"
                  />
                  <pre v-else class="workshop-code">{{ formattedSpec() }}</pre>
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
                      <UiButton variant="ghost" size="sm" @click="editingSpec = false">{{
                        t("common.cancel")
                      }}</UiButton>
                    </template>
                  </div>
                </template>
              </template>

              <template v-else-if="viewNode === 'generation'">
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

              <template v-else-if="viewNode === 'review'">
                <h3>{{ t("workshop.review.title") }}</h3>
                <p v-if="hitlWaiting" class="workshop-warning">
                  {{ t("workshop.review.waitingHitl") }}
                </p>
                <template v-if="task.kind === 'agent_template'">
                  <pre class="workshop-code">{{ JSON.stringify(templatePreview, null, 2) }}</pre>
                </template>
                <template v-else>
                  <div class="workshop-file-browser">
                    <aside class="workshop-file-tree">
                      <button
                        v-for="path in derived.artifacts.files"
                        :key="path"
                        type="button"
                        :class="{ active: selectedPath === path }"
                        @click="selectedPath = path"
                      >
                        {{ path }}
                      </button>
                      <p v-if="derived.artifacts.files.length === 0" class="workshop-muted">
                        {{ t("workshop.review.noFiles") }}
                      </p>
                    </aside>
                    <div class="workshop-file-content">
                      <p v-if="fileLoading" class="workshop-muted">{{ t("common.loading") }}</p>
                      <p v-if="fileError" class="workshop-error">{{ fileError }}</p>
                      <textarea
                        v-if="editingFile"
                        v-model="fileDraft"
                        class="workshop-editor"
                        rows="18"
                        spellcheck="false"
                      />
                      <pre v-else class="workshop-code">{{ fileContent }}</pre>
                    </div>
                  </div>
                  <div v-if="!readonlyView && selectedPath" class="workshop-inline-actions">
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
                </template>
                <div v-if="!readonlyView" class="workshop-review-action">
                  <UiTextField
                    v-if="task.kind === 'agent_template'"
                    v-model="agentName"
                    :placeholder="t('workshop.review.agentName')"
                  />
                  <UiButton variant="primary" :disabled="hitlWaiting" @click="confirmReviewAction">
                    {{
                      task.kind === "agent_template"
                        ? t("workshop.review.saveAndCreate")
                        : t("workshop.review.install")
                    }}
                  </UiButton>
                </div>
              </template>

              <template v-else-if="viewNode === 'delivery'">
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
                <p class="workshop-muted">{{ t("workshop.delivery.installedNote") }}</p>
              </template>
            </section>
            <div class="workshop-chat">
              <ChatPanel v-if="roomId" :project-id="projectId" :room-id="roomId" />
            </div>
          </template>
        </div>

        <footer class="workshop-footer">
          <div class="workshop-footer-status">
            <span v-if="readonlyView">{{ t("workshop.readonlyPast") }}</span>
            <span v-else-if="viewNode === 'testing' && skipWarning" class="workshop-warning">{{
              t("workshop.testing.skipWarning")
            }}</span>
            <span v-else-if="task.invalidateAfterNodeId && viewNode !== 'spec'">{{
              t("workshop.staleSnapshot")
            }}</span>
          </div>
          <div class="workshop-footer-actions">
            <UiButton v-if="canRollback" variant="ghost" size="sm" @click="rollbackToSpec">
              {{ t("workshop.rollback") }}
            </UiButton>
            <UiButton
              v-if="nextLabel"
              variant="primary"
              :disabled="!nextEnabled"
              @click="clickNext"
            >
              {{ nextLabel }}
            </UiButton>
          </div>
        </footer>
        <p class="workshop-immutable">{{ t("workshop.immutableNote") }}</p>
      </template>
    </template>
  </section>
</template>

<style scoped>
.workshop-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  padding: var(--spacing-3);
  gap: var(--spacing-3);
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
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--spacing-3);
}

.workshop-head h2,
.workshop-main-pane h3,
.workshop-testing-cases h3,
.workshop-trace h3 {
  margin: 0;
}

.workshop-subtitle,
.workshop-muted,
.workshop-format-hint,
.workshop-immutable {
  color: var(--color-text-muted);
  font-size: var(--font-ui-note);
}

.workshop-type-picker,
.workshop-inline-actions,
.workshop-case-actions,
.workshop-testing-actions,
.workshop-footer-actions {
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

.workshop-env-warning {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-2);
  padding: var(--spacing-2);
  border: 1px solid var(--color-warn);
  border-radius: var(--radius-md);
  color: var(--color-warn);
  flex-wrap: wrap;
}

.workshop-env-warning p {
  margin: 0;
  flex: 1;
  min-width: 16rem;
}

.workshop-endpoint-note {
  margin: 0;
  color: var(--color-text-muted);
  font-size: var(--font-ui-note);
}

.workshop-success {
  padding: var(--spacing-2);
  border: 1px solid var(--color-success);
  border-radius: var(--radius-md);
  color: var(--color-success);
}

.workshop-body {
  flex: 1;
  min-height: 0;
  display: grid;
  gap: var(--spacing-3);
}

.workshop-layout-requirements {
  grid-template-columns: 1fr;
}

.workshop-layout-spec,
.workshop-layout-generation,
.workshop-layout-review,
.workshop-layout-delivery {
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
}

.workshop-layout-testing {
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr);
}

.workshop-main-pane,
.workshop-testing-cases,
.workshop-trace,
.workshop-chat {
  min-height: 0;
  min-width: 0;
  overflow: auto;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
}

.workshop-main-pane,
.workshop-testing-cases,
.workshop-trace {
  padding: var(--spacing-3);
}

.workshop-chat {
  overflow: hidden;
}

.workshop-chat-full {
  grid-column: 1;
}

.workshop-editor,
.workshop-case textarea,
.workshop-case input {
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

.workshop-file-browser {
  display: grid;
  grid-template-columns: minmax(8rem, 12rem) minmax(0, 1fr);
  gap: var(--spacing-2);
  min-height: 0;
}

.workshop-file-tree {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-1);
  border-inline-end: 1px solid var(--color-border);
  padding-inline-end: var(--spacing-2);
}

.workshop-file-tree button {
  border: 0;
  background: transparent;
  color: var(--color-text-muted);
  text-align: start;
  overflow-wrap: anywhere;
}

.workshop-file-tree button.active {
  color: var(--color-action);
  font-weight: 600;
}

.workshop-review-action {
  display: flex;
  gap: var(--spacing-2);
  align-items: center;
  margin-top: var(--spacing-3);
}

.workshop-case-list {
  display: grid;
  gap: var(--spacing-2);
}

.workshop-case {
  display: grid;
  gap: var(--spacing-1);
  padding: var(--spacing-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}

.workshop-case.selected {
  border-color: var(--color-action);
}

.workshop-case-head {
  display: flex;
  align-items: center;
  gap: var(--spacing-2);
}

.workshop-case-head strong {
  flex: 1;
}

.workshop-result-pass {
  color: var(--color-success);
}

.workshop-result-fail {
  color: var(--color-danger);
}

.workshop-result-unknown,
.workshop-result-pending {
  color: var(--color-warn);
}

.workshop-upload {
  color: var(--color-action);
  cursor: pointer;
  font-size: var(--font-ui-note);
}

.workshop-upload input {
  display: none;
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

.workshop-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-3);
  padding-top: var(--spacing-2);
  border-top: 1px solid var(--color-border);
}

.workshop-footer-status {
  color: var(--color-text-muted);
  font-size: var(--font-ui-note);
}

@media (max-width: 64rem) {
  .workshop-layout-testing,
  .workshop-layout-spec,
  .workshop-layout-generation,
  .workshop-layout-review,
  .workshop-layout-delivery {
    grid-template-columns: 1fr;
    overflow: auto;
  }

  .workshop-body {
    display: flex;
    flex-direction: column;
  }

  .workshop-main-pane,
  .workshop-testing-cases,
  .workshop-trace,
  .workshop-chat {
    min-height: 18rem;
  }
}
</style>
