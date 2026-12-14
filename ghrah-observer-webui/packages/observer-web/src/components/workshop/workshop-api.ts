// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import {
  abilityControlClient,
  createAgentTemplatesApi,
  HttpClient,
  TurnApiClient,
  useConnectionStore,
} from "@ghrah/observer-core";
import {
  AgentAdminViewSchema,
  AgentconfEndpointListViewSchema,
  AgentListViewSchema,
  type AgentAdminView,
  type AgentTemplateCreateRequest,
  type AgentTemplateDetailView,
  type AgentTemplateMemberView,
} from "@ghrah/protocol";

export function workshopHttpClient(): HttpClient {
  const connection = useConnectionStore();
  return new HttpClient({ baseUrl: connection.httpBaseUrl, token: connection.apiToken });
}

export async function listProjectAgents(projectId: string) {
  const raw = await workshopHttpClient().get<unknown>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/agents`,
  );
  return AgentListViewSchema.parse(raw);
}

export async function createProjectAgent(input: {
  projectId: string;
  expectedRevision: number;
  name: string;
  templateId: string;
  revision: number;
  initialBindings?: string[] | null;
}): Promise<AgentAdminView> {
  const raw = await workshopHttpClient().post<unknown>(
    `/api/v1/projects/${encodeURIComponent(input.projectId)}/agents`,
    {
      expected_revision: input.expectedRevision,
      name: input.name,
      template_id: input.templateId,
      revision: input.revision,
      desired_state: "running",
      initial_bindings: input.initialBindings ?? null,
    },
  );
  return AgentAdminViewSchema.parse(raw);
}

export function agentTemplatesApi() {
  return createAgentTemplatesApi(workshopHttpClient());
}

export function turnApiClient(): TurnApiClient {
  return new TurnApiClient(workshopHttpClient());
}

export async function listAgentTurns(
  projectId: string,
  agentId: string,
  limit = 5,
  sessionId?: string,
) {
  return turnApiClient().listTurns(projectId, agentId, { limit, sessionId });
}

export async function readAgentTurnDetail(projectId: string, agentId: string, turnId: string) {
  return turnApiClient().turnDetail(projectId, agentId, turnId);
}

/** 构造 Agent 可用的 ability_creator 操作键（成员三段全名按 `local.ability_creator.<key>` 拼）。 */
export const BUILDER_OPERATION_KEYS = [
  "author_operation",
  "author_skill",
  "author_template",
  "build_package",
  "create_draft",
  "install_package",
  "instantiate_agent",
  "mount_member",
  "read_trace",
  "recreate_agent",
  "save_template",
  "unmount_member",
  "update_template",
  "validate_artifact",
] as const;

export const BUILDER_AGENT_NAME = "ability-builder";
export const BUILDER_TEMPLATE_NAME = "ability_builder";
export const BUILDER_TEMPLATE_NAMESPACE = "local";

export async function abilityCreatorVersion(): Promise<string> {
  const groups = await abilityControlClient("local").packageGroups();
  const group = groups.groups.find(
    (item) => item.namespace === "local" && item.name === "ability_creator",
  );
  const versions = (group?.versions ?? [])
    .map((item) => item.version)
    .filter((item): item is string => typeof item === "string");
  const latest = versions.sort((left, right) => compareSemver(right, left))[0];
  if (!latest) throw new Error("local.ability_creator is not installed in this instance");
  return latest;
}

function compareSemver(left: string, right: string): number {
  const a = left.split(".").map((part) => Number.parseInt(part, 10));
  const b = right.split(".").map((part) => Number.parseInt(part, 10));
  for (let index = 0; index < 3; index += 1) {
    const diff = (a[index] || 0) - (b[index] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** 实例里没有配置任何 LLM 端点，构造 Agent 模板无从落地；界面层 catch 后翻译成品类文案。 */
export class BuilderEndpointMissingError extends Error {
  constructor() {
    super("no llm endpoint is configured in this instance");
    this.name = "BuilderEndpointMissingError";
  }
}

export interface BuilderModelResolution {
  endpointName: string;
  modelOverrides: Record<string, unknown> | null;
  /** existing-agent：复制项目里现有 Agent 的模板模型配置；其余两条走端点目录。 */
  source: "existing-agent" | "single-endpoint" | "first-endpoint";
  /** source=existing-agent 时复制来源的 Agent 名。 */
  agentName?: string;
  /** 端点目录路径下目录里的 llm 端点总数。 */
  endpointCount?: number;
}

export interface BuilderModelCandidate {
  agentName: string;
  endpointName: string;
  modelOverrides: Record<string, unknown> | null;
}

/**
 * 构造 Agent 模板的模型配置决策（纯函数）：
 * 1. 项目里已有 Agent 时复制第一个可解析出端点的 Agent 的模型配置（端点 + overrides）；
 * 2. 都没有时查端点目录：恰好一个用它，多个用第一个（界面必须把实际用谁展示出来），
 *    零个抛 BuilderEndpointMissingError 引导用户先去配置模型端点。
 */
export function chooseBuilderModel(
  candidates: readonly (BuilderModelCandidate | null)[],
  catalogEndpoints: readonly string[],
): BuilderModelResolution {
  for (const candidate of candidates) {
    if (candidate && candidate.endpointName) {
      return {
        endpointName: candidate.endpointName,
        modelOverrides: candidate.modelOverrides,
        source: "existing-agent",
        agentName: candidate.agentName,
      };
    }
  }
  if (catalogEndpoints.length === 0) throw new BuilderEndpointMissingError();
  return {
    endpointName: catalogEndpoints[0],
    modelOverrides: null,
    source: catalogEndpoints.length === 1 ? "single-endpoint" : "first-endpoint",
    endpointCount: catalogEndpoints.length,
  };
}

async function listLlmEndpointNames(): Promise<string[]> {
  const page = AgentconfEndpointListViewSchema.parse(
    await workshopHttpClient().get("/api/v1/agentconf/endpoints", {
      query: { model_type: "llm" },
    }),
  );
  return page.endpoints.map((item) => item.name);
}

/**
 * 按项目解析构造 Agent 的模型配置：项目 Agent 的模型不在 Agent 自身上，而在它钉住的
 * 模板修订里（specification.origin），逐条读模板详情取 model。读不到的模板跳过。
 */
export async function resolveBuilderModel(projectId: string): Promise<BuilderModelResolution> {
  const candidates: (BuilderModelCandidate | null)[] = [];
  try {
    const list = await listProjectAgents(projectId);
    const api = agentTemplatesApi();
    for (const agent of list.agents) {
      const origin = agent.specification.origin;
      if (!origin) continue;
      try {
        const detail: AgentTemplateDetailView = await api.get(origin.template_id, origin.revision);
        candidates.push({
          agentName: agent.specification.name,
          endpointName: detail.model.endpoint_name ?? "",
          modelOverrides:
            (detail.model.model_overrides as Record<string, unknown> | null | undefined) ?? null,
        });
      } catch {
        candidates.push(null);
      }
    }
  } catch {
    // 项目 agents 列表读不到（如项目为空或接口暂不可用）时退化为纯端点目录路径。
  }
  const catalog = candidates.some((candidate) => candidate?.endpointName)
    ? []
    : await listLlmEndpointNames();
  return chooseBuilderModel(candidates, catalog);
}

export async function builderTemplateRequest(
  projectId: string,
): Promise<{ request: AgentTemplateCreateRequest; modelResolution: BuilderModelResolution }> {
  const version = await abilityCreatorVersion();
  const modelResolution = await resolveBuilderModel(projectId);
  const external = (member: string, type: "operation" | "skill"): AgentTemplateMemberView => ({
    namespace: "local",
    name: "ability_creator",
    member: `local.ability_creator.${member}`,
    type,
    version,
    ability_type: "external",
  });
  const kernel = (member: string): AgentTemplateMemberView => ({
    namespace: "ghrah",
    name: "core",
    member: `ghrah.core.${member}`,
    type: "operation",
    version: null,
    ability_type: "kernel",
  });
  return {
    request: {
      metadata: {
        namespace: BUILDER_TEMPLATE_NAMESPACE,
        name: BUILDER_TEMPLATE_NAME,
        title: "Ability Builder",
        description: "Standard ability construction agent template",
        tags: ["ability_creator", "workshop"],
        icon: "✦",
        deprecated: false,
      },
      model: {
        endpoint_name: modelResolution.endpointName,
        model_overrides: modelResolution.modelOverrides,
      },
      prompt: {
        system_prompt:
          "\u4f60\u662f\u80fd\u529b\u5de5\u574a\u7684\u6784\u9020 Agent。\u5148\u5b8c\u6574\u9605\u8bfb\u5e76\u4e25\u683c\u9075\u5b88 ability-creation-workflow Skill；\u6309\u7528\u6237\u5728\u7f51\u9875\u9009\u62e9\u7684\u4ea7\u7269\u7c7b\u578b\u534f\u4f5c，\u6240\u6709\u751f\u6210、\u6821\u9a8c、\u5b89\u88c5、\u4fdd\u5b58\u548c\u521b\u5efa\u52a8\u4f5c\u90fd\u5fc5\u987b\u7ecf\u8fc7\u8be5\u5de5\u4f5c\u6d41\u7684\u786e\u8ba4\u505c\u6b62\u70b9。",
      },
      context_policy: {
        max_iterations: 30,
        communication_timeout: 300,
        window: null,
        overrides: null,
      },
      available_members: [
        kernel("conversation"),
        kernel("end_task"),
        ...BUILDER_OPERATION_KEYS.map((key) => external(key, "operation")),
        external("ability-creation-workflow", "skill"),
      ],
      permission_request: {
        auto_approve: [],
        require_approval_by_default: true,
        safe_extra_commands: [],
        safe_extra_sub_commands: null,
      },
      path_request: [],
    },
    modelResolution,
  };
}

export interface BuilderTemplateEnsureResult {
  template: AgentTemplateDetailView;
  /** 本次是否新创建了模板（已存在则复用，不发生端点决策）。 */
  created: boolean;
  /** 新建时的模型端点决策来源；复用既有模板时为 null。 */
  modelResolution: BuilderModelResolution | null;
}

export async function ensureBuilderTemplate(
  projectId: string,
): Promise<BuilderTemplateEnsureResult> {
  const api = agentTemplatesApi();
  const list = await api.list({
    namespace: BUILDER_TEMPLATE_NAMESPACE,
    name: BUILDER_TEMPLATE_NAME,
  });
  const existing = list.templates.find((item) => item.archived_at === null && item.is_latest);
  if (existing) {
    return {
      template: await api.get(existing.template_id, existing.revision),
      created: false,
      modelResolution: null,
    };
  }
  const { request, modelResolution } = await builderTemplateRequest(projectId);
  return { template: await api.create(request), created: true, modelResolution };
}

export async function readDraftFile(
  draftId: string,
  path: string,
): Promise<{ path: string; content: string }> {
  return workshopHttpClient().get(
    `/api/v1/ability-creator/drafts/${encodeURIComponent(draftId)}/files`,
    { query: { path } },
  );
}

export async function writeDraftFile(
  draftId: string,
  path: string,
  content: string,
): Promise<{ path: string; backed_up: boolean }> {
  return workshopHttpClient().put(
    `/api/v1/ability-creator/drafts/${encodeURIComponent(draftId)}/files`,
    { path, content },
  );
}

/** 登记被测对象：构造 Agent 的 read_trace 不填 agent_id 时由宿主代填这里
 *  记录的测试 Agent（答案由系统记住，构造 Agent 不猜名字、用户不传话）。 */
export async function registerTestTarget(
  draftId: string,
  input: { testAgentId: string; testAgentName: string; roomId?: string },
): Promise<{ draft_id: string; test_agent_id: string; test_agent_name: string; room_id?: string }> {
  return workshopHttpClient().put(
    `/api/v1/ability-creator/drafts/${encodeURIComponent(draftId)}/test-target`,
    {
      test_agent_id: input.testAgentId,
      test_agent_name: input.testAgentName,
      ...(input.roomId ? { room_id: input.roomId } : {}),
    },
  );
}

export function packageExportPath(namespace: string, name: string, version: string): string {
  return `/api/v1/ability-creator/export/package/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
}

export function agentBundleExportPath(templateId: string): string {
  return `/api/v1/ability-creator/export/agent-bundle/${encodeURIComponent(templateId)}`;
}

export async function downloadWorkshopExport(path: string, filename: string): Promise<void> {
  const connection = useConnectionStore();
  const base = connection.httpBaseUrl.endsWith("/")
    ? connection.httpBaseUrl.slice(0, -1)
    : connection.httpBaseUrl;
  const headers: Record<string, string> = {};
  if (connection.apiToken) headers.Authorization = `Bearer ${connection.apiToken}`;
  const response = await fetch(`${base}${path}`, { headers });
  if (!response.ok) throw new Error(`Export failed with HTTP ${response.status}`);
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
  } finally {
    URL.revokeObjectURL(url);
  }
}
