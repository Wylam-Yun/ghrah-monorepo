// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFrameBatcher,
  createSyncBatcher,
  FRAME_BATCHER_FALLBACK_MS,
} from "./frame-batcher.js";

describe("createFrameBatcher", () => {
  it("coalesces same-frame adds into a single scheduled flush", () => {
    const scheduled: Array<() => void> = [];
    const batcher = createFrameBatcher((flush) => scheduled.push(flush));

    let calls = 0;
    for (let i = 0; i < 5; i++) {
      batcher.add(() => {
        calls += 1;
      });
    }
    // 只调度一次；未 flush 前不执行
    expect(scheduled).toHaveLength(1);
    expect(calls).toBe(0);
    expect(batcher.size).toBe(5);

    scheduled[0]!();
    expect(calls).toBe(5);
    expect(batcher.size).toBe(0);
    // flush 后队列已清空，再次调度不会重复执行
    scheduled[0]!();
    expect(calls).toBe(5);
  });

  it("preserves FIFO order within a flush", () => {
    const order: number[] = [];
    const batcher = createFrameBatcher((flush) => flush());
    for (let i = 0; i < 4; i++) {
      batcher.add(() => order.push(i));
    }
    expect(order).toEqual([0, 1, 2, 3]);
  });

  it("flush() applies pending callbacks immediately", () => {
    const scheduled: Array<() => void> = [];
    const batcher = createFrameBatcher((flush) => scheduled.push(flush));
    const seen: string[] = [];
    batcher.add(() => seen.push("a"));
    // 手动 flush 优先于已调度的回调
    batcher.flush();
    expect(seen).toEqual(["a"]);
    expect(batcher.size).toBe(0);
    // 已调度的回调再触发时队列为空 → 不重复执行
    scheduled[0]!();
    expect(seen).toEqual(["a"]);
  });

  it("cancel() drops pending callbacks and neutralizes scheduled flush", () => {
    const scheduled: Array<() => void> = [];
    const batcher = createFrameBatcher((flush) => scheduled.push(flush));

    let calls = 0;
    batcher.add(() => {
      calls += 1;
    });
    batcher.cancel();
    expect(batcher.size).toBe(0);

    // 已调度的回调触发时队列为空 → 无副作用
    scheduled[0]!();
    expect(calls).toBe(0);
  });

  it("schedules again after a flush for a new frame", () => {
    const scheduled: Array<() => void> = [];
    const batcher = createFrameBatcher((flush) => scheduled.push(flush));

    batcher.add(() => {});
    scheduled.splice(0, 1)[0]!();
    batcher.add(() => {});
    // 新帧重新调度
    expect(scheduled).toHaveLength(1);
  });
});

describe("createFrameBatcher 默认调度（不注入 schedule）", () => {
  const g = globalThis as { requestAnimationFrame?: unknown };

  afterEach(() => {
    vi.useRealTimers();
    delete g.requestAnimationFrame;
  });

  /** 装一个由测试手动触发的 rAF，模拟浏览器暂停/恢复动画帧。 */
  function manualRaf(): { fire: () => void; pending: () => number } {
    const callbacks: Array<() => void> = [];
    g.requestAnimationFrame = (cb: () => void) => {
      callbacks.push(cb);
    };
    return {
      fire: () => callbacks.splice(0).forEach((cb) => cb()),
      pending: () => callbacks.length,
    };
  }

  it("rAF 停了（页面在后台或被节流）时，事件也会在兜底间隔后被处理，不会无限积压", () => {
    vi.useFakeTimers();
    const raf = manualRaf();
    const batcher = createFrameBatcher();

    const seen: number[] = [];
    batcher.add(() => seen.push(1));
    batcher.add(() => seen.push(2));
    // rAF 一直不触发
    expect(seen).toEqual([]);
    expect(batcher.size).toBe(2);

    vi.advanceTimersByTime(FRAME_BATCHER_FALLBACK_MS);
    expect(seen).toEqual([1, 2]);
    expect(batcher.size).toBe(0);
    expect(raf.pending()).toBeGreaterThan(0);
  });

  it("rAF 和兜底定时器都触发时，每个回调只执行一次", () => {
    vi.useFakeTimers();
    const raf = manualRaf();
    const batcher = createFrameBatcher();

    let calls = 0;
    batcher.add(() => {
      calls += 1;
    });
    raf.fire();
    vi.advanceTimersByTime(FRAME_BATCHER_FALLBACK_MS);
    expect(calls).toBe(1);
  });

  it("rAF 正常时立即处理，不必等兜底定时器", () => {
    vi.useFakeTimers();
    const raf = manualRaf();
    const batcher = createFrameBatcher();
    const seen: number[] = [];
    batcher.add(() => seen.push(1));
    raf.fire();
    expect(seen).toEqual([1]);
    expect(batcher.size).toBe(0);
  });

  it("cancel 之后残留的定时器触发无副作用，也不会吃掉之后新入队的事件", () => {
    vi.useFakeTimers();
    const raf = manualRaf();
    const batcher = createFrameBatcher();
    const seen: string[] = [];

    batcher.add(() => seen.push("cancelled"));
    batcher.cancel();
    // cancel 之后又来了新事件，重新调度。
    batcher.add(() => seen.push("kept"));
    // 第一批遗留的触发源先到。
    raf.fire();
    expect(seen).toEqual(["kept"]);
    // 两批的定时器再触发都不会重复执行。
    vi.advanceTimersByTime(FRAME_BATCHER_FALLBACK_MS * 2);
    expect(seen).toEqual(["kept"]);
    expect(batcher.size).toBe(0);
  });

  it("没有 rAF 的环境（如 Node）靠兜底定时器冲刷", () => {
    vi.useFakeTimers();
    // afterEach 之前的用例可能装过 rAF；这里显式去掉，模拟没有动画帧的环境。
    delete g.requestAnimationFrame;
    const batcher = createFrameBatcher();
    const seen: number[] = [];
    batcher.add(() => seen.push(1));
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(FRAME_BATCHER_FALLBACK_MS);
    expect(seen).toEqual([1]);
  });

  it("既没有 rAF 也没有 setTimeout 时退回微任务，不会崩", async () => {
    const timers = globalThis as unknown as { setTimeout?: unknown };
    const originalSetTimeout = timers.setTimeout;
    try {
      delete g.requestAnimationFrame;
      timers.setTimeout = undefined;
      const batcher = createFrameBatcher();
      const seen: number[] = [];
      batcher.add(() => seen.push(1));
      // 微任务还没跑，队列未处理。
      expect(seen).toEqual([]);
      await Promise.resolve();
      expect(seen).toEqual([1]);
    } finally {
      // 必须在断言之后恢复：用 return Promise 的话 finally 会先于微任务执行。
      timers.setTimeout = originalSetTimeout;
    }
  });
});

describe("createSyncBatcher", () => {
  it("executes immediately (sync semantics passthrough)", () => {
    const batcher = createSyncBatcher();
    const seen: number[] = [];
    batcher.add(() => seen.push(1));
    expect(seen).toEqual([1]);
    batcher.cancel();
    batcher.flush();
    expect(seen).toEqual([1]);
    expect(batcher.size).toBe(0);
  });
});
