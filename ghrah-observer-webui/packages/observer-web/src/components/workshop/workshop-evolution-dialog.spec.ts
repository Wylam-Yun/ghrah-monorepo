// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

// @vitest-environment happy-dom
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { describe, expect, it, vi } from "vitest";
import WorkshopEvolutionDialog from "./workshop-evolution-dialog.vue";

vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      key + (values ? `:${JSON.stringify(values)}` : ""),
  }),
}));

const trajectories = [
  {
    session_id: "task-session",
    project_id: "p1",
    branch_id: "b1",
    title: "case one",
    node_count: 3,
    source_db: "/tmp/task.sqlite3",
  },
  {
    session_id: "other-session",
    project_id: "p1",
    branch_id: "b2",
    title: "other",
    node_count: 2,
    source_db: "/tmp/task.sqlite3",
  },
];

const readTurnDetail = vi.fn(async (turnId: string) => ({
  turn: { session_id: turnId === "turn-1" ? "task-session" : "unrelated-session" },
}));

const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith("/api/v1/evolution/catalog/trajectories")) {
    return new Response(JSON.stringify(trajectories), { status: 200 });
  }
  if (url.endsWith("/api/v1/evolution/catalog/abilities")) {
    return new Response(
      JSON.stringify([{ full_name: "demo.ability", package_root: "/tmp/ability" }]),
      {
        status: 200,
      },
    );
  }
  if (url.endsWith("/api/v1/evolution/tasks")) {
    return new Response(JSON.stringify({ task_id: "task-1" }), { status: 201 });
  }
  return new Response(JSON.stringify({}), { status: 200 });
});

vi.stubGlobal("fetch", fetchMock);

async function mountDialog() {
  const wrapper = mount(WorkshopEvolutionDialog, {
    props: {
      abilityFullName: "demo.ability",
      testTurnIds: ["turn-1", "turn-2"],
      readTurnDetail,
    },
    global: { plugins: [createPinia()] },
  });
  await flushPromises();
  return wrapper;
}

describe("WorkshopEvolutionDialog", () => {
  it("只显示当前任务测试轮次反查出的轨迹", async () => {
    setActivePinia(createPinia());
    const wrapper = await mountDialog();
    expect(wrapper.text()).toContain("case one");
    expect(wrapper.text()).not.toContain("other");
    wrapper.unmount();
  });

  it("创建任务时提交 project + session selections", async () => {
    setActivePinia(createPinia());
    fetchMock.mockClear();
    const wrapper = await mountDialog();
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("confirm"))!
      .trigger("click");
    await flushPromises();
    const createCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith("/api/v1/evolution/tasks"),
    );
    expect(createCall).toBeTruthy();
    const body = JSON.parse(String(createCall?.[1]?.body ?? "{}")) as Record<string, unknown>;
    expect(body.selections).toEqual([{ project_id: "p1", session_id: "task-session" }]);
    wrapper.unmount();
  });
});
