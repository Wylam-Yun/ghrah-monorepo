// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import {
  type QualityCheckHandleView,
  QualityCheckHandleViewSchema,
  type QualityCheckReportView,
  QualityCheckReportViewSchema,
  type QualityCheckStatusView,
  QualityCheckStatusViewSchema,
  type QualityCheckSummaryView,
  QualityCheckSummaryViewSchema,
} from "@ghrah/protocol";
import { useConnectionStore } from "@ghrah/observer-core";
import { computed, getCurrentInstance, onUnmounted, ref, watch } from "vue";

import { useUiActive } from "./useUiActive";

export type QualityTask = QualityCheckSummaryView;

export type QualityEndpointOption = {
  id: string;
  name: string;
  modelName: string;
  providerName: string;
  apiFormat: string;
};

export type QualitySkillOption = {
  /** 展示用的 full_name（分组接口原样返回）。 */
  ability: string;
  /** 提交给后端的身份：namespace.name；identity 只有 namespace 时补成 ns.ns。 */
  identity: string;
  version: string;
  title: string;
  skill: string;
  origin: string;
};

export type CreateQualityTaskInput = (
  | { ability: string; ability_version: string; draft_id?: never }
  | { draft_id: string; ability?: never; ability_version?: never }
) & {
  skill: string;
  model_endpoint: string | null;
  max_turns: number | null;
  max_tool_calls: number | null;
  /** 整体超时预算（秒）：默认 300 在慢网关下不够用，页面上预填 900。 */
  timeout_s?: number | null;
  auto_start: boolean;
};

const POLL_INTERVAL_MS = 1500;
const ACTIVE_STATES = new Set(["queued", "running"]);
const API_PREFIX = "/api/v1/quality";
const STATUS_CACHE_LIMIT = 100;
const REPORT_CACHE_LIMIT = 100;

function mergeBoundedCache<T>(
  current: Record<string, T>,
  additions: Record<string, T>,
  limit: number,
): Record<string, T> {
  const next = { ...current };
  for (const [key, value] of Object.entries(additions)) {
    delete next[key];
    next[key] = value;
  }
  const keys = Object.keys(next);
  for (const key of keys.slice(0, Math.max(0, keys.length - limit))) delete next[key];
  return next;
}

function normaliseBase(value: string | null | undefined): string {
  return (value ?? "").replace(/\/$/, "");
}

/** Resolve the Observer HTTP base; `?api=` wins so a dev server can target any backend. */
export function resolveQualityApiBase(): string {
  const override = new URLSearchParams(window.location.search).get("api");
  if (override) return normaliseBase(override);
  try {
    return normaliseBase(useConnectionStore().httpBaseUrl);
  } catch {
    return "";
  }
}

export class QualityApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "QualityApiError";
    this.code = code;
    this.status = status;
  }
}

/** 统一的 JSON 请求：带 token（若有）、把 `{code, detail}` 错误映射成异常。 */
export async function qualityRequest(path: string, init?: RequestInit): Promise<unknown> {
  const base = resolveQualityApiBase();
  if (!base) throw new QualityApiError("not_connected", "observer http base is unavailable", 0);
  let token: string | undefined;
  try {
    token = useConnectionStore().apiToken;
  } catch {
    token = undefined;
  }
  const response = await fetch(base + path, {
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...init,
  });
  if (!response.ok) {
    let code = `http_${response.status}`;
    let detail = response.statusText || `HTTP ${response.status}`;
    try {
      const payload = (await response.json()) as { detail?: unknown };
      const body = payload?.detail ?? payload;
      if (body && typeof body === "object") {
        const record = body as { code?: string; detail?: string };
        code = record.code ?? code;
        detail = record.detail ?? detail;
      } else if (typeof body === "string") {
        detail = body;
      }
    } catch {
      /* keep the status text */
    }
    throw new QualityApiError(code, detail, response.status);
  }
  return response.json();
}

type RawEndpoint = {
  id?: string;
  name?: string;
  model_name?: string;
  provider_name?: string;
  api_format?: string;
};

type RawGroupVersion = {
  version?: string;
  is_latest?: boolean;
  origin?: string;
  skills?: string[];
};

type RawGroup = {
  namespace?: string;
  name?: string | null;
  full_name?: string;
  title?: string;
  origin?: string;
  latest_version?: string | null;
  skills?: string[];
  versions?: RawGroupVersion[];
};

function pickVersion(group: RawGroup): string {
  if (group.latest_version) return group.latest_version;
  const versions = group.versions ?? [];
  const latest = versions.find((item) => item.is_latest);
  if (latest?.version) return latest.version;
  return (
    versions
      .map((item) => item.version ?? "")
      .sort()
      .at(-1) ?? ""
  );
}

export function useQualityCheck({ pollOnConnect = true } = {}) {
  const root = ref("");
  const projectId = ref<string | null>(null);
  const tasks = ref<QualityTask[]>([]);
  const statuses = ref<Record<string, QualityCheckStatusView>>({});
  const reports = ref<Record<string, QualityCheckReportView>>({});
  const loading = ref(false);
  const error = ref<string | null>(null);
  const uiActive = useUiActive();
  let timer: ReturnType<typeof setInterval> | undefined;
  let pollRequested = false;
  let pollInFlight = false;
  let pollQueued = false;
  let automaticGeneration = 0;
  let connectRequested = false;
  let configLoaded = false;

  const connected = computed(() => resolveQualityApiBase().length > 0);
  const activeTasks = computed(() => tasks.value.filter((task) => ACTIVE_STATES.has(task.state)));

  async function requestConfig(): Promise<string> {
    const payload = (await qualityRequest(`${API_PREFIX}/config`)) as { root?: string };
    return payload.root ?? "";
  }

  async function requestTasks(): Promise<QualityTask[]> {
    const query = new URLSearchParams({ limit: "100" });
    if (projectId.value) query.set("project_id", projectId.value);
    const payload = (await qualityRequest(`${API_PREFIX}/tasks?${query.toString()}`)) as {
      items?: unknown[];
    };
    const items = Array.isArray(payload.items) ? payload.items : [];
    return items.map((item) => QualityCheckSummaryViewSchema.parse(item));
  }

  async function refresh(): Promise<void> {
    loading.value = true;
    try {
      tasks.value = await requestTasks();
      error.value = null;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      loading.value = false;
    }
  }

  function automaticResultCurrent(generation: number): boolean {
    return generation === automaticGeneration && uiActive.value;
  }

  /** 恢复活跃时的补读：结果只在仍是同一代且仍活跃时提交。 */
  async function refreshAutomatic(generation: number): Promise<boolean> {
    loading.value = true;
    try {
      const items = await requestTasks();
      if (!automaticResultCurrent(generation)) return false;
      tasks.value = items;
      error.value = null;
      return true;
    } catch (cause) {
      if (automaticResultCurrent(generation)) {
        error.value = cause instanceof Error ? cause.message : String(cause);
      }
      return false;
    } finally {
      loading.value = false;
    }
  }

  /** 模型端点下拉：来自 agentconf；只取 llm 端点。 */
  async function loadEndpoints(): Promise<QualityEndpointOption[]> {
    const payload = (await qualityRequest("/api/v1/agentconf/endpoints")) as {
      endpoints?: RawEndpoint[];
    };
    return (payload.endpoints ?? [])
      .filter((item) => item.name)
      .map((item) => ({
        id: item.id ?? item.name ?? "",
        name: item.name ?? "",
        modelName: item.model_name ?? "",
        providerName: item.provider_name ?? "",
        apiFormat: item.api_format ?? "",
      }));
  }

  /** 能力包/技能：只保留至少有一个 Skill 的能力包，版本取最新。 */
  async function loadSkills(): Promise<QualitySkillOption[]> {
    const payload = (await qualityRequest("/api/v1/ability-package-groups")) as {
      groups?: RawGroup[];
    };
    const options: QualitySkillOption[] = [];
    for (const group of payload.groups ?? []) {
      const version = pickVersion(group);
      const origin = group.versions?.find((item) => item.version === version)?.origin ?? "";
      const skills = group.skills ?? [];
      // identity 只有 namespace 的包（如 skill-distiller）full_name 是一个词，
      // 磁盘布局仍是 <namespace>/<name>，这里补成 ns.ns 再交给后端。
      const namespace = group.namespace ?? "";
      const identity = namespace
        ? `${namespace}.${group.name ?? namespace}`
        : (group.full_name ?? "");
      for (const skill of skills) {
        options.push({
          ability: group.full_name ?? identity,
          identity,
          version,
          title: group.title ?? group.full_name ?? identity,
          skill,
          origin,
        });
      }
    }
    return options.filter((item) => item.ability && item.version && item.skill);
  }

  async function requestStatus(checkId: string): Promise<QualityCheckStatusView> {
    const payload = await qualityRequest(`${API_PREFIX}/tasks/${encodeURIComponent(checkId)}`);
    return QualityCheckStatusViewSchema.parse(payload);
  }

  async function fetchStatus(checkId: string): Promise<QualityCheckStatusView | null> {
    try {
      const status = await requestStatus(checkId);
      statuses.value = mergeBoundedCache(statuses.value, { [checkId]: status }, STATUS_CACHE_LIMIT);
      return status;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      return null;
    }
  }

  async function requestReport(checkId: string): Promise<QualityCheckReportView> {
    const payload = await qualityRequest(
      `${API_PREFIX}/tasks/${encodeURIComponent(checkId)}/report`,
    );
    return QualityCheckReportViewSchema.parse(payload);
  }

  async function fetchReport(checkId: string): Promise<QualityCheckReportView | null> {
    try {
      const report = await requestReport(checkId);
      reports.value = mergeBoundedCache(reports.value, { [checkId]: report }, REPORT_CACHE_LIMIT);
      return report;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      return null;
    }
  }

  async function create(input: CreateQualityTaskInput): Promise<QualityCheckHandleView | null> {
    try {
      const payload = await qualityRequest(`${API_PREFIX}/tasks`, {
        method: "POST",
        body: JSON.stringify({ ...input, project_id: projectId.value }),
      });
      const created = QualityCheckHandleViewSchema.parse(payload);
      await refresh();
      return created;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      return null;
    }
  }

  async function start(checkId: string): Promise<boolean> {
    try {
      const payload = await qualityRequest(
        `${API_PREFIX}/tasks/${encodeURIComponent(checkId)}/start`,
        { method: "POST" },
      );
      statuses.value = mergeBoundedCache(
        statuses.value,
        { [checkId]: QualityCheckStatusViewSchema.parse(payload) },
        STATUS_CACHE_LIMIT,
      );
      await refresh();
      return true;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    }
  }

  async function cancel(checkId: string): Promise<boolean> {
    try {
      const payload = await qualityRequest(
        `${API_PREFIX}/tasks/${encodeURIComponent(checkId)}/cancel`,
        { method: "POST" },
      );
      statuses.value = mergeBoundedCache(
        statuses.value,
        { [checkId]: QualityCheckStatusViewSchema.parse(payload) },
        STATUS_CACHE_LIMIT,
      );
      await refresh();
      return true;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    }
  }

  function clearPollTimer(): void {
    if (timer) clearInterval(timer);
    timer = undefined;
  }

  function syncPollTimer(): void {
    const shouldRun = pollRequested && uiActive.value && activeTasks.value.length > 0;
    if (!shouldRun) {
      clearPollTimer();
      return;
    }
    if (timer) return;
    timer = setInterval(() => {
      void poll();
    }, POLL_INTERVAL_MS);
  }

  function stopPolling(): void {
    pollRequested = false;
    pollQueued = false;
    clearPollTimer();
  }

  function startPolling(): void {
    pollRequested = true;
    syncPollTimer();
  }

  /** 被动轮询串行化；运行期间到来的 tick 合并成一次尾随补读。 */
  async function poll(preferLoadedTasks = false): Promise<void> {
    if (pollInFlight) {
      pollQueued = true;
      return;
    }
    pollInFlight = true;
    try {
      let useLoadedTasks = preferLoadedTasks;
      do {
        pollQueued = false;
        await pollOnce(useLoadedTasks);
        useLoadedTasks = false;
      } while (pollQueued && uiActive.value);
    } finally {
      pollInFlight = false;
    }
  }

  async function pollOnce(preferLoadedTasks = false): Promise<void> {
    if (!uiActive.value) return;
    const generation = automaticGeneration;
    const activeIds = activeTasks.value.map((task) => task.check_id);
    try {
      const nextStatuses: Record<string, QualityCheckStatusView> = {};
      const nextReports: Record<string, QualityCheckReportView> = {};
      let firstError: unknown = null;
      let nextTasks: QualityTask[] | null = preferLoadedTasks ? tasks.value : null;
      if (activeIds.length > 0) {
        await Promise.all(
          activeIds.map(async (checkId) => {
            try {
              nextStatuses[checkId] = await requestStatus(checkId);
            } catch (cause) {
              firstError ??= cause;
            }
          }),
        );
        if (!automaticResultCurrent(generation)) return;
        if (!nextTasks) nextTasks = await requestTasks();
        nextTasks = nextTasks.map((task) => {
          const status = nextStatuses[task.check_id];
          return status ? { ...task, state: status.state } : task;
        });
      }
      if (!automaticResultCurrent(generation)) return;
      // A task may finish between two ticks; pick up the report even when nothing is active now.
      const reportSource = nextTasks ?? tasks.value;
      const missing = reportSource.filter(
        (task) => task.state === "done" && !reports.value[task.check_id],
      );
      await Promise.all(
        missing.map(async (task) => {
          try {
            nextReports[task.check_id] = await requestReport(task.check_id);
          } catch (cause) {
            firstError ??= cause;
          }
        }),
      );
      if (!automaticResultCurrent(generation)) return;
      if (Object.keys(nextStatuses).length > 0) {
        statuses.value = mergeBoundedCache(statuses.value, nextStatuses, STATUS_CACHE_LIMIT);
      }
      if (nextTasks) tasks.value = nextTasks;
      if (Object.keys(nextReports).length > 0) {
        reports.value = mergeBoundedCache(reports.value, nextReports, REPORT_CACHE_LIMIT);
      }
      error.value = firstError
        ? firstError instanceof Error
          ? firstError.message
          : String(firstError)
        : null;
      if (activeTasks.value.length === 0) {
        pollRequested = false;
        clearPollTimer();
      } else {
        syncPollTimer();
      }
    } catch (cause) {
      if (!automaticResultCurrent(generation)) return;
      error.value = cause instanceof Error ? cause.message : String(cause);
    }
  }

  async function resumeAutomaticPoll(): Promise<void> {
    const generation = automaticGeneration;
    if (!(await refreshAutomatic(generation))) return;
    if (!automaticResultCurrent(generation)) return;
    await poll(true);
    syncPollTimer();
  }

  watch(uiActive, (active) => {
    if (!active) {
      automaticGeneration += 1;
      pollQueued = false;
      clearPollTimer();
      return;
    }
    if (!connectRequested) return;
    if (pollOnConnect) {
      if (!configLoaded) void connect(projectId.value).catch(() => undefined);
      else void resumeAutomaticPoll();
      return;
    }
    syncPollTimer();
  });

  async function connect(nextProjectId: string | null = null): Promise<void> {
    connectRequested = true;
    if (projectId.value !== nextProjectId) {
      automaticGeneration += 1;
      stopPolling();
      tasks.value = [];
      statuses.value = {};
      reports.value = {};
      projectId.value = nextProjectId;
    }
    if (!uiActive.value) return;
    const generation = automaticGeneration;
    if (!configLoaded) {
      const configRoot = await requestConfig();
      if (!automaticResultCurrent(generation)) return;
      root.value = configRoot;
      configLoaded = true;
    }
    if (!(await refreshAutomatic(generation))) return;
    if (!automaticResultCurrent(generation)) return;
    if (pollOnConnect && activeTasks.value.length > 0) startPolling();
  }

  if (getCurrentInstance()) {
    onUnmounted(() => {
      automaticGeneration += 1;
      stopPolling();
    });
  }

  return {
    root,
    projectId,
    tasks,
    statuses,
    reports,
    loading,
    error,
    connected,
    activeTasks,
    connect,
    refresh,
    loadEndpoints,
    loadSkills,
    fetchStatus,
    fetchReport,
    create,
    start,
    cancel,
    startPolling,
    stopPolling,
  };
}
