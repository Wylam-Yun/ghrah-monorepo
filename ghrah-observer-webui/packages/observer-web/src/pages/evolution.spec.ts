// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

// @vitest-environment happy-dom

import { enableAutoUnmount, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";

import Evolution from "./evolution.vue";

enableAutoUnmount(afterEach);

const TASK_SUMMARY = {
  task_id: "evo-test-1",
  status: "rejected",
  created_at: "2026-11-30T00:00:00Z",
  started_at: "2026-11-30T00:00:01Z",
  finished_at: "2026-11-30T00:00:02Z",
  duration_ms: 1000,
  result_version: null,
  error_code: "no_evolvable_member",
  ability: { full_name: "demo.cutter", version: "0.1.0" },
  subtask_count: 0,
  stage_count: 5,
  decision: "reject",
  payload_bytes: 1024,
};

const STAGE = {
  status: "done",
  revision: 1,
  schema_version: 2,
  payload_sha256: "sha256:" + "a".repeat(64),
  created_at: "2026-11-30T00:00:01Z",
  updated_at: "2026-11-30T00:00:02Z",
  payload_bytes: 128,
};

const VIEW = {
  schema_version: "evolution.task-view/1",
  task: {
    task_id: "evo-test-1",
    status: "rejected",
    created_at: "2026-11-30T00:00:00Z",
    started_at: "2026-11-30T00:00:01Z",
    finished_at: "2026-11-30T00:00:02Z",
    duration_ms: 1000,
    running_since: null,
    result_version: null,
    error_code: "no_evolvable_member",
    error_detail: null,
    revision: 3,
  },
  context: {
    task_id: "evo-test-1",
    ability: { full_name: "demo.cutter", version: "0.1.0" },
    pool: { count: 2 },
    members: [],
    request: { mode: "full" },
  },
  context_meta: {
    schema_version: 2,
    revision: 1,
    sha256: "sha256:" + "b".repeat(64),
    bytes: 512,
    created_at: "2026-11-30T00:00:00Z",
    updated_at: "2026-11-30T00:00:01Z",
  },
  members: [],
  subtasks: [],
  stages: {
    ingest: {
      ...STAGE,
      stage: "ingest",
      payload: {
        summary: {
          trajectories: 2,
          included: 1,
          excluded: 1,
          needs_review: 0,
          participating: 1,
          evolvable: 0,
        },
        goal_report: { records: [] },
        labels: {},
        label_records: [],
        participation: { summary: {}, members: [] },
        eval_split: {},
      },
    },
    analysis: {
      ...STAGE,
      stage: "analysis",
      payload: { summary: { records: 0, rejected: 0 }, members: [] },
    },
    synthesis: {
      ...STAGE,
      stage: "synthesis",
      payload: { summary: { members: 0, clusters: 0, patches: 0 }, members: [] },
    },
    aggregate: {
      ...STAGE,
      stage: "aggregate",
      payload: {
        status: "no_patch",
        ability: {
          full_name: "demo.cutter",
          base_version: "0.1.0",
          new_version: "0.1.1",
          package_digest: "sha256:" + "c".repeat(64),
        },
        members: [],
        warnings: [],
      },
    },
    evaluation: {
      ...STAGE,
      stage: "evaluation",
      payload: {
        decision: "reject",
        verification: { ok: false, checks: [] },
        eval_set: {},
        model_alignment: {},
        summary: {},
        cases: [],
        ablation: {},
      },
    },
  },
  stage_order: ["ingest", "analysis", "synthesis", "aggregate", "evaluation"],
  report: null,
  storage: {
    measure: "utf8-bytes",
    rows: { tasks: 1, task_context: 1, subtasks: 0, task_state: 5 },
    bytes: {
      context: 512,
      stages: { ingest: 128, analysis: 128, synthesis: 128, aggregate: 128, evaluation: 128 },
      stage_total: 640,
      context_plus_stages: 1152,
    },
  },
  capabilities: {
    start: false,
    retry: false,
    cancel: false,
    adopt: false,
    rollback: false,
    refresh: true,
    download_artifacts: false,
  },
  etag: '"sha256:demo"',
};

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function flushMicrotasks(rounds = 16): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function viewFor(taskId: string, status = "rejected", overrides: Record<string, unknown> = {}) {
  const decision = status === "done" ? "adopt" : status === "rejected" ? "reject" : null;
  const taskOverride = overrides.task as Record<string, unknown> | undefined;
  const capabilityOverride = overrides.capabilities as Record<string, boolean> | undefined;
  return {
    ...VIEW,
    ...overrides,
    task: {
      ...VIEW.task,
      task_id: taskId,
      status,
      ...taskOverride,
    },
    stages: {
      ...VIEW.stages,
      evaluation: {
        ...VIEW.stages.evaluation,
        payload: {
          ...VIEW.stages.evaluation.payload,
          decision,
        },
      },
    },
    capabilities: {
      ...VIEW.capabilities,
      start: status === "created",
      retry: status === "failed",
      cancel: false,
      ...capabilityOverride,
    },
  };
}

function summaryFor(taskId: string, status = "rejected") {
  return { ...TASK_SUMMARY, task_id: taskId, status };
}

function taskList(items: unknown[] = [TASK_SUMMARY]) {
  return response({ items, next_cursor: null });
}

function viewResponse(input: RequestInfo | URL) {
  const match = String(input).match(/\/tasks\/([^/]+)\/view$/);
  return response(viewFor(match ? decodeURIComponent(match[1]) : "evo-test-1"));
}

describe("Evolution page", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.history.replaceState(null, "", "/");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/v1/evolution/tasks?limit=100")) return taskList();
        if (/\/tasks\/[^/]+\/view$/.test(url)) return viewResponse(input);
        if (url.includes("/catalog/trajectories")) {
          return response([
            {
              session_id: "s1",
              project_id: "p1",
              project_name: "Project One",
              branch_id: "b1",
              title: "Demo trajectory",
              node_count: 2,
              updated_at: "2026-11-30T00:00:00Z",
              ability_names: ["tool-a"],
            },
          ]);
        }
        if (url.includes("/catalog/abilities")) {
          return response([
            {
              full_name: "demo.cutter",
              version: "0.1.0",
              title: "Demo ability",
              member_count: 1,
              skill_count: 1,
            },
          ]);
        }
        if (url.endsWith("/api/v1/evolution/models")) {
          return response([{ name: "demo-model", model_name: "demo-model" }]);
        }
        return response({});
      }),
    );
    setDocumentHidden(false);
  });

  afterEach(() => {
    setDocumentHidden(false);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function mockTaskListFetch(ids: string[]) {
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v1/evolution/tasks?limit=100")) {
        return taskList(ids.map((id) => summaryFor(id)));
      }
      if (/\/tasks\/[^/]+\/view$/.test(url)) return viewResponse(input);
      if (url.includes("/catalog/trajectories")) return response([]);
      if (url.includes("/catalog/abilities")) return response([]);
      if (url.endsWith("/api/v1/evolution/models")) return response([]);
      return response({});
    });
  }

  it("loads live tasks and opens the task catalog", async () => {
    const wrapper = mount(Evolution);
    await vi.waitFor(() => expect(wrapper.text()).toContain("evo-test-1"));
    expect(wrapper.text()).toContain("no_evolvable_member");
    expect(wrapper.text()).not.toContain("task.json");

    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("New task"))!
      .trigger("click");
    await vi.waitFor(() => expect(wrapper.text()).toContain("Demo trajectory"));
    expect(wrapper.text()).toContain("Demo ability");
  });

  it("renders the final task report", async () => {
    const report = {
      status: "done",
      decision: "adopt",
      summary: { trajectories: 2, records: 1, changes: 1, verification_ok: true },
      problems: [{ member_key: "demo-skill", kind: "failure_causes", title: "缺少参数校验" }],
      changes: [{ member_key: "demo-skill", files: 2, applied: 1 }],
      verification: { ok: true, checks: [{ id: "manifest", ok: true, detail: "ok" }] },
      version: {
        base_version: "0.1.0",
        candidate_version: "0.1.1",
        adopted: true,
        installed_version: "0.1.1",
      },
      notices: [],
    };
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v1/evolution/tasks?limit=100")) {
        return taskList([summaryFor("evo-test-1", "done")]);
      }
      if (/\/tasks\/[^/]+\/view$/.test(url)) {
        return response(viewFor("evo-test-1", "done", { report }));
      }
      if (url.includes("/catalog/trajectories")) return response([]);
      if (url.includes("/catalog/abilities")) return response([]);
      if (url.endsWith("/api/v1/evolution/models")) return response([]);
      return response({});
    });

    const wrapper = mount(Evolution);
    await vi.waitFor(() => expect(wrapper.text()).toContain("evo-test-1"));
    const reportTab = wrapper
      .findAll(".evo-tabs button")
      .find((button) => button.text().includes("Report"));
    expect(reportTab).toBeTruthy();
    await reportTab!.trigger("click");
    await vi.waitFor(() => expect(wrapper.text()).toContain("缺少参数校验"));
    expect(wrapper.text()).toContain("0.1.1");
    expect(wrapper.text()).toContain("ok");
    expect(wrapper.text()).not.toContain("Auto-adopted");
  });

  it("uses ?api as the debug HTTP base", async () => {
    window.history.replaceState(null, "", "/?api=http://127.0.0.1:4212/");
    mount(Evolution);
    await vi.waitFor(() => {
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        "http://127.0.0.1:4212/api/v1/evolution/tasks?limit=100",
        expect.anything(),
      );
    });
  });

  it("creates a task from selected trajectory and ability", async () => {
    const wrapper = mount(Evolution);
    await vi.waitFor(() => expect(wrapper.text()).toContain("evo-test-1"));
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("New task"))!
      .trigger("click");
    await vi.waitFor(() => expect(wrapper.text()).toContain("Demo trajectory"));

    await wrapper.find('input[type="checkbox"]').setValue(true);
    await wrapper.find('input[type="radio"]').setValue(true);
    const create = wrapper
      .findAll("button")
      .find((button) => button.text().includes("Create task"))!;
    await vi.waitFor(() => expect(create.attributes("disabled")).toBeUndefined());
    await create.trigger("click");

    await vi.waitFor(() => {
      const call = vi
        .mocked(fetch)
        .mock.calls.find(
          ([url, init]) =>
            String(url).endsWith("/api/v1/evolution/tasks") && init?.method === "POST",
        );
      expect(call).toBeTruthy();
      expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
        selections: [{ project_id: "p1", session_id: "s1" }],
        ability_full_name: "demo.cutter",
        mode: "full",
      });
    });
  });

  it("starts a paused task from the inspector", async () => {
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/evo-paused/start") && init?.method === "POST") {
        return response({ task_id: "evo-paused", job: "queued" });
      }
      if (url.includes("/api/v1/evolution/tasks?limit=100")) {
        return taskList([summaryFor("evo-paused", "created")]);
      }
      if (/\/tasks\/[^/]+\/view$/.test(url)) return response(viewFor("evo-paused", "created"));
      if (url.includes("/catalog/trajectories")) return response([]);
      if (url.includes("/catalog/abilities")) return response([]);
      if (url.endsWith("/api/v1/evolution/models")) return response([]);
      return response({});
    });

    const wrapper = mount(Evolution);
    await vi.waitFor(() => expect(wrapper.text()).toContain("evo-paused"));
    const start = wrapper.findAll("button").find((button) => button.text().trim() === "Start")!;
    expect(start.attributes("disabled")).toBeUndefined();
    await start.trigger("click");

    await vi.waitFor(() => {
      const call = vi
        .mocked(fetch)
        .mock.calls.find(
          ([url, init]) =>
            String(url).endsWith("/api/v1/evolution/tasks/evo-paused/start") &&
            init?.method === "POST",
        );
      expect(call).toBeTruthy();
    });
  });

  it("retries a failed task from the inspector", async () => {
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/evo-failed/retry") && init?.method === "POST") {
        return response({ task_id: "evo-failed", job: "queued" });
      }
      if (url.includes("/api/v1/evolution/tasks?limit=100")) {
        return taskList([summaryFor("evo-failed", "failed")]);
      }
      if (/\/tasks\/[^/]+\/view$/.test(url)) return response(viewFor("evo-failed", "failed"));
      if (url.includes("/catalog/trajectories")) return response([]);
      if (url.includes("/catalog/abilities")) return response([]);
      if (url.endsWith("/api/v1/evolution/models")) return response([]);
      return response({});
    });

    const wrapper = mount(Evolution);
    await vi.waitFor(() => expect(wrapper.text()).toContain("evo-failed"));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const retry = wrapper.findAll("button").find((button) => button.text().trim() === "Retry")!;
    expect(retry.attributes("disabled")).toBeUndefined();
    await retry.trigger("click");

    await vi.waitFor(() => {
      const call = vi
        .mocked(fetch)
        .mock.calls.find(
          ([url, init]) =>
            String(url).endsWith("/api/v1/evolution/tasks/evo-failed/retry") &&
            init?.method === "POST",
        );
      expect(call).toBeTruthy();
    });
  });

  it("creates a task and starts it explicitly", async () => {
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/v1/evolution/tasks") && init?.method === "POST") {
        return response(summaryFor("evo-create-start", "created"));
      }
      if (url.endsWith("/evo-create-start/start") && init?.method === "POST") {
        return response({ task_id: "evo-create-start", job: "queued" });
      }
      if (url.includes("/api/v1/evolution/tasks?limit=100")) return taskList();
      if (/\/tasks\/[^/]+\/view$/.test(url)) return viewResponse(input);
      if (url.includes("/catalog/trajectories")) {
        return response([
          {
            session_id: "s1",
            project_id: "p1",
            project_name: "Project One",
            branch_id: "b1",
            title: "Demo trajectory",
            node_count: 2,
            updated_at: "2026-11-30T00:00:00Z",
            ability_names: ["tool-a"],
          },
        ]);
      }
      if (url.includes("/catalog/abilities")) {
        return response([
          {
            full_name: "demo.cutter",
            version: "0.1.0",
            title: "Demo ability",
            member_count: 1,
            skill_count: 1,
          },
        ]);
      }
      if (url.endsWith("/api/v1/evolution/models")) {
        return response([{ name: "demo-model", model_name: "demo-model" }]);
      }
      return response({});
    });

    const wrapper = mount(Evolution);
    await vi.waitFor(() => expect(wrapper.text()).toContain("evo-test-1"));
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("New task"))!
      .trigger("click");
    await vi.waitFor(() => expect(wrapper.text()).toContain("Demo trajectory"));
    await wrapper.find('input[type="checkbox"]').setValue(true);
    await wrapper.find('input[type="radio"]').setValue(true);
    const createAndStart = wrapper
      .findAll("button")
      .find((button) => button.text().includes("Create & start"))!;
    await vi.waitFor(() => expect(createAndStart.attributes("disabled")).toBeUndefined());
    await createAndStart.trigger("click");

    await vi.waitFor(() => {
      const call = vi
        .mocked(fetch)
        .mock.calls.find(
          ([url, init]) =>
            String(url).endsWith("/api/v1/evolution/tasks/evo-create-start/start") &&
            init?.method === "POST",
        );
      expect(call).toBeTruthy();
    });
  });

  it("allows selecting trajectories across projects with the same name", async () => {
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/v1/evolution/tasks") && init?.method === "POST") {
        return response(summaryFor("evo-multi", "created"));
      }
      if (url.includes("/api/v1/evolution/tasks?limit=100")) return taskList();
      if (/\/tasks\/[^/]+\/view$/.test(url)) return viewResponse(input);
      if (url.includes("/catalog/trajectories")) {
        return response([
          {
            session_id: "s1",
            project_id: "p1",
            project_name: "Customer",
            branch_id: "b1",
            title: "First project",
            node_count: 2,
            updated_at: "2026-11-30T00:00:00Z",
            ability_names: ["tool-a"],
          },
          {
            session_id: "s2",
            project_id: "p1",
            project_name: "Customer",
            branch_id: "b2",
            title: "First project 2",
            node_count: 2,
            updated_at: "2026-11-30T00:00:00Z",
            ability_names: ["tool-a"],
          },
          {
            session_id: "s3",
            project_id: "p2",
            project_name: "Customer",
            branch_id: "b3",
            title: "Second project",
            node_count: 2,
            updated_at: "2026-11-30T00:00:00Z",
            ability_names: ["tool-a"],
          },
        ]);
      }
      if (url.includes("/catalog/abilities")) {
        return response([
          {
            full_name: "demo.cutter",
            version: "0.1.0",
            title: "Demo ability",
            member_count: 1,
            skill_count: 1,
          },
        ]);
      }
      if (url.endsWith("/api/v1/evolution/models")) {
        return response([{ name: "demo-model", model_name: "demo-model" }]);
      }
      return response({});
    });

    const wrapper = mount(Evolution);
    await vi.waitFor(() => expect(wrapper.text()).toContain("evo-test-1"));
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("New task"))!
      .trigger("click");
    await vi.waitFor(() => expect(wrapper.text()).toContain("First project"));

    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("Select visible"))!
      .trigger("click");
    expect(wrapper.text()).toContain("3 selected");
    const checkboxes = wrapper.findAll('input[type="checkbox"]');
    expect(checkboxes).toHaveLength(3);
    expect(checkboxes.map((item) => (item.element as HTMLInputElement).checked)).toEqual([
      true,
      true,
      true,
    ]);

    await wrapper.find('input[type="radio"]').setValue(true);
    const create = wrapper
      .findAll("button")
      .find((button) => button.text().includes("Create task"))!;
    await vi.waitFor(() => expect(create.attributes("disabled")).toBeUndefined());
    await create.trigger("click");
    await vi.waitFor(() => {
      const call = vi
        .mocked(fetch)
        .mock.calls.find(
          ([url, init]) =>
            String(url).endsWith("/api/v1/evolution/tasks") && init?.method === "POST",
        );
      expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
        selections: [
          { project_id: "p1", session_id: "s1" },
          { project_id: "p1", session_id: "s2" },
          { project_id: "p2", session_id: "s3" },
        ],
      });
    });
  });

  it("opens the initial task id instead of the first list row", async () => {
    mockTaskListFetch(["evo-first", "evo-linked"]);
    const wrapper = mount(Evolution, { props: { initialTaskId: "evo-linked" } });

    await vi.waitFor(() => {
      expect(wrapper.get(".task-item.selected").text()).toContain("evo-linked");
    });
    expect(
      vi
        .mocked(fetch)
        .mock.calls.some(([url]) =>
          String(url).endsWith("/api/v1/evolution/tasks/evo-linked/view"),
        ),
    ).toBe(true);
  });

  it("follows a changed initial task id while the tab stays alive", async () => {
    mockTaskListFetch(["evo-first", "evo-linked", "evo-next"]);
    const wrapper = mount(Evolution, { props: { initialTaskId: "evo-linked" } });
    await vi.waitFor(() => {
      expect(wrapper.get(".task-item.selected").text()).toContain("evo-linked");
    });

    await wrapper.setProps({ initialTaskId: "evo-next" });
    await vi.waitFor(() => {
      expect(wrapper.get(".task-item.selected").text()).toContain("evo-next");
    });
    expect(
      vi
        .mocked(fetch)
        .mock.calls.some(([url]) => String(url).endsWith("/api/v1/evolution/tasks/evo-next/view")),
    ).toBe(true);
  });

  it("restores the same initial task when the report nonce changes", async () => {
    mockTaskListFetch(["evo-first", "evo-linked", "evo-next"]);
    const wrapper = mount(Evolution, { props: { initialTaskId: "evo-linked" } });
    await vi.waitFor(() => {
      expect(wrapper.get(".task-item.selected").text()).toContain("evo-linked");
    });
    const linkedViewCalls = vi
      .mocked(fetch)
      .mock.calls.filter(([url]) =>
        String(url).endsWith("/api/v1/evolution/tasks/evo-linked/view"),
      );
    await wrapper.setProps({ initialTaskId: "evo-next" });
    await vi.waitFor(() => {
      expect(wrapper.get(".task-item.selected").text()).toContain("evo-next");
    });
    await wrapper.setProps({ initialTaskId: "evo-linked", initialTaskNonce: 1 });
    await vi.waitFor(() => {
      expect(wrapper.get(".task-item.selected").text()).toContain("evo-linked");
    });
    const afterRepeat = vi
      .mocked(fetch)
      .mock.calls.filter(([url]) =>
        String(url).endsWith("/api/v1/evolution/tasks/evo-linked/view"),
      );
    expect(afterRepeat.length).toBeGreaterThan(linkedViewCalls.length);
  });

  it("切换任务后，先发出详情请求的迟到结果不覆盖新任务", async () => {
    function deferredResponse() {
      let resolve!: (value: Response) => void;
      const promise = new Promise<Response>((resolvePromise) => {
        resolve = resolvePromise;
      });
      return { promise, resolve };
    }
    const viewDeferreds = new Map<string, ReturnType<typeof deferredResponse>>();
    vi.stubGlobal("EventSource", undefined);
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v1/evolution/tasks?limit=100")) {
        return taskList([summaryFor("evo-first", "running"), summaryFor("evo-second", "running")]);
      }
      const match = url.match(/\/tasks\/([^/]+)\/view$/);
      if (match) {
        const taskId = decodeURIComponent(match[1]!);
        const item = deferredResponse();
        viewDeferreds.set(taskId, item);
        return item.promise;
      }
      return response({});
    });

    const wrapper = mount(Evolution);
    await vi.waitFor(() => {
      expect(viewDeferreds.has("evo-first")).toBe(true);
    });
    await wrapper
      .findAll(".task-item")
      .find((item) => item.text().includes("evo-second"))!
      .trigger("click");
    await vi.waitFor(() => {
      expect(viewDeferreds.has("evo-second")).toBe(true);
    });

    viewDeferreds.get("evo-first")?.resolve(response(viewFor("evo-first", "failed")));
    await flushMicrotasks();
    expect(wrapper.get(".task-item.selected").text()).toContain("evo-second");
    expect(wrapper.get(".task-item.selected").text()).toContain("Running");

    viewDeferreds.get("evo-second")?.resolve(response(viewFor("evo-second", "done")));
    await flushMicrotasks();
    await vi.waitFor(() => {
      expect(wrapper.get(".task-item.selected").text()).toContain("Done");
    });
  });

  it("浏览器隐藏时暂停 fallback 轮询；恢复时只补 list/view 各一轮再按原节拍恢复", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", undefined);
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v1/evolution/tasks?limit=100")) {
        return taskList([summaryFor("evo-running", "running")]);
      }
      if (/\/tasks\/[^/]+\/view$/.test(url)) {
        return response(viewFor("evo-running", "running"));
      }
      return response({});
    });

    mount(Evolution);
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    const baselineCalls = vi.mocked(fetch).mock.calls.length;
    expect(baselineCalls).toBeGreaterThan(0);

    setDocumentHidden(true);
    await nextTick();
    await vi.advanceTimersByTimeAsync(6000);
    expect(vi.mocked(fetch).mock.calls).toHaveLength(baselineCalls);

    setDocumentHidden(false);
    await nextTick();
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    expect(vi.mocked(fetch).mock.calls.length - baselineCalls).toBe(2);
    expect(
      vi
        .mocked(fetch)
        .mock.calls.some(([url]) =>
          String(url).endsWith("/api/v1/evolution/tasks/evo-running/view"),
        ),
    ).toBe(true);

    const afterResume = vi.mocked(fetch).mock.calls.length;
    await vi.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();
    // 恢复后是正常的一拍一次 view，而不是补打隐藏期间的三拍。
    expect(vi.mocked(fetch).mock.calls.length - afterResume).toBe(1);
  });

  it("浏览器隐藏时关闭进化 SSE；恢复时补读后重连，隐藏中的迟到事件不再发详情请求", async () => {
    class FakeEventSource {
      static instances: FakeEventSource[] = [];
      readonly url: string;
      closed = false;
      onmessage: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        FakeEventSource.instances.push(this);
      }
      close(): void {
        this.closed = true;
      }
    }
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v1/evolution/tasks?limit=100")) {
        return taskList([summaryFor("evo-running", "running")]);
      }
      if (/\/tasks\/[^/]+\/view$/.test(url)) {
        return response(viewFor("evo-running", "running"));
      }
      return response({});
    });

    mount(Evolution);
    await flushMicrotasks();
    expect(FakeEventSource.instances).toHaveLength(1);
    const first = FakeEventSource.instances[0]!;
    expect(first.url).toContain("/api/v1/evolution/tasks/evo-running/events");
    const baselineCalls = vi.mocked(fetch).mock.calls.length;

    setDocumentHidden(true);
    await nextTick();
    expect(first.closed).toBe(true);
    first.onmessage?.();
    await flushMicrotasks();
    expect(vi.mocked(fetch).mock.calls).toHaveLength(baselineCalls);

    setDocumentHidden(false);
    await nextTick();
    await flushMicrotasks();
    expect(vi.mocked(fetch).mock.calls.length - baselineCalls).toBe(2);
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it("恢复可见时若原选中任务已消失，改选现存任务并写入补读详情", async () => {
    let items = [summaryFor("evo-old", "done")];
    vi.stubGlobal("EventSource", undefined);
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v1/evolution/tasks?limit=100")) return taskList(items);
      const match = url.match(/\/tasks\/([^/]+)\/view$/);
      if (match) {
        const taskId = decodeURIComponent(match[1]!);
        return response(viewFor(taskId, taskId === "evo-new" ? "failed" : "done"));
      }
      return response({});
    });

    const wrapper = mount(Evolution);
    await vi.waitFor(() => {
      expect(wrapper.get(".task-item.selected").text()).toContain("evo-old");
    });
    const baselineCalls = vi.mocked(fetch).mock.calls.length;

    setDocumentHidden(true);
    await nextTick();
    items = [summaryFor("evo-new", "done")];
    setDocumentHidden(false);
    await nextTick();
    await flushMicrotasks();

    await vi.waitFor(() => {
      expect(wrapper.get(".task-item.selected").text()).toContain("evo-new");
      expect(wrapper.get(".task-item.selected").text()).toContain("Failed");
    });
    expect(vi.mocked(fetch).mock.calls.length - baselineCalls).toBe(2);
  });

  it("shows raw stage data instead of artifact previews", async () => {
    const wrapper = mount(Evolution);
    await vi.waitFor(() => expect(wrapper.text()).toContain("evo-test-1"));
    expect(wrapper.find("a.artifact").exists()).toBe(false);
    expect(wrapper.find(".artifact-preview").exists()).toBe(false);

    const raw = wrapper.findAll("button").find((button) => button.text().trim() === "Raw data");
    expect(raw).toBeTruthy();
    await raw!.trigger("click");
    await vi.waitFor(() => expect(wrapper.find(".evo-raw-panel").exists()).toBe(true));
    expect(wrapper.find(".evo-raw-code").text()).toContain('"schema_version"');
  });
});
