// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Frame batcher：高频 WS 事件合帧分发（性能红线 4）。
 *
 * 同一帧（rAF 或微任务窗口）内到达的多个事件回调合并为一次 flush，
 * 避免事件风暴下每条消息同步触发一次 store 更新 + 渲染。
 * flush 内保持 FIFO 顺序（事件语义顺序不变，dedup 仍在 store 层）。
 */

export type ScheduleFn = (flush: () => void) => void;

export interface FrameBatcher {
  /** 入队一个回调；若本帧尚未调度则调度一次 flush。 */
  add(fn: () => void): void;
  /** 立即冲刷全部待处理回调（测试/同步语义用）。 */
  flush(): void;
  /** 丢弃全部待处理回调（unbind 时防泄漏写入已清空的 store）。 */
  cancel(): void;
  /** 当前待处理回调数。 */
  readonly size: number;
}

/**
 * 默认调度的兜底间隔。
 *
 * 只靠 rAF 调度有个坑：页面不可见（切到别的标签页、窗口被遮挡）或浏览器节流时 rAF 会停，
 * 队列里的事件就一直积压，界面停在旧状态而连接显示正常（2026-12-10 真机：工坊点了「安装」
 * 后切走再回来，页面卡在审阅页，聊天和审批照常，唯独链视图不动）。所以 rAF 之外再挂一个
 * 定时器，谁先到谁冲刷；后台时最多延迟这么久，不会无限积压。
 */
export const FRAME_BATCHER_FALLBACK_MS = 250;

function defaultSchedule(flush: () => void): void {
  const g = globalThis as {
    requestAnimationFrame?: unknown;
    queueMicrotask?: unknown;
    setTimeout?: unknown;
  };
  // runQueue 幂等（队列空则直接返回），两个触发源先后到达也只会真正执行一次。
  if (typeof g.setTimeout === "function") {
    (g.setTimeout as (cb: () => void, ms?: number) => unknown)(flush, FRAME_BATCHER_FALLBACK_MS);
  }
  if (typeof g.requestAnimationFrame === "function") {
    (g.requestAnimationFrame as (cb: () => void) => void)(flush);
  } else if (typeof g.queueMicrotask === "function") {
    (g.queueMicrotask as (cb: () => void) => void)(flush);
  } else {
    Promise.resolve().then(flush);
  }
}

export function createFrameBatcher(schedule?: ScheduleFn): FrameBatcher {
  const queue: Array<() => void> = [];
  const sched: ScheduleFn = schedule ?? defaultSchedule;
  let scheduled = false;

  function runQueue(): void {
    scheduled = false;
    if (queue.length === 0) return;
    const fns = queue.splice(0, queue.length);
    for (const fn of fns) fn();
  }

  return {
    add(fn: () => void): void {
      queue.push(fn);
      if (!scheduled) {
        scheduled = true;
        sched(runQueue);
      }
    },
    flush: runQueue,
    cancel(): void {
      queue.length = 0;
      scheduled = false;
    },
    get size(): number {
      return queue.length;
    },
  };
}

/** 立即冲刷的直通 batcher（测试/同步语义兼容形态）。 */
export function createSyncBatcher(): FrameBatcher {
  return {
    add(fn: () => void): void {
      fn();
    },
    flush(): void {},
    cancel(): void {},
    get size(): number {
      return 0;
    },
  };
}
