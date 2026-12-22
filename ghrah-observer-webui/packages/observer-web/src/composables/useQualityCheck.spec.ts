// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

// @vitest-environment happy-dom

import { effectScope, nextTick, type EffectScope } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useQualityCheck } from "./useQualityCheck";

const BASE = "http://quality.test";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const SUMMARY = {
  check_id: "abc12345",
  state: "pending",
  package: "/pkg",
  ability: "research.research@0.1.0",
  target_skill: "research",
  project_id: "p1",
  verdict: null,
  created_at: "2026-01-01T00:00:00Z",
  finished_at: null,
  error: "",
  attempts: 0,
};

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function flushMicrotasks(rounds = 12): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

const qualityScopes: EffectScope[] = [];

function createQualityCheck(): ReturnType<typeof useQualityCheck> {
  const scope = effectScope();
  qualityScopes.push(scope);
  const quality = scope.run(() => useQualityCheck());
  if (!quality) throw new Error("failed to create quality check scope");
  return quality;
}

const STATUS = {
  check_id: "abc12345",
  state: "running",
  progress: { items_total: 6, items_done: 2, current: "turn 2" },
  created_at: "2026-01-01T00:00:00Z",
  started_at: "2026-01-01T00:00:01Z",
  finished_at: null,
  owner_pid: 1,
  attempts: 0,
  engine: { turns: 2, tool_calls: 3, input_tokens: 10, output_tokens: 5, model: "fake" },
  error: null,
};

function reportFor(checkId: string) {
  return {
    check_id: checkId,
    ability: "research.research",
    ability_version: "0.1.0",
    target_skill: "research",
    sha256: `sha256:${checkId}`,
    skill_sha256: `sha256:${checkId}-skill`,
    coverage: { skill: "implemented", operation: "reserved" },
    engine: {
      kind: "fake",
      model: "fake",
      prompt_version: "",
      turns: 0,
      tool_calls: 0,
      input_tokens: 0,
      output_tokens: 0,
      duration_ms: 0,
    },
    reproducible: true,
    static: {
      skill: { counts: { pass: 0, warn: 0, fail: 0 }, items: [], reserved: [] },
      operation: { status: "reserved", items: [] },
    },
    unresolved: [],
    verdict: "pass",
    admissible_for_evolution: true,
    rules_version: "test",
  };
}

describe("useQualityCheck", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", `/?api=${BASE}`);
    vi.restoreAllMocks();
    setDocumentHidden(false);
  });

  afterEach(() => {
    for (const scope of qualityScopes.splice(0)) scope.stop();
    setDocumentHidden(false);
  });

  it("loads tasks scoped to the project", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ root: "/root" }))
      .mockResolvedValueOnce(
        jsonResponse({ items: [SUMMARY], next_cursor: null, has_more: false }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const quality = createQualityCheck();
    await quality.connect("p1");

    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${BASE}/api/v1/quality/config`);
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("project_id=p1");
    expect(quality.tasks.value).toHaveLength(1);
    expect(quality.connected.value).toBe(true);
  });

  it("creates a task with the ability identity and project", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ root: "/root" }))
      .mockResolvedValueOnce(jsonResponse({ items: [], next_cursor: null, has_more: false }))
      .mockResolvedValueOnce(jsonResponse({ check_id: "abc12345", state: "pending" }, 201))
      .mockResolvedValueOnce(
        jsonResponse({ items: [SUMMARY], next_cursor: null, has_more: false }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const quality = createQualityCheck();
    await quality.connect("p1");
    const created = await quality.create({
      ability: "research.research",
      ability_version: "0.1.0",
      skill: "research",
      model_endpoint: "glm-5.3",
      max_turns: 12,
      max_tool_calls: 40,
      auto_start: false,
    });

    const call = fetchMock.mock.calls[2];
    const posted = JSON.parse(String((call?.[1] as RequestInit).body));
    expect(posted).toMatchObject({
      ability: "research.research",
      ability_version: "0.1.0",
      skill: "research",
      model_endpoint: "glm-5.3",
      project_id: "p1",
      auto_start: false,
    });
    expect(created?.check_id).toBe("abc12345");
  });

  it("loads model endpoints and skill options", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (String(url).includes("/agentconf/endpoints")) {
        return Promise.resolve(
          jsonResponse({
            endpoints: [
              {
                id: "e1",
                name: "glm-5.3",
                model_name: "glm-5.3",
                provider_name: "provider",
                api_format: "openai.chat_completions",
              },
            ],
          }),
        );
      }
      return Promise.resolve(
        jsonResponse({
          groups: [
            {
              full_name: "research.research",
              title: "research",
              skills: ["research"],
              latest_version: "0.1.0",
              versions: [{ version: "0.1.0", is_latest: true, origin: "installed" }],
            },
            {
              namespace: "skill-distiller",
              name: null,
              full_name: "skill-distiller",
              title: "Skill Distiller",
              skills: ["skill-distiller"],
              latest_version: "0.1.0",
              versions: [{ version: "0.1.0", is_latest: true, origin: "installed" }],
            },
            {
              full_name: "demo.commit_lint",
              title: "Commit Lint",
              skills: [],
              latest_version: "0.1.0",
              versions: [{ version: "0.1.0", is_latest: true, origin: "installed" }],
            },
          ],
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const quality = createQualityCheck();
    const endpoints = await quality.loadEndpoints();
    const skills = await quality.loadSkills();

    expect(endpoints[0]?.name).toBe("glm-5.3");
    expect(skills).toEqual([
      {
        ability: "research.research",
        identity: "research.research",
        version: "0.1.0",
        title: "research",
        skill: "research",
        origin: "installed",
      },
      {
        ability: "skill-distiller",
        identity: "skill-distiller.skill-distiller",
        version: "0.1.0",
        title: "Skill Distiller",
        skill: "skill-distiller",
        origin: "installed",
      },
    ]);
  });

  it("starts a task and stores the returned status", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(STATUS, 202))
      .mockResolvedValueOnce(
        jsonResponse({
          items: [{ ...SUMMARY, state: "running" }],
          next_cursor: null,
          has_more: false,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const quality = createQualityCheck();
    const ok = await quality.start("abc12345");

    expect(ok).toBe(true);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${BASE}/api/v1/quality/tasks/abc12345/start`);
    expect(quality.statuses.value.abc12345?.progress.items_done).toBe(2);
  });

  it("浏览器隐藏时暂停轮询；恢复可见时只补一轮而不补打错过的节拍", async () => {
    vi.useFakeTimers();
    try {
      const runningSummary = { ...SUMMARY, state: "running" };
      const fetchMock = vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/v1/quality/config"))
          return Promise.resolve(jsonResponse({ root: "/root" }));
        if (url.includes("/api/v1/quality/tasks?")) {
          return Promise.resolve(
            jsonResponse({ items: [runningSummary], next_cursor: null, has_more: false }),
          );
        }
        if (url.endsWith("/api/v1/quality/tasks/abc12345")) {
          return Promise.resolve(jsonResponse(STATUS));
        }
        return Promise.resolve(jsonResponse({}, 404));
      });
      vi.stubGlobal("fetch", fetchMock);

      const quality = createQualityCheck();
      await quality.connect("p1");
      const baselineCalls = fetchMock.mock.calls.length;

      setDocumentHidden(true);
      await nextTick();
      await vi.advanceTimersByTimeAsync(4500);
      expect(fetchMock.mock.calls).toHaveLength(baselineCalls);

      setDocumentHidden(false);
      await nextTick();
      await vi.advanceTimersByTimeAsync(0);
      await flushMicrotasks();
      const catchUpCalls = fetchMock.mock.calls.length - baselineCalls;
      expect(catchUpCalls).toBe(2);

      const afterCatchUp = fetchMock.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1500);
      await flushMicrotasks();
      // 恢复正常后是一拍一轮（status + list），不是把隐藏期间的三拍一次性补打出来。
      expect(fetchMock.mock.calls.length - afterCatchUp).toBeLessThanOrEqual(2);
    } finally {
      setDocumentHidden(false);
      vi.useRealTimers();
    }
  });

  it("隐藏后才返回的 connect 不写 root，也不续发任务列表请求", async () => {
    let listCalls = 0;
    const configDeferreds: Array<ReturnType<typeof deferred<Response>>> = [];
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/v1/quality/config")) {
        const item = deferred<Response>();
        configDeferreds.push(item);
        return item.promise;
      }
      if (url.includes("/api/v1/quality/tasks?")) {
        listCalls += 1;
        return Promise.resolve(jsonResponse({ items: [], next_cursor: null, has_more: false }));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);

    const quality = createQualityCheck();
    const pending = quality.connect("p1");
    setDocumentHidden(true);
    await nextTick();
    configDeferreds[0]?.resolve(jsonResponse({ root: "/root" }));
    await pending;
    await flushMicrotasks();

    expect(quality.root.value).toBe("");
    expect(listCalls).toBe(0);
  });

  it("隐藏后才返回的被动 status 不落库，也不再续发本轮后续 list 请求", async () => {
    vi.useFakeTimers();
    try {
      const runningSummary = { ...SUMMARY, state: "running" };
      let listCalls = 0;
      const statusDeferreds: Array<ReturnType<typeof deferred<Response>>> = [];
      const fetchMock = vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/v1/quality/config"))
          return Promise.resolve(jsonResponse({ root: "/root" }));
        if (url.includes("/api/v1/quality/tasks?")) {
          listCalls += 1;
          return Promise.resolve(
            jsonResponse({ items: [runningSummary], next_cursor: null, has_more: false }),
          );
        }
        if (url.endsWith("/api/v1/quality/tasks/abc12345")) {
          const item = deferred<Response>();
          statusDeferreds.push(item);
          return item.promise;
        }
        return Promise.resolve(jsonResponse({}, 404));
      });
      vi.stubGlobal("fetch", fetchMock);

      const quality = createQualityCheck();
      await quality.connect("p1");
      expect(listCalls).toBe(1);

      await vi.advanceTimersByTimeAsync(1500);
      expect(statusDeferreds).toHaveLength(1);
      setDocumentHidden(true);
      await nextTick();
      statusDeferreds[0]?.resolve(jsonResponse(STATUS));
      await flushMicrotasks();

      expect(quality.statuses.value.abc12345).toBeUndefined();
      expect(listCalls).toBe(1);
    } finally {
      setDocumentHidden(false);
      vi.useRealTimers();
    }
  });

  it("同一项目重复 connect 只补任务列表，不重复拉静态配置", async () => {
    let configCalls = 0;
    let listCalls = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/v1/quality/config")) {
        configCalls += 1;
        return Promise.resolve(jsonResponse({ root: "/root" }));
      }
      if (url.includes("/api/v1/quality/tasks?")) {
        listCalls += 1;
        return Promise.resolve(jsonResponse({ items: [], next_cursor: null, has_more: false }));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);

    const quality = createQualityCheck();
    await quality.connect("p1");
    await quality.connect("p1");

    expect(configCalls).toBe(1);
    expect(listCalls).toBe(2);
  });

  it("隐藏时首次 connect 不发请求；恢复可见后补配置和任务列表", async () => {
    let configCalls = 0;
    let listCalls = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/v1/quality/config")) {
        configCalls += 1;
        return Promise.resolve(jsonResponse({ root: "/root" }));
      }
      if (url.includes("/api/v1/quality/tasks?")) {
        listCalls += 1;
        return Promise.resolve(jsonResponse({ items: [], next_cursor: null, has_more: false }));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);

    setDocumentHidden(true);
    const quality = createQualityCheck();
    await quality.connect("p1");
    expect(fetchMock.mock.calls).toHaveLength(0);

    setDocumentHidden(false);
    await nextTick();
    await flushMicrotasks();

    expect(configCalls).toBe(1);
    expect(listCalls).toBe(1);
    expect(quality.root.value).toBe("/root");
  });

  it("status/report 缓存有界，逐出最久未写项", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      const reportMatch = url.match(/\/api\/v1\/quality\/tasks\/([^/]+)\/report$/);
      if (reportMatch) return Promise.resolve(jsonResponse(reportFor(reportMatch[1]!)));
      const statusMatch = url.match(/\/api\/v1\/quality\/tasks\/([^/?]+)$/);
      if (statusMatch) {
        return Promise.resolve(
          jsonResponse({ ...STATUS, check_id: statusMatch[1], state: "done" }),
        );
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);

    const quality = createQualityCheck();
    for (let index = 0; index < 101; index += 1) {
      await quality.fetchStatus(`status-${index}`);
    }
    for (let index = 0; index < 101; index += 1) {
      await quality.fetchReport(`report-${index}`);
    }

    expect(Object.keys(quality.statuses.value)).toHaveLength(100);
    expect(quality.statuses.value["status-0"]).toBeUndefined();
    expect(quality.statuses.value["status-100"]).toBeDefined();
    expect(Object.keys(quality.reports.value)).toHaveLength(100);
    expect(quality.reports.value["report-0"]).toBeUndefined();
    expect(quality.reports.value["report-100"]).toBeDefined();
  });

  it("maps domain errors to code and detail", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ detail: { code: "not_ready", detail: "task is running" } }, 409),
      )
      .mockResolvedValueOnce(jsonResponse({ items: [], next_cursor: null, has_more: false }));
    vi.stubGlobal("fetch", fetchMock);

    const quality = createQualityCheck();
    const ok = await quality.start("abc12345");

    expect(ok).toBe(false);
    expect(quality.error.value).toBe("task is running");
  });
});
