// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  BUILDER_TEMPLATE_NAME,
  BUILDER_TEMPLATE_NAMESPACE,
  listWorkshopEvolutionTasks,
} from "./workshop-api";

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    headers: { "content-type": "application/json" },
  });
}

describe("builder template identity", () => {
  it("points at the subject-seeded builtin template", () => {
    // 出厂模板由 subject 启动期 ensure 种入（shipped_abilities/builder_template.py）；
    // 前端只按这个身份查库，不再现场拼装。
    expect(BUILDER_TEMPLATE_NAMESPACE).toBe("ghrah");
    expect(BUILDER_TEMPLATE_NAME).toBe("ability_builder");
  });
});

describe("workshop evolution task pagination", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.stubGlobal("fetch", vi.fn());
  });

  it("continues through every cursor page", async () => {
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://127.0.0.1:43122");
      const cursor = url.searchParams.get("cursor");
      if (!cursor) {
        return jsonResponse({ items: [{ task_id: "one" }], next_cursor: "next" });
      }
      return jsonResponse({ items: [{ task_id: "two" }], next_cursor: null });
    });

    await expect(listWorkshopEvolutionTasks("demo.cutter")).resolves.toEqual([
      { task_id: "one" },
      { task_id: "two" },
    ]);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
    const secondPage = new URL(String(vi.mocked(fetch).mock.calls[1]?.[0]));
    expect(secondPage.searchParams.get("ability_full_name")).toBe("demo.cutter");
    expect(secondPage.searchParams.get("cursor")).toBe("next");
    expect(secondPage.searchParams.get("limit")).toBe("100");
  });

  it("fails instead of silently truncating when the safety limit is exhausted", async () => {
    vi.mocked(fetch).mockImplementation(async () => {
      return jsonResponse({ items: [{ task_id: "item" }], next_cursor: "keep-going" });
    });

    await expect(listWorkshopEvolutionTasks("demo.cutter")).rejects.toThrow(
      "pagination exceeded the safety limit",
    );
  });
});
