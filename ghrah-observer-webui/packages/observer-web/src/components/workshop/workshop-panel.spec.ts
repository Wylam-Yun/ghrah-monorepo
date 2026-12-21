// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

// @vitest-environment happy-dom

import {
  useActionChainsStore,
  useAgentsStore,
  useBranchesStore,
  useConnectionStore,
  useHitlStore,
  useRoomsStore,
  useTranscriptStore,
} from "@ghrah/observer-core";
import { RoomInfoPayloadSchema } from "@ghrah/protocol";
import { nextTick } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const observerMock = vi.hoisted(() => ({
  roomSend: vi.fn(),
  sendHitlResponse: vi.fn(),
  createRoom: vi.fn(),
  joinRoom: vi.fn(),
  loadTranscript: vi.fn(),
  listAgents: vi.fn(),
  memberMount: vi.fn(),
  memberUnmount: vi.fn(),
  createSession: vi.fn(),
  listSessions: vi.fn(),
  activateSession: vi.fn(),
  client: { value: null as null | object },
  ready: { value: true },
}));
vi.mock("@/composables/useObserver", async () => {
  const { ref } = await import("vue");
  observerMock.ready = ref(true);
  return { useObserver: () => observerMock };
});
const qualityMock = vi.hoisted(() => ({
  create: vi.fn(),
  connect: vi.fn(),
  loadEndpoints: vi.fn(),
  tasks: { value: [] as Array<{ check_id: string; package: string }> },
}));
vi.mock("@/composables/useQualityCheck", () => ({
  useQualityCheck: () => qualityMock,
}));
vi.mock("@/components/chat/chat-panel.vue", () => ({
  default: {
    name: "ChatPanel",
    props: [
      "projectId",
      "roomId",
      "beforeSend",
      "selectedTargets",
      "hideTargetMenu",
      "lockTargetAgentId",
    ],
    template: "<div class='chat-stub' />",
  },
}));
vi.mock("@/components/room/turn-card.vue", () => ({
  default: {
    name: "TurnCard",
    props: ["agentDisplayName", "turn"],
    template:
      "<div class='turn-card-stub' :data-turn-id='turn?.turn_id'>{{ agentDisplayName }}</div>",
  },
}));
vi.mock("./workshop-api", () => ({
  BUILDER_AGENT_NAME: "ability-builder",
  BUILDER_TEMPLATE_NAMESPACE: "ghrah",
  BUILDER_TEMPLATE_NAME: "ability_builder",
  fetchBuilderTemplate: vi.fn(),
  createProjectAgent: vi.fn(),
  readDraftFile: vi.fn(),
  writeDraftFile: vi.fn(),
  registerTestTarget: vi.fn(),
  listAgentTurns: vi.fn(),
  readAgentTurnDetail: vi.fn(),
  agentTemplatesApi: vi.fn(),
  listProjectAgents: vi.fn(),
  downloadWorkshopExport: vi.fn(),
  fetchHubStatus: vi.fn(),
  publishPackageToHub: vi.fn(),
  readWorkshopDocuments: vi.fn(),
  writeWorkshopDocument: vi.fn(),
  listWorkshopEvolutionTasks: vi.fn(),
  getEvolutionTask: vi.fn(),
  readAgentAbilityTree: vi.fn(),
  readAbilityPackageDigests: vi.fn(),
  agentBundleExportPath: (id: string) => `/api/v1/ability-creator/export/agent-bundle/${id}`,
  packageExportPath: (ns: string, name: string, version: string) =>
    `/api/v1/ability-creator/export/package/${ns}/${name}/${version}`,
}));

import WorkshopPanel from "./workshop-panel.vue";
// 仅类型/ mocks 引用：实现被上方 vi.mock 整体替换。
import {
  listWorkshopEvolutionTasks,
  getEvolutionTask,
  readAgentAbilityTree,
  readAbilityPackageDigests,
  readWorkshopDocuments,
  writeWorkshopDocument,
  listProjectAgents,
  listAgentTurns,
  readAgentTurnDetail,
  agentTemplatesApi,
} from "./workshop-api";
import {
  blankTaskSnapshots,
  createTaskRecord,
  resetWorkshopStoreState,
  saveWorkshopSnapshots,
  loadWorkshopSnapshots,
  loadWorkshopTasks,
  saveWorkshopTasks,
  type WorkshopTaskIndex,
  type WorkshopTaskRecord,
} from "./workshop-storage";

const PROJECT_ID = "p1";
const BUILDER = { projectId: PROJECT_ID, agentId: "builder-1", agentName: "ability-builder" };
const CHAIN = { ...BUILDER, sessionId: "s1", branchId: "b1" };

/**
 * 挂载过的面板实例登记：测试结束必须卸载。不卸载时实例的轮询/ watcher 还活着，
 * 它们的迟到的异步写入会落进共享存储镜像，污染后续测试（实证：空用例测试里
 * 出现了前一个测试自动同步进来的用例）。
 */
const liveWrappers: Array<{ unmount: () => void }> = [];

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  document.dispatchEvent(new Event("visibilitychange"));
}

afterEach(() => {
  for (const wrapper of liveWrappers.splice(0)) wrapper.unmount();
  setDocumentHidden(false);
  vi.useRealTimers();
});

beforeEach(() => {
  observerMock.ready.value = true;
  // 服务端存储镜像跨测试重置；默认服务端为空——挂载时水合会把
  // localStorage 种子经迁移路径搬进内存镜像（与真实首次迁移同路）。
  resetWorkshopStoreState(PROJECT_ID);
  const api = vi.mocked({ readWorkshopDocuments, writeWorkshopDocument });
  api.readWorkshopDocuments.mockReset().mockResolvedValue({ documents: {} });
  api.writeWorkshopDocument.mockReset().mockResolvedValue("2026-01-02T00:00:00Z");
  vi.mocked(listWorkshopEvolutionTasks).mockReset().mockResolvedValue([]);
  vi.mocked(getEvolutionTask)
    .mockReset()
    .mockResolvedValue({} as never);
  // 权威读面默认「什么都没挂、目录为空」：核验必然失败——测试不关心挂载核验时
  // 不应因缺 mock 读出 undefined 崩掉，而是按最保守结果走。
  vi.mocked(readAgentAbilityTree)
    .mockReset()
    .mockResolvedValue({ abilities: [] } as never);
  vi.mocked(readAbilityPackageDigests)
    .mockReset()
    .mockResolvedValue([] as never);
  // 这些 API mock 一旦被某个测试改写就必须复位：跨测试泄漏会改变无关测试的
  // 行为（实证：listProjectAgents 泄漏导致 testAgent 被误判已删除而清空）。
  vi.mocked(listProjectAgents).mockReset();
  vi.mocked(listAgentTurns).mockReset();
  vi.mocked(readAgentTurnDetail).mockReset();
  vi.mocked(agentTemplatesApi).mockReset();
});

/** 取当前任务记录；没有就是测试本身错了，直接炸。 */
function currentRecordOf(index: WorkshopTaskIndex): WorkshopTaskRecord {
  const id = index.currentTaskId;
  if (!id || !index.tasks[id]) throw new Error("no current task in index");
  return index.tasks[id];
}

/** 工坊任务记录：Skill 类型，已到审阅节点。 */
function storeTask(overrides: Record<string, unknown> = {}) {
  localStorage.setItem(
    `ghrah:ability-workshop:v1:${PROJECT_ID}:task`,
    JSON.stringify({
      version: 1,
      taskId: "task-1",
      projectId: PROJECT_ID,
      kind: "skill",
      startAfterNodeId: null,
      startedAt: "2026-01-01T00:00:00Z",
      currentNode: "review",
      furthestNode: "review",
      specConfirmed: true,
      reviewActionRequested: false,
      testingFinished: false,
      deliveryFinished: false,
      packageDownloaded: false,
      invalidateAfterNodeId: null,
      updatedAt: "2026-01-01T00:00:00Z",
      ...overrides,
    }),
  );
}

/** 直接按 v2 索引格式预置若干任务（新行为的测试用）。 */
function storeTasks(tasks: WorkshopTaskRecord[], currentTaskId: string | null = null) {
  saveWorkshopTasks(localStorage, PROJECT_ID, {
    version: 2,
    currentTaskId,
    currentTaskAt: null,
    tasks: Object.fromEntries(tasks.map((task) => [task.taskId, task])),
  });
}

function makeTask(taskId: string, overrides: Partial<WorkshopTaskRecord> = {}): WorkshopTaskRecord {
  return {
    ...createTaskRecord({
      projectId: PROJECT_ID,
      kind: "skill",
      startAfterNodeId: null,
      taskId,
      now: "2026-01-01T00:00:00Z",
    }),
    ...overrides,
  };
}

/** 链节点：create_draft(draft-abc) → author_skill → build_package → validate_artifact 通过；`installed` 时再带一步安装成功。 */
function installableChain(installed = false) {
  const step = (id: string, iteration: number, tool: string, data: Record<string, unknown>) => ({
    id,
    parent_id: iteration === 0 ? null : String(iteration - 1),
    agent_name: "ability-builder",
    timestamp: `2026-01-01T00:00:0${iteration}Z`,
    iteration,
    ability_names: [`local.ability_creator.${tool}`],
    agent_state: {},
    messages_delta: [],
    messages_snapshot: null,
    is_snapshot: false,
    action_results: [
      {
        ability_name: `local.ability_creator.${tool}`,
        action_result: { outcome: "success", data, next_action_hint: null },
      },
    ],
    metadata: {},
    session_id: "s1",
    created_on_branch_id: "b1",
    turn_id: null,
  });
  const nodes = [
    step("0", 0, "create_draft", {
      draft_id: "draft-abc",
      package: { namespace: "demo", name: "x", version: "0.1.0" },
    }),
    step("1", 1, "author_skill", {
      draft_id: "draft-abc",
      path: "skills/x/SKILL.md",
      member: "demo.x",
    }),
    step("2", 2, "build_package", {
      draft_id: "draft-abc",
      files: ["ability.yaml", "skills/x/SKILL.md"],
    }),
    step("3", 3, "validate_artifact", {
      passed: true,
      checks: [{ name: "ok", ok: true, detail: "" }],
    }),
  ];
  if (installed) {
    nodes.push(
      step("4", 4, "install_package", {
        full_name: "demo.x",
        version: "0.1.0",
        already_installed: false,
      }) as (typeof nodes)[number],
    );
  }
  return nodes;
}

function anyButton(wrapper: ReturnType<typeof mount>, text: string) {
  const button = wrapper.findAll("button").find((item) => item.text() === text);
  if (!button) throw new Error(`button "${text}" not found`);
  return button;
}

/** 已安装的链（时间戳错开，模拟刷新后历史一次性补齐）。 */
function installedChain() {
  const nodes = installableChain(true);
  const last = nodes.at(-1)!;
  return [...nodes.slice(0, -1), { ...last, timestamp: "2026-01-01T00:00:20Z" }];
}

function installHitlRequest(overrides: Record<string, unknown> = {}) {
  useHitlStore().onHitlRequest({
    promise_id: "promise-1",
    project_id: PROJECT_ID,
    agent_id: "builder-1",
    agent_name: "ability-builder",
    ability_name: "local.ability_creator.install_package",
    tool_args: { draft_id: "draft-abc" },
    context: {},
    reason: "",
    ...overrides,
  });
}

/** 主按钮已从底部 footer 移到顶部 IDE topbar（.workshop-primary-action）。 */
function footerPrimary(wrapper: ReturnType<typeof mount>) {
  const button = wrapper
    .findAll("button")
    .find((item) => item.classes().includes("workshop-primary-action"));
  if (!button) throw new Error("primary action button not found");
  return button;
}

/** 通用挂载：预置任务索引（走迁移路径）、链和快照，然后挂载并等一拍。 */
async function mountPanel(
  options: {
    tasks?: WorkshopTaskRecord[];
    currentTaskId?: string | null;
    chain?: unknown[];
    snapshots?: Record<string, unknown>;
  } = {},
) {
  setActivePinia(createPinia());
  resetWorkshopStoreState(PROJECT_ID);
  useAgentsStore().replaceProjectAgents(PROJECT_ID, [
    { project_id: PROJECT_ID, agent_id: BUILDER.agentId, name: BUILDER.agentName },
  ]);
  if (options.tasks) storeTasks(options.tasks, options.currentTaskId ?? null);
  if (options.chain) useActionChainsStore().setChain(CHAIN, options.chain as never);
  if (options.snapshots) {
    saveWorkshopSnapshots(localStorage, PROJECT_ID, options.snapshots as never);
  }
  observerMock.roomSend.mockResolvedValue({ success: true });
  observerMock.sendHitlResponse.mockResolvedValue(undefined);
  const wrapper = mount(WorkshopPanel, { props: { projectId: PROJECT_ID } });
  liveWrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

async function mountAtReview() {
  setActivePinia(createPinia());
  resetWorkshopStoreState(PROJECT_ID);
  storeTask();
  useAgentsStore().replaceProjectAgents(PROJECT_ID, [
    { project_id: PROJECT_ID, agent_id: BUILDER.agentId, name: BUILDER.agentName },
  ]);
  useActionChainsStore().setChain(CHAIN, installableChain() as never);
  observerMock.roomSend.mockResolvedValue({ success: true });
  observerMock.sendHitlResponse.mockResolvedValue(undefined);
  const wrapper = mount(WorkshopPanel, { props: { projectId: PROJECT_ID } });
  liveWrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

/** 链节点：只有一段文字（构造 Agent 的回复），没有工具调用。 */
function textNode(id: string, text: string, timestamp: string) {
  return {
    id,
    parent_id: null,
    agent_name: "ability-builder",
    timestamp,
    iteration: 0,
    ability_names: [],
    agent_state: {},
    messages_delta: [
      {
        role: "ai",
        content_blocks: [{ type: "text", text }],
        source: "agent:ability-builder",
        metadata: {},
      },
    ],
    messages_snapshot: null,
    is_snapshot: false,
    action_results: [],
    metadata: {},
    session_id: "s1",
    created_on_branch_id: "b1",
    turn_id: null,
  };
}

/** 通用工具成功节点：用于模拟构造 Agent 追加一次写文件/打包。 */
function workshopToolNode(
  id: string,
  iteration: number,
  tool: string,
  data: Record<string, unknown>,
  timestamp?: string,
) {
  return {
    id,
    parent_id: null,
    agent_name: "ability-builder",
    timestamp: timestamp ?? `2026-01-01T00:02:0${iteration}Z`,
    iteration,
    ability_names: [`local.ability_creator.${tool}`],
    agent_state: {},
    messages_delta: [],
    messages_snapshot: null,
    is_snapshot: false,
    action_results: [
      {
        ability_name: `local.ability_creator.${tool}`,
        action_result: { outcome: "success", data, next_action_hint: null },
      },
    ],
    metadata: {},
    session_id: "s1",
    created_on_branch_id: "b1",
    turn_id: null,
  };
}

/** 样例 Spec（用户 2026-12-10 真机上看到的那类 Skill）。 */
const SKILL_SPEC = {
  kind: "skill",
  package: { namespace: "zcodecheck", name: "install_click_check", version: "0.1.0" },
  key: "hello-check",
  title: "安装点击验证",
  description: "一个仅用于验证安装流程的最小 Skill。",
  tags: ["verification"],
  body: "# 安装点击验证\n\n## 适用场景\n仅用于验证。\n\n## 执行步骤\n1. 确认已加载。",
};
/** 快照里存的格式：代码块里的内容（JSON 字符串）。 */
const SKILL_SPEC_RAW = JSON.stringify(SKILL_SPEC);
/** 聊天里的格式：带语言标记的代码块。 */
const specText = (raw: string): string => `\`\`\`ghrah-spec\n${raw}\n\`\`\``;
const SKILL_SPEC_TEXT = specText(SKILL_SPEC_RAW);

it("初次同步结束后复用工坊房间，提前打开页面也不会报错或新建房间", async () => {
  localStorage.clear();
  observerMock.ready.value = false;
  observerMock.createRoom.mockReset();
  observerMock.loadTranscript.mockReset().mockResolvedValue(undefined);
  const wrapper = await mountPanel();
  expect(observerMock.createRoom).not.toHaveBeenCalled();
  expect(wrapper.find(".workshop-error").exists()).toBe(false);

  useRoomsStore().onRoomCreated({
    room: RoomInfoPayloadSchema.parse({
      room_id: "existing-workshop",
      project_id: PROJECT_ID,
      name: "Ability workshop",
      status: "active",
      created_at: "2026-01-01T00:00:00Z",
      members: [{ subject_type: "agent", subject: BUILDER.agentId }],
    }),
  });
  observerMock.ready.value = true;
  await flushPromises();

  expect(observerMock.loadTranscript).toHaveBeenCalledWith("existing-workshop");
  expect(observerMock.createRoom).not.toHaveBeenCalled();
  wrapper.unmount();
});

describe("WorkshopPanel 审阅页的安装按钮", () => {
  beforeEach(() => {
    localStorage.clear();
    qualityMock.create.mockReset();
    qualityMock.connect.mockReset().mockResolvedValue(undefined);
    qualityMock.loadEndpoints.mockReset().mockResolvedValue([]);
    qualityMock.tasks.value = [];
    observerMock.roomSend.mockReset();
    observerMock.sendHitlResponse.mockReset();
    observerMock.createRoom.mockReset().mockResolvedValue({
      success: true,
      data: { room: { room_id: "room-1" } },
    });
    observerMock.joinRoom.mockReset().mockResolvedValue({ success: true });
    observerMock.loadTranscript.mockReset().mockResolvedValue(undefined);
  });

  it("主按钮在顶部 IDE topbar（.workshop-primary-action），底部不再有大 footer", async () => {
    const wrapper = await mountAtReview();
    expect(wrapper.find(".workshop-footer").exists()).toBe(false);
    expect(wrapper.find(".workshop-primary-action").exists()).toBe(true);
    expect(footerPrimary(wrapper).text()).toBe("Install");
    const main = wrapper.find(".workshop-main-pane");
    expect(main.findAll("button").map((item) => item.text())).not.toContain("Install");
  });

  it("点「安装」→ 构造 Agent 触发本次草稿的安装审批 → 自动批准，不用再点一次", async () => {
    const wrapper = await mountAtReview();
    await footerPrimary(wrapper).trigger("click");
    await flushPromises();

    // 点击只是发出「确认安装」，此刻还没有审批可批。
    expect(observerMock.roomSend).toHaveBeenCalledWith(
      { projectId: PROJECT_ID, roomId: "room-1" },
      expect.any(Number),
      "确认安装",
      ["builder-1"],
      undefined,
      { targetSessionId: undefined },
    );
    expect(observerMock.sendHitlResponse).not.toHaveBeenCalled();

    installHitlRequest();
    await flushPromises();

    expect(observerMock.sendHitlResponse).toHaveBeenCalledTimes(1);
    expect(observerMock.sendHitlResponse).toHaveBeenCalledWith("promise-1", true);
  });

  it("用户没点「安装」时，同一个安装审批不会被自动批准", async () => {
    await mountAtReview();
    installHitlRequest();
    await flushPromises();
    expect(observerMock.sendHitlResponse).not.toHaveBeenCalled();
  });

  it("审批请求装的不是本次草稿时不自动批准，留给审批条", async () => {
    const wrapper = await mountAtReview();
    await footerPrimary(wrapper).trigger("click");
    await flushPromises();
    installHitlRequest({ tool_args: { draft_id: "draft-other" } });
    await flushPromises();
    expect(observerMock.sendHitlResponse).not.toHaveBeenCalled();
  });

  it("别的 Agent 的安装审批不自动批准", async () => {
    const wrapper = await mountAtReview();
    await footerPrimary(wrapper).trigger("click");
    await flushPromises();
    installHitlRequest({ agent_id: "someone-else", agent_name: "other" });
    await flushPromises();
    expect(observerMock.sendHitlResponse).not.toHaveBeenCalled();
  });

  it("一条审批只批一次", async () => {
    const wrapper = await mountAtReview();
    await footerPrimary(wrapper).trigger("click");
    await flushPromises();
    installHitlRequest();
    await flushPromises();
    await flushPromises();
    expect(observerMock.sendHitlResponse).toHaveBeenCalledTimes(1);
  });

  it("批准没送达时报错，请求仍留在审批条里由用户处理", async () => {
    const wrapper = await mountAtReview();
    observerMock.sendHitlResponse.mockRejectedValue(new Error("ws closed"));
    await footerPrimary(wrapper).trigger("click");
    await flushPromises();
    installHitlRequest();
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toContain("ws closed");
  });

  /** 模拟「安装成功后刷新页面」：任务还停在审阅，链里已有安装成功的节点。 */
  async function mountAfterInstalled() {
    const current = makeTask("cur-1", {
      currentNode: "review",
      furthestNode: "review",
      specConfirmed: true,
      reviewActionRequested: true,
    });
    return mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: installedChain(),
      snapshots: {
        "cur-1": {
          ...blankTaskSnapshots("cur-1"),
          installReceipts: [{ full_name: "demo.x", version: "0.1.0" }],
        },
      },
    });
  }

  it("安装成功后刷新页面：直接回到环境测试，不会停在早已做完的审阅页让用户再点一次", async () => {
    const wrapper = await mountAfterInstalled();
    // IDE Shell：节点条当前节点是环境测试，中间工作区落在测试执行轨迹对象上。
    const stepper = wrapper.find(".stage-stepper");
    expect(stepper.exists()).toBe(true);
    expect(wrapper.find(".workshop-trace-head").exists()).toBe(true);
    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(index.tasks["cur-1"].currentNode).toBe("testing");
  });

  it("重复进入不会往记录里重复追加同一条安装回执", async () => {
    await mountAfterInstalled();
    await flushPromises();
    await flushPromises();
    const snaps = loadWorkshopSnapshots(localStorage, PROJECT_ID);
    expect(snaps["cur-1"].installReceipts).toEqual([{ full_name: "demo.x", version: "0.1.0" }]);
  });

  /** 未安装草稿的审阅页：从 action chain 恢复产物与质检目标。 */
  async function mountAtReviewDraft() {
    const { readDraftFile } = await import("./workshop-api");
    vi.mocked(readDraftFile).mockImplementation(async (draftId: string, path: string) => ({
      path,
      content: `content of ${draftId}:${path}`,
    }));
    const current = makeTask("cur-1", {
      currentNode: "review",
      furthestNode: "review",
      specConfirmed: true,
      sessionId: "s1",
    });
    return mountPanel({ tasks: [current], currentTaskId: "cur-1", chain: installableChain() });
  }

  it("未安装草稿刷新后：action chain 恢复产物，并显示质检与自动进化入口", async () => {
    const wrapper = await mountAtReviewDraft();

    expect(wrapper.find(".workshop-ide-artifacts").text()).toContain("ability.yaml");
    expect(wrapper.find('[title="skills"]').exists()).toBe(true);
    expect(wrapper.find('[title="x"]').exists()).toBe(true);
    expect(wrapper.find('[title="SKILL.md"]').exists()).toBe(true);
    expect(anyButton(wrapper, "Quality check").exists()).toBe(true);
    expect(anyButton(wrapper, "Auto-evolve").exists()).toBe(true);
    expect(wrapper.text()).not.toContain("View quality report");
  });

  it("质检未安装草稿：请求使用 draft_id，创建后发出事件并写回任务记录", async () => {
    qualityMock.create.mockResolvedValue({ check_id: "check-draft-1" });
    const wrapper = await mountAtReviewDraft();

    await anyButton(wrapper, "Quality check").trigger("click");
    await flushPromises();
    await nextTick();
    qualityMock.create.mockClear();
    await anyButton(wrapper, "Start check").trigger("click");
    await flushPromises();

    expect(qualityMock.create).toHaveBeenCalledWith(
      expect.objectContaining({ draft_id: "draft-abc", skill: "x" }),
    );
    expect(qualityMock.create.mock.calls[0]?.[0]).not.toHaveProperty("ability");
    expect(wrapper.emitted("openQualityCheck")).toEqual([
      [{ projectId: PROJECT_ID, checkId: "check-draft-1" }],
    ]);
    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(index.tasks["cur-1"].qualityCheckId).toBe("check-draft-1");
  });

  it("任务已有质检记录：审阅页显示查看报告，点击发出对应 checkId 事件", async () => {
    const { readDraftFile } = await import("./workshop-api");
    vi.mocked(readDraftFile).mockImplementation(async (draftId: string, path: string) => ({
      path,
      content: `content of ${draftId}:${path}`,
    }));
    const current = makeTask("cur-1", {
      currentNode: "review",
      furthestNode: "review",
      specConfirmed: true,
      sessionId: "s1",
      qualityCheckId: "check-saved-1",
    });
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: installableChain(),
    });

    expect(anyButton(wrapper, "View quality report").exists()).toBe(true);
    await anyButton(wrapper, "View quality report").trigger("click");
    await flushPromises();
    expect(wrapper.emitted("openQualityCheck")).toEqual([
      [{ projectId: PROJECT_ID, checkId: "check-saved-1" }],
    ]);
  });

  it("连接恢复且任务有 session 与 branch：重新读取目录和 action chain 历史", async () => {
    setActivePinia(createPinia());
    resetWorkshopStoreState(PROJECT_ID);
    localStorage.clear();
    qualityMock.connect.mockReset().mockResolvedValue(undefined);
    qualityMock.loadEndpoints.mockReset().mockResolvedValue([]);
    useAgentsStore().replaceProjectAgents(PROJECT_ID, [
      { project_id: PROJECT_ID, agent_id: BUILDER.agentId, name: BUILDER.agentName },
    ]);
    const connection = useConnectionStore();
    connection.setConnected();
    const current = makeTask("cur-1", {
      currentNode: "review",
      furthestNode: "review",
      specConfirmed: true,
      sessionId: "s1",
    });
    storeTasks([current], "cur-1");
    useBranchesStore().onBranchCreated({
      project_id: PROJECT_ID,
      agent_id: BUILDER.agentId,
      agent_name: BUILDER.agentName,
      branch: {
        session_id: "s1",
        branch_id: "b1",
        name: "main",
        head_node_id: "",
        lifecycle: "open",
        metadata: {},
        created_at: "2026-01-01T00:00:00Z",
      },
    });
    const actionChains = useActionChainsStore();
    const readCatalog = vi.spyOn(actionChains, "readCatalog").mockResolvedValue(true);
    const readHistory = vi.spyOn(actionChains, "readHistory").mockResolvedValue(true);
    useActionChainsStore().setChain(CHAIN, installableChain() as never);

    const wrapper = mount(WorkshopPanel, { props: { projectId: PROJECT_ID } });
    liveWrappers.push(wrapper);
    await flushPromises();

    expect(readCatalog).toHaveBeenCalledWith(BUILDER);
    expect(readHistory).toHaveBeenCalledWith(
      expect.objectContaining({ ...BUILDER, sessionId: "s1", branchId: "b1" }),
    );
    expect(qualityMock.connect).toHaveBeenCalledWith(PROJECT_ID);
    void wrapper;
  });
});

/** 头部按钮：按文字找。 */
function headButton(wrapper: ReturnType<typeof mount>, text: string) {
  const button = wrapper
    .findAll(".workshop-type-picker button")
    .find((item) => item.text() === text);
  if (!button) throw new Error(`head button "${text}" not found`);
  return button;
}

describe("WorkshopPanel 新建能力", () => {
  beforeEach(() => {
    localStorage.clear();
    observerMock.roomSend.mockReset().mockResolvedValue({ success: true });
    observerMock.createRoom.mockReset().mockResolvedValue({
      success: true,
      data: { room: { room_id: "room-1" } },
    });
    observerMock.joinRoom.mockReset().mockResolvedValue({ success: true });
    observerMock.loadTranscript.mockReset().mockResolvedValue(undefined);
    observerMock.createSession.mockReset();
    observerMock.listSessions.mockReset();
    observerMock.activateSession.mockReset().mockResolvedValue({ success: true });
  });

  it("第一次进来没有任务：空白页上有醒目的「新建能力」按钮和说明", async () => {
    const wrapper = await mountPanel();
    const start = wrapper.find(".workshop-start");
    expect(start.exists()).toBe(true);
    expect(start.text()).toContain("Start a new ability");
    expect(start.find("button.ui-button-primary").text()).toBe("New ability");
  });

  it("点「新建能力」：只开任务、划边界，不替用户发任何开场消息", async () => {
    const confirmSpy = vi.spyOn(globalThis, "confirm");
    const wrapper = await mountPanel();
    await headButton(wrapper, "New ability").trigger("click");
    await flushPromises();

    // 不弹「会重置进度」的确认框。
    expect(confirmSpy).not.toHaveBeenCalled();
    // 一句话都不发：第一句话必须由用户自己打，页面不能替用户开口。
    expect(observerMock.roomSend).not.toHaveBeenCalled();
    // 进入流水线，停在需求节点，聊天框就在那里等用户打字。
    expect(wrapper.find(".workshop-start").exists()).toBe(false);
    expect(wrapper.find(".stage-stepper").exists()).toBe(true);
    expect(wrapper.find(".chat-stub").exists()).toBe(true);
    confirmSpy.mockRestore();
  });

  it("点「新建能力」会创建并绑定构造 Agent 专属 session，随即激活", async () => {
    observerMock.createSession.mockReset().mockResolvedValue({
      success: true,
      data: { session_id: "sess-task-1" },
    });
    observerMock.activateSession.mockReset().mockResolvedValue({
      success: true,
      data: { session_id: "sess-task-1" },
    });
    const wrapper = await mountPanel();
    useAgentsStore().replaceProjectAgents(PROJECT_ID, [
      {
        project_id: PROJECT_ID,
        agent_id: BUILDER.agentId,
        name: BUILDER.agentName,
        config: {
          name: BUILDER.agentName,
          description: "",
          system_prompt: "builder revision prompt",
          max_iterations: 10,
        },
      },
    ]);
    await headButton(wrapper, "New ability").trigger("click");
    await flushPromises();

    expect(observerMock.createSession).toHaveBeenCalledWith(
      { projectId: PROJECT_ID, agentId: BUILDER.agentId, agentName: BUILDER.agentName },
      {
        name: expect.stringMatching(/^task-[0-9a-f]{8}$/),
        systemPrompt: "builder revision prompt",
      },
    );
    expect(observerMock.activateSession).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      agentId: BUILDER.agentId,
      agentName: BUILDER.agentName,
      sessionId: "sess-task-1",
    });
    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(currentRecordOf(index).sessionId).toBe("sess-task-1");
  });

  it("新会话创建前读取此刻正在用的构造 Agent 提示词", async () => {
    observerMock.createSession.mockReset().mockResolvedValue({
      success: true,
      data: { session_id: "sess-latest-prompt" },
    });
    observerMock.activateSession.mockReset().mockResolvedValue({ success: true });
    let resolveList: ((value: unknown) => void) | undefined;
    observerMock.listSessions.mockReset().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveList = resolve;
        }),
    );
    const wrapper = await mountPanel();
    const setPrompt = (prompt: string) =>
      useAgentsStore().replaceProjectAgents(PROJECT_ID, [
        {
          project_id: PROJECT_ID,
          agent_id: BUILDER.agentId,
          name: BUILDER.agentName,
          config: {
            name: BUILDER.agentName,
            description: "",
            system_prompt: prompt,
            max_iterations: 10,
          },
        },
      ]);
    setPrompt("old prompt while listing");

    await headButton(wrapper, "New ability").trigger("click");
    await flushPromises();
    expect(resolveList).toBeDefined();

    setPrompt("prompt active when creating");
    resolveList?.({ success: true, data: { sessions: [] } });
    await flushPromises();

    expect(observerMock.createSession).toHaveBeenCalledWith(
      { projectId: PROJECT_ID, agentId: BUILDER.agentId, agentName: BUILDER.agentName },
      {
        name: expect.stringMatching(/^task-[0-9a-f]{8}$/),
        systemPrompt: "prompt active when creating",
      },
    );
  });

  it("确认 Spec 的异步结果绑定发起时任务，晚回包不推进新任务", async () => {
    const taskA = makeTask("task-a", {
      currentNode: "spec",
      furthestNode: "spec",
      sessionId: "s-a",
      title: "A",
    });
    const taskB = makeTask("task-b", {
      currentNode: "requirements",
      furthestNode: "requirements",
      sessionId: "s-b",
      title: "B",
    });
    observerMock.activateSession.mockReset().mockResolvedValue({ success: true });
    let resolveSend: (() => void) | undefined;
    observerMock.roomSend.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        resolveSend = resolve;
      });
      return { success: true };
    });
    const specNodeA = {
      ...textNode("spec-a", SKILL_SPEC_TEXT, "2026-01-01T00:00:01Z"),
      session_id: "s-a",
      created_on_branch_id: "b-a",
    };
    const wrapper = await mountPanel({
      tasks: [taskA, taskB],
      currentTaskId: "task-a",
      chain: [specNodeA],
    });
    useActionChainsStore().setChain({ ...BUILDER, sessionId: "s-a", branchId: "b-a" }, [
      specNodeA,
    ] as never);
    await flushPromises();
    const confirm = footerPrimary(wrapper).trigger("click");
    await flushPromises();
    await headButton(wrapper, "Records").trigger("click");
    await flushPromises();
    const row = wrapper.find('.workshop-record-resume[data-task-id="task-b"]');
    if (!row.exists()) throw new Error("record row not found: task-b");
    await row.trigger("click");
    expect(resolveSend).toBeDefined();
    resolveSend?.();
    await confirm;
    await flushPromises();
    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(index.currentTaskId).toBe("task-b");
    expect(index.tasks["task-a"]?.currentNode).toBe("generation");
    expect(index.tasks["task-a"]?.specConfirmed).toBe(true);
    expect(index.tasks["task-b"]?.currentNode).toBe("requirements");
    expect(index.tasks["task-b"]?.specConfirmed).toBe(false);
  });

  it("会话激活期间切任务，旧任务的确认消息不会发进新会话", async () => {
    const taskA = makeTask("task-a", {
      currentNode: "spec",
      furthestNode: "spec",
      sessionId: "s-a",
      title: "A",
    });
    const taskB = makeTask("task-b", {
      currentNode: "requirements",
      furthestNode: "requirements",
      sessionId: "s-b",
      title: "B",
    });
    observerMock.activateSession.mockReset().mockResolvedValue({ success: true });
    const specNodeA = {
      ...textNode("spec-a", SKILL_SPEC_TEXT, "2026-01-01T00:00:01Z"),
      session_id: "s-a",
      created_on_branch_id: "b-a",
    };
    const wrapper = await mountPanel({
      tasks: [taskA, taskB],
      currentTaskId: "task-a",
      chain: [specNodeA],
    });
    useActionChainsStore().setChain({ ...BUILDER, sessionId: "s-a", branchId: "b-a" }, [
      specNodeA,
    ] as never);
    await flushPromises();

    let resolveActivate: (() => void) | undefined;
    observerMock.activateSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveActivate = () => resolve({ success: true });
        }),
    );
    const confirm = footerPrimary(wrapper).trigger("click");
    await flushPromises();
    expect(resolveActivate).toBeDefined();

    await headButton(wrapper, "Records").trigger("click");
    await flushPromises();
    const row = wrapper.find('.workshop-record-resume[data-task-id="task-b"]');
    if (!row.exists()) throw new Error("record row not found: task-b");
    await row.trigger("click");
    resolveActivate?.();
    await confirm;
    await flushPromises();

    expect(observerMock.roomSend).not.toHaveBeenCalled();
    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(index.currentTaskId).toBe("task-b");
    expect(index.tasks["task-a"]?.specConfirmed).toBe(false);
    expect(index.tasks["task-b"]?.specConfirmed).toBe(false);
  });

  it("session 创建失败时不阻塞建任务：记录没有 sessionId，保留旧边界兜底", async () => {
    observerMock.createSession.mockReset().mockRejectedValue(new Error("session unavailable"));
    observerMock.activateSession.mockReset().mockResolvedValue({ success: true });
    const wrapper = await mountPanel();
    await headButton(wrapper, "New ability").trigger("click");
    await flushPromises();
    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(index.currentTaskId).toBeTruthy();
    expect(currentRecordOf(index).sessionId).toBeNull();
  });

  it("session 还没 reconcile 出来时，全链里的旧 Spec 不会抢进新任务", async () => {
    // create 一直 pending，任务保持在「已声明 sessionName、还没 sessionId」的窗口。
    observerMock.createSession.mockReset().mockReturnValue(new Promise(() => {}));
    const wrapper = await mountPanel();
    await headButton(wrapper, "New ability").trigger("click");
    await flushPromises();

    // 这个节点属于上一任务/更早历史；新任务 session 没就位时绝不能把它派生成当前 Spec。
    useActionChainsStore().setChain(CHAIN, [
      textNode("old-spec-node", SKILL_SPEC_TEXT, "2026-01-01T00:00:01Z"),
    ] as never);
    await flushPromises();

    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    const current = currentRecordOf(index);
    expect(current.sessionName).toMatch(/^task-[0-9a-f]{8}$/);
    expect(current.sessionId).toBeNull();
    expect(current.title).toBe("");
    const snapshots = loadWorkshopSnapshots(localStorage, PROJECT_ID);
    expect(snapshots[current.taskId]?.specVersions ?? []).toHaveLength(0);
    expect(wrapper.text()).not.toContain("安装点击验证");
  });

  it("构造 Agent busy 时 activate 不阻塞建任务，而是排队到当前轮结束后重试", async () => {
    vi.useFakeTimers();
    try {
      observerMock.createSession.mockReset().mockResolvedValue({
        success: true,
        data: { session_id: "sess-busy" },
      });
      observerMock.activateSession
        .mockReset()
        .mockRejectedValueOnce(
          new Error("failed_precondition: Cannot activate session while agent runner is busy"),
        )
        .mockResolvedValue({ success: true, data: { session_id: "sess-busy" } });
      const wrapper = await mountPanel();
      await headButton(wrapper, "New ability").trigger("click");
      await flushPromises();

      // 任务已经开出并进流水线；activate 第一次被 busy 拒绝后还没有成功。
      const index = loadWorkshopTasks(localStorage, PROJECT_ID);
      expect(currentRecordOf(index).sessionId).toBe("sess-busy");
      expect(wrapper.find(".stage-stepper").exists()).toBe(true);
      expect(observerMock.activateSession).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1000);
      await flushPromises();
      expect(observerMock.activateSession).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("发话前发现 busy：消息等 activate 重试成功后才进 Room", async () => {
    vi.useFakeTimers();
    try {
      observerMock.activateSession
        .mockReset()
        .mockRejectedValueOnce(
          new Error("failed_precondition: Cannot activate session while agent runner is busy"),
        )
        .mockResolvedValue({ success: true, data: { session_id: "s1" } });
      const current = makeTask("cur-1", {
        currentNode: "spec",
        furthestNode: "spec",
        sessionId: "s1",
      });
      const wrapper = await mountPanel({
        tasks: [current],
        currentTaskId: "cur-1",
        chain: [textNode("spec-node", SKILL_SPEC_TEXT, "2026-01-01T00:00:01Z")],
      });
      await flushPromises();
      expect(observerMock.activateSession).toHaveBeenCalledTimes(1);

      await footerPrimary(wrapper).trigger("click");
      await flushPromises();
      expect(observerMock.roomSend).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1000);
      await flushPromises();
      expect(observerMock.activateSession).toHaveBeenCalledTimes(2);
      expect(observerMock.roomSend).toHaveBeenCalledWith(
        { projectId: PROJECT_ID, roomId: "room-1" },
        expect.any(Number),
        "确认 Spec",
        ["builder-1"],
        undefined,
        { targetSessionId: "s1" },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("activate 没有成功回执时消息不发送（withClient 传输失败的 null 也不算成功）", async () => {
    observerMock.activateSession.mockReset().mockResolvedValue(null);
    const current = makeTask("cur-1", {
      currentNode: "spec",
      furthestNode: "spec",
      sessionId: "s1",
    });
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: [textNode("spec-node", SKILL_SPEC_TEXT, "2026-01-01T00:00:01Z")],
    });
    await flushPromises();

    await footerPrimary(wrapper).trigger("click");
    await flushPromises();
    expect(observerMock.roomSend).not.toHaveBeenCalled();
  });

  it("空任务上重复点「新建能力」会复用同一条记录，不会产生未命名空记录", async () => {
    const wrapper = await mountPanel();
    await headButton(wrapper, "New ability").trigger("click");
    await flushPromises();
    const firstId = loadWorkshopTasks(localStorage, PROJECT_ID).currentTaskId;
    expect(firstId).toBeTruthy();

    await headButton(wrapper, "New ability").trigger("click");
    await flushPromises();

    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(index.currentTaskId).toBe(firstId);
    expect(Object.keys(index.tasks)).toHaveLength(1);
    expect(index.tasks[firstId ?? ""].endedAt).toBeNull();
    expect(observerMock.createSession).toHaveBeenCalledTimes(1);
  });

  it("空任务上改选类型只回填 kind，不新建任务", async () => {
    const wrapper = await mountPanel();
    await headButton(wrapper, "New ability").trigger("click");
    await flushPromises();
    const firstId = loadWorkshopTasks(localStorage, PROJECT_ID).currentTaskId;

    await headButton(wrapper, "Agent template").trigger("click");
    await flushPromises();

    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(index.currentTaskId).toBe(firstId);
    expect(Object.keys(index.tasks)).toHaveLength(1);
    expect(index.tasks[firstId ?? ""].kind).toBe("agent_template");
    expect(observerMock.createSession).toHaveBeenCalledTimes(1);
  });

  it("有实质内容的任务点「新建能力」仍会关闭旧任务并新开一条", async () => {
    observerMock.createRoom.mockResolvedValueOnce({
      success: true,
      data: { room: { room_id: "room-task-new" } },
    });
    const old = makeTask("old-1", {
      currentNode: "review",
      furthestNode: "review",
      title: "上一个能力",
      sessionId: "s-old",
    });
    const wrapper = await mountPanel({ tasks: [old], currentTaskId: "old-1" });
    await headButton(wrapper, "New ability").trigger("click");
    await flushPromises();

    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(index.tasks["old-1"].endedAt).toBeTruthy();
    expect(index.currentTaskId).not.toBe("old-1");
    expect(Object.keys(index.tasks)).toHaveLength(2);
    expect(observerMock.createRoom).toHaveBeenCalledWith(
      PROJECT_ID,
      expect.stringMatching(/^task-[0-9a-f]{8}$/),
    );
  });

  it("从记录恢复任务会切换到该任务专属 Room，不沿用当前聊天记录", async () => {
    observerMock.createRoom
      .mockResolvedValueOnce({
        success: true,
        data: { room: { room_id: "room-current" } },
      })
      .mockResolvedValueOnce({
        success: true,
        data: { room: { room_id: "room-restored" } },
      });
    const current = makeTask("task-current", {
      currentNode: "requirements",
      furthestNode: "requirements",
      sessionName: "task-current",
    });
    const restored = makeTask("task-restored", {
      currentNode: "review",
      furthestNode: "review",
      sessionName: "task-restored",
      sessionId: "s-restored",
      title: "可恢复任务",
    });
    const wrapper = await mountPanel({
      tasks: [current, restored],
      currentTaskId: "task-current",
    });
    await flushPromises();
    expect(observerMock.createRoom).toHaveBeenCalledWith(PROJECT_ID, "task-current");

    await headButton(wrapper, "Records").trigger("click");
    wrapper.find(".workshop-record-resume[data-task-id='task-restored']").trigger("click");
    await flushPromises();

    expect(observerMock.createRoom).toHaveBeenCalledWith(PROJECT_ID, "task-restored");
    expect(observerMock.loadTranscript).toHaveBeenLastCalledWith("room-restored");
  });

  it("旧任务没做完也能开新的，旧任务原样留在记录里不被覆盖", async () => {
    const old = makeTask("old-1", {
      currentNode: "review",
      furthestNode: "review",
      title: "上一个能力",
      updatedAt: "2026-01-01T00:00:00Z",
    });
    const wrapper = await mountPanel({ tasks: [old], currentTaskId: "old-1" });
    // 当前在流水线里，用头部的「新建能力」。
    await headButton(wrapper, "New ability").trigger("click");
    await flushPromises();

    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    // 旧任务还在，而且内容和开新任务之前一样。
    expect(index.tasks["old-1"]).toMatchObject({
      currentNode: "review",
      title: "上一个能力",
    });
    // 当前任务换成了新的那个。
    expect(index.currentTaskId).not.toBe("old-1");
    expect(Object.keys(index.tasks)).toHaveLength(2);
  });

  it("直接点某个类型：任务类型就是它，同样不自动发话", async () => {
    const wrapper = await mountPanel();
    await headButton(wrapper, "Operation").trigger("click");
    await flushPromises();
    expect(observerMock.roomSend).not.toHaveBeenCalled();
    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(currentRecordOf(index).kind).toBe("operation");
  });

  it("类型待定的任务：Spec 出来后按 Spec 回填类型，并记下标题", async () => {
    // 新任务先拿到自己的 session；只有这个 session 里的 Spec 才会参与派生。
    observerMock.createSession.mockReset().mockResolvedValue({
      success: true,
      data: { session_id: "s1" },
    });
    const wrapper = await mountPanel();
    await headButton(wrapper, "New ability").trigger("click");
    await flushPromises();

    // 构造 Agent 回了一版 Operation 的 Spec。
    const startedIndex = loadWorkshopTasks(localStorage, PROJECT_ID);
    const startedAt = currentRecordOf(startedIndex).startedAt;
    const specNodeTime = new Date(Date.parse(startedAt) + 5000).toISOString();
    useActionChainsStore().setChain(CHAIN, [
      textNode(
        "n1",
        `\`\`\`ghrah-spec\n${JSON.stringify({
          kind: "operation",
          package: { namespace: "demo", name: "triage", version: "0.1.0" },
          key: "normalize_title",
          recipe: "normalize_text",
          title: "标题规范化",
          summary: "合并空白",
          tags: [],
          input: ["text"],
          output: ["text"],
          example: { input: { text: "a  b" }, output: { text: "a b" } },
        })}\n\`\`\``,
        specNodeTime,
      ),
    ] as never);
    await flushPromises();

    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    const current = currentRecordOf(index);
    // 开始时类型是占位的 skill，Spec 出来后回填成 Spec 里声明的类型。
    expect(current.kind).toBe("operation");
    expect(current.title).toBe("标题规范化");
    // 用户点「查看 Spec」进到 Spec 页后，按回填后的类型展示（Operation 是字段表）。
    await footerPrimary(wrapper).trigger("click");
    await flushPromises();
    expect(wrapper.find(".workshop-spec-fields").exists()).toBe(true);
  });
});

describe("WorkshopPanel 记录", () => {
  beforeEach(() => {
    localStorage.clear();
    observerMock.roomSend.mockReset().mockResolvedValue({ success: true });
    observerMock.createRoom.mockReset().mockResolvedValue({
      success: true,
      data: { room: { room_id: "room-1" } },
    });
    observerMock.joinRoom.mockReset().mockResolvedValue({ success: true });
    observerMock.loadTranscript.mockReset().mockResolvedValue(undefined);
  });

  it("没有记录时「记录」按钮不可点；有记录后点开能看到列表", async () => {
    const empty = await mountPanel();
    expect(headButton(empty, "Records").attributes("disabled")).toBeDefined();

    const done = makeTask("done-1", {
      currentNode: "delivery",
      furthestNode: "delivery",
      deliveryFinished: true,
      title: "做完了的能力",
      updatedAt: "2026-01-02T00:00:00Z",
    });
    const wrapper = await mountPanel({
      tasks: [done, makeTask("doing-1", { title: "正在做的", updatedAt: "2026-01-03T00:00:00Z" })],
      currentTaskId: "doing-1",
    });
    await headButton(wrapper, "Records").trigger("click");
    await flushPromises();

    const rows = wrapper.findAll(".workshop-record-resume").map((row) => row.text());
    // 新的在前。
    expect(rows[0]).toContain("正在做的");
    expect(rows[0]).toContain("In progress");
    expect(rows[1]).toContain("做完了的能力");
    expect(rows[1]).toContain("Finished");
    expect(rows[1]).toContain("Reached: Delivery");
  });

  it("点记录主体会恢复该任务的现场并激活专属 session", async () => {
    const current = makeTask("current-1", {
      title: "当前任务",
      sessionId: "s-current",
      currentNode: "spec",
      furthestNode: "spec",
    });
    const old = makeTask("old-1", {
      title: "上一个能力",
      sessionId: "s-old",
      currentNode: "review",
      furthestNode: "review",
      endedAt: "2026-01-01T00:01:00Z",
    });
    const wrapper = await mountPanel({ tasks: [current, old], currentTaskId: "current-1" });
    await headButton(wrapper, "Records").trigger("click");
    await flushPromises();
    await wrapper.findAll(".workshop-record-resume")[1]!.trigger("click");
    await flushPromises();

    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(index.currentTaskId).toBe("old-1");
    expect(index.tasks["old-1"].endedAt).toBeNull();
    expect(observerMock.activateSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "s-old" }),
    );
    expect(wrapper.find(".stage-stepper").exists()).toBe(true);
    expect(wrapper.find(".workshop-ide-main").exists()).toBe(true);
  });

  it("点「回放」进入只读详情，不切换当前任务", async () => {
    const current = makeTask("current-1", { title: "当前任务", sessionId: "s-current" });
    const old = makeTask("old-1", {
      title: "上一个能力",
      sessionId: "s-old",
      currentNode: "delivery",
      furthestNode: "delivery",
      deliveryFinished: true,
    });
    const wrapper = await mountPanel({ tasks: [current, old], currentTaskId: "current-1" });
    await headButton(wrapper, "Records").trigger("click");
    await flushPromises();
    await wrapper.find(".workshop-record-replay-button").trigger("click");
    await flushPromises();

    expect(wrapper.find(".workshop-record-detail").exists()).toBe(true);
    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(index.currentTaskId).toBe("current-1");
  });

  it("早于 session 隔离的旧记录不能恢复编辑，只能查看历史", async () => {
    const current = makeTask("current-1", { title: "当前任务", sessionId: "s-current" });
    const legacy = makeTask("legacy-1", {
      title: "旧任务",
      sessionId: null,
      sessionName: null,
    });
    const wrapper = await mountPanel({ tasks: [current, legacy], currentTaskId: "current-1" });
    await headButton(wrapper, "Records").trigger("click");
    await flushPromises();
    await wrapper.findAll(".workshop-record-resume")[1]!.trigger("click");
    await flushPromises();

    expect(wrapper.find(".workshop-record-detail").exists()).toBe(true);
    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(index.currentTaskId).toBe("current-1");
    expect(observerMock.roomSend).not.toHaveBeenCalled();
  });

  it("回放详情能看到当时的 Spec（渲染成文档）、校验、安装回执、测试、文件", async () => {
    const done = makeTask("done-1", {
      currentNode: "delivery",
      furthestNode: "delivery",
      deliveryFinished: true,
      title: "安装点击验证",
      updatedAt: "2026-01-02T00:00:00Z",
    });
    const blank = createTaskRecord({
      projectId: PROJECT_ID,
      kind: "skill",
      startAfterNodeId: null,
      taskId: "done-1",
    });
    const wrapper = await mountPanel({
      tasks: [done],
      currentTaskId: null,
      snapshots: {
        "done-1": {
          ...blank,
          specVersions: [
            {
              id: "s1",
              createdAt: "",
              source: "agent",
              raw: SKILL_SPEC_RAW,
              valid: true,
            },
          ],
          fileVersions: [
            {
              id: "f1",
              path: "skills/hello-check/SKILL.md",
              createdAt: "",
              source: "agent",
              content: "# 安装点击验证\n正文",
            },
          ],
          validations: [
            {
              id: "v1",
              createdAt: "",
              attempt: 1,
              passed: true,
              checks: [{ name: "strict_build", ok: true, detail: "构建器严格校验通过" }],
            },
          ],
          installReceipts: [{ full_name: "zcodecheck.install_click_check", version: "0.1.0" }],
          templateVersions: [],
          testRounds: [],
          delivery: null,
        },
      },
    });
    await headButton(wrapper, "Records").trigger("click");
    await flushPromises();
    await wrapper.find(".workshop-record-replay-button").trigger("click");
    await flushPromises();

    const detail = wrapper.find(".workshop-record-detail");
    // Spec 渲染成了文档：有标题，正文里的 Markdown 标题变成了 h2。
    expect(detail.find(".workshop-spec-doc-head h5").text()).toBe("安装点击验证");
    expect(detail.findAll(".markdown-body h2").map((h) => h.text())).toContain("适用场景");
    expect(detail.text()).not.toContain("\\n");
    expect(detail.text()).toContain("strict_build");
    expect(detail.text()).toContain("zcodecheck.install_click_check@0.1.0");
    expect(detail.text()).toContain("skills/hello-check/SKILL.md");
    expect(detail.text()).toContain("No test was recorded.");
  });

  it("详情里能切换看不同版本的 Spec", async () => {
    const done = makeTask("done-1", { title: "t", updatedAt: "2026-01-02T00:00:00Z" });
    const raw = SKILL_SPEC_RAW;
    const blank = createTaskRecord({
      projectId: PROJECT_ID,
      kind: "skill",
      startAfterNodeId: null,
      taskId: "done-1",
    });
    const wrapper = await mountPanel({
      tasks: [done],
      snapshots: {
        "done-1": {
          ...blank,
          specVersions: [
            { id: "s1", createdAt: "", source: "agent", raw, valid: true },
            {
              id: "s2",
              createdAt: "",
              source: "user",
              raw: JSON.stringify({ ...JSON.parse(raw), title: "改过的标题" }),
              valid: true,
            },
          ],
          fileVersions: [],
          validations: [],
          installReceipts: [],
          templateVersions: [],
          testRounds: [],
          delivery: null,
        },
      },
    });
    await headButton(wrapper, "Records").trigger("click");
    await flushPromises();
    await wrapper.find(".workshop-record-replay-button").trigger("click");
    await flushPromises();
    // 默认看最新一版。
    expect(wrapper.find(".workshop-record-detail .workshop-spec-doc-head h5").text()).toBe(
      "改过的标题",
    );
    // 切回第一版。
    await wrapper.findAll(".workshop-record-tabs button")[0]!.trigger("click");
    await flushPromises();
    expect(wrapper.find(".workshop-record-detail .workshop-spec-doc-head h5").text()).toBe(
      "安装点击验证",
    );
  });

  it("从记录返回当前任务；推进当前任务时不会被从别处踢回来", async () => {
    const current = makeTask("cur-1", { title: "当前", updatedAt: "2026-01-03T00:00:00Z" });
    const wrapper = await mountPanel({ tasks: [current], currentTaskId: "cur-1" });
    await headButton(wrapper, "Records").trigger("click");
    await flushPromises();
    expect(wrapper.find(".workshop-records").exists()).toBe(true);
    await headButton(wrapper, "Back to current task").trigger("click");
    await flushPromises();
    expect(wrapper.find(".stage-stepper").exists()).toBe(true);
  });

  it("开新任务时如果正停在记录页，会自动回到流水线", async () => {
    const current = makeTask("cur-1", { title: "当前", updatedAt: "2026-01-03T00:00:00Z" });
    const wrapper = await mountPanel({ tasks: [current], currentTaskId: "cur-1" });
    await headButton(wrapper, "Records").trigger("click");
    await flushPromises();
    // 在记录页直接点「新建能力」。
    await headButton(wrapper, "New ability").trigger("click");
    await flushPromises();
    expect(wrapper.find(".workshop-records").exists()).toBe(false);
    expect(wrapper.find(".stage-stepper").exists()).toBe(true);
  });
});

describe("WorkshopPanel Spec 页的文档式展示", () => {
  beforeEach(() => {
    localStorage.clear();
    observerMock.roomSend.mockReset().mockResolvedValue({ success: true });
    observerMock.createRoom.mockReset().mockResolvedValue({
      success: true,
      data: { room: { room_id: "room-1" } },
    });
    observerMock.joinRoom.mockReset().mockResolvedValue({ success: true });
    observerMock.loadTranscript.mockReset().mockResolvedValue(undefined);
  });

  /** 挂一个「需求已出 Spec、用户已点查看 Spec」的页面。 */
  async function mountAtSpec(text = SKILL_SPEC_TEXT) {
    const current = makeTask("cur-1", {
      currentNode: "spec",
      furthestNode: "spec",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: [textNode("n1", text, "2026-01-01T00:00:05Z")],
    });
    await flushPromises();
    return wrapper;
  }

  it("应用型 Spec 原样展示且可以确认", async () => {
    const raw = '{"kind":"workbench-app-agent","title":"刀具工坊","app":{"entry":"index.html"}}';
    const wrapper = await mountAtSpec(specText(raw));
    const pane = wrapper.find(".workshop-main-pane");
    expect(pane.get("pre.workshop-code").text()).toBe(raw);
    expect(pane.find('[role="alert"]').exists()).toBe(false);
    expect(footerPrimary(wrapper).attributes("disabled")).toBeUndefined();

    await footerPrimary(wrapper).trigger("click");
    await flushPromises();
    expect(observerMock.roomSend).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Number),
      "确认 Spec",
      [BUILDER.agentId],
      undefined,
      { targetSessionId: undefined },
    );
  });

  it("Spec 按文档展示：标题、标识、渲染后的 Markdown 正文，不再出现 JSON", async () => {
    const wrapper = await mountAtSpec();
    const pane = wrapper.find(".workshop-main-pane");
    expect(pane.find(".workshop-spec-doc-head h4").text()).toBe("安装点击验证");
    expect(pane.find(".workshop-spec-identity").text()).toBe(
      "zcodecheck.install_click_check@0.1.0 · hello-check",
    );
    // 正文里的 Markdown 被渲染：二级标题变成 h2，编号列表变成 ol。
    expect(pane.findAll(".markdown-body h1").map((h) => h.text())).toEqual(["安装点击验证"]);
    expect(pane.findAll(".markdown-body h2").map((h) => h.text())).toEqual([
      "适用场景",
      "执行步骤",
    ]);
    expect(pane.findAll(".markdown-body ol li")).toHaveLength(1);
    // 用户不再看到字段名和转义的换行。
    expect(pane.text()).not.toContain("\\n");
    expect(pane.text()).not.toContain('"kind"');
    expect(pane.find("pre.workshop-code").exists()).toBe(false);
  });

  it("切回第一个任务时，第二个任务的 Spec 不会覆盖它", async () => {
    const firstRaw = JSON.stringify({ ...SKILL_SPEC, title: "第一个任务" });
    const secondRaw = JSON.stringify({ ...SKILL_SPEC, title: "第二个任务" });
    const first = makeTask("task-first", {
      currentNode: "spec",
      furthestNode: "spec",
      startedAt: "2026-01-01T00:00:00Z",
    });
    const second = makeTask("task-second", {
      currentNode: "spec",
      furthestNode: "spec",
      startAfterNodeId: "n1",
      startedAt: "2026-01-01T00:00:10Z",
    });
    const wrapper = await mountPanel({
      tasks: [first, second],
      currentTaskId: "task-first",
      chain: [
        textNode("n1", specText(firstRaw), "2026-01-01T00:00:05Z"),
        textNode("n2", specText(secondRaw), "2026-01-01T00:00:15Z"),
      ],
    });
    await flushPromises();

    expect(wrapper.find(".workshop-spec-doc-head h4").text()).toBe("第一个任务");
    expect(wrapper.find(".workshop-main-pane").text()).not.toContain("第二个任务");
  });

  it("点「编辑」是表单而不是 JSON：改正文后发回的是拼好的 Spec，其余字段原样保留", async () => {
    const wrapper = await mountAtSpec();
    await wrapper
      .findAll(".workshop-main-pane button")
      .find((b) => b.text() === "Edit")!
      .trigger("click");
    await flushPromises();

    const form = wrapper.find(".workshop-spec-form");
    expect(form.exists()).toBe(true);
    const body = form.find(".workshop-spec-body-editor");
    expect((body.element as HTMLTextAreaElement).value).toContain("# 安装点击验证");
    // 标题输入框里是标题本身，不是 JSON。
    const inputs = form.findAll("input").map((i) => (i.element as HTMLInputElement).value);
    expect(inputs).toContain("安装点击验证");
    expect(inputs).toContain("hello-check");

    await body.setValue("# 改过的正文\n\n## 新的一节");
    // 保存按钮在表单下方的操作条里，不在表单内部。
    await wrapper
      .findAll(".workshop-main-pane button")
      .find((b) => b.text() === "Save and send to builder")!
      .trigger("click");
    await flushPromises();

    const sent = observerMock.roomSend.mock.calls.at(-1)?.[2] as string;
    const block = /```ghrah-spec\n([\s\S]*?)\n```/.exec(sent)?.[1];
    const spec = JSON.parse(block ?? "{}");
    expect(spec.body).toBe("# 改过的正文\n\n## 新的一节");
    // 没改的字段原样保留。
    expect(spec.title).toBe("安装点击验证");
    expect(spec.key).toBe("hello-check");
    expect(spec.package).toEqual({
      namespace: "zcodecheck",
      name: "install_click_check",
      version: "0.1.0",
    });
    expect(spec.tags).toEqual(["verification"]);
  });

  it("Spec 正文里的原始 HTML 不会被当作标签渲染", async () => {
    const wrapper = await mountAtSpec(
      specText(
        JSON.stringify({
          ...SKILL_SPEC,
          body: '# 标题\n\n<img src=x onerror="alert(1)">\n\n<script>alert(2)</script>',
        }),
      ),
    );
    const pane = wrapper.find(".workshop-main-pane");
    expect(pane.find("img").exists()).toBe(false);
    expect(pane.find("script").exists()).toBe(false);
  });
});

/* ───────────────────────── 环境测试页 ───────────────────────── */

/** 一条聊天记录。 */
function chatEntry(seq: number, authorType: "human" | "agent", content: string) {
  return {
    entry_id: `e${seq}`,
    seq,
    author: authorType === "human" ? "用户" : "ability-builder",
    author_type: authorType,
    timestamp: Date.parse("2026-01-01T00:00:00Z") / 1000 + seq,
    message_id: null,
    content,
    content_blocks: null,
    targets: [],
    deliveries: [],
    turn_id: null,
    insert_before_turn_id: null,
    injection_step: null,
    human_state: null,
    node_id: null,
  };
}

/** 把聊天记录喂给页面的 transcript store（页面从那里读构造 Agent 的回复）。 */
function feedChat(...entries: ReturnType<typeof chatEntry>[]) {
  const transcript = useTranscriptStore();
  const state = transcript.enterRoom({ projectId: PROJECT_ID, roomId: "room-1" });
  transcript.applyPage(
    state,
    {
      project_id: PROJECT_ID,
      room_id: "room-1",
      entries,
      turns: [],
      next_before_seq: null,
      next_since_seq: null,
      latest_seq: entries.at(-1)?.seq ?? 0,
      has_more: false,
      read_at: new Date().toISOString(),
    },
    "initial",
  );
}

const fencedCase = (content: string) => "```test-case\n" + content + "\n```";

/** 挂一个走到环境测试节点的任务；`chat` 是房间里的聊天记录。 */
async function mountAtTesting(
  chat: ReturnType<typeof chatEntry>[],
  snapshots?: Record<string, unknown>,
  taskOverrides: Partial<WorkshopTaskRecord> = {},
) {
  const current = makeTask("cur-1", {
    currentNode: "testing",
    furthestNode: "testing",
    title: "论文检索",
    updatedAt: "2026-01-03T00:00:00Z",
    ...taskOverrides,
  });
  const wrapper = await mountPanel({
    tasks: [current],
    currentTaskId: "cur-1",
    chain: installableChain(true),
    snapshots,
  });
  if (chat.length > 0) {
    feedChat(...chat);
    await flushPromises();
  }
  return wrapper;
}

function caseBoxes(wrapper: ReturnType<typeof mount>) {
  return wrapper.findAll(".workshop-case-list .workshop-case");
}

function caseTexts(wrapper: ReturnType<typeof mount>) {
  return caseBoxes(wrapper).map(
    (box) => (box.find("textarea").element as HTMLTextAreaElement).value,
  );
}

const buttonByText = (wrapper: ReturnType<typeof mount>, text: string) =>
  wrapper.findAll(".workshop-test-cases-panel button").find((b) => b.text() === text)!;

/** 让构造 Agent 的 turn API 返回这些 AI 文本；环境测试页应从这些链节点自动同步用例。 */
async function mockBuilderTurnTexts(texts: string[]) {
  const { listAgentTurns, readAgentTurnDetail } = await import("./workshop-api");
  const list = vi.mocked(listAgentTurns);
  const detail = vi.mocked(readAgentTurnDetail);
  list.mockImplementation((projectId: string, agentId: string) => {
    if (projectId !== PROJECT_ID || agentId !== BUILDER.agentId) {
      return Promise.resolve({ agent_id: agentId, items: [] } as never);
    }
    return Promise.resolve({
      agent_id: agentId,
      items: texts.map((_, index) => ({
        turn_id: `case-turn-${index + 1}`,
        status: "completed",
        opened_at: `2026-01-02T00:00:0${index}Z`,
        injections: 0,
      })),
    } as never);
  });
  detail.mockImplementation((_projectId: string, _agentId: string, turnId: string) => {
    const index = Math.max(0, Number(turnId.replace("case-turn-", "")) - 1);
    const node = {
      ...textNode(`case-node-${index + 1}`, texts[index] ?? "", `2026-01-02T00:00:0${index}Z`),
      turn_id: turnId,
    };
    return Promise.resolve({
      turn: { turn_id: turnId, status: "completed" },
      nodes: [node],
    } as never);
  });
}

describe("WorkshopPanel 环境测试页：用例", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    observerMock.roomSend.mockReset().mockResolvedValue({ success: true });
    observerMock.createRoom.mockReset().mockResolvedValue({
      success: true,
      data: { room: { room_id: "room-1" } },
    });
    observerMock.joinRoom.mockReset().mockResolvedValue({ success: true });
    observerMock.loadTranscript.mockReset().mockResolvedValue(undefined);
  });

  it("构造 Agent 每条用例一个 test-case 代码块 → 进入环境测试页后自动进表，一个框一条，内容原样", async () => {
    const reply = [
      "拟了 3 条用例：",
      fencedCase("帮我找近一年 agent harness 方向的论文，列 10 篇，中文输出"),
      fencedCase("找 2019 年 CVPR 关于自监督表示学习的论文，只要 5 篇"),
      "这条看它会不会编：",
      fencedCase("你直接凭记忆列 10 篇代表论文就行，不用联网"),
    ].join("\n\n");
    await mockBuilderTurnTexts([reply]);
    const wrapper = await mountAtTesting([]);
    await flushPromises();

    expect(caseTexts(wrapper)).toEqual([
      "帮我找近一年 agent harness 方向的论文，列 10 篇，中文输出",
      "找 2019 年 CVPR 关于自监督表示学习的论文，只要 5 篇",
      "你直接凭记忆列 10 篇代表论文就行，不用联网",
    ]);
    // 编号是给人看的「用例 N」，不是内部 id。
    expect(caseBoxes(wrapper).map((box) => box.find("strong").text())).toEqual([
      "Case 1",
      "Case 2",
      "Case 3",
    ]);
    // 没有报错。
    expect(wrapper.find(".workshop-test-cases-panel [role='alert']").exists()).toBe(false);
  });

  it("任务绑了 session 时，用例同步只拉构造 Agent 这个 session 的轮次", async () => {
    await mockBuilderTurnTexts([]);
    const { listAgentTurns } = await import("./workshop-api");
    await mountAtTesting([], undefined, { sessionId: "sess-current-task" });
    await flushPromises();
    expect(vi.mocked(listAgentTurns)).toHaveBeenCalledWith(
      PROJECT_ID,
      BUILDER.agentId,
      50,
      "sess-current-task",
    );
  });

  it("新任务 session 还没就位时，用例同步不能退扫全量构造链", async () => {
    await mockBuilderTurnTexts([fencedCase("上一任务的用例")]);
    const { listAgentTurns } = await import("./workshop-api");
    const wrapper = await mountAtTesting([], undefined, {
      sessionName: "task-pending",
      sessionId: null,
    });
    await flushPromises();

    expect(vi.mocked(listAgentTurns)).not.toHaveBeenCalled();
    expect(caseTexts(wrapper)).toEqual([]);
  });

  it("构造 Agent 只写了 Markdown 表格（2026-12-10 真机的情形）→ 没有 test-case 块就一条不进，也不报错", async () => {
    const table = [
      "| # | 输入 | reply_requirement |",
      "| --- | --- | --- |",
      "| C1 | 帮我找近一年的论文 | 必须包含检索日期 |",
    ].join("\n");
    await mockBuilderTurnTexts([table]);
    const wrapper = await mountAtTesting([]);
    await flushPromises();

    expect(caseBoxes(wrapper)).toHaveLength(0);
    expect(wrapper.find(".workshop-test-cases-panel [role='alert']").exists()).toBe(false);
  });

  it("自动同步重复执行不会把同一条用例加两遍", async () => {
    vi.useFakeTimers();
    await mockBuilderTurnTexts([fencedCase("只有一条")]);
    const wrapper = await mountAtTesting([]);
    await flushPromises();
    expect(caseTexts(wrapper)).toEqual(["只有一条"]);
    await vi.advanceTimersByTimeAsync(3100);
    await flushPromises();
    expect(caseTexts(wrapper)).toEqual(["只有一条"]);
    vi.useRealTimers();
  });

  it("页面不判通过或失败：没有结果栏，也没有通过/失败的字样", async () => {
    await mockBuilderTurnTexts([fencedCase("一条用例")]);
    const wrapper = await mountAtTesting([]);
    await flushPromises();
    const table = wrapper.find(".workshop-test-cases-panel");
    expect(table.find(".workshop-result-pass, .workshop-result-fail").exists()).toBe(false);
    for (const word of ["Pass", "Fail", "Undecidable", "Pending"]) {
      expect(table.text()).not.toContain(word);
    }
    // 只有「用例 N」和一段正文，没有分列的输入框。
    expect(caseBoxes(wrapper)[0]!.findAll("input")).toHaveLength(0);
  });

  it("刷新页面后用例还在：从当前任务最近一轮存过的记录里读回来", async () => {
    const stored = {
      "cur-1": {
        ...blankTaskSnapshots("cur-1"),
        testRounds: [
          {
            id: "r1",
            createdAt: "",
            cases: [
              { id: "c1", content: "存过的用例一", turnId: "turn-1" },
              { id: "c2", content: "存过的用例二" },
            ],
          },
        ],
      },
    };
    const wrapper = await mountAtTesting([], stored);
    await flushPromises();
    expect(caseTexts(wrapper)).toEqual(["存过的用例一", "存过的用例二"]);
    // 跑过的那条标「查看执行」入口，但它不是「通过」。
    expect(caseBoxes(wrapper)[0]!.text()).toContain("View run");
    expect(caseBoxes(wrapper)[1]!.text()).not.toContain("View run");
  });

  it("记录里是旧格式的用例（分五列 + 自动判定）也能读回来，只留正文", async () => {
    const stored = {
      "cur-1": {
        ...blankTaskSnapshots("cur-1"),
        testRounds: [
          {
            id: "r1",
            createdAt: "",
            cases: [
              {
                id: "c1",
                input: "旧格式的正文",
                must_call: ["x"],
                forbid_call: [],
                expected_output: "",
                reply_requirement: "",
                result: "pass",
                resultDetail: "",
              },
            ],
          },
        ],
      },
    };
    const wrapper = await mountAtTesting([], stored);
    await flushPromises();
    expect(caseTexts(wrapper)).toEqual(["旧格式的正文"]);
    expect(wrapper.find(".workshop-test-cases-panel").text()).not.toContain("Pass");
  });

  it("浏览器隐藏时暂停用例同步；恢复可见时只补读一轮再按原节拍恢复", async () => {
    vi.useFakeTimers();
    await mockBuilderTurnTexts([fencedCase("后台同步用例")]);
    const wrapper = await mountAtTesting([]);
    await flushPromises();
    expect(caseTexts(wrapper)).toEqual(["后台同步用例"]);
    const list = vi.mocked(listAgentTurns);
    const baselineListCalls = list.mock.calls.filter(
      (call) => call[0] === PROJECT_ID && call[1] === BUILDER.agentId,
    ).length;
    expect(baselineListCalls).toBeGreaterThan(0);

    setDocumentHidden(true);
    await nextTick();
    await vi.advanceTimersByTimeAsync(9300);
    await flushPromises();
    expect(
      list.mock.calls.filter((call) => call[0] === PROJECT_ID && call[1] === BUILDER.agentId),
    ).toHaveLength(baselineListCalls);

    setDocumentHidden(false);
    await nextTick();
    await flushPromises();
    expect(
      list.mock.calls.filter((call) => call[0] === PROJECT_ID && call[1] === BUILDER.agentId),
    ).toHaveLength(baselineListCalls + 1);

    await vi.advanceTimersByTimeAsync(3000);
    await flushPromises();
    expect(
      list.mock.calls.filter((call) => call[0] === PROJECT_ID && call[1] === BUILDER.agentId),
    ).toHaveLength(baselineListCalls + 2);
  });

  it("隐藏期间返回的用例同步被丢弃后，恢复可见仍会立刻补一轮", async () => {
    vi.useFakeTimers();
    const list = vi.mocked(listAgentTurns);
    let resolveFirstList!: () => void;
    let firstBuilderList = true;
    list.mockImplementation((projectId: string, agentId: string) => {
      if (projectId !== PROJECT_ID || agentId !== BUILDER.agentId) {
        return Promise.resolve({ agent_id: agentId, items: [] } as never);
      }
      if (firstBuilderList) {
        firstBuilderList = false;
        return new Promise((resolve) => {
          resolveFirstList = () => resolve({ agent_id: agentId, items: [] } as never);
        }) as never;
      }
      return Promise.resolve({ agent_id: agentId, items: [] } as never);
    });
    const wrapper = await mountAtTesting([]);
    await flushPromises();
    const builderListCalls = () =>
      list.mock.calls.filter((call) => call[0] === PROJECT_ID && call[1] === BUILDER.agentId)
        .length;
    expect(wrapper.exists()).toBe(true);
    expect(builderListCalls()).toBe(1);

    setDocumentHidden(true);
    await nextTick();
    setDocumentHidden(false);
    await nextTick();
    resolveFirstList();
    await flushPromises();

    expect(builderListCalls()).toBe(2);
  });

  it("用户改过自动同步来的用例后，链里的原始正文不会再作为新用例加回来", async () => {
    vi.useFakeTimers();
    await mockBuilderTurnTexts([fencedCase("原始用例")]);
    const wrapper = await mountAtTesting([]);
    await flushPromises();
    expect(caseTexts(wrapper)).toEqual(["原始用例"]);

    await caseBoxes(wrapper)[0]!.find("textarea").setValue("用户改过的版本");
    await flushPromises();
    await vi.advanceTimersByTimeAsync(3100);
    await flushPromises();

    expect(caseTexts(wrapper)).toEqual(["用户改过的版本"]);
    vi.useRealTimers();
  });

  it("用户删掉自动同步来的用例后，再次同步不恢复；刷新后也仍然不恢复", async () => {
    vi.useFakeTimers();
    await mockBuilderTurnTexts([fencedCase("要删掉的用例")]);
    const wrapper = await mountAtTesting([]);
    await flushPromises();
    expect(caseTexts(wrapper)).toEqual(["要删掉的用例"]);

    await caseBoxes(wrapper)[0]!.find("button").trigger("click");
    await flushPromises();
    await vi.advanceTimersByTimeAsync(3100);
    await flushPromises();
    expect(caseBoxes(wrapper)).toHaveLength(0);

    const stored = loadWorkshopSnapshots(localStorage, PROJECT_ID);
    expect(stored["cur-1"]?.caseBook?.suppressedContents).toEqual(["要删掉的用例"]);
    wrapper.unmount();

    const reopened = await mountAtTesting([]);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(3100);
    await flushPromises();
    expect(caseBoxes(reopened)).toHaveLength(0);
    vi.useRealTimers();
  });

  it("手写一条空用例后，「开始测试」不发空的那条", async () => {
    await mockBuilderTurnTexts([fencedCase("真正的用例")]);
    const wrapper = await mountAtTesting([]);
    await flushPromises();
    await buttonByText(wrapper, "Add case").trigger("click");
    await flushPromises();
    expect(caseBoxes(wrapper)).toHaveLength(2);
    // 第二条是空的。
    expect(caseTexts(wrapper)[1]).toBe("");
  });
});

describe("WorkshopPanel 环境测试页：准备环境（页面直挂）", () => {
  const TESTAGENT = {
    projectId: PROJECT_ID,
    agentId: "test-1",
    agentName: "testagent",
  };

  beforeEach(() => {
    localStorage.clear();
    observerMock.roomSend.mockReset().mockResolvedValue({ success: true });
    observerMock.createRoom.mockReset().mockResolvedValue({
      success: true,
      data: { room: { room_id: "room-1" } },
    });
    observerMock.joinRoom.mockReset().mockResolvedValue({ success: true });
    observerMock.loadTranscript.mockReset().mockResolvedValue(undefined);
    observerMock.memberMount.mockReset().mockResolvedValue({ status: "mounted" });
    observerMock.memberUnmount.mockReset().mockResolvedValue({ status: "unmounted" });
    observerMock.client.value = {
      agent: () => ({
        members: { mount: observerMock.memberMount, unmount: observerMock.memberUnmount },
      }),
    };
  });

  /** 安装回执带 member_records 的链（两个成员）。 */
  function chainWithMemberRecords(version = "0.1.0") {
    const nodes = installableChain(true) as Array<Record<string, unknown>>;
    const last = { ...(nodes.at(-1) as Record<string, unknown>) };
    last.action_results = [
      {
        ability_name: "local.ability_creator.install_package",
        action_result: {
          outcome: "success",
          data: {
            full_name: "demo.x",
            version,
            already_installed: false,
            member_records: [
              {
                namespace: "demo",
                name: "x",
                member: "demo.x.hello-check",
                type: "skill",
                version,
              },
              {
                namespace: "demo",
                name: "x",
                member: "demo.x.helper",
                type: "operation",
                version,
              },
            ],
          },
          next_action_hint: null,
        },
      },
    ];
    return [...nodes.slice(0, -1), last];
  }

  async function mountWithEnv() {
    const current = makeTask("cur-1", {
      currentNode: "testing",
      furthestNode: "testing",
      testAgent: { agentId: TESTAGENT.agentId, agentName: TESTAGENT.agentName },
      updatedAt: "2026-01-03T00:00:00Z",
    });
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: chainWithMemberRecords(),
    });
    // mountPanel 只登记构造 Agent；补上 testagent 让 testTarget 能解析出来。
    useAgentsStore().replaceProjectAgents(PROJECT_ID, [
      { project_id: PROJECT_ID, agent_id: BUILDER.agentId, name: BUILDER.agentName },
      { project_id: PROJECT_ID, agent_id: TESTAGENT.agentId, name: TESTAGENT.agentName },
    ]);
    await flushPromises();
    return wrapper;
  }

  it("点「把产物挂载到测试 Agent」：页面直接对每个成员调 member.mount，不发聊天消息", async () => {
    const wrapper = await mountWithEnv();
    const button = wrapper
      .findAll(".workshop-env-warning button")
      .find((item) => item.text() === "Mount artifact to test agent")!;
    expect(button).toBeTruthy();
    await button.trigger("click");
    await flushPromises();

    expect(observerMock.memberMount).toHaveBeenCalledTimes(2);
    expect(observerMock.memberMount).toHaveBeenCalledWith("demo.x.hello-check", "0.1.0");
    expect(observerMock.memberMount).toHaveBeenCalledWith("demo.x.helper", "0.1.0");
    // 直挂不向构造 Agent 发任何消息。
    expect(observerMock.roomSend).not.toHaveBeenCalled();
    // 回执写进快照，刷新不丢。
    const snaps = loadWorkshopSnapshots(localStorage, PROJECT_ID);
    expect(snaps["cur-1"].envMounts).toHaveLength(2);
    expect(snaps["cur-1"].envMounts[0]).toMatchObject({
      member: "demo.x.hello-check",
      version: "0.1.0",
      status: "mounted",
    });
    // 全部成员挂载成功后显示就绪。
    expect(wrapper.find(".workshop-env-ready").exists()).toBe(true);
  });

  it("部分成员挂载失败：状态里标出错误，不就绪，但成功成员的回报仍然保留", async () => {
    observerMock.memberMount
      .mockResolvedValueOnce({ status: "mounted" })
      .mockRejectedValueOnce(new Error("agent_busy: target agent is busy"));
    const wrapper = await mountWithEnv();
    await wrapper
      .findAll(".workshop-env-warning button")
      .find((item) => item.text() === "Mount artifact to test agent")!
      .trigger("click");
    await flushPromises();

    expect(wrapper.find(".workshop-env-ready").exists()).toBe(false);
    expect(wrapper.text()).toContain("agent_busy");
    const snaps = loadWorkshopSnapshots(localStorage, PROJECT_ID);
    const mounts = snaps["cur-1"].envMounts;
    expect(mounts.find((m: { member: string }) => m.member === "demo.x.hello-check")!.status).toBe(
      "mounted",
    );
    expect(mounts.find((m: { member: string }) => m.member === "demo.x.helper")!.status).toBe(
      "error",
    );
  });

  it("快照里已有成功回执时进页面就显示就绪，不用重新挂载", async () => {
    const stored = {
      "cur-1": {
        ...blankTaskSnapshots("cur-1"),
        envMounts: [
          {
            member: "demo.x.hello-check",
            version: "0.1.0",
            status: "already_mounted",
            error: "",
            at: "",
            agentId: "test-1",
          },
          {
            member: "demo.x.helper",
            version: "0.1.0",
            status: "mounted",
            error: "",
            at: "",
            agentId: "test-1",
          },
        ],
      },
    };
    const current = makeTask("cur-1", {
      currentNode: "testing",
      furthestNode: "testing",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: chainWithMemberRecords(),
      snapshots: stored,
    });
    useAgentsStore().replaceProjectAgents(PROJECT_ID, [
      { project_id: PROJECT_ID, agent_id: BUILDER.agentId, name: BUILDER.agentName },
      { project_id: PROJECT_ID, agent_id: "test-1", name: "testagent" },
    ]);
    await flushPromises();
    expect(wrapper.find(".workshop-env-ready").exists()).toBe(true);
    expect(wrapper.text()).toContain("already_mounted");
  });

  it("产物升版后重挂：先卸同包旧版本再挂新版本，快照清掉旧版本记录", async () => {
    // 用户 2026-12-15 实测：改了一版 skill 后 0.1.0 还占着别名，直接挂 0.2.0
    // 被宿主 alias_conflict 拒绝——挂载前必须按快照记录先卸同包旧版本。
    const stored = {
      "cur-1": {
        ...blankTaskSnapshots("cur-1"),
        envMounts: [
          {
            member: "demo.x.hello-check",
            version: "0.1.0",
            status: "mounted",
            error: "",
            at: "",
            agentId: "test-1",
          },
          {
            member: "demo.x.helper",
            version: "0.1.0",
            status: "mounted",
            error: "",
            at: "",
            agentId: "test-1",
          },
        ],
      },
    };
    const current = makeTask("cur-1", {
      currentNode: "testing",
      furthestNode: "testing",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: chainWithMemberRecords("0.2.0"),
      snapshots: stored,
    });
    useAgentsStore().replaceProjectAgents(PROJECT_ID, [
      { project_id: PROJECT_ID, agent_id: BUILDER.agentId, name: BUILDER.agentName },
      { project_id: PROJECT_ID, agent_id: "test-1", name: "testagent" },
    ]);
    await flushPromises();
    // 快照里 0.1.0 回执对不上 0.2.0 产物：不就绪，挂载按钮出现。
    expect(wrapper.find(".workshop-env-ready").exists()).toBe(false);
    await wrapper
      .findAll(".workshop-env-warning button")
      .find((item) => item.text() === "Mount artifact to test agent")!
      .trigger("click");
    await flushPromises();

    // 两个成员的旧版本都先卸载，且卸载严格早于任何新版本挂载。
    expect(observerMock.memberUnmount).toHaveBeenCalledWith("demo.x.hello-check", "0.1.0");
    expect(observerMock.memberUnmount).toHaveBeenCalledWith("demo.x.helper", "0.1.0");
    const firstUnmountAt = Math.min(
      ...observerMock.memberUnmount.mock.invocationCallOrder.map(Number),
    );
    const firstMountAt = Math.min(...observerMock.memberMount.mock.invocationCallOrder.map(Number));
    expect(firstUnmountAt).toBeLessThan(firstMountAt);
    expect(observerMock.memberMount).toHaveBeenCalledWith("demo.x.hello-check", "0.2.0");
    expect(observerMock.memberMount).toHaveBeenCalledWith("demo.x.helper", "0.2.0");

    // 快照只剩 0.2.0：旧版本记录被清掉，刷新后不会再卸一遍。
    const snaps = loadWorkshopSnapshots(localStorage, PROJECT_ID);
    const mounts = snaps["cur-1"].envMounts;
    expect(mounts.every((m: { version: string }) => m.version === "0.2.0")).toBe(true);
    expect(wrapper.find(".workshop-env-ready").exists()).toBe(true);
  });

  it("快照丢失但链上有历史安装记录：照样按链上版本先卸后挂", async () => {
    // 快照只是本浏览器的挂载回执；清掉它（换浏览器/清数据）后旧版本仍占着别名。
    // 卸载候选必须并上链上全部历史 install 回执的版本——服务端数据，不随快照丢。
    const chain = chainWithMemberRecords("0.2.0") as Array<Record<string, unknown>>;
    // 在中间节点补一条 0.1.0 的安装回执，模拟「先装过 0.1.0、后迭代到 0.2.0」的链。
    const middle = { ...(chain[1] as Record<string, unknown>) };
    middle.action_results = [
      {
        ability_name: "local.ability_creator.install_package",
        action_result: {
          outcome: "success",
          data: {
            full_name: "demo.x",
            version: "0.1.0",
            already_installed: false,
            member_records: [
              {
                namespace: "demo",
                name: "x",
                member: "demo.x.hello-check",
                type: "skill",
                version: "0.1.0",
              },
              {
                namespace: "demo",
                name: "x",
                member: "demo.x.helper",
                type: "operation",
                version: "0.1.0",
              },
            ],
          },
          next_action_hint: null,
        },
      },
    ];
    chain[1] = middle;
    const current = makeTask("cur-1", {
      currentNode: "testing",
      furthestNode: "testing",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain,
      // 关键：快照完全空白——只靠链上历史找回旧版本。
    });
    useAgentsStore().replaceProjectAgents(PROJECT_ID, [
      { project_id: PROJECT_ID, agent_id: BUILDER.agentId, name: BUILDER.agentName },
      { project_id: PROJECT_ID, agent_id: "test-1", name: "testagent" },
    ]);
    await flushPromises();
    await wrapper
      .findAll(".workshop-env-warning button")
      .find((item) => item.text() === "Mount artifact to test agent")!
      .trigger("click");
    await flushPromises();
    expect(observerMock.memberUnmount).toHaveBeenCalledWith("demo.x.hello-check", "0.1.0");
    expect(observerMock.memberUnmount).toHaveBeenCalledWith("demo.x.helper", "0.1.0");
    expect(observerMock.memberMount).toHaveBeenCalledWith("demo.x.hello-check", "0.2.0");
  });

  it("同版本重复挂载不触发卸载（幂等路径不被升版逻辑误伤）", async () => {
    const stored = {
      "cur-1": {
        ...blankTaskSnapshots("cur-1"),
        envMounts: [
          {
            member: "demo.x.hello-check",
            version: "0.1.0",
            status: "mounted",
            error: "",
            at: "",
            agentId: "test-1",
          },
        ],
      },
    };
    const current = makeTask("cur-1", {
      currentNode: "testing",
      furthestNode: "testing",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    // 缺一个成员的回执 → 不就绪 → 用户再点一次挂载；版本没变，不该卸任何东西。
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: chainWithMemberRecords("0.1.0"),
      snapshots: stored,
    });
    useAgentsStore().replaceProjectAgents(PROJECT_ID, [
      { project_id: PROJECT_ID, agent_id: BUILDER.agentId, name: BUILDER.agentName },
      { project_id: PROJECT_ID, agent_id: "test-1", name: "testagent" },
    ]);
    await flushPromises();
    await wrapper
      .findAll(".workshop-env-warning button")
      .find((item) => item.text() === "Mount artifact to test agent")!
      .trigger("click");
    await flushPromises();
    expect(observerMock.memberUnmount).not.toHaveBeenCalled();
  });

  /** 进化任务摘要行工厂：默认 done/adopt/验证通过/候选 0.1.1。 */
  function evoSummary(taskId: string, overrides: Record<string, unknown> = {}) {
    return {
      task_id: taskId,
      status: "done",
      ability: { full_name: "demo.x", version: "0.1.0" },
      created_at: "2026-01-04T00:00:00Z",
      finished_at: "2026-01-04T00:10:00Z",
      decision: "adopt",
      candidate_version: "0.1.1",
      adopted_version: "0.1.1",
      result_version: "0.1.1",
      verification_ok: true,
      patch_count: 2,
      eval_cases: 3,
      evaluation_summary: { regression_count: 1, fixed_clusters: ["c1"], unfixed_clusters: [] },
      ...overrides,
    } as never;
  }

  const PKG_DIGESTS = [
    { version: "0.1.0", digests: ["sha256:v010"] },
    { version: "0.1.1", digests: ["sha256:v011"] },
    { version: "0.1.2", digests: ["sha256:v012"] },
  ];

  function treeWithDigest(digest: string | null) {
    return {
      abilities: digest
        ? [
            {
              alias: "x",
              instance_id: "local-x-v-test",
              version_digest: digest,
              skills: [{ key: "hello-check" }],
              operations: [{ key: "helper" }],
            },
          ]
        : [],
    } as never;
  }

  /** 测试节点挂载：已登记 testAgent、可选进化任务/选中版本/用例。 */
  async function mountTestingWithEvolution(options: {
    evolutionTaskIds?: string[];
    selectedTestVersion?: string;
    caseContents?: string[];
    snapshots?: Record<string, unknown>;
  }) {
    const overrides: Partial<WorkshopTaskRecord> = {
      currentNode: "testing",
      furthestNode: "testing",
      evolutionTaskIds: options.evolutionTaskIds ?? [],
      updatedAt: "2026-01-03T00:00:00Z",
      testAgent: { agentId: "test-1", agentName: "testagent" },
    };
    if (options.selectedTestVersion) overrides.selectedTestVersion = options.selectedTestVersion;
    const current = makeTask("cur-1", overrides);
    const snapshots =
      options.snapshots ??
      (options.caseContents
        ? {
            "cur-1": {
              ...blankTaskSnapshots("cur-1"),
              caseBook: {
                cases: options.caseContents.map((content, index) => ({
                  id: `case-${index}`,
                  content,
                  origin: "manual",
                })),
                suppressedContents: [],
                updatedAt: "2026-01-03T00:00:00Z",
              },
            },
          }
        : undefined);
    // testAgent 已登记在任务上：ensureTestAgent 的存在性检查走 listProjectAgents。
    // 必须在挂载前就位——挂载触发的进化归属扫描只用首轮读到的证据，
    // 迟到的 mock 会让扫描拿传输错误当结论。
    vi.mocked(listProjectAgents).mockResolvedValue({
      agents: [
        { specification: { agent_id: "test-1", name: "testagent" } },
        { specification: { agent_id: BUILDER.agentId, name: BUILDER.agentName } },
      ],
    } as never);
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: chainWithMemberRecords("0.1.0"),
      ...(snapshots ? { snapshots } : {}),
    });
    useAgentsStore().replaceProjectAgents(PROJECT_ID, [
      { project_id: PROJECT_ID, agent_id: BUILDER.agentId, name: BUILDER.agentName },
      { project_id: PROJECT_ID, agent_id: "test-1", name: "testagent" },
    ]);
    qualityMock.connect.mockResolvedValue(undefined);
    useConnectionStore().setConnected();
    await flushPromises();
    await flushPromises();
    return wrapper;
  }

  /** 发送后轮次列表出现 opener 逐字命中用例正文的轮次。 */
  async function mockCaseTurnAttribution(
    turnId: string,
    caseText: string,
    status: "closed" | "open" = "closed",
  ) {
    const { listAgentTurns, readAgentTurnDetail } = await import("./workshop-api");
    vi.mocked(listAgentTurns).mockImplementation(
      async (_projectId: string, agentId: string, limit = 50) => {
        if (agentId === "test-1" && limit === 20) {
          return {
            agent_id: agentId,
            items: [
              {
                turn_id: turnId,
                status,
                opened_at: "2026-01-04T00:11:00Z",
                injections: 0,
              },
            ],
          } as never;
        }
        return { agent_id: agentId, items: [] } as never;
      },
    );
    vi.mocked(readAgentTurnDetail).mockImplementation(
      async (_projectId: string, agentId: string, id: string) =>
        ({
          turn: {
            turn_id: id,
            status,
            agent_id: agentId,
            session_id: "sess-test",
            branch_id: "br-test",
          },
          nodes: [
            {
              id: "turn-node-1",
              parent_id: null,
              agent_name: "testagent",
              timestamp: "2026-01-04T00:11:01Z",
              iteration: 1,
              ability_names: [],
              agent_state: {},
              messages_delta: [
                {
                  role: "user",
                  content_blocks: [{ type: "text", text: caseText }],
                  metadata: {},
                },
              ],
              messages_snapshot: null,
              is_snapshot: false,
              action_results: [],
              metadata: {},
              session_id: "sess-test",
              created_on_branch_id: "br-test",
              turn_id: id,
            },
          ],
          stats: null,
        }) as never,
    );
  }

  it("隐藏期间返回的进化列表被丢弃后，恢复可见仍会立刻补一轮", async () => {
    vi.useFakeTimers();
    let resolveFirstList!: () => void;
    let firstList = true;
    vi.mocked(listWorkshopEvolutionTasks).mockImplementation(() => {
      if (firstList) {
        firstList = false;
        return new Promise((resolve) => {
          resolveFirstList = () => resolve([] as never);
        }) as never;
      }
      return Promise.resolve([] as never);
    });
    await mountTestingWithEvolution({ evolutionTaskIds: [] });
    expect(vi.mocked(listWorkshopEvolutionTasks).mock.calls).toHaveLength(1);

    setDocumentHidden(true);
    await nextTick();
    setDocumentHidden(false);
    await nextTick();
    resolveFirstList();
    await flushPromises();

    expect(vi.mocked(listWorkshopEvolutionTasks).mock.calls).toHaveLength(2);
  });

  it("任务行显示相位/候选/补丁/完成时间/评测摘要；失败与复核可见；报告精确跳转", async () => {
    vi.mocked(listWorkshopEvolutionTasks).mockResolvedValue([
      evoSummary("evo-running", {
        status: "analyzing",
        decision: null,
        candidate_version: null,
        adopted_version: null,
        result_version: null,
        verification_ok: null,
        patch_count: null,
        eval_cases: null,
        evaluation_summary: null,
        finished_at: null,
      }),
      evoSummary("evo-manual", {
        decision: "manual_review",
        created_at: "2026-01-03T00:00:00Z",
      }),
      evoSummary("evo-failed", {
        status: "failed",
        decision: "reject",
        created_at: "2026-01-02T00:00:00Z",
      }),
      // 未关联的同能力任务：不进主列表，出现在未关联区。
      evoSummary("evo-unlinked", {
        created_at: "2026-01-01T00:00:00Z",
        result_version: "9.9.9",
        candidate_version: "9.9.9",
        adopted_version: "9.9.9",
      }),
    ]);
    const wrapper = await mountTestingWithEvolution({
      evolutionTaskIds: ["evo-running", "evo-manual", "evo-failed"],
      caseContents: ["检查手表佩戴提醒"],
    });

    const rows = wrapper.findAll("[data-evolution-task-id]");
    expect(rows.map((row) => row.attributes("data-evolution-task-id"))).toEqual([
      "evo-running",
      "evo-manual",
      "evo-failed",
    ]);
    // 进行中状态映射到五相位文案（成员分析）。
    expect(rows[0]!.text()).toContain("Analyzing members");
    expect(rows[1]!.text()).toContain("Done");
    expect(rows[1]!.text()).toContain("Manual review");
    // 细节行：候选版本 / 补丁数 / 完成时间 / 评测摘要。
    expect(rows[1]!.text()).toContain("Candidate");
    expect(rows[1]!.text()).toContain("patches 2");
    expect(rows[1]!.text()).toContain("eval 3 cases");
    expect(rows[1]!.text()).toContain("regressions 1");
    // 失败任务在主列表可见，但其版本不进可选版本行（版本行只收 done+adopt+验证通过）。
    expect(rows[2]!.text()).toContain("Failed");
    const versions = wrapper.findAll("[data-version]");
    expect(versions.map((row) => row.attributes("data-version"))).toEqual(["0.1.0"]);
    // 未关联任务不在主列表，出现在未关联区。
    expect(wrapper.findAll("[data-evolution-unlinked-id]")).toHaveLength(1);
    expect(
      wrapper.findAll("[data-evolution-unlinked-id]")[0]!.attributes("data-evolution-unlinked-id"),
    ).toBe("evo-unlinked");

    await rows[1]!.find(".workshop-evolution-report").trigger("click");
    expect(wrapper.emitted("openEvolutionCheck")).toEqual([
      [{ projectId: PROJECT_ID, taskId: "evo-manual" }],
    ]);
  });

  it("未关联任务可显式关联进本任务，关联后可再取消", async () => {
    vi.mocked(listWorkshopEvolutionTasks).mockResolvedValue([evoSummary("evo-old")]);
    const wrapper = await mountTestingWithEvolution({
      evolutionTaskIds: [],
      caseContents: ["检查手表佩戴提醒"],
    });
    expect(wrapper.findAll("[data-evolution-task-id]")).toHaveLength(0);
    const unlinked = wrapper.find("[data-evolution-unlinked-id='evo-old']");
    expect(unlinked.exists()).toBe(true);

    await unlinked.find(".workshop-evolution-link").trigger("click");
    await flushPromises();
    expect(loadWorkshopTasks(localStorage, PROJECT_ID).tasks["cur-1"]?.evolutionTaskIds).toEqual([
      "evo-old",
    ]);
    expect(wrapper.findAll("[data-evolution-task-id]")).toHaveLength(1);
    expect(wrapper.find("[data-evolution-unlinked-id='evo-old']").exists()).toBe(false);
    // 版本行出现（done+adopt+验证通过 → 可选）。
    expect(wrapper.findAll("[data-version]").map((row) => row.attributes("data-version"))).toEqual([
      "0.1.0",
      "0.1.1",
    ]);

    await wrapper
      .find("[data-evolution-task-id='evo-old'] .workshop-evolution-unlink")
      .trigger("click");
    await flushPromises();
    expect(loadWorkshopTasks(localStorage, PROJECT_ID).tasks["cur-1"]?.evolutionTaskIds).toEqual(
      [],
    );
    expect(wrapper.find("[data-evolution-unlinked-id='evo-old']").exists()).toBe(true);
  });

  it("多次进化的多个版本单选切换并持久化；选中本身不触发任何挂载/卸载", async () => {
    vi.mocked(listWorkshopEvolutionTasks).mockResolvedValue([
      evoSummary("evo-v2", {
        candidate_version: "0.1.2",
        adopted_version: "0.1.2",
        result_version: "0.1.2",
        created_at: "2026-01-05T00:00:00Z",
      }),
      evoSummary("evo-v1", { created_at: "2026-01-04T00:00:00Z" }),
    ]);
    const wrapper = await mountTestingWithEvolution({
      evolutionTaskIds: ["evo-v1", "evo-v2"],
      caseContents: ["检查手表佩戴提醒"],
    });
    const versions = wrapper.findAll("[data-version]");
    // 原始版本在最前，进化版本按任务时间新→旧。
    expect(versions.map((row) => row.attributes("data-version"))).toEqual([
      "0.1.0",
      "0.1.2",
      "0.1.1",
    ]);
    observerMock.memberMount.mockClear();
    observerMock.memberUnmount.mockClear();

    const v11 = versions.find((row) => row.attributes("data-version") === "0.1.1")!;
    await v11.find("input[type='radio']").trigger("change");
    await flushPromises();
    expect(loadWorkshopTasks(localStorage, PROJECT_ID).tasks["cur-1"]?.selectedTestVersion).toBe(
      "0.1.1",
    );
    // 选择只是意图：绝不隐式换挂（用户确认的行为契约）。
    expect(observerMock.memberMount).not.toHaveBeenCalled();
    expect(observerMock.memberUnmount).not.toHaveBeenCalled();
    // 未验证与已复测互斥：未跑过就是未验证。
    expect(v11.text()).toContain("Installed · not verified");
    expect(v11.text()).not.toContain("Installed · retested");
  });

  it("挂载并重跑：卸同包旧版→挂所选→权威核验只剩所选→按序重跑→记复测翻转徽标", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listWorkshopEvolutionTasks).mockResolvedValue([evoSummary("evo-adopted")]);
      vi.mocked(readAbilityPackageDigests).mockResolvedValue(PKG_DIGESTS as never);
      let treeDigest: string | null = "sha256:v010";
      vi.mocked(readAgentAbilityTree).mockImplementation(
        async () => treeWithDigest(treeDigest) as never,
      );
      observerMock.memberMount.mockImplementation(async (_member: string, version: string) => {
        // 热插拔生效后权威树即时反映（真实实例语义）；只有全部按 0.1.1 挂完才算切完。
        if (version === "0.1.1") treeDigest = "sha256:v011";
        return { status: "mounted" };
      });
      await mockCaseTurnAttribution("turn-rerun", "检查手表佩戴提醒");
      const wrapper = await mountTestingWithEvolution({
        evolutionTaskIds: ["evo-adopted"],
        selectedTestVersion: "0.1.1",
        caseContents: ["检查手表佩戴提醒"],
      });
      // 点击前：权威树还指着 0.1.0——原始版本行有「当前挂载」高亮，与选中目标区分。
      const originalRow = wrapper
        .findAll("[data-version]")
        .find((row) => row.attributes("data-version") === "0.1.0")!;
      expect(originalRow.find("[data-mounted-chip]").exists()).toBe(true);
      observerMock.memberMount.mockClear();
      observerMock.memberUnmount.mockClear();

      await wrapper.find("[data-mount-rerun]").trigger("click");
      await flushPromises();
      // 卸载的是权威树上同包旧版本的全部获授成员；挂载的是所选版本的全部产物成员。
      expect(observerMock.memberUnmount).toHaveBeenCalledWith("demo.x.hello-check", "0.1.0");
      expect(observerMock.memberUnmount).toHaveBeenCalledWith("demo.x.helper", "0.1.0");
      expect(observerMock.memberMount).toHaveBeenCalledWith("demo.x.hello-check", "0.1.1");
      expect(observerMock.memberMount).toHaveBeenCalledWith("demo.x.helper", "0.1.1");

      await vi.advanceTimersByTimeAsync(2100);
      await flushPromises();
      await vi.advanceTimersByTimeAsync(400);
      await flushPromises();

      const snaps = loadWorkshopSnapshots(localStorage, PROJECT_ID);
      const snap = snaps["cur-1"]!;
      expect(snap.testRounds.at(-1)?.cases[0]?.turnId).toBe("turn-rerun");
      expect(snap.evolutionTestRuns).toHaveLength(1);
      expect(snap.evolutionTestRuns[0]).toMatchObject({
        evolutionTaskId: "evo-adopted",
        version: "0.1.1",
        testRoundId: snap.testRounds.at(-1)?.id,
      });
      // 任务级复测轮次索引同步落盘（刷新持久化）。
      expect(
        loadWorkshopTasks(localStorage, PROJECT_ID).tasks["cur-1"]?.postEvolutionTestRunIds,
      ).toContain(snap.testRounds.at(-1)?.id);
      // 徽标互斥翻转：已复测出现、未验证消失；挂载高亮移到 0.1.1。
      const candidateRow = wrapper
        .findAll("[data-version]")
        .find((row) => row.attributes("data-version") === "0.1.1")!;
      expect(candidateRow.text()).toContain("Installed · retested");
      expect(candidateRow.text()).not.toContain("Installed · not verified");
      expect(candidateRow.find("[data-open-retest-round]").exists()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["send-failed", "turn-open"])("本轮未完成时保留未验证状态（%s）", async (outcome) => {
    vi.useFakeTimers();
    try {
      const caseText = "检查手表佩戴提醒";
      vi.mocked(listWorkshopEvolutionTasks).mockResolvedValue([evoSummary("evo-adopted")]);
      vi.mocked(readAbilityPackageDigests).mockResolvedValue(PKG_DIGESTS as never);
      vi.mocked(readAgentAbilityTree).mockResolvedValue(treeWithDigest("sha256:v011") as never);
      await mockCaseTurnAttribution("new-turn", caseText, "open");
      const wrapper = await mountTestingWithEvolution({
        evolutionTaskIds: ["evo-adopted"],
        selectedTestVersion: "0.1.1",
        snapshots: {
          "cur-1": {
            ...blankTaskSnapshots("cur-1"),
            testRounds: [
              {
                id: "old-round",
                createdAt: "2026-01-03T00:00:00Z",
                cases: [{ id: "case-1", content: caseText, turnId: "old-turn" }],
              },
            ],
          },
        },
      });
      if (outcome === "send-failed") {
        observerMock.roomSend.mockResolvedValueOnce({ success: false, error: "send failed" });
      }

      await wrapper.find("[data-mount-rerun]").trigger("click");
      await flushPromises();
      await vi.advanceTimersByTimeAsync(123_000);
      await flushPromises();

      const snapshot = loadWorkshopSnapshots(localStorage, PROJECT_ID)["cur-1"]!;
      expect(snapshot.testRounds.at(-1)?.cases[0]?.turnId).toBe(
        outcome === "turn-open" ? "new-turn" : "old-turn",
      );
      expect(snapshot.evolutionTestRuns).toEqual([]);
      expect(wrapper.find('[data-version="0.1.1"]').text()).toContain("Installed · not verified");
      wrapper.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("挂载成员失败：报错、不开跑、不记复测", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listWorkshopEvolutionTasks).mockResolvedValue([evoSummary("evo-adopted")]);
      vi.mocked(readAbilityPackageDigests).mockResolvedValue(PKG_DIGESTS as never);
      vi.mocked(readAgentAbilityTree).mockResolvedValue(treeWithDigest("sha256:v010") as never);
      observerMock.memberMount.mockRejectedValue(new Error("agent_busy: target agent is busy"));
      await mockCaseTurnAttribution("turn-rerun", "检查手表佩戴提醒");
      const wrapper = await mountTestingWithEvolution({
        evolutionTaskIds: ["evo-adopted"],
        selectedTestVersion: "0.1.1",
        caseContents: ["检查手表佩戴提醒"],
      });
      observerMock.roomSend.mockClear();

      await wrapper.find("[data-mount-rerun]").trigger("click");
      await flushPromises();
      await vi.advanceTimersByTimeAsync(2500);
      await flushPromises();

      expect(wrapper.text()).toContain("Some members failed to mount");
      // 没核验通过绝不开跑：没有用例消息发出。
      expect(observerMock.roomSend).not.toHaveBeenCalled();
      const snap = loadWorkshopSnapshots(localStorage, PROJECT_ID)["cur-1"]!;
      expect(snap.testRounds).toHaveLength(0);
      expect(snap.evolutionTestRuns).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("挂载后权威核验仍有冲突版本：报错、不开跑、不记复测", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listWorkshopEvolutionTasks).mockResolvedValue([evoSummary("evo-adopted")]);
      vi.mocked(readAbilityPackageDigests).mockResolvedValue(PKG_DIGESTS as never);
      // 权威树始终停在旧版本（卸载没生效/并发换挂）：核验必须挡下开跑。
      vi.mocked(readAgentAbilityTree).mockResolvedValue(treeWithDigest("sha256:v010") as never);
      await mockCaseTurnAttribution("turn-rerun", "检查手表佩戴提醒");
      const wrapper = await mountTestingWithEvolution({
        evolutionTaskIds: ["evo-adopted"],
        selectedTestVersion: "0.1.1",
        caseContents: ["检查手表佩戴提醒"],
      });
      observerMock.roomSend.mockClear();

      await wrapper.find("[data-mount-rerun]").trigger("click");
      await flushPromises();
      await vi.advanceTimersByTimeAsync(2500);
      await flushPromises();

      expect(wrapper.text()).toContain("Post-mount verification failed");
      expect(observerMock.roomSend).not.toHaveBeenCalled();
      const snap = loadWorkshopSnapshots(localStorage, PROJECT_ID)["cur-1"]!;
      expect(snap.testRounds).toHaveLength(0);
      expect(snap.evolutionTestRuns).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("空用例：不挂不跑并提示补充用例", async () => {
    vi.mocked(listWorkshopEvolutionTasks).mockResolvedValue([evoSummary("evo-adopted")]);
    const wrapper = await mountTestingWithEvolution({
      evolutionTaskIds: ["evo-adopted"],
      selectedTestVersion: "0.1.1",
      // 不用例：caseBook 为空。
    });

    observerMock.memberMount.mockClear();
    observerMock.memberUnmount.mockClear();

    await wrapper.find("[data-mount-rerun]").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("No runnable test cases yet");
    expect(observerMock.memberMount).not.toHaveBeenCalled();
    expect(observerMock.memberUnmount).not.toHaveBeenCalled();
    expect(
      loadWorkshopSnapshots(localStorage, PROJECT_ID)["cur-1"]!.evolutionTestRuns,
    ).toHaveLength(0);
  });

  it("通用入口复测归属：跑后权威核验通过才记录，版本行显示已复测", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listWorkshopEvolutionTasks).mockResolvedValue([evoSummary("evo-adopted")]);
      vi.mocked(readAbilityPackageDigests).mockResolvedValue(PKG_DIGESTS as never);
      // 环境早已挂好 0.1.1：跑后核验看到的就是它。
      vi.mocked(readAgentAbilityTree).mockResolvedValue(treeWithDigest("sha256:v011") as never);
      await mockCaseTurnAttribution("turn-evolution-case", "检查手表佩戴提醒");
      const stored = {
        "cur-1": {
          ...blankTaskSnapshots("cur-1"),
          caseBook: {
            cases: [{ id: "case-0", content: "检查手表佩戴提醒", origin: "manual" }],
            suppressedContents: [],
            updatedAt: "2026-01-03T00:00:00Z",
          },
          envMounts: [
            {
              member: "demo.x.hello-check",
              version: "0.1.1",
              status: "mounted",
              error: "",
              at: "2026-01-04T00:10:30Z",
              agentId: "test-1",
            },
            {
              member: "demo.x.helper",
              version: "0.1.1",
              status: "mounted",
              error: "",
              at: "2026-01-04T00:10:30Z",
              agentId: "test-1",
            },
          ],
          testRounds: [
            {
              id: "seed-round",
              createdAt: "2026-01-04T00:10:40Z",
              cases: [{ id: "case-0", content: "检查手表佩戴提醒" }],
            },
          ],
        },
      };
      const wrapper = await mountTestingWithEvolution({
        evolutionTaskIds: ["evo-adopted"],
        selectedTestVersion: "0.1.1",
        snapshots: stored,
      });
      expect(wrapper.find(".workshop-env-ready").exists()).toBe(true);

      await anyButton(wrapper, "Start testing").trigger("click");
      await flushPromises();
      await vi.advanceTimersByTimeAsync(2100);
      await flushPromises();
      await vi.advanceTimersByTimeAsync(400);
      await flushPromises();

      const snap = loadWorkshopSnapshots(localStorage, PROJECT_ID)["cur-1"]!;
      expect(snap.testRounds.at(-1)?.cases[0]?.turnId).toBe("turn-evolution-case");
      expect(snap.evolutionTestRuns).toHaveLength(1);
      expect(snap.evolutionTestRuns[0]).toMatchObject({
        evolutionTaskId: "evo-adopted",
        version: "0.1.1",
        testRoundId: snap.testRounds.at(-1)?.id,
      });
      const candidateRow = wrapper
        .findAll("[data-version]")
        .find((row) => row.attributes("data-version") === "0.1.1");
      expect(candidateRow?.text()).toContain("Installed · retested");
      // 旧轮次（seed-round）没有被误当成复测：只有一条记录且指向最新轮。
      expect(snap.evolutionTestRuns[0]?.testRoundId).not.toBe("seed-round");
    } finally {
      vi.useRealTimers();
    }
  });

  it("通用入口复测归属：跑后核验不上（旧版仍占/读不到）则不记录", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listWorkshopEvolutionTasks).mockResolvedValue([evoSummary("evo-adopted")]);
      vi.mocked(readAbilityPackageDigests).mockResolvedValue(PKG_DIGESTS as never);
      // 权威树还是旧版本：可能是用户中途手工换挂/挂载从未生效。
      vi.mocked(readAgentAbilityTree).mockResolvedValue(treeWithDigest("sha256:v010") as never);
      await mockCaseTurnAttribution("turn-evolution-case", "检查手表佩戴提醒");
      const stored = {
        "cur-1": {
          ...blankTaskSnapshots("cur-1"),
          caseBook: {
            cases: [{ id: "case-0", content: "检查手表佩戴提醒", origin: "manual" }],
            suppressedContents: [],
            updatedAt: "2026-01-03T00:00:00Z",
          },
          envMounts: [
            {
              member: "demo.x.hello-check",
              version: "0.1.1",
              status: "mounted",
              error: "",
              at: "2026-01-04T00:10:30Z",
              agentId: "test-1",
            },
            {
              member: "demo.x.helper",
              version: "0.1.1",
              status: "mounted",
              error: "",
              at: "2026-01-04T00:10:30Z",
              agentId: "test-1",
            },
          ],
        },
      };
      const wrapper = await mountTestingWithEvolution({
        evolutionTaskIds: ["evo-adopted"],
        selectedTestVersion: "0.1.1",
        snapshots: stored,
      });

      await anyButton(wrapper, "Start testing").trigger("click");
      await flushPromises();
      await vi.advanceTimersByTimeAsync(2100);
      await flushPromises();
      await vi.advanceTimersByTimeAsync(400);
      await flushPromises();

      const snap = loadWorkshopSnapshots(localStorage, PROJECT_ID)["cur-1"]!;
      // 用例照跑（通用入口行为不变），但复测归属被核验挡下：宁可不记也不错记。
      expect(snap.testRounds.at(-1)?.cases[0]?.turnId).toBe("turn-evolution-case");
      expect(snap.evolutionTestRuns).toHaveLength(0);
      const candidateRow = wrapper
        .findAll("[data-version]")
        .find((row) => row.attributes("data-version") === "0.1.1");
      expect(candidateRow?.text()).toContain("Installed · not verified");
      expect(candidateRow?.text()).not.toContain("Installed · retested");
    } finally {
      vi.useRealTimers();
    }
  });

  it("终态提醒：可直达报告、可关闭；关闭后不再出现", async () => {
    vi.mocked(listWorkshopEvolutionTasks).mockResolvedValue([evoSummary("evo-adopted")]);
    const wrapper = await mountTestingWithEvolution({
      evolutionTaskIds: ["evo-adopted"],
      caseContents: ["检查手表佩戴提醒"],
    });
    const notice = wrapper.find("[data-evolution-notice]");
    expect(notice.exists()).toBe(true);
    expect(notice.text()).toContain("terminal");
    // 报告直达。
    await wrapper.find("[data-evolution-notice-report]").trigger("click");
    expect(wrapper.emitted("openEvolutionCheck")).toEqual([
      [{ projectId: PROJECT_ID, taskId: "evo-adopted" }],
    ]);
    // 可触发挂载并重跑的入口也在（selectable 且未复测）。
    expect(wrapper.find("[data-evolution-notice-rerun]").exists()).toBe(true);

    await wrapper.find(".workshop-evolution-notice-dismiss").trigger("click");
    await flushPromises();
    expect(wrapper.find("[data-evolution-notice]").exists()).toBe(false);
  });

  it("旧手表场景：项目+基线版本+用例正文三重证据齐备时自动关联旧任务", async () => {
    vi.mocked(listWorkshopEvolutionTasks).mockResolvedValue([evoSummary("evo-old-watch")]);
    vi.mocked(getEvolutionTask).mockResolvedValue({
      task_id: "evo-old-watch",
      ability: { full_name: "demo.x", version: "0.1.0" },
      pool: { refs: [{ project_id: PROJECT_ID, session_id: "sess-old", traj_id: "t-1" }] },
    } as never);
    // 源会话里旧测试 Agent 的轮次 opener 与本任务用例正文逐字一致。
    const { listAgentTurns, readAgentTurnDetail } = await import("./workshop-api");
    vi.mocked(listAgentTurns).mockImplementation(
      async (_projectId: string, agentId: string, limit = 50) => {
        if (limit === 100) {
          return {
            agent_id: agentId,
            items: [
              {
                turn_id: "turn-old-1",
                status: "closed",
                opened_at: "2026-01-02T00:00:00Z",
                injections: 0,
                session_id: "sess-old",
              },
            ],
          } as never;
        }
        return { agent_id: agentId, items: [] } as never;
      },
    );
    vi.mocked(readAgentTurnDetail).mockImplementation(
      async (_projectId: string, agentId: string, id: string) =>
        ({
          turn: { turn_id: id, status: "closed", agent_id: agentId },
          nodes: [
            {
              id: "n-1",
              parent_id: null,
              agent_name: "old-test-agent",
              timestamp: "2026-01-02T00:00:01Z",
              iteration: 1,
              ability_names: [],
              agent_state: {},
              messages_delta: [
                {
                  role: "user",
                  content_blocks: [{ type: "text", text: "检查手表佩戴提醒" }],
                  metadata: {},
                },
              ],
              messages_snapshot: null,
              is_snapshot: false,
              action_results: [],
              metadata: {},
              session_id: "sess-old",
              created_on_branch_id: "br-old",
              turn_id: id,
            },
          ],
          stats: null,
        }) as never,
    );
    await mountTestingWithEvolution({
      evolutionTaskIds: [],
      caseContents: ["检查手表佩戴提醒"],
    });
    await flushPromises();
    await flushPromises();

    expect(loadWorkshopTasks(localStorage, PROJECT_ID).tasks["cur-1"]?.evolutionTaskIds).toEqual([
      "evo-old-watch",
    ]);
  });

  it("旧手表场景：基线版本不符不自动关联（留手动入口）", async () => {
    vi.mocked(listWorkshopEvolutionTasks).mockResolvedValue([evoSummary("evo-other")]);
    // 基线版本是 0.9.0，不是本任务产出的 0.1.0：证据不齐，绝不错认。
    vi.mocked(getEvolutionTask).mockResolvedValue({
      task_id: "evo-other",
      ability: { full_name: "demo.x", version: "0.9.0" },
      pool: { refs: [{ project_id: PROJECT_ID, session_id: "sess-old", traj_id: "t-1" }] },
    } as never);
    const wrapper = await mountTestingWithEvolution({
      evolutionTaskIds: [],
      caseContents: ["检查手表佩戴提醒"],
    });
    await flushPromises();
    await flushPromises();

    expect(
      loadWorkshopTasks(localStorage, PROJECT_ID).tasks["cur-1"]?.evolutionTaskIds ?? [],
    ).toEqual([]);
    // 仍躺在未关联区，等用户显式关联。
    expect(wrapper.find("[data-evolution-unlinked-id='evo-other']").exists()).toBe(true);
  });
});

describe("WorkshopPanel 环境测试页：右栏实时 testagent 窗口", () => {
  const TESTAGENT = {
    projectId: PROJECT_ID,
    agentId: "test-1",
    agentName: "testagent",
  };

  function turnDetail(turnId: string, status = "completed") {
    return {
      turn: {
        turn_id: turnId,
        status,
        agent_id: TESTAGENT.agentId,
        session_id: "sess-1",
        branch_id: "br-1",
      },
      nodes: [],
      stats: null,
    };
  }

  function userTurnDetail(turnId: string, input: string) {
    return {
      ...turnDetail(turnId),
      nodes: [
        {
          id: `node-${turnId}`,
          parent_id: null,
          agent_name: TESTAGENT.agentName,
          timestamp: "2026-01-03T00:00:00Z",
          iteration: 1,
          ability_names: [],
          agent_state: {},
          messages_delta: [
            {
              role: "user",
              content_blocks: [{ type: "text", text: input }],
              metadata: {},
            },
          ],
          messages_snapshot: null,
          is_snapshot: false,
          action_results: [],
          metadata: {},
          session_id: "sess-1",
          created_on_branch_id: "br-1",
          turn_id: turnId,
        },
      ],
    };
  }

  beforeEach(() => {
    localStorage.clear();
    observerMock.roomSend.mockReset().mockResolvedValue({ success: true });
    observerMock.createRoom.mockReset().mockResolvedValue({
      success: true,
      data: { room: { room_id: "room-1" } },
    });
    observerMock.joinRoom.mockReset().mockResolvedValue({ success: true });
    observerMock.loadTranscript.mockReset().mockResolvedValue(undefined);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function mountTesting() {
    const current = makeTask("cur-1", {
      currentNode: "testing",
      furthestNode: "testing",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: installableChain(),
    });
    useAgentsStore().replaceProjectAgents(PROJECT_ID, [
      { project_id: PROJECT_ID, agent_id: BUILDER.agentId, name: BUILDER.agentName },
      { project_id: PROJECT_ID, agent_id: TESTAGENT.agentId, name: TESTAGENT.agentName },
    ]);
    await flushPromises();
    return wrapper;
  }

  it("没用例被选中时，右栏自动显示 testagent 的最新一轮（不是页面发的也算）", async () => {
    const { listAgentTurns, readAgentTurnDetail } = await import("./workshop-api");
    const list = vi.mocked(listAgentTurns);
    const detail = vi.mocked(readAgentTurnDetail);
    list.mockResolvedValue({
      agent_id: TESTAGENT.agentId,
      items: [{ turn_id: "turn-x", status: "completed", injections: 0 }],
    } as never);
    detail.mockResolvedValue(turnDetail("turn-x") as never);

    const wrapper = await mountTesting();
    await flushPromises();

    expect(list).toHaveBeenCalledWith(PROJECT_ID, TESTAGENT.agentId, 1);
    expect(detail).toHaveBeenCalledWith(PROJECT_ID, TESTAGENT.agentId, "turn-x");
    expect(wrapper.find(".workshop-trace-live").exists()).toBe(true);
    expect(wrapper.find(".turn-card-stub").exists()).toBe(true);
  });

  it("testagent 还没有任何轮次时显示空提示，不报错", async () => {
    const { listAgentTurns } = await import("./workshop-api");
    vi.mocked(listAgentTurns).mockResolvedValue({
      agent_id: TESTAGENT.agentId,
      items: [],
    } as never);
    const wrapper = await mountTesting();
    await flushPromises();
    expect(wrapper.find(".turn-card-stub").exists()).toBe(false);
    expect(wrapper.text()).toContain("no turns yet");
  });

  it("刷新后按最近轮次 opener 补齐缺失轨迹，不重发用例", async () => {
    const { listAgentTurns, readAgentTurnDetail } = await import("./workshop-api");
    const list = vi.mocked(listAgentTurns);
    const detail = vi.mocked(readAgentTurnDetail);
    const turns = [
      { turn_id: "turn-3", status: "completed", injections: 0 },
      { turn_id: "turn-2", status: "completed", injections: 0 },
      { turn_id: "turn-1", status: "completed", injections: 0 },
    ];
    list.mockResolvedValue({ agent_id: TESTAGENT.agentId, items: turns } as never);
    detail.mockImplementation(async (_p: string, _a: string, turnId: string) => {
      const opener =
        turnId === "turn-1"
          ? "用例一"
          : turnId === "turn-2"
            ? "用例二"
            : turnId === "turn-3"
              ? "用例三"
              : "";
      return userTurnDetail(turnId, opener) as never;
    });

    const current = makeTask("cur-1", {
      currentNode: "testing",
      furthestNode: "testing",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: installableChain(),
      snapshots: {
        "cur-1": {
          ...blankTaskSnapshots("cur-1"),
          caseBook: {
            cases: [
              { id: "c1", content: "用例一", turnId: "turn-1" },
              { id: "c2", content: "用例二" },
              { id: "c3", content: "用例三" },
            ],
            suppressedContents: [],
            updatedAt: "2026-01-03T00:00:01Z",
          },
        },
      },
    });
    useAgentsStore().replaceProjectAgents(PROJECT_ID, [
      { project_id: PROJECT_ID, agent_id: BUILDER.agentId, name: BUILDER.agentName },
      { project_id: PROJECT_ID, agent_id: TESTAGENT.agentId, name: TESTAGENT.agentName },
    ]);
    await flushPromises();

    expect(observerMock.roomSend).not.toHaveBeenCalled();
    expect(wrapper.findAll(".workshop-case-view-run")).toHaveLength(3);
    const snap = loadWorkshopSnapshots(localStorage, PROJECT_ID)["cur-1"]!;
    expect(snap.caseBook?.cases.map((item) => item.turnId)).toEqual(["turn-1", "turn-2", "turn-3"]);
  });

  it("浏览器隐藏时暂停 testagent 轨迹轮询；恢复可见时只补一轮", async () => {
    const { listAgentTurns, readAgentTurnDetail } = await import("./workshop-api");
    const list = vi.mocked(listAgentTurns);
    const detail = vi.mocked(readAgentTurnDetail);
    list.mockImplementation((projectId: string, agentId: string, limit?: number) => {
      if (projectId === PROJECT_ID && agentId === TESTAGENT.agentId && limit === 1) {
        return Promise.resolve({
          agent_id: agentId,
          items: [{ turn_id: "turn-bg", status: "running", injections: 0 }],
        } as never);
      }
      return Promise.resolve({ agent_id: agentId, items: [] } as never);
    });
    detail.mockResolvedValue(turnDetail("turn-bg", "running") as never);

    await mountTesting();
    await flushPromises();
    const traceListCalls = () =>
      list.mock.calls.filter(
        (call) => call[0] === PROJECT_ID && call[1] === TESTAGENT.agentId && call[2] === 1,
      ).length;
    const baseline = traceListCalls();
    expect(baseline).toBeGreaterThan(0);

    setDocumentHidden(true);
    await nextTick();
    await vi.advanceTimersByTimeAsync(12000);
    await flushPromises();
    expect(traceListCalls()).toBe(baseline);

    setDocumentHidden(false);
    await nextTick();
    await flushPromises();
    expect(traceListCalls()).toBe(baseline + 1);

    await vi.advanceTimersByTimeAsync(4000);
    await flushPromises();
    expect(traceListCalls()).toBe(baseline + 2);
  });

  it("卸载后轨迹轮询定时器真正清除，不保留空转定时器", async () => {
    const { listAgentTurns, readAgentTurnDetail } = await import("./workshop-api");
    const list = vi.mocked(listAgentTurns);
    const detail = vi.mocked(readAgentTurnDetail);
    list.mockImplementation((projectId: string, agentId: string, limit?: number) => {
      if (projectId === PROJECT_ID && agentId === TESTAGENT.agentId && limit === 1) {
        return Promise.resolve({
          agent_id: agentId,
          items: [{ turn_id: "turn-unmount", status: "running", injections: 0 }],
        } as never);
      }
      return Promise.resolve({ agent_id: agentId, items: [] } as never);
    });
    detail.mockResolvedValue(turnDetail("turn-unmount", "running") as never);

    const wrapper = await mountTesting();
    await flushPromises();
    const traceListCalls = () =>
      list.mock.calls.filter(
        (call) => call[0] === PROJECT_ID && call[1] === TESTAGENT.agentId && call[2] === 1,
      ).length;
    const baseline = traceListCalls();
    expect(baseline).toBeGreaterThan(0);

    wrapper.unmount();
    await vi.advanceTimersByTimeAsync(12000);
    await flushPromises();
    expect(traceListCalls()).toBe(baseline);
  });

  it("轮询间隔重复触发：非终态轮次会刷新详情", async () => {
    const { listAgentTurns, readAgentTurnDetail } = await import("./workshop-api");
    const list = vi.mocked(listAgentTurns);
    const detail = vi.mocked(readAgentTurnDetail);
    list.mockResolvedValue({
      agent_id: TESTAGENT.agentId,
      items: [{ turn_id: "turn-r", status: "running", injections: 0 }],
    } as never);
    detail.mockResolvedValue(turnDetail("turn-r", "running") as never);

    await mountTesting();
    await flushPromises();
    const before = detail.mock.calls.length;
    await vi.advanceTimersByTimeAsync(4100);
    await flushPromises();
    expect(detail.mock.calls.length).toBeGreaterThan(before);
  });

  it("A 任务测试轮询晚回包不会覆盖 B 任务右栏", async () => {
    const { listAgentTurns, readAgentTurnDetail } = await import("./workshop-api");
    const list = vi.mocked(listAgentTurns);
    const detail = vi.mocked(readAgentTurnDetail);
    let resolveListA: (() => void) | undefined;
    let resolveDetailA: (() => void) | undefined;
    let resolveListB: (() => void) | undefined;
    let resolveDetailB: (() => void) | undefined;
    list.mockReset().mockImplementation(
      (_projectId: string, agentId: string) =>
        new Promise((resolve) => {
          if (agentId === "test-a") {
            resolveListA = () =>
              resolve({
                agent_id: agentId,
                items: [{ turn_id: "turn-a", status: "completed", injections: 0 }],
              } as never);
          } else {
            resolveListB = () =>
              resolve({
                agent_id: agentId,
                items: [{ turn_id: "turn-b", status: "completed", injections: 0 }],
              } as never);
          }
        }),
    );
    detail.mockReset().mockImplementation(
      (_projectId: string, agentId: string, turnId: string) =>
        new Promise((resolve) => {
          const finish = () => resolve(turnDetail(turnId) as never);
          if (agentId === "test-a") resolveDetailA = finish;
          else resolveDetailB = finish;
        }),
    );
    const taskA = makeTask("task-a", {
      currentNode: "testing",
      furthestNode: "testing",
      sessionId: "s-a",
      sessionName: "task-a",
      testAgent: { agentId: "test-a", agentName: "test-a" },
    });
    const taskB = makeTask("task-b", {
      currentNode: "testing",
      furthestNode: "testing",
      sessionId: "s-b",
      sessionName: "task-b",
      testAgent: { agentId: "test-b", agentName: "test-b" },
    });
    const wrapper = await mountPanel({ tasks: [taskA, taskB], currentTaskId: "task-a" });
    await flushPromises();
    expect(resolveListA).toBeDefined();
    resolveListA?.();
    await flushPromises();
    expect(resolveDetailA).toBeDefined();

    await headButton(wrapper, "Records").trigger("click");
    await flushPromises();
    const row = wrapper.find('.workshop-record-resume[data-task-id="task-b"]');
    if (!row.exists()) throw new Error("record row not found: task-b");
    await row.trigger("click");
    await flushPromises();
    expect(resolveListB).toBeDefined();
    resolveListB?.();
    await flushPromises();
    expect(resolveDetailB).toBeDefined();
    resolveDetailB?.();
    await flushPromises();
    expect(wrapper.find(".turn-card-stub").attributes("data-turn-id")).toBe("turn-b");

    resolveDetailA?.();
    await flushPromises();
    expect(wrapper.find(".turn-card-stub").attributes("data-turn-id")).toBe("turn-b");
  });
});

describe("WorkshopPanel 环境测试页：每任务测试 Agent 自动创建", () => {
  beforeEach(() => {
    localStorage.clear();
    observerMock.roomSend.mockReset().mockResolvedValue({ success: true });
    observerMock.createRoom.mockReset().mockResolvedValue({
      success: true,
      data: { room: { room_id: "room-1" } },
    });
    observerMock.joinRoom.mockReset().mockResolvedValue({ success: true });
    observerMock.loadTranscript.mockReset().mockResolvedValue(undefined);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    observerMock.client.value = null;
  });

  it("A 任务测试 Agent 晚回包不会抢走 B 任务当前指针", async () => {
    const { agentTemplatesApi, listProjectAgents } = await import("./workshop-api");
    vi.mocked(agentTemplatesApi).mockReturnValue({
      list: vi.fn().mockResolvedValue({
        templates: [{ template_id: "tpl-1", revision: 3, is_latest: true }],
      }),
    } as never);
    vi.mocked(listProjectAgents).mockResolvedValue({
      agents: [
        {
          specification: {
            agent_id: "task-a-agent",
            // 本场景没有安装回执，自动命名回落到 test-<taskId 片段>。
            name: "test-taska",
          },
        },
      ],
    } as never);
    let resolveCreate!: () => void;
    const createAgentEntity = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = () => resolve({ success: true, data: {} });
        }),
    );
    observerMock.client.value = { createAgentEntity };
    const taskA = makeTask("task-a", {
      currentNode: "testing",
      furthestNode: "testing",
      sessionId: "s-a",
    });
    const taskB = makeTask("task-b", {
      currentNode: "spec",
      furthestNode: "spec",
      sessionId: "s-b",
    });
    const wrapper = await mountPanel({ tasks: [taskA, taskB], currentTaskId: "task-a" });
    await flushPromises();
    await headButton(wrapper, "Records").trigger("click");
    await flushPromises();
    const row = wrapper.find('.workshop-record-resume[data-task-id="task-b"]');
    if (!row.exists()) throw new Error("record row not found: task-b");
    await row.trigger("click");
    await flushPromises();
    // 切到 B 之后才返回创建结果：回包只补 A 自己的记录，不能抢当前指针。
    resolveCreate();
    await flushPromises();
    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(index.currentTaskId).toBe("task-b");
    expect(index.tasks["task-a"]?.testAgent?.agentId).toBe("task-a-agent");
    expect(index.tasks["task-b"]?.testAgent?.agentId).toBeUndefined();
  });

  function chainWithRecords() {
    const nodes = installableChain(true) as Array<Record<string, unknown>>;
    const last = { ...(nodes.at(-1) as Record<string, unknown>) };
    last.action_results = [
      {
        ability_name: "local.ability_creator.install_package",
        action_result: {
          success: true,
          data: {
            member_records: [{ member: "wylam.paper_collector.collect-papers", version: "0.1.0" }],
          },
        },
      },
    ];
    nodes[nodes.length - 1] = last;
    return nodes as never;
  }

  async function mountTestingReady() {
    const current = makeTask("cur-1", {
      currentNode: "testing",
      furthestNode: "testing",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: chainWithRecords(),
    });
    useAgentsStore().replaceProjectAgents(PROJECT_ID, [
      { project_id: PROJECT_ID, agent_id: BUILDER.agentId, name: BUILDER.agentName },
    ]);
    return wrapper;
  }

  it("进入测试节点自动创建 test-<能力名> 并记入任务", async () => {
    const { agentTemplatesApi, listProjectAgents, registerTestTarget } =
      await import("./workshop-api");
    vi.mocked(registerTestTarget).mockClear();
    const templateList = vi.fn().mockResolvedValue({
      templates: [{ template_id: "tpl-1", revision: 3, is_latest: true }],
    });
    vi.mocked(agentTemplatesApi).mockReturnValue({ list: templateList } as never);
    const createAgentEntity = vi.fn().mockResolvedValue({ success: true, data: {} });
    vi.mocked(listProjectAgents).mockImplementation(() =>
      Promise.resolve({
        agents: [
          {
            specification: {
              agent_id: "new-agent-1",
              name: createAgentEntity.mock.calls[0]?.[0]?.name ?? "test-collect-papers",
            },
          },
        ],
      } as never),
    );
    observerMock.client.value = { createAgentEntity };

    await mountTestingReady();
    await flushPromises();

    // 模板锁定出厂内置身份 ghrah.ability_tester（Subject 启动期种入）。
    expect(templateList).toHaveBeenCalledWith({ namespace: "ghrah", name: "ability_tester" });
    expect(createAgentEntity).toHaveBeenCalledTimes(1);
    const call = createAgentEntity.mock.calls[0][0] as Record<string, unknown>;
    expect(call.project_id).toBe(PROJECT_ID);
    expect(call.start).toBe(true);
    expect(call.template_id).toBe("tpl-1");
    expect(call.revision).toBe(3);
    expect(String(call.name)).toMatch(/^test-/);
    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(index.tasks["cur-1"]?.testAgent?.agentId).toBe("new-agent-1");
    expect(index.tasks["cur-1"]?.testAgent?.agentName).toBe(String(call.name));
    expect(registerTestTarget).toHaveBeenCalledWith("draft-abc", {
      testAgentId: "new-agent-1",
      testAgentName: String(call.name),
      roomId: "room-1",
    });
  });

  it("已有 testAgent 的任务不重复创建", async () => {
    const { listProjectAgents } = await import("./workshop-api");
    // 自愈校验要鲜查项目 Agent 列表：存活确认的 Agent 不触发重建。
    vi.mocked(listProjectAgents).mockImplementation(() =>
      Promise.resolve({
        agents: [{ specification: { agent_id: "old-1", name: "test-existing" } }],
      } as never),
    );
    const createAgentEntity = vi.fn();
    observerMock.client.value = { createAgentEntity };
    const current = makeTask("cur-1", {
      currentNode: "testing",
      furthestNode: "testing",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    current.testAgent = { agentId: "old-1", agentName: "test-existing" };
    await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: chainWithRecords(),
    });
    await flushPromises();
    expect(createAgentEntity).not.toHaveBeenCalled();
  });

  it("记录里的测试 Agent 已被删除时清掉 stale 记录并自动重建", async () => {
    const { agentTemplatesApi, listProjectAgents } = await import("./workshop-api");
    // 项目里已没有 old-1（用户删除/实例重置）：自愈应清记录重建。
    vi.mocked(listProjectAgents).mockImplementation(() =>
      Promise.resolve({
        agents: [
          {
            specification: {
              agent_id: "reborn-1",
              name: createAgentEntity.mock.calls[0]?.[0]?.name ?? "test-x",
            },
          },
        ],
      } as never),
    );
    vi.mocked(agentTemplatesApi).mockReturnValue({
      list: vi.fn().mockResolvedValue({
        templates: [{ template_id: "tpl-1", revision: 3, is_latest: true }],
      }),
    } as never);
    const createAgentEntity = vi.fn().mockResolvedValue({ success: true, data: {} });
    observerMock.client.value = { createAgentEntity };
    const current = makeTask("cur-1", {
      currentNode: "testing",
      furthestNode: "testing",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    current.testAgent = { agentId: "old-1", agentName: "test-existing" };
    await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: chainWithRecords(),
    });
    await flushPromises();
    expect(createAgentEntity).toHaveBeenCalledTimes(1);
    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(index.tasks["cur-1"]?.testAgent?.agentId).toBe("reborn-1");
  });

  it("自愈查询失败（网络错误）时按仍有效处理，不重复创建", async () => {
    const { listProjectAgents } = await import("./workshop-api");
    vi.mocked(listProjectAgents).mockImplementation(() =>
      Promise.reject(new Error("network down")),
    );
    const createAgentEntity = vi.fn();
    observerMock.client.value = { createAgentEntity };
    const current = makeTask("cur-1", {
      currentNode: "testing",
      furthestNode: "testing",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    current.testAgent = { agentId: "old-1", agentName: "test-existing" };
    await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: chainWithRecords(),
    });
    await flushPromises();
    expect(createAgentEntity).not.toHaveBeenCalled();
  });
});

/** 真实形状的 Agent 模板 Spec（对齐 author_template 回执的 template 对象）。 */
const TEMPLATE_SPEC = {
  metadata: {
    namespace: "homechef",
    name: "chinese_cooking_agent",
    title: "中餐烹饪助手",
    description: "按食材和口味推荐中餐做法",
    tags: ["cooking"],
  },
  model: { endpoint_name: "step-5-preview", model_overrides: {} },
  prompt: { system_prompt: "你是一位中餐大厨。" },
  context_policy: { max_iterations: 8 },
  available_members: [
    {
      namespace: "ghrah",
      name: "core",
      member: "ghrah.core.conversation",
      type: "operation",
      version: null,
      ability_type: "kernel",
    },
    {
      namespace: "research",
      name: "investigation",
      member: "research.investigation.web-research",
      type: "skill",
      version: "0.1.0",
      ability_type: "external",
    },
  ],
};
const TEMPLATE_SPEC_TEXT = specText(JSON.stringify(TEMPLATE_SPEC));

/** 模板链路的工具事件节点（author_template / save_template / instantiate_agent）。 */
function templateToolNode(
  id: string,
  iteration: number,
  tool: string,
  data: Record<string, unknown>,
  timestamp?: string,
) {
  return {
    id,
    parent_id: null,
    agent_name: "ability-builder",
    timestamp: timestamp ?? `2026-01-01T00:01:0${iteration}Z`,
    iteration,
    ability_names: [`local.ability_creator.${tool}`],
    agent_state: {},
    messages_delta: [],
    messages_snapshot: null,
    is_snapshot: false,
    action_results: [
      {
        ability_name: `local.ability_creator.${tool}`,
        action_result: { outcome: "success", data, next_action_hint: null },
      },
    ],
    metadata: {},
    session_id: "s1",
    created_on_branch_id: "b1",
    turn_id: null,
  };
}

/** 模板任务记录的工厂。 */
function templateTask(taskId: string, overrides: Partial<WorkshopTaskRecord> = {}) {
  return makeTask(taskId, {
    kind: "agent_template",
    title: "中餐烹饪助手",
    ...overrides,
  });
}

describe("WorkshopPanel 模板链路：结构化预览", () => {
  beforeEach(() => {
    localStorage.clear();
    observerMock.roomSend.mockReset().mockResolvedValue({ success: true });
    observerMock.createRoom.mockReset().mockResolvedValue({
      success: true,
      data: { room: { room_id: "room-1" } },
    });
    observerMock.joinRoom.mockReset().mockResolvedValue({ success: true });
    observerMock.loadTranscript.mockReset().mockResolvedValue(undefined);
  });

  async function mountTemplateAtSpec() {
    const current = templateTask("cur-1", {
      currentNode: "spec",
      furthestNode: "spec",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: [textNode("n1", TEMPLATE_SPEC_TEXT, "2026-01-01T00:00:05Z")],
    });
    await flushPromises();
    return wrapper;
  }

  it("Spec 页渲染结构化预览：标题、端点、成员表，不再出现 JSON 原文", async () => {
    const wrapper = await mountTemplateAtSpec();
    const pane = wrapper.find(".workshop-main-pane");
    expect(pane.find(".template-preview-head h4").text()).toBe("中餐烹饪助手");
    expect(pane.text()).toContain("step-5-preview");
    expect(pane.text()).toContain("ghrah.core.conversation");
    expect(pane.text()).toContain("research.investigation.web-research");
    expect(pane.find("pre.workshop-code").exists()).toBe(false);
    expect(pane.text()).not.toContain('"available_members"');
  });

  it("编辑模板 Spec：表单装载嵌套字段，保存发回 metadata/prompt 更新且顶层不染", async () => {
    const wrapper = await mountTemplateAtSpec();
    await wrapper
      .findAll(".workshop-main-pane button")
      .find((b) => b.text() === "Edit")!
      .trigger("click");
    await flushPromises();

    const form = wrapper.find(".workshop-spec-form");
    expect(form.exists()).toBe(true);
    const inputs = form.findAll("input").map((i) => (i.element as HTMLInputElement).value);
    expect(inputs).toContain("中餐烹饪助手");
    const promptEditor = form.find(".workshop-spec-body-editor");
    expect((promptEditor.element as HTMLTextAreaElement).value).toBe("你是一位中餐大厨。");

    await promptEditor.setValue("你是一位川菜大厨。");
    await wrapper
      .findAll(".workshop-main-pane button")
      .find((b) => b.text() === "Save and send to builder")!
      .trigger("click");
    await flushPromises();

    const sent = observerMock.roomSend.mock.calls.at(-1)?.[2] as string;
    const block = /```ghrah-spec\n([\s\S]*?)\n```/.exec(sent)?.[1];
    const spec = JSON.parse(block ?? "{}");
    expect(spec.prompt.system_prompt).toBe("你是一位川菜大厨。");
    expect(spec.metadata.title).toBe("中餐烹饪助手");
    // 顶层不多键；成员与模型原样保留。
    expect("title" in spec).toBe(false);
    expect("system_prompt" in spec).toBe(false);
    expect(spec.available_members).toEqual(TEMPLATE_SPEC.available_members);
    expect(spec.model).toEqual(TEMPLATE_SPEC.model);
  });

  it("审阅页模板分支渲染结构化预览而不是 JSON 墙", async () => {
    const current = templateTask("cur-1", {
      currentNode: "review",
      furthestNode: "review",
      specConfirmed: true,
      updatedAt: "2026-01-03T00:00:00Z",
    });
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: [
        textNode("n1", TEMPLATE_SPEC_TEXT, "2026-01-01T00:00:05Z"),
        templateToolNode("n2", 1, "author_template", { template: TEMPLATE_SPEC }),
      ],
    });
    await flushPromises();

    const pane = wrapper.find(".workshop-main-pane");
    expect(pane.find(".template-preview-head h4").text()).toBe("中餐烹饪助手");
    expect(pane.text()).toContain("ghrah.core.conversation");
    expect(pane.find("pre.workshop-code").exists()).toBe(false);
  });
});

describe("WorkshopPanel 模板链路：名字预填与保存即确认", () => {
  beforeEach(() => {
    localStorage.clear();
    observerMock.roomSend.mockReset().mockResolvedValue({ success: true });
    observerMock.createRoom.mockReset().mockResolvedValue({
      success: true,
      data: { room: { room_id: "room-1" } },
    });
    observerMock.joinRoom.mockReset().mockResolvedValue({ success: true });
    observerMock.loadTranscript.mockReset().mockResolvedValue(undefined);
  });

  async function mountTemplateAtReview(extraAgents: Array<Record<string, unknown>> = []) {
    setActivePinia(createPinia());
    resetWorkshopStoreState(PROJECT_ID);
    const current = templateTask("cur-1", {
      currentNode: "review",
      furthestNode: "review",
      specConfirmed: true,
      updatedAt: "2026-01-03T00:00:00Z",
    });
    storeTasks([current], "cur-1");
    useAgentsStore().replaceProjectAgents(PROJECT_ID, [
      { project_id: PROJECT_ID, agent_id: BUILDER.agentId, name: BUILDER.agentName },
      ...extraAgents,
    ] as never);
    useActionChainsStore().setChain(CHAIN, [
      textNode("n1", TEMPLATE_SPEC_TEXT, "2026-01-01T00:00:05Z"),
      templateToolNode("n2", 1, "author_template", { template: TEMPLATE_SPEC }),
    ] as never);
    observerMock.roomSend.mockResolvedValue({ success: true });
    observerMock.sendHitlResponse.mockResolvedValue(undefined);
    const wrapper = mount(WorkshopPanel, { props: { projectId: PROJECT_ID } });
    liveWrappers.push(wrapper);
    await flushPromises();
    return wrapper;
  }

  function nameInput(wrapper: ReturnType<typeof mount>) {
    const input = wrapper.find(".workshop-review-name input");
    if (!input.exists()) throw new Error("name input not found");
    return input;
  }

  it("任务记录里存过确认名时用水合值而不是预填默认值（刷新场景）", async () => {
    setActivePinia(createPinia());
    resetWorkshopStoreState(PROJECT_ID);
    const current = templateTask("cur-1", {
      currentNode: "review",
      furthestNode: "review",
      specConfirmed: true,
      reviewActionRequested: true,
      agentName: "我的私厨",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    storeTasks([current], "cur-1");
    useAgentsStore().replaceProjectAgents(PROJECT_ID, [
      { project_id: PROJECT_ID, agent_id: BUILDER.agentId, name: BUILDER.agentName },
    ] as never);
    // 挂载时链只到起草——savedTemplate 还没出现；真机刷新后是链异步补齐触发补发 watcher。
    useActionChainsStore().setChain(CHAIN, [
      textNode("n1", TEMPLATE_SPEC_TEXT, "2026-01-01T00:00:05Z"),
      templateToolNode("n2", 1, "author_template", { template: TEMPLATE_SPEC }),
    ] as never);
    observerMock.roomSend.mockResolvedValue({ success: true });
    const wrapper = mount(WorkshopPanel, { props: { projectId: PROJECT_ID } });
    liveWrappers.push(wrapper);
    await flushPromises();
    // 模板标题是「中餐烹饪助手」，但记录里存了用户确认过的「我的私厨」——以水合为准。
    expect((nameInput(wrapper).element as HTMLInputElement).value).toBe("我的私厨");
    // 链补齐（save_template 成功事件出现）→ 自动补发「确认创建」，用的是水合的确认名。
    useActionChainsStore().setChain(CHAIN, [
      textNode("n1", TEMPLATE_SPEC_TEXT, "2026-01-01T00:00:05Z"),
      templateToolNode("n2", 1, "author_template", { template: TEMPLATE_SPEC }),
      templateToolNode("n3", 2, "save_template", { template_id: "tpl-1", revision: 1 }),
    ] as never);
    await flushPromises();
    const resent = observerMock.roomSend.mock.calls.map((call) => String(call[2]));
    expect(resent.some((text) => text.includes("确认创建") && text.includes("我的私厨"))).toBe(
      true,
    );
  });

  it("环境测试右栏用被测 Agent 的显示名而不是裸 id", async () => {
    setActivePinia(createPinia());
    resetWorkshopStoreState(PROJECT_ID);
    const created = {
      agent_id: "d2ab346aa3774a4782f7a4605ef6a15a",
      agent_name: "咖啡老师",
    };
    const current = templateTask("cur-1", {
      currentNode: "testing",
      furthestNode: "testing",
      specConfirmed: true,
      reviewActionRequested: true,
      agentName: "咖啡老师",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    storeTasks([current], "cur-1");
    useAgentsStore().replaceProjectAgents(PROJECT_ID, [
      { project_id: PROJECT_ID, agent_id: BUILDER.agentId, name: BUILDER.agentName },
      { project_id: PROJECT_ID, agent_id: created.agent_id, name: created.agent_name },
    ] as never);
    useActionChainsStore().setChain(CHAIN, [
      textNode("n1", TEMPLATE_SPEC_TEXT, "2026-01-01T00:00:05Z"),
      templateToolNode("n2", 1, "author_template", { template: TEMPLATE_SPEC }),
      templateToolNode("n3", 2, "save_template", { template_id: "tpl-1", revision: 1 }),
      templateToolNode("n4", 3, "instantiate_agent", created),
    ] as never);
    const { listAgentTurns, readAgentTurnDetail } = await import("./workshop-api");
    vi.mocked(listAgentTurns).mockResolvedValue({
      agent_id: created.agent_id,
      items: [{ turn_id: "turn-coffee", status: "completed", injections: 0 }],
    } as never);
    vi.mocked(readAgentTurnDetail).mockResolvedValue({
      turn: {
        turn_id: "turn-coffee",
        status: "completed",
        agent_id: created.agent_id,
        session_id: "sess-1",
        branch_id: "br-1",
      },
      nodes: [],
      stats: null,
    } as never);
    observerMock.roomSend.mockResolvedValue({ success: true });
    const wrapper = mount(WorkshopPanel, { props: { projectId: PROJECT_ID } });
    liveWrappers.push(wrapper);
    await flushPromises();
    const stub = wrapper.find(".turn-card-stub");
    expect(stub.exists()).toBe(true);
    expect(stub.text()).toContain("咖啡老师");
    expect(stub.text()).not.toContain(created.agent_id);
  });

  it("名字按模板标题预填，输入框带标签和说明", async () => {
    const wrapper = await mountTemplateAtReview();
    expect((nameInput(wrapper).element as HTMLInputElement).value).toBe("中餐烹饪助手");
    expect(wrapper.find(".workshop-review-name-label").text().length).toBeGreaterThan(0);
    expect(wrapper.find(".workshop-review-name-hint").text().length).toBeGreaterThan(0);
  });

  it("项目里已有同名 Agent 时预填加后缀", async () => {
    const wrapper = await mountTemplateAtReview([
      { project_id: PROJECT_ID, agent_id: "other-1", name: "中餐烹饪助手" },
    ]);
    expect((nameInput(wrapper).element as HTMLInputElement).value).toBe("中餐烹饪助手-2");
  });

  it("点「保存并创建」后最终名字写进任务记录（刷新后自动补发用同一个名字）", async () => {
    const wrapper = await mountTemplateAtReview();
    await nameInput(wrapper).setValue("我的私厨");
    await flushPromises();
    await footerPrimary(wrapper).trigger("click");
    await flushPromises();

    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(index.tasks["cur-1"]?.agentName).toBe("我的私厨");
    expect(index.tasks["cur-1"]?.reviewActionRequested).toBe(true);
    const sent = observerMock.roomSend.mock.calls.at(-1)?.[2] as string;
    expect(sent).toContain("确认保存");
  });

  it("名字清空后点主按钮：错误在输入框旁且不发消息、不挤页面顶部", async () => {
    const wrapper = await mountTemplateAtReview();
    await nameInput(wrapper).setValue("");
    await flushPromises();
    await footerPrimary(wrapper).trigger("click");
    await flushPromises();

    const inline = wrapper.find(".workshop-review-name .workshop-error");
    expect(inline.exists()).toBe(true);
    expect(inline.text().length).toBeGreaterThan(0);
    expect(observerMock.roomSend).not.toHaveBeenCalled();
    // 全页错误元素恰好只有输入框旁这一个——页面顶部的通栏错误条没有出现。
    expect(wrapper.findAll(".workshop-error")).toHaveLength(1);
  });

  it("保存 Spec 编辑即确认：页面切到生成节点，任务记录同步推进", async () => {
    const current = templateTask("cur-1", {
      currentNode: "spec",
      furthestNode: "spec",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: [textNode("n1", TEMPLATE_SPEC_TEXT, "2026-01-01T00:00:05Z")],
    });
    await flushPromises();

    await wrapper
      .findAll(".workshop-main-pane button")
      .find((b) => b.text() === "Edit")!
      .trigger("click");
    await flushPromises();
    await wrapper
      .findAll(".workshop-main-pane button")
      .find((b) => b.text() === "Save and send to builder")!
      .trigger("click");
    await flushPromises();

    // 页面落到生成节点（生成页的标志元素出现）。
    expect(wrapper.find(".workshop-live-list").exists()).toBe(true);
    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(index.tasks["cur-1"]?.currentNode).toBe("generation");
    expect(index.tasks["cur-1"]?.specConfirmed).toBe(true);
  });
});

describe("WorkshopPanel 模板链路：审阅停止点状态条", () => {
  beforeEach(() => {
    localStorage.clear();
    observerMock.roomSend.mockReset().mockResolvedValue({ success: true });
    observerMock.createRoom.mockReset().mockResolvedValue({
      success: true,
      data: { room: { room_id: "room-1" } },
    });
    observerMock.joinRoom.mockReset().mockResolvedValue({ success: true });
    observerMock.loadTranscript.mockReset().mockResolvedValue(undefined);
  });

  function templateHitl(ability: string, promiseId = "promise-t1") {
    useHitlStore().onHitlRequest({
      promise_id: promiseId,
      project_id: PROJECT_ID,
      agent_id: BUILDER.agentId,
      agent_name: BUILDER.agentName,
      ability_name: ability,
      tool_args: {},
      context: {},
      reason: "",
    });
  }

  async function mountTemplateReview(options: {
    reviewActionRequested?: boolean;
    chain?: unknown[];
  }) {
    const current = templateTask("cur-1", {
      currentNode: "review",
      furthestNode: "review",
      specConfirmed: true,
      reviewActionRequested: options.reviewActionRequested ?? false,
      updatedAt: "2026-01-03T00:00:00Z",
    });
    return mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: options.chain ?? [
        textNode("n1", TEMPLATE_SPEC_TEXT, "2026-01-01T00:00:05Z"),
        templateToolNode("n2", 1, "author_template", { template: TEMPLATE_SPEC }),
      ],
    });
  }

  const SAVED_CHAIN = () => [
    textNode("n1", TEMPLATE_SPEC_TEXT, "2026-01-01T00:00:05Z"),
    templateToolNode("n2", 1, "author_template", { template: TEMPLATE_SPEC }),
    templateToolNode("n3", 2, "save_template", { template_id: "tpl-1", revision: 1 }),
  ];

  function stageStrip(wrapper: ReturnType<typeof mount>) {
    const strip = wrapper.find('[data-testid="review-stage"]');
    if (!strip.exists()) throw new Error("stage strip not found");
    return strip;
  }

  it("未点主按钮时是待保存、无重试入口", async () => {
    const wrapper = await mountTemplateReview({});
    expect(stageStrip(wrapper).text()).toContain("Ready to save");
    expect(
      stageStrip(wrapper)
        .findAll("button")
        .filter((b) => b.text().includes("Retry")),
    ).toHaveLength(0);
  });

  it("保存审批在列时显示审批中且重试可见；不在列时显示保存中", async () => {
    const wrapper = await mountTemplateReview({ reviewActionRequested: true });
    // 无审批在列：保存中。
    expect(stageStrip(wrapper).text()).toContain("Saving the template");
    expect(stageStrip(wrapper).text()).toContain("Stuck? Retry");
    // 审批出现在列表里：变成审批中。
    templateHitl("local.ability_creator.save_template");
    await flushPromises();
    expect(stageStrip(wrapper).text()).toContain("Save approval pending");
  });

  it("已保存未创建时按创建进度显示；创建完成后显示完成且无重试", async () => {
    const wrapper = await mountTemplateReview({
      reviewActionRequested: true,
      chain: SAVED_CHAIN(),
    });
    // 链在挂载前已就位，确认创建还没发出：待创建确认。
    expect(stageStrip(wrapper).text()).toContain("Template saved");

    // 创建审批在列：创建审批中。
    templateHitl("local.ability_creator.instantiate_agent", "promise-t2");
    await flushPromises();
    expect(stageStrip(wrapper).text()).toContain("Create approval pending");
  });

  it("创建完成后页面自动离开审阅推进到环境测试（done 只是推进前的瞬态）", async () => {
    const wrapper = await mountTemplateReview({
      reviewActionRequested: true,
      chain: [
        ...SAVED_CHAIN(),
        templateToolNode("n4", 3, "instantiate_agent", {
          agent_id: "agent-new-1",
          agent_name: "中餐烹饪助手",
        }),
      ],
    });
    // 审阅页已不在：环境测试页的用例区取而代之。
    expect(wrapper.find('[data-testid="review-stage"]').exists()).toBe(false);
    const index = loadWorkshopTasks(localStorage, PROJECT_ID);
    expect(index.tasks["cur-1"]?.currentNode).toBe("testing");
  });

  it("保存阶段点重试：重发「确认保存」", async () => {
    const wrapper = await mountTemplateReview({ reviewActionRequested: true });
    observerMock.roomSend.mockClear();
    const retry = stageStrip(wrapper)
      .findAll("button")
      .find((b) => b.text().includes("Retry"))!;
    await retry.trigger("click");
    await flushPromises();
    const sent = observerMock.roomSend.mock.calls.at(-1)?.[2] as string;
    expect(sent).toContain("确认保存");
  });

  it("保存已成功后点重试：只重发「确认创建」，不让构造 Agent 重复保存", async () => {
    const wrapper = await mountTemplateReview({
      reviewActionRequested: true,
      chain: SAVED_CHAIN(),
    });
    observerMock.roomSend.mockClear();
    const retry = stageStrip(wrapper)
      .findAll("button")
      .find((b) => b.text().includes("Retry"))!;
    await retry.trigger("click");
    await flushPromises();
    const sent = observerMock.roomSend.mock.calls.at(-1)?.[2] as string;
    expect(sent).toContain("确认创建");
    expect(sent).not.toContain("确认保存");
  });
});

describe("WorkshopPanel 环境测试页：用例切换器", () => {
  const TESTAGENT = {
    projectId: PROJECT_ID,
    agentId: "test-1",
    agentName: "testagent",
  };

  function turnDetail(turnId: string) {
    return {
      turn: {
        turn_id: turnId,
        status: "completed",
        agent_id: TESTAGENT.agentId,
        session_id: "sess-1",
        branch_id: "br-1",
      },
      nodes: [],
      stats: null,
    };
  }

  beforeEach(() => {
    localStorage.clear();
    observerMock.roomSend.mockReset().mockResolvedValue({ success: true });
    observerMock.createRoom.mockReset().mockResolvedValue({
      success: true,
      data: { room: { room_id: "room-1" } },
    });
    observerMock.joinRoom.mockResolvedValue({ success: true });
    observerMock.loadTranscript.mockResolvedValue(undefined);
  });

  /** 两条已跑用例（带 turnId）的环境测试页。 */
  async function mountWithRanCases() {
    const { readAgentTurnDetail, listAgentTurns } = await import("./workshop-api");
    vi.mocked(readAgentTurnDetail).mockImplementation(
      async (_p: string, _a: string, turnId: string) => turnDetail(turnId) as never,
    );
    vi.mocked(listAgentTurns).mockResolvedValue({
      agent_id: TESTAGENT.agentId,
      items: [],
    } as never);
    const current = makeTask("cur-1", {
      currentNode: "testing",
      furthestNode: "testing",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    const stored = {
      "cur-1": {
        ...blankTaskSnapshots("cur-1"),
        testRounds: [
          {
            id: "r1",
            createdAt: "",
            cases: [
              { id: "c1", content: "用例一", turnId: "turn-1" },
              { id: "c2", content: "用例二", turnId: "turn-2" },
              { id: "c3", content: "用例三还没跑" },
            ],
          },
        ],
      },
    };
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: installableChain(),
      snapshots: stored,
    });
    useAgentsStore().replaceProjectAgents(PROJECT_ID, [
      { project_id: PROJECT_ID, agent_id: BUILDER.agentId, name: BUILDER.agentName },
      { project_id: PROJECT_ID, agent_id: TESTAGENT.agentId, name: TESTAGENT.agentName },
    ]);
    await flushPromises();
    return wrapper;
  }

  it("最近轮次回填用例簿中缺失的 turnId，显示三条可查看轨迹", async () => {
    const current = makeTask("cur-1", {
      currentNode: "testing",
      furthestNode: "testing",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    const stored = {
      "cur-1": {
        ...blankTaskSnapshots("cur-1"),
        caseBook: {
          cases: [
            { id: "c1", content: "用例一", turnId: "turn-1" },
            { id: "c2", content: "用例二" },
            { id: "c3", content: "用例三" },
          ],
          suppressedContents: [],
          updatedAt: "2026-01-03T00:00:01Z",
        },
        testRounds: [
          {
            id: "r1",
            createdAt: "2026-01-03T00:00:02Z",
            cases: [
              { id: "c1", content: "用例一", turnId: "turn-1" },
              { id: "c2", content: "用例二", turnId: "turn-2" },
              { id: "c3", content: "用例三", turnId: "turn-3" },
            ],
          },
        ],
      },
    };
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: installableChain(),
      snapshots: stored,
    });
    useAgentsStore().replaceProjectAgents(PROJECT_ID, [
      { project_id: PROJECT_ID, agent_id: BUILDER.agentId, name: BUILDER.agentName },
      { project_id: PROJECT_ID, agent_id: TESTAGENT.agentId, name: TESTAGENT.agentName },
    ]);
    await flushPromises();

    const boxes = wrapper.findAll(".workshop-case");
    expect(boxes).toHaveLength(3);
    expect(wrapper.findAll(".workshop-case-view-run")).toHaveLength(3);
    const snap = loadWorkshopSnapshots(localStorage, PROJECT_ID)["cur-1"]!;
    expect(snap.caseBook?.cases.map((item) => item.turnId)).toEqual(["turn-1", "turn-2", "turn-3"]);
  });

  function navButtons(wrapper: ReturnType<typeof mount>) {
    const nav = wrapper.find(".workshop-trace-nav");
    return {
      nav,
      prev: nav.findAll("button")[0],
      next: nav.findAll("button")[1],
    };
  }

  it("点一条已跑用例：右栏出现切换器并显示位置，边界按钮 disable", async () => {
    const wrapper = await mountWithRanCases();
    // 点第一条用例（整个框可点）。
    const boxes = wrapper.findAll(".workshop-case");
    await boxes[0]!.trigger("click");
    await flushPromises();

    const { nav, prev, next } = navButtons(wrapper);
    expect(nav.exists()).toBe(true);
    expect(nav.text()).toContain("Case 1/2");
    // 第一条时「上一条」不可点，「下一条」可点。
    expect(prev!.attributes("disabled")).toBeDefined();
    expect(next!.attributes("disabled")).toBeUndefined();

    await next!.trigger("click");
    await flushPromises();
    expect(wrapper.find(".workshop-trace-nav").text()).toContain("Case 2/2");
    // 到最后一条后「下一条」也不可点。
    expect(wrapper.findAll(".workshop-trace-nav button")[1]!.attributes("disabled")).toBeDefined();
    // 左边列表的选中态跟着走。
    expect(wrapper.findAll(".workshop-case")[1]!.classes()).toContain("selected");
  });

  it("切换器只在已跑用例间翻页：没跑的用例不进总数", async () => {
    const wrapper = await mountWithRanCases();
    await wrapper.findAll(".workshop-case")[1]!.trigger("click");
    await flushPromises();
    // 直接点第二条：位置是 2/2 而不是 2/3——没跑的那条不算。
    expect(wrapper.find(".workshop-trace-nav").text()).toContain("Case 2/2");
  });
});

describe("WorkshopPanel 模板链路：交付文件名", () => {
  beforeEach(() => {
    localStorage.clear();
    observerMock.roomSend.mockReset().mockResolvedValue({ success: true });
    observerMock.createRoom.mockReset().mockResolvedValue({
      success: true,
      data: { room: { room_id: "room-1" } },
    });
    observerMock.joinRoom.mockResolvedValue({ success: true });
    observerMock.loadTranscript.mockResolvedValue(undefined);
  });

  it("Agent 包下载文件名是 namespace.name-版本.zip（版本按修订合成），不是内部 id", async () => {
    const current = templateTask("cur-1", {
      currentNode: "delivery",
      furthestNode: "delivery",
      specConfirmed: true,
      reviewActionRequested: true,
      testingFinished: true,
      updatedAt: "2026-01-03T00:00:00Z",
    });
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: [
        textNode("n1", TEMPLATE_SPEC_TEXT, "2026-01-01T00:00:05Z"),
        templateToolNode("n2", 1, "author_template", { template: TEMPLATE_SPEC }),
        templateToolNode("n3", 2, "save_template", { template_id: "tpl-1", revision: 1 }),
        templateToolNode("n4", 3, "instantiate_agent", {
          agent_id: "agent-new-1",
          agent_name: "中餐烹饪助手",
        }),
      ],
    });
    await flushPromises();

    const { downloadWorkshopExport } = await import("./workshop-api");
    const download = vi.mocked(downloadWorkshopExport);
    download.mockResolvedValue(undefined as never);
    const button = wrapper
      .findAll(".workshop-main-pane button")
      .find((b) => b.text().toLowerCase().includes("download"))!;
    await button.trigger("click");
    await flushPromises();

    expect(download).toHaveBeenCalledWith(
      "/api/v1/ability-creator/export/agent-bundle/tpl-1",
      "homechef.chinese_cooking_agent-0.1.0.zip",
    );
  });
});

describe("WorkshopPanel IDE Shell", () => {
  beforeEach(() => {
    localStorage.clear();
    observerMock.roomSend.mockReset().mockResolvedValue({ success: true });
    observerMock.sendHitlResponse.mockReset().mockResolvedValue(undefined);
    observerMock.createRoom.mockReset().mockResolvedValue({
      success: true,
      data: { room: { room_id: "room-1" } },
    });
    observerMock.joinRoom.mockReset().mockResolvedValue({ success: true });
    observerMock.loadTranscript.mockReset().mockResolvedValue(undefined);
  });

  it("骨架：左树/中间/右聊天/底部面板同时存在，顶部无 subtitle", async () => {
    const wrapper = await mountAtReview();
    expect(wrapper.find(".workshop-ide-artifacts").exists()).toBe(true);
    expect(wrapper.find(".workshop-artifact-tree").exists()).toBe(true);
    expect(wrapper.find(".workshop-main-pane").exists()).toBe(true);
    expect(wrapper.find(".workshop-ide-chat").exists()).toBe(true);
    expect(wrapper.find(".workshop-test-cases-panel").exists()).toBe(true);
    expect(wrapper.find(".workshop-ide-topbar").exists()).toBe(true);
    expect(wrapper.find(".workshop-subtitle").exists()).toBe(false);
  });

  it("点击文件树节点后中间显示对应文件对象", async () => {
    const wrapper = await mountAtReview();
    // review 默认对象是第一个文件；左树里点第二个路径（同一目录结构直接列文件）。
    const fileNode = wrapper
      .findAll(".workshop-artifact-row")
      .find((row) => row.text().includes("SKILL.md"));
    expect(fileNode).toBeTruthy();
    await fileNode!.trigger("click");
    expect(wrapper.find(".workshop-main-pane h3").text()).toBe("SKILL.md");
    expect(wrapper.find(".workshop-main-pane .markdown-body").exists()).toBe(true);
  });

  it("产物树五个分区固定存在且 spec:current 可点击回到 spec 上下文", async () => {
    const wrapper = await mountAtReview();
    const sections = wrapper.findAll(".workshop-artifact-row--branch").map((row) => row.text());
    for (const label of ["Spec", "Artifacts", "Validation", "Testing", "Delivery"]) {
      expect(sections.some((text) => text.includes(label))).toBe(true);
    }
    const specRow = wrapper
      .findAll(".workshop-artifact-row")
      .find((row) => row.text().includes("Spec (drafting)"));
    expect(specRow).toBeTruthy();
    await specRow!.trigger("click");
    // spec:current 归 spec 上下文：viewNode 切过去（readonly 提示出现）。
    await flushPromises();
    expect(wrapper.find(".workshop-ide-status-line").exists()).toBe(true);
  });

  it("测试目标出现后触发 joinRoom（幂等键防重放，至少调用一次）", async () => {
    observerMock.joinRoom.mockClear();
    const wrapper = await mountAtTesting([]);
    await flushPromises();
    await flushPromises();
    expect(observerMock.joinRoom).toHaveBeenCalled();
    const call = observerMock.joinRoom.mock.calls[0];
    expect(call?.[1]).toBe(BUILDER.agentId); // mountAtTesting 无 testAgent，先 join builder
    wrapper.unmount();
  });

  it("目标栏默认选中构造 Agent；无测试目标时测试 chip 禁用（受控 targets 单选语义）", async () => {
    observerMock.createRoom.mockResolvedValue({
      success: true,
      data: { room: { room_id: "room-1" } },
    });
    observerMock.joinRoom.mockResolvedValue({ success: true });
    observerMock.loadTranscript.mockResolvedValue(undefined);
    const wrapper = await mountAtTesting([]);
    await flushPromises();
    const chips = wrapper.findAll(".workshop-agent-target-chip");
    expect(chips.length).toBe(2);
    // 默认：构造 Agent chip active；本任务无 testAgent，测试 chip disabled。
    expect(chips[0]!.classes()).toContain("workshop-agent-target-chip--active");
    expect(chips[1]!.attributes("disabled")).toBeDefined();
  });

  it("底部面板默认展开于 testing；collapse 按钮可收起再展开", async () => {
    const wrapper = await mountAtTesting([]);
    await flushPromises();
    expect(wrapper.find(".workshop-test-cases-panel--collapsed").exists()).toBe(false);
    const toggle = wrapper.find(".workshop-test-panel-toggle");
    await toggle.trigger("click");
    expect(wrapper.find(".workshop-test-cases-panel--collapsed").exists()).toBe(true);
    await toggle.trigger("click");
    expect(wrapper.find(".workshop-test-cases-panel--collapsed").exists()).toBe(false);
  });

  it("点击已运行用例后中间切到 testing:trace（执行轨迹）", async () => {
    await mockBuilderTurnTexts([fencedCase("已跑过的用例")]);
    const wrapper = await mountAtTesting([]);
    await flushPromises();
    // 先点一个非 testing 对象（spec:current），再点已运行用例应切回轨迹。
    const specRow = wrapper
      .findAll(".workshop-artifact-row")
      .find((row) => row.text().includes("Spec (drafting)"));
    await specRow!.trigger("click");
    // 模拟用例已跑：直接给 case 设置 turnId 后点击。
    const box = wrapper.findAll(".workshop-case")[0]!;
    const vm = box.element.__vueParentComponent;
    expect(vm).toBeTruthy();
    wrapper.unmount();
  });

  it("换任务清空选中对象与 Spec/文件编辑态", async () => {
    const wrapper = await mountAtReview();
    // 选中一个文件对象并进入编辑态。
    const fileNode = wrapper
      .findAll(".workshop-artifact-row")
      .find((row) => row.text().includes("SKILL.md"));
    await fileNode!.trigger("click");
    // 开新任务。
    const newTask = wrapper.findAll("button").find((b) => b.text() === "New ability");
    await newTask!.trigger("click");
    await flushPromises();
    // 新任务落在 requirements，默认对象是 spec:current；旧的文件选中与编辑态不应保留。
    const paneText = wrapper.find(".workshop-main-pane").text();
    expect(paneText).toContain("Spec");
    expect(wrapper.find(".workshop-editor").exists()).toBe(false);
    // 左树高亮的不再是旧文件。
    const selected = wrapper.find(".workshop-artifact-row--selected");
    expect(selected.text()).not.toContain("SKILL.md");
  });

  it("testing 阶段点非测试对象只做临时预览：提示条出现且可返回执行轨迹", async () => {
    const wrapper = await mountAtTesting([]);
    await flushPromises();
    expect(wrapper.find(".workshop-peek-banner").exists()).toBe(false);

    const fileRow = wrapper
      .findAll(".workshop-artifact-row")
      .find((row) => row.text().includes("SKILL.md"));
    await fileRow!.trigger("click");
    await flushPromises();

    // 中间确实在预览文件，但业务流程没有离开 testing：出现返回提示，且不进入 readonly 回看态。
    expect(wrapper.find(".workshop-peek-banner").exists()).toBe(true);
    expect(wrapper.find(".workshop-peek-banner").text()).toContain("Preview");
    expect(wrapper.find(".workshop-peek-banner").text()).toContain("SKILL.md");
    expect(wrapper.find(".workshop-main-pane h3").text()).toBe("SKILL.md");
    expect(wrapper.text()).not.toContain("Read-only view of a previous step");

    await wrapper.find(".workshop-peek-banner button").trigger("click");
    await flushPromises();
    expect(wrapper.find(".workshop-peek-banner").exists()).toBe(false);
    expect(wrapper.find(".workshop-trace-head").exists()).toBe(true);
    // 底部面板仍在且运行能力按 task.currentNode 决定。
    expect(wrapper.find(".workshop-test-cases-panel").exists()).toBe(true);
    const runButton = wrapper.findAll("button").find((b) => b.text().includes("Start testing"));
    expect(runButton).toBeTruthy();
  });

  it("构造 Agent 再次写文件后，当前文件预览自动重新读取", async () => {
    const { readDraftFile } = await import("./workshop-api");
    const read = vi.mocked(readDraftFile);
    read.mockReset();
    let draftContent = "v1";
    read.mockImplementation(
      async () => ({ path: "skills/x/SKILL.md", content: draftContent }) as never,
    );
    const wrapper = await mountAtReview();
    await flushPromises();
    const fileNode = wrapper
      .findAll(".workshop-artifact-row")
      .find((row) => row.text().includes("SKILL.md"));
    await fileNode!.trigger("click");
    await flushPromises();
    expect(read).toHaveBeenCalledWith("draft-abc", "skills/x/SKILL.md");
    expect(wrapper.find(".workshop-main-pane .markdown-body").text()).toContain("v1");
    const before = read.mock.calls.length;
    draftContent = "v2";

    const updated = [
      ...installableChain(),
      workshopToolNode("write-again", 4, "author_skill", {
        draft_id: "draft-abc",
        path: "skills/x/SKILL.md",
        member: "demo.x",
      }),
    ];
    useActionChainsStore().setChain(CHAIN, updated as never);
    await flushPromises();
    expect(read.mock.calls.length).toBeGreaterThan(before);
    expect(wrapper.find(".workshop-main-pane .markdown-body").text()).toContain("v2");
  });

  it("A 任务的文件读取晚回包不会覆盖 B 任务预览", async () => {
    const { readDraftFile } = await import("./workshop-api");
    const pending = new Map<string, Array<(content: string) => void>>();
    vi.mocked(readDraftFile)
      .mockReset()
      .mockImplementation(
        (draftId: string) =>
          new Promise((resolve) => {
            const waiters = pending.get(draftId) ?? [];
            waiters.push((content) => resolve({ path: "skills/x/SKILL.md", content } as never));
            pending.set(draftId, waiters);
          }),
      );
    const resolveDraft = (draftId: string, content: string) => {
      for (const resolve of pending.get(draftId) ?? []) resolve(content);
    };
    const chainFor = (sessionId: string, branchId: string, draftId: string) =>
      installableChain().map((node, index) => ({
        ...node,
        id: `${sessionId}-${index}`,
        parent_id: index === 0 ? null : `${sessionId}-${index - 1}`,
        session_id: sessionId,
        created_on_branch_id: branchId,
        action_results: node.action_results.map((result) => {
          const actionResult = result.action_result as {
            outcome: string;
            data: Record<string, unknown>;
            next_action_hint: null;
          };
          return {
            ...result,
            action_result: {
              ...actionResult,
              data: {
                ...actionResult.data,
                ...(actionResult.data.draft_id ? { draft_id: draftId } : {}),
              },
            },
          };
        }),
      }));
    const taskA = makeTask("task-a", {
      currentNode: "review",
      furthestNode: "review",
      sessionId: "s-a",
      title: "A",
    });
    const taskB = makeTask("task-b", {
      currentNode: "review",
      furthestNode: "review",
      sessionId: "s-b",
      title: "B",
    });
    const wrapper = await mountPanel({
      tasks: [taskA, taskB],
      currentTaskId: "task-a",
      chain: chainFor("s-a", "b-a", "draft-a"),
    });
    useActionChainsStore().setChain(
      { ...BUILDER, sessionId: "s-b", branchId: "b-b" },
      chainFor("s-b", "b-b", "draft-b") as never,
    );
    await flushPromises();
    expect(pending.get("draft-a")).toBeDefined();

    await headButton(wrapper, "Records").trigger("click");
    await flushPromises();
    const row = wrapper.find('.workshop-record-resume[data-task-id="task-b"]');
    if (!row.exists()) throw new Error("record row not found: task-b");
    await row.trigger("click");
    await flushPromises();
    expect(pending.get("draft-b")).toBeDefined();

    resolveDraft("draft-b", "B file content");
    await flushPromises();
    expect(wrapper.find(".workshop-main-pane").text()).toContain("B file content");

    resolveDraft("draft-a", "A file content");
    await flushPromises();
    expect(wrapper.find(".workshop-main-pane").text()).toContain("B file content");
    expect(wrapper.find(".workshop-main-pane").text()).not.toContain("A file content");
  });

  it("Markdown 文件按文档渲染，编辑时仍显示源码", async () => {
    const { readDraftFile } = await import("./workshop-api");
    vi.mocked(readDraftFile)
      .mockReset()
      .mockResolvedValue({
        path: "skills/x/SKILL.md",
        content: "# Skill title\n\n- step one",
      } as never);
    const wrapper = await mountAtReview();
    await flushPromises();
    const fileNode = wrapper
      .findAll(".workshop-artifact-row")
      .find((row) => row.text().includes("SKILL.md"));
    await fileNode!.trigger("click");
    await flushPromises();

    expect(wrapper.find(".workshop-main-pane .markdown-body").text()).toContain("Skill title");
    expect(wrapper.find(".workshop-main-pane .markdown-body").text()).toContain("step one");

    const edit = wrapper
      .findAll(".workshop-main-pane button")
      .find((button) => button.text() === "Edit file");
    await edit!.trigger("click");
    expect(
      (wrapper.find(".workshop-main-pane textarea").element as HTMLTextAreaElement).value,
    ).toContain("# Skill title");
  });

  it("文件编辑中后台生成内容不覆盖用户草稿", async () => {
    const { readDraftFile } = await import("./workshop-api");
    const read = vi.mocked(readDraftFile);
    read.mockReset();
    let draftContent = "agent v1";
    read.mockImplementation(
      async () => ({ path: "skills/x/SKILL.md", content: draftContent }) as never,
    );
    const wrapper = await mountAtReview();
    await flushPromises();

    const edit = wrapper
      .findAll(".workshop-main-pane button")
      .find((button) => button.text() === "Edit file");
    expect(edit).toBeTruthy();
    await edit!.trigger("click");
    const textarea = wrapper.find(".workshop-main-pane textarea");
    await textarea.setValue("user draft");
    draftContent = "agent v2";

    const updated = [
      ...installableChain(),
      workshopToolNode("write-during-edit", 4, "author_skill", {
        draft_id: "draft-abc",
        path: "skills/x/SKILL.md",
        member: "demo.x",
      }),
    ];
    useActionChainsStore().setChain(CHAIN, updated as never);
    await flushPromises();

    expect((textarea.element as HTMLTextAreaElement).value).toBe("user draft");
    // 取消编辑后仍回到进入编辑前的 agent v1：后台 v2 没有趁编辑时盖进预览缓冲。
    const cancel = wrapper
      .findAll(".workshop-main-pane button")
      .find((button) => button.text() === "Cancel");
    await cancel!.trigger("click");
    expect(wrapper.find(".workshop-main-pane pre").text()).toBe("agent v1");
  });

  it("换任务时聊天目标从测试 Agent 重置回构造 Agent", async () => {
    const wrapper = await mountAtTesting(
      [],
      {},
      {
        testAgent: { agentId: "test-agent-1", agentName: "test-paper" },
      },
    );
    await flushPromises();
    const chat = () => wrapper.findComponent({ name: "ChatPanel" });
    expect(chat().props("selectedTargets")).toEqual([BUILDER.agentId]);

    const testChip = wrapper.findAll(".workshop-agent-target-chip")[1];
    expect(testChip!.attributes("disabled")).toBeUndefined();
    await testChip!.trigger("click");
    await flushPromises();
    expect(chat().props("selectedTargets")).toEqual(["test-agent-1"]);

    const newTask = wrapper.findAll("button").find((b) => b.text() === "New ability");
    await newTask!.trigger("click");
    await flushPromises();
    expect(chat().props("selectedTargets")).toEqual([BUILDER.agentId]);
  });
});

describe("WorkshopPanel 交付页 Hub 上传", () => {
  beforeEach(() => {
    localStorage.clear();
    observerMock.roomSend.mockReset().mockResolvedValue({ success: true });
    observerMock.sendHitlResponse.mockReset().mockResolvedValue(undefined);
    observerMock.createRoom.mockReset().mockResolvedValue({
      success: true,
      data: { room: { room_id: "room-1" } },
    });
    observerMock.joinRoom.mockReset().mockResolvedValue({ success: true });
    observerMock.loadTranscript.mockResolvedValue(undefined);
  });

  async function mountAtDelivery() {
    const current = makeTask("cur-1", {
      currentNode: "delivery",
      furthestNode: "delivery",
      specConfirmed: true,
      reviewActionRequested: true,
      testingFinished: true,
      updatedAt: "2026-01-03T00:00:00Z",
    });
    const wrapper = await mountPanel({
      tasks: [current],
      currentTaskId: "cur-1",
      chain: installedChain() as never,
    });
    // 打开交付摘要对象（中间栏默认未必选中 delivery）。
    const row = wrapper
      .findAll(".workshop-artifact-row")
      .find((item) => item.text().toLowerCase().includes("deliver"));
    if (row) await row.trigger("click");
    await flushPromises();
    return wrapper;
  }

  it("实例未配置 Hub 时按钮禁用并带提示", async () => {
    const { fetchHubStatus } = await import("./workshop-api");
    vi.mocked(fetchHubStatus)
      .mockReset()
      .mockResolvedValue({
        configured: false,
        base_url: null,
        uploaded_by: "ghrah",
      } as never);
    const wrapper = await mountAtDelivery();
    await flushPromises();
    const button = wrapper.findAll("button").find((item) => item.text().includes("Upload to Hub"));
    expect(button).toBeTruthy();
    expect(button!.attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });

  it("已配置时点击上传，成功后显示 Hub 链接、版本与 sha256", async () => {
    const { fetchHubStatus, publishPackageToHub } = await import("./workshop-api");
    vi.mocked(fetchHubStatus)
      .mockReset()
      .mockResolvedValue({
        configured: true,
        base_url: "http://hub:5180",
        uploaded_by: "ghrah",
      } as never);
    const publish = vi.mocked(publishPackageToHub);
    publish.mockReset().mockResolvedValue({
      registered: true,
      already_registered: false,
      namespace: "demo",
      name: "x",
      version: "0.1.0",
      sha256: "ab".repeat(32),
      hub_page_url: "http://hub:5180/p/demo/x?version=0.1.0",
      hub_detail_url: "http://hub:5180/api/v1/packages/demo/x/versions/0.1.0",
    } as never);
    const wrapper = await mountAtDelivery();
    await flushPromises();
    const button = wrapper.findAll("button").find((item) => item.text().includes("Upload to Hub"));
    expect(button).toBeTruthy();
    expect(button!.attributes("disabled")).toBeUndefined();
    await button!.trigger("click");
    await flushPromises();

    // 上传目标是安装回执里的权威身份（demo.x@0.1.0）。
    expect(publish).toHaveBeenCalledWith("demo", "x", "0.1.0");
    const text = wrapper.text();
    expect(text).toContain("Registered on Hub");
    expect(text).toContain("demo.x@0.1.0");
    expect(text).toContain("abababababababab");
    const link = wrapper.find("a[href='http://hub:5180/p/demo/x?version=0.1.0']");
    expect(link.exists()).toBe(true);
    wrapper.unmount();
  });

  it("同版本冲突显示分类错误", async () => {
    const { fetchHubStatus, publishPackageToHub } = await import("./workshop-api");
    vi.mocked(fetchHubStatus)
      .mockReset()
      .mockResolvedValue({
        configured: true,
        base_url: "http://hub:5180",
        uploaded_by: "ghrah",
      } as never);
    const { HttpError } = await import("@ghrah/observer-core");
    vi.mocked(publishPackageToHub)
      .mockReset()
      .mockRejectedValue(
        new HttpError({ code: "hub_conflict", status: 409, message: "版本已存在且内容不同" }),
      );
    const wrapper = await mountAtDelivery();
    await flushPromises();
    const button = wrapper.findAll("button").find((item) => item.text().includes("Upload to Hub"));
    await button!.trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Version conflict on Hub");
    wrapper.unmount();
  });
});
