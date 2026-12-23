// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import { downloadAuthenticatedFile } from "@/utils/download";
import {
  createAgentTemplatesApi,
  HttpClient,
  TurnApiClient,
  useConnectionStore,
} from "@ghrah/observer-core";
import {
  AgentAdminViewSchema,
  AgentListViewSchema,
  type AgentAdminView,
  type AgentTemplateDetailView,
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

export const BUILDER_AGENT_NAME = "ability-builder";
export const BUILDER_TEMPLATE_NAME = "ability_builder";
export const BUILDER_TEMPLATE_NAMESPACE = "ghrah";

/** 构造模板由 Subject 启动期 ensure 种入模板库（出厂拷贝在
 * `shipped_abilities/builder_template.py`，System Prompt 内置全工作流）；
 * 前端只查库取最新修订，不再现场拼装。 */
export async function fetchBuilderTemplate(): Promise<AgentTemplateDetailView> {
  const api = agentTemplatesApi();
  const list = await api.list({
    namespace: BUILDER_TEMPLATE_NAMESPACE,
    name: BUILDER_TEMPLATE_NAME,
  });
  const latest = list.templates.find((item) => item.archived_at === null && item.is_latest);
  if (!latest) {
    throw new Error(
      "builder template not found: restart the instance to seed ghrah.ability_builder",
    );
  }
  return api.get(latest.template_id, latest.revision);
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

// 路径构造已上移到 src/utils/download.ts（能力配置页共用）；re-export 保持本模块形状。
export {
  agentAppBundleExportPath,
  agentBundleExportPath,
  packageExportPath,
} from "@/utils/download";

export async function downloadWorkshopExport(path: string, filename: string): Promise<void> {
  // 实现已上移到 src/utils/download.ts（能力配置页导出按钮共用同一通道）。
  return downloadAuthenticatedFile(path, filename);
}

// ───────────────────────── Hub 交付上传 ─────────────────────────

export interface HubStatusView {
  configured: boolean;
  base_url: string | null;
  uploaded_by: string;
}

export interface HubPublishResultView {
  registered: boolean;
  already_registered: boolean;
  namespace: string;
  name: string;
  version: string;
  sha256: string;
  hub_page_url: string;
  hub_detail_url: string;
}

/** 本实例配没配 Hub：未配置时交付页上传入口禁用（配置是实例级环境变量）。 */
export async function fetchHubStatus(): Promise<HubStatusView> {
  return workshopHttpClient().get<HubStatusView>("/api/v1/ability-creator/hub/status");
}

/** 把已安装版本代理上传登记到 Hub（打包与「下载 zip」同字节）。 */
export async function publishPackageToHub(
  namespace: string,
  name: string,
  version: string,
): Promise<HubPublishResultView> {
  return workshopHttpClient().post<HubPublishResultView>("/api/v1/ability-creator/hub/publish", {
    namespace,
    name,
    version,
  });
}
/** 工坊记录服务端存储（TASK-12b）：读全量文档用于水合。 */
export async function readWorkshopDocuments(projectId: string): Promise<{
  documents: Record<string, { payload: unknown; updated_at: string }>;
}> {
  return workshopHttpClient().get(
    `/api/v1/workshop-store/${encodeURIComponent(projectId)}/documents`,
  );
}

/** 工坊记录服务端存储：带版本替换一个文档（opaque payload）。 */
export async function writeWorkshopDocument(
  projectId: string,
  docKey: string,
  payload: unknown,
  expectedUpdatedAt: string | null,
): Promise<string> {
  const receipt = await workshopHttpClient().put<{ updated_at: string }>(
    `/api/v1/workshop-store/${encodeURIComponent(projectId)}/documents/${encodeURIComponent(docKey)}`,
    { payload, expected_updated_at: expectedUpdatedAt },
  );
  return receipt.updated_at;
}

export type { WorkshopEvolutionTaskSummary } from "./workshop-evolution";
import type { WorkshopEvolutionTaskSummary } from "./workshop-evolution";

/** 兼容旧引用：任务摘要类型现在由 workshop-evolution 纯逻辑模块定义。 */
export type WorkshopEvolutionTask = WorkshopEvolutionTaskSummary;

export interface WorkshopEvolutionTaskList {
  items: WorkshopEvolutionTask[];
  next_cursor: string | null;
}

/**
 * 拉取指定能力的 Evolution 任务摘要：过滤在服务端做（进化库才是事实源），
 * cursor 分页逐页取尽，避免实例上任务多了以后漏掉早期任务。
 * 详情与报告仍以 Evolution 页面/DB 为权威，工坊不复制。
 */
export async function listWorkshopEvolutionTasks(
  abilityFullName?: string,
): Promise<WorkshopEvolutionTask[]> {
  const items: WorkshopEvolutionTask[] = [];
  let cursor: string | null = null;
  // 后端 cursor 异常时也不能死循环；连续 2000 页足以覆盖单能力一亿条摘要。
  const maxPages = 2000;
  for (let page = 0; page < maxPages; page += 1) {
    const query: Record<string, string | number> = { limit: 100 };
    if (abilityFullName) query.ability_full_name = abilityFullName;
    if (cursor) query.cursor = cursor;
    const payload = await workshopHttpClient().get<WorkshopEvolutionTaskList>(
      "/api/v1/evolution/tasks",
      { query },
    );
    items.push(...(Array.isArray(payload.items) ? payload.items : []));
    cursor = typeof payload.next_cursor === "string" ? payload.next_cursor : null;
    if (!cursor) break;
  }
  if (cursor) {
    throw new Error(
      "Evolution task pagination exceeded the safety limit; refine the ability filter",
    );
  }
  return items;
}

/** 单个 Evolution 任务详情（含 pool refs / 基线版本）——只用于归属取证，不落地复制。 */
export async function getEvolutionTask(taskId: string): Promise<Record<string, unknown>> {
  return workshopHttpClient().get<Record<string, unknown>>(
    `/api/v1/evolution/tasks/${encodeURIComponent(taskId)}`,
  );
}

/** 权威挂载视图：Agent 能力树（授权条目带 version_digest 与获授成员子集）。 */
export async function readAgentAbilityTree(
  projectId: string,
  agentId: string,
): Promise<{ abilities?: unknown[] }> {
  return workshopHttpClient().get<{ abilities?: unknown[] }>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/ability-tree`,
  );
}

export interface AbilityPackageVersionDigest {
  version: string;
  digests: string[];
}

/**
 * 包目录的版本 → 内容 digest 映射：lock 记录值与实算值都收，实例用哪一份
 * 都能被权威核验认出。目录读面本身就是已安装事实的权威来源。
 */
export async function readAbilityPackageDigests(
  fullName: string,
): Promise<AbilityPackageVersionDigest[]> {
  const [namespace, name] = fullName.split(".");
  if (!namespace || !name) return [];
  const payload = await workshopHttpClient().get<{ versions?: unknown[] }>(
    `/api/v1/ability-packages/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`,
  );
  const rows = Array.isArray(payload.versions) ? payload.versions : [];
  const out: AbilityPackageVersionDigest[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    if (typeof record.version !== "string") continue;
    const verify =
      record.verify && typeof record.verify === "object"
        ? (record.verify as Record<string, unknown>)
        : {};
    const digests = [verify.package_digest, verify.actual_digest].filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    );
    out.push({ version: record.version, digests: [...new Set(digests)] });
  }
  return out;
}
