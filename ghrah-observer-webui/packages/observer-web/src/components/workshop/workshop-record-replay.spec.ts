// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

// @vitest-environment happy-dom

import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import WorkshopRecordReplay from "./workshop-record-replay.vue";

const apiMock = vi.hoisted(() => ({
  listAgentTurns: vi.fn(),
  readAgentTurnDetail: vi.fn(),
  httpGet: vi.fn(),
}));
vi.mock("./workshop-api", () => ({
  listAgentTurns: apiMock.listAgentTurns,
  readAgentTurnDetail: apiMock.readAgentTurnDetail,
  workshopHttpClient: () => ({ get: apiMock.httpGet }),
}));
vi.mock("@/components/room/turn-card.vue", () => ({
  default: {
    name: "TurnCard",
    props: ["turn", "detail", "agentDisplayName", "roomId", "projectId"],
    template: "<div class='turn-card-stub'>{{ turn.turn_id }}</div>",
  },
}));

function transcriptPage(entries: Array<Record<string, unknown>>, hasMore = false) {
  return {
    entries: entries.map((entry, index) => ({
      entry_id: `e${index}`,
      seq: index + 1,
      author: "user",
      author_type: "human",
      timestamp: 1767225600,
      message_id: `m${index}`,
      content: "",
      content_blocks: null,
      targets: [],
      deliveries: [],
      turn_id: null,
      insert_before_turn_id: null,
      injection_step: null,
      human_state: null,
      node_id: null,
      ability: null,
      sender_session_id: null,
      ...entry,
    })),
    has_more: hasMore,
    next_before_seq: hasMore ? 100 : null,
  };
}

function turnItem(id: string) {
  return { turn_id: id, status: "closed" };
}

function turnDetail(id: string) {
  return {
    turn: { turn_id: id, agent_name: "ability-builder", status: "closed", stats: {} },
    nodes: [],
  };
}

describe("WorkshopRecordReplay", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    apiMock.listAgentTurns.mockReset();
    apiMock.readAgentTurnDetail.mockReset();
    apiMock.httpGet.mockReset();
  });

  it("没有 sessionId 显示无法精确回放，不发任何请求", async () => {
    const wrapper = mount(WorkshopRecordReplay, {
      props: { projectId: "p1", roomId: "r1", agentId: "a1", sessionId: null },
    });
    await flushPromises();
    expect(wrapper.text()).toContain("predates session isolation");
    expect(apiMock.listAgentTurns).not.toHaveBeenCalled();
    expect(apiMock.httpGet).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("按 session 过滤对话：sender_session_id 或投递 target_session_id 命中才进回放", async () => {
    apiMock.listAgentTurns.mockResolvedValue({ items: [] });
    apiMock.httpGet.mockResolvedValue(
      transcriptPage([
        { content: "属于本任务的用户消息", deliveries: [{ target_session_id: "s1" }] },
        { content: "别任务的 Agent 消息", sender_session_id: "s2", author_type: "agent" },
        { content: "本任务的 Agent 消息", sender_session_id: "s1", author_type: "agent" },
        { content: "无归属噪声", deliveries: [{ target_session_id: "s9" }] },
      ]),
    );
    const wrapper = mount(WorkshopRecordReplay, {
      props: { projectId: "p1", roomId: "r1", agentId: "a1", sessionId: "s1" },
    });
    await flushPromises();
    const text = wrapper.text();
    expect(text).toContain("属于本任务的用户消息");
    expect(text).toContain("本任务的 Agent 消息");
    expect(text).not.toContain("别任务的 Agent 消息");
    expect(text).not.toContain("无归属噪声");
    // listTurns 用 sessionId 过滤（第 4 个参数）。
    expect(apiMock.listAgentTurns).toHaveBeenCalledWith("p1", "a1", 50, "s1");
    wrapper.unmount();
  });

  it("执行轨迹按时间正序渲染 TurnCard（listTurns 新的在前，回放翻正）", async () => {
    apiMock.listAgentTurns.mockResolvedValue({ items: [turnItem("t-new"), turnItem("t-old")] });
    apiMock.readAgentTurnDetail.mockImplementation((_p: string, _a: string, id: string) =>
      Promise.resolve(turnDetail(id)),
    );
    apiMock.httpGet.mockResolvedValue(transcriptPage([]));
    const wrapper = mount(WorkshopRecordReplay, {
      props: { projectId: "p1", roomId: "r1", agentId: "a1", sessionId: "s1" },
    });
    await flushPromises();
    const cards = wrapper.findAll(".turn-card-stub").map((node) => node.text());
    expect(cards).toEqual(["t-old", "t-new"]);
    expect(wrapper.text()).toContain("2 turns");
    wrapper.unmount();
  });

  it("transcript 请求失败显示错误态", async () => {
    apiMock.listAgentTurns.mockResolvedValue({ items: [] });
    apiMock.httpGet.mockRejectedValue(new Error("boom"));
    const wrapper = mount(WorkshopRecordReplay, {
      props: { projectId: "p1", roomId: "r1", agentId: "a1", sessionId: "s1" },
    });
    await flushPromises();
    expect(wrapper.text()).toContain("Could not load the replay");
    wrapper.unmount();
  });
});
