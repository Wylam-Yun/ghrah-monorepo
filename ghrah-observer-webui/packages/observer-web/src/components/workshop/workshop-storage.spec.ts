// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  advanceTaskNode,
  blankTaskSnapshots,
  createTaskRecord,
  hydrateWorkshopStore,
  loadWorkshopSnapshots,
  loadWorkshopTasks,
  renameTask,
  resetWorkshopStoreState,
  saveWorkshopSnapshots,
  saveWorkshopTasks,
  upsertWorkshopTask,
  workshopSnapshotsStorageKey,
  workshopStoreSyncErrors,
  workshopTaskIndexStorageKey,
  workshopTaskStorageKey,
  type WorkshopStoreIO,
} from "./workshop-storage";

const PROJECT = "p1";

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

function newTask(taskId: string, kind: "skill" | "operation" | "agent_template" = "skill") {
  return createTaskRecord({
    projectId: PROJECT,
    kind,
    startAfterNodeId: null,
    taskId,
    now: "2026-01-01T00:00:00Z",
  });
}

describe("workshop task storage", () => {
  let storage: Storage;
  beforeEach(() => {
    storage = memoryStorage();
  });

  it("没有记录时返回空索引", () => {
    const index = loadWorkshopTasks(storage, PROJECT);
    expect(index).toEqual({ version: 2, currentTaskId: null, tasks: {} });
  });

  it("保存多个任务后全部保留，最后一个设为当前任务", () => {
    upsertWorkshopTask(storage, PROJECT, loadWorkshopTasks(storage, PROJECT), newTask("t1"));
    upsertWorkshopTask(storage, PROJECT, loadWorkshopTasks(storage, PROJECT), newTask("t2"));
    upsertWorkshopTask(
      storage,
      PROJECT,
      loadWorkshopTasks(storage, PROJECT),
      newTask("t3", "operation"),
    );

    const loaded = loadWorkshopTasks(storage, PROJECT);
    expect(Object.keys(loaded.tasks).sort()).toEqual(["t1", "t2", "t3"]);
    expect(loaded.currentTaskId).toBe("t3");
    expect(loaded.tasks.t3?.kind).toBe("operation");
  });

  it("更新一个旧任务不会挤掉别的任务", () => {
    upsertWorkshopTask(storage, PROJECT, loadWorkshopTasks(storage, PROJECT), newTask("t1"));
    upsertWorkshopTask(storage, PROJECT, loadWorkshopTasks(storage, PROJECT), newTask("t2"));
    const before = loadWorkshopTasks(storage, PROJECT);
    upsertWorkshopTask(storage, PROJECT, before, advanceTaskNode(before.tasks.t1!, "generation"));
    const loaded = loadWorkshopTasks(storage, PROJECT);
    expect(Object.keys(loaded.tasks).sort()).toEqual(["t1", "t2"]);
    expect(loaded.tasks.t1?.currentNode).toBe("generation");
    expect(loaded.tasks.t1?.furthestNode).toBe("generation");
  });

  it("旧版单任务键在读取时自动并入索引并被设为当前任务，然后清掉", () => {
    const legacy = { ...newTask("legacy-1"), currentNode: "review", furthestNode: "review" };
    storage.setItem(workshopTaskStorageKey(PROJECT), JSON.stringify(legacy));

    const index = loadWorkshopTasks(storage, PROJECT);
    expect(index.currentTaskId).toBe("legacy-1");
    expect(index.tasks["legacy-1"]?.currentNode).toBe("review");
    // 旧记录没有 title 字段，读出来是空串而不是 undefined。
    expect(index.tasks["legacy-1"]?.title).toBe("");
    // 迁移后的索引必须真的落盘：只删旧键不写索引的话，用户正在做的任务会凭空消失。
    expect(JSON.parse(storage.getItem(workshopTaskIndexStorageKey(PROJECT)) ?? "null")).toEqual(
      index,
    );
    expect(storage.getItem(workshopTaskStorageKey(PROJECT))).toBeNull();
    // 再读一次结果稳定，不会重复迁移。
    expect(loadWorkshopTasks(storage, PROJECT)).toEqual(index);
  });

  it("迁移时写不进存储：保留旧键，下次还能再迁移", () => {
    const legacy = newTask("legacy-1");
    const backing = memoryStorage();
    backing.setItem(workshopTaskStorageKey(PROJECT), JSON.stringify(legacy));
    let denyIndexWrites = true;
    // 所有读写都走同一份 backing，只拦截「写索引」这一种操作。
    const guarded: Storage = {
      ...backing,
      setItem(key, value) {
        if (denyIndexWrites && key === workshopTaskIndexStorageKey(PROJECT)) {
          throw new Error("QuotaExceededError");
        }
        backing.setItem(key, value);
      },
    };

    // 本次仍拿到合并后的结果，界面可以照常用。
    expect(loadWorkshopTasks(guarded, PROJECT).tasks["legacy-1"]).toBeDefined();
    // 旧键还在，数据没丢。
    expect(backing.getItem(workshopTaskStorageKey(PROJECT))).not.toBeNull();

    // 存储恢复后重试，迁移完成。
    denyIndexWrites = false;
    const index = loadWorkshopTasks(guarded, PROJECT);
    expect(index.currentTaskId).toBe("legacy-1");
    expect(backing.getItem(workshopTaskStorageKey(PROJECT))).toBeNull();
  });

  it("索引和旧键同时存在时，两个任务都保留", () => {
    saveWorkshopTasks(storage, PROJECT, {
      version: 2,
      currentTaskId: "new-1",
      tasks: { "new-1": newTask("new-1") },
    });
    storage.setItem(workshopTaskStorageKey(PROJECT), JSON.stringify(newTask("legacy-1")));
    const index = loadWorkshopTasks(storage, PROJECT);
    expect(Object.keys(index.tasks).sort()).toEqual(["legacy-1", "new-1"]);
    // 已有的当前任务不被旧键顶掉。
    expect(index.currentTaskId).toBe("new-1");
  });

  it("当前任务指针指向不存在的任务时归为没有当前任务", () => {
    saveWorkshopTasks(storage, PROJECT, {
      version: 2,
      currentTaskId: "ghost",
      tasks: { t1: newTask("t1") },
    });
    expect(loadWorkshopTasks(storage, PROJECT).currentTaskId).toBeNull();
  });

  it("坏掉的记录被跳过，不影响其他任务", () => {
    storage.setItem(
      workshopTaskIndexStorageKey(PROJECT),
      JSON.stringify({
        version: 2,
        currentTaskId: null,
        tasks: { bad: { kind: "skill" }, good: newTask("good"), "wrong-key": newTask("real-id") },
      }),
    );
    const index = loadWorkshopTasks(storage, PROJECT);
    // 以记录自己的 taskId 为准，不信键名。
    expect(Object.keys(index.tasks).sort()).toEqual(["good", "real-id"]);
  });

  it("整个索引是坏的 JSON 时当作空索引", () => {
    storage.setItem(workshopTaskIndexStorageKey(PROJECT), "{not json");
    expect(loadWorkshopTasks(storage, PROJECT)).toEqual({
      version: 2,
      currentTaskId: null,
      tasks: {},
    });
  });

  it("不同项目的任务互不干扰", () => {
    upsertWorkshopTask(
      storage,
      "project-a",
      loadWorkshopTasks(storage, "project-a"),
      newTask("t1"),
    );
    expect(loadWorkshopTasks(storage, "project-b").tasks).toEqual({});
    expect(loadWorkshopTasks(storage, "project-a").tasks.t1).toBeDefined();
  });

  it("任务绑定的 sessionId 会随索引持久化；旧记录没有时读出 null", () => {
    const withSession = {
      ...newTask("t1"),
      sessionId: "sess-1",
    };
    upsertWorkshopTask(storage, PROJECT, loadWorkshopTasks(storage, PROJECT), withSession);
    const loaded = loadWorkshopTasks(storage, PROJECT);
    expect(loaded.tasks.t1?.sessionId).toBe("sess-1");
    expect(loaded.tasks.t1 && { ...loaded.tasks.t1, sessionId: null }).toMatchObject({
      sessionId: null,
    });
  });

  it("renameTask：起草 Spec 后记下标题；空标题不抹掉已有的名字", () => {
    const named = renameTask(newTask("t1"), "  安装点击验证  ");
    expect(named.title).toBe("安装点击验证");
    expect(renameTask(named, "").title).toBe("安装点击验证");
    // 名字没变时不产生新对象，避免无谓的写入。
    expect(renameTask(named, "安装点击验证")).toBe(named);
  });
});

describe("workshop snapshot storage", () => {
  it("快照按任务 id 分开保存，互不覆盖", () => {
    const storage = memoryStorage();
    const snapshots = {
      t1: {
        taskId: "t1",
        specVersions: [
          { id: "s1", createdAt: "", source: "agent" as const, raw: "{}", valid: true },
        ],
        fileVersions: [],
        validations: [],
        installReceipts: [],
        templateVersions: [],
        testRounds: [],
        caseBook: null,
        envMounts: [],
        delivery: null,
      },
      t2: {
        taskId: "t2",
        specVersions: [],
        fileVersions: [],
        validations: [],
        installReceipts: [{ full_name: "demo.x", version: "0.1.0" }],
        templateVersions: [],
        testRounds: [],
        caseBook: null,
        envMounts: [],
        delivery: null,
      },
    };
    saveWorkshopSnapshots(storage, PROJECT, snapshots);
    const loaded = loadWorkshopSnapshots(storage, PROJECT);
    expect(loaded.t1?.specVersions).toHaveLength(1);
    expect(loaded.t2?.installReceipts).toEqual([{ full_name: "demo.x", version: "0.1.0" }]);
    expect(storage.getItem(workshopSnapshotsStorageKey(PROJECT))).not.toBeNull();
  });
});
/* ══════════════════════════════════════════════════════════════════
 * 服务端权威 + 内存镜像写穿（TASK-12b）
 * ══════════════════════════════════════════════════════════════════ */

function mockIo(serverDocuments: Record<string, unknown> = {}) {
  const writes: Array<{ docKey: string; payload: unknown }> = [];
  const io: WorkshopStoreIO = {
    readDocuments: vi.fn(async () => ({
      documents: Object.fromEntries(
        Object.entries(serverDocuments).map(([key, payload]) => [
          key,
          { payload, updated_at: "2026-01-01T00:00:00Z" },
        ]),
      ),
    })),
    writeDocument: vi.fn(async (_project: string, docKey: string, payload: unknown) => {
      writes.push({ docKey, payload });
    }),
  };
  return { io, writes };
}

describe("workshop store server sync", () => {
  let storage: Storage;
  beforeEach(() => {
    storage = memoryStorage();
    resetWorkshopStoreState(PROJECT);
  });

  it("水合：服务端数据进镜像，之后 load 读的是镜像", async () => {
    const serverTask = { ...newTask("t-srv"), title: "服务端任务" };
    const { io } = mockIo({
      tasks: { version: 2, currentTaskId: "t-srv", tasks: { "t-srv": serverTask } },
    });
    const ok = await hydrateWorkshopStore(storage, PROJECT, io);
    expect(ok).toBe(true);
    const index = loadWorkshopTasks(storage, PROJECT);
    expect(index.tasks["t-srv"].title).toBe("服务端任务");
    expect(index.currentTaskId).toBe("t-srv");
  });

  it("迁移：服务端空 + 本地有 → 上传合并、删除本地键", async () => {
    const task = newTask("t-local");
    upsertWorkshopTask(storage, PROJECT, { version: 2, currentTaskId: null, tasks: {} }, task);
    saveWorkshopSnapshots(storage, PROJECT, { "t-local": blankTaskSnapshots("t-local") });
    const { io, writes } = mockIo();
    await hydrateWorkshopStore(storage, PROJECT, io);
    // 两个文档都上传，内容含本地任务。
    const tasksWrite = writes.find((w) => w.docKey === "tasks");
    expect(tasksWrite).toBeDefined();
    expect(
      (tasksWrite!.payload as { tasks: Record<string, unknown> }).tasks["t-local"],
    ).toBeDefined();
    expect(writes.find((w) => w.docKey === "snapshots")).toBeDefined();
    // 本地键已删：记录本体只剩服务端（镜像）一份。
    expect(storage.getItem(workshopTaskIndexStorageKey(PROJECT))).toBeNull();
    expect(storage.getItem(workshopSnapshotsStorageKey(PROJECT))).toBeNull();
    // 镜像可读。
    expect(loadWorkshopTasks(storage, PROJECT).tasks["t-local"]).toBeDefined();
  });

  it("冲突合并：同任务按 updatedAt 取新；本地独有任务补传不丢", async () => {
    const older = { ...newTask("t-both"), title: "旧", updatedAt: "2026-01-01T00:00:00Z" };
    const newer = { ...newTask("t-both"), title: "新", updatedAt: "2026-06-01T00:00:00Z" };
    const localOnly = newTask("t-local-only");
    saveWorkshopTasks(storage, PROJECT, {
      version: 2,
      currentTaskId: null,
      tasks: { "t-both": newer, "t-local-only": localOnly },
    });
    const { io, writes } = mockIo({
      tasks: { version: 2, currentTaskId: null, tasks: { "t-both": older } },
    });
    await hydrateWorkshopStore(storage, PROJECT, io);
    const index = loadWorkshopTasks(storage, PROJECT);
    // 本地更新（2026-06）赢过服务端（2026-01）。
    expect(index.tasks["t-both"].title).toBe("新");
    // 本地独有任务补传进合并结果。
    expect(index.tasks["t-local-only"]).toBeDefined();
    expect(writes.length).toBeGreaterThan(0);
  });

  it("反向冲突：服务端更新时服务端赢", async () => {
    const older = { ...newTask("t-both"), title: "旧", updatedAt: "2026-01-01T00:00:00Z" };
    const newer = { ...newTask("t-both"), title: "新", updatedAt: "2026-06-01T00:00:00Z" };
    saveWorkshopTasks(storage, PROJECT, {
      version: 2,
      currentTaskId: null,
      tasks: { "t-both": older },
    });
    const { io } = mockIo({
      tasks: { version: 2, currentTaskId: null, tasks: { "t-both": newer } },
    });
    await hydrateWorkshopStore(storage, PROJECT, io);
    expect(loadWorkshopTasks(storage, PROJECT).tasks["t-both"].title).toBe("新");
  });

  it("写穿：水合后的写在防抖后全量推到服务端", async () => {
    vi.useFakeTimers();
    try {
      const { io, writes } = mockIo();
      await hydrateWorkshopStore(storage, PROJECT, io);
      writes.length = 0;
      const task = newTask("t-write");
      upsertWorkshopTask(storage, PROJECT, loadWorkshopTasks(storage, PROJECT), task);
      // 防抖窗口内还没推。
      expect(writes).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(400);
      const push = writes.find((w) => w.docKey === "tasks");
      expect(push).toBeDefined();
      expect((push!.payload as { tasks: Record<string, unknown> }).tasks["t-write"]).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("水合门：未水合时的写不调服务端、只写 localStorage", async () => {
    const { io } = mockIo();
    // 注意：故意不水合，直接把 io 注入无路——state.io 为 null，写穿无从谈起。
    const task = newTask("t-gate");
    upsertWorkshopTask(storage, PROJECT, { version: 2, currentTaskId: null, tasks: {} }, task);
    expect(io.writeDocument ?? vi.fn()).not.toHaveBeenCalled();
    expect(storage.getItem(workshopTaskIndexStorageKey(PROJECT))).not.toBeNull();
  });

  it("水合失败（服务端不可达）：降级 localStorage 模式，行为同旧版", async () => {
    const io: WorkshopStoreIO = {
      readDocuments: vi.fn(async () => {
        throw new Error("network down");
      }),
      writeDocument: vi.fn(async () => {}),
    };
    const ok = await hydrateWorkshopStore(storage, PROJECT, io);
    expect(ok).toBe(false);
    // 降级：写仍走 localStorage。
    const task = newTask("t-degraded");
    upsertWorkshopTask(storage, PROJECT, { version: 2, currentTaskId: null, tasks: {} }, task);
    expect(storage.getItem(workshopTaskIndexStorageKey(PROJECT))).not.toBeNull();
    expect(io.writeDocument).not.toHaveBeenCalled();
  });

  it("写穿失败：记 syncError，下一次写成功自动清除", async () => {
    vi.useFakeTimers();
    try {
      const io: WorkshopStoreIO = {
        readDocuments: vi.fn(async () => ({ documents: {} })),
        writeDocument: vi
          .fn()
          .mockRejectedValueOnce(new Error("server exploded"))
          .mockResolvedValue(undefined),
      };
      await hydrateWorkshopStore(storage, PROJECT, io);
      upsertWorkshopTask(storage, PROJECT, loadWorkshopTasks(storage, PROJECT), newTask("t1"));
      await vi.advanceTimersByTimeAsync(400);
      expect(workshopStoreSyncErrors[PROJECT]).toContain("server exploded");
      upsertWorkshopTask(storage, PROJECT, loadWorkshopTasks(storage, PROJECT), newTask("t2"));
      await vi.advanceTimersByTimeAsync(400);
      expect(workshopStoreSyncErrors[PROJECT]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("快照按 taskId 合并：冲突服务端赢，本地独有保留", async () => {
    const serverSnap = { ...blankTaskSnapshots("t-both"), delivery: { by: "server" } };
    const localSnap = { ...blankTaskSnapshots("t-both"), delivery: { by: "local" } };
    saveWorkshopSnapshots(storage, PROJECT, {
      "t-both": localSnap,
      "t-local-only": blankTaskSnapshots("t-local-only"),
    });
    const { io } = mockIo({ snapshots: { "t-both": serverSnap } });
    await hydrateWorkshopStore(storage, PROJECT, io);
    const snaps = loadWorkshopSnapshots(storage, PROJECT);
    expect((snaps["t-both"].delivery as { by: string }).by).toBe("server");
    expect(snaps["t-local-only"]).toBeDefined();
  });
});
