// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { turnDetailCacheKey, writeLruCache } from "./workshop-turn-cache";

describe("workshop-turn-cache", () => {
  it("轮次键包含项目、Agent 与 turnId，避免跨目标串用", () => {
    expect(turnDetailCacheKey("p1", "a1", "t1")).not.toBe(turnDetailCacheKey("p1", "a2", "t1"));
    expect(turnDetailCacheKey("p1", "a1", "t1")).not.toBe(turnDetailCacheKey("p2", "a1", "t1"));
  });

  it("LRU 超限淘汰最旧项，重复写入会刷新 recency", () => {
    let cache = new Map<string, number>();
    for (const key of ["a", "b", "c"]) cache = writeLruCache(cache, key, key.length, 2);
    expect([...cache.keys()]).toEqual(["b", "c"]);
    cache = writeLruCache(cache, "b", 10, 2);
    cache = writeLruCache(cache, "d", 11, 2);
    expect([...cache.keys()]).toEqual(["b", "d"]);
  });
});
