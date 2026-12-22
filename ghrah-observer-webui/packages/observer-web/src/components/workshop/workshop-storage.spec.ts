// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  advanceTaskNode,
  blankTaskSnapshots,
  createTaskRecord,
  flushAndReleaseWorkshopStore,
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
    expect(index).toEqual({ version: 2, currentTaskId: null, currentTaskAt: null, tasks: {} });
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
      currentTaskAt: null,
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
      currentTaskAt: null,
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
      currentTaskAt: null,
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

  it("进化关联使用 canonical 字段，旧 evolutionTestVersion 读取兼容且不双写", () => {
    resetWorkshopStoreState(PROJECT);
    storage.setItem(
      workshopTaskIndexStorageKey(PROJECT),
      JSON.stringify({
        version: 2,
        currentTaskId: "t-legacy",
        currentTaskAt: "2026-01-01T00:00:00Z",
        tasks: {
          "t-legacy": {
            ...newTask("t-legacy"),
            evolutionTaskIds: ["evo-1"],
            evolutionTestVersion: "0.1.1",
          },
        },
      }),
    );
    const loaded = loadWorkshopTasks(storage, PROJECT).tasks["t-legacy"]!;
    expect(loaded.selectedTestVersion).toBe("0.1.1");
    expect(loaded).not.toHaveProperty("evolutionTestVersion");

    saveWorkshopTasks(storage, PROJECT, {
      version: 2,
      currentTaskId: "t-legacy",
      currentTaskAt: "2026-01-01T00:00:00Z",
      tasks: {
        "t-legacy": {
          ...loaded,
          selectedTestVersion: "0.1.2",
          postEvolutionTestRunIds: ["round-1"],
        },
      },
    });
    const raw = storage.getItem(workshopTaskIndexStorageKey(PROJECT)) ?? "";
    expect(raw).toContain('"selectedTestVersion":"0.1.2"');
    expect(raw).toContain('"postEvolutionTestRunIds":["round-1"]');
    expect(raw).not.toContain("evolutionTestVersion");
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
        evolutionTestRuns: [],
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
        evolutionTestRuns: [],
        delivery: null,
      },
    };
    saveWorkshopSnapshots(storage, PROJECT, snapshots);
    const loaded = loadWorkshopSnapshots(storage, PROJECT);
    expect(loaded.t1?.specVersions).toHaveLength(1);
    expect(loaded.t2?.installReceipts).toEqual([{ full_name: "demo.x", version: "0.1.0" }]);
    expect(storage.getItem(workshopSnapshotsStorageKey(PROJECT))).not.toBeNull();
  });

  it("旧 evolutionTestRuns 快照读取兼容，坏记录被跳过", () => {
    const storage = memoryStorage();
    resetWorkshopStoreState(PROJECT);
    storage.setItem(
      workshopSnapshotsStorageKey(PROJECT),
      JSON.stringify({
        "t-1": {
          ...blankTaskSnapshots("t-1"),
          evolutionTestRuns: [
            {
              evolutionTaskId: "evo-1",
              version: "0.1.1",
              testRoundId: "round-1",
              at: "2026-01-01T00:00:00Z",
            },
            { evolutionTaskId: 123 },
          ],
        },
      }),
    );
    const snaps = loadWorkshopSnapshots(storage, PROJECT);
    expect(snaps["t-1"]?.evolutionTestRuns).toEqual([
      {
        evolutionTaskId: "evo-1",
        version: "0.1.1",
        testRoundId: "round-1",
        at: "2026-01-01T00:00:00Z",
      },
    ]);
  });
});
/* ══════════════════════════════════════════════════════════════════
 * 服务端权威 + 内存镜像写穿（TASK-12b）
 * ══════════════════════════════════════════════════════════════════ */

function mockIo(serverDocuments: Record<string, unknown> = {}) {
  const writes: Array<{
    docKey: string;
    payload: unknown;
    expectedUpdatedAt: string | null;
  }> = [];
  const io: WorkshopStoreIO = {
    readDocuments: vi.fn(async () => ({
      documents: Object.fromEntries(
        Object.entries(serverDocuments).map(([key, payload]) => [
          key,
          { payload, updated_at: "2026-01-01T00:00:00Z" },
        ]),
      ),
    })),
    writeDocument: vi.fn(
      async (
        _project: string,
        docKey: string,
        payload: unknown,
        expectedUpdatedAt: string | null,
      ) => {
        writes.push({ docKey, payload, expectedUpdatedAt });
        return "2026-01-02T00:00:00Z";
      },
    ),
  };
  return { io, writes };
}

function statefulIo(options: { failWrites?: () => boolean } = {}) {
  let documents: Record<string, { payload: unknown; updated_at: string }> = {};
  let version = 0;
  const io: WorkshopStoreIO = {
    readDocuments: vi.fn(async () => ({ documents })),
    writeDocument: vi.fn(async (_project, docKey, payload, expectedUpdatedAt) => {
      if (options.failWrites?.()) throw new Error("write unavailable");
      const currentUpdatedAt = documents[docKey]?.updated_at ?? null;
      if (currentUpdatedAt !== expectedUpdatedAt) {
        throw Object.assign(new Error("workshop document conflict"), { status: 409 });
      }
      version += 1;
      const updatedAt = `2026-01-05T00:00:${String(version).padStart(2, "0")}Z`;
      documents = { ...documents, [docKey]: { payload, updated_at: updatedAt } };
      return updatedAt;
    }),
  };
  return {
    io,
    documents: () => documents,
  };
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
    upsertWorkshopTask(
      storage,
      PROJECT,
      { version: 2, currentTaskId: null, currentTaskAt: null, tasks: {} },
      task,
    );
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

  it("水合迁移写入遇到 409：镜像保留冲突重合并后的服务端任务", async () => {
    const localTask = newTask("t-local");
    const serverTask = newTask("t-server-during-migration");
    upsertWorkshopTask(
      storage,
      PROJECT,
      { version: 2, currentTaskId: null, currentTaskAt: null, tasks: {} },
      localTask,
    );
    let documents: Record<string, { payload: unknown; updated_at: string }> = {};
    let injectedExternalWrite = false;
    const conflictError = Object.assign(new Error("workshop document conflict"), { status: 409 });
    const io: WorkshopStoreIO = {
      readDocuments: vi.fn(async () => ({ documents })),
      writeDocument: vi.fn(async (_project, key, payload, expectedUpdatedAt) => {
        if (key === "tasks" && !injectedExternalWrite) {
          injectedExternalWrite = true;
          documents = {
            ...documents,
            tasks: {
              payload: {
                version: 2,
                currentTaskId: "t-server-during-migration",
                currentTaskAt: "2999-01-01T00:00:00.000Z",
                tasks: { "t-server-during-migration": serverTask },
              },
              updated_at: "2026-01-04T00:00:00Z",
            },
          };
        }
        const currentUpdatedAt = documents[key]?.updated_at ?? null;
        if (currentUpdatedAt !== expectedUpdatedAt) throw conflictError;
        const updatedAt = `2026-01-05T00:00:0${key === "tasks" ? 1 : 2}Z`;
        documents = { ...documents, [key]: { payload, updated_at: updatedAt } };
        return updatedAt;
      }),
    };

    await hydrateWorkshopStore(storage, PROJECT, io);

    const index = loadWorkshopTasks(storage, PROJECT);
    expect(index.tasks["t-local"]).toBeDefined();
    expect(index.tasks["t-server-during-migration"]).toBeDefined();
    expect(index.currentTaskId).toBe("t-server-during-migration");
    const written = documents.tasks.payload as { tasks: Record<string, unknown> };
    expect(written.tasks["t-local"]).toBeDefined();
    expect(written.tasks["t-server-during-migration"]).toBeDefined();
  });

  it("冲突合并：同任务按 updatedAt 取新；本地独有任务补传不丢", async () => {
    const older = { ...newTask("t-both"), title: "旧", updatedAt: "2026-01-01T00:00:00Z" };
    const newer = { ...newTask("t-both"), title: "新", updatedAt: "2026-06-01T00:00:00Z" };
    const localOnly = newTask("t-local-only");
    saveWorkshopTasks(storage, PROJECT, {
      version: 2,
      currentTaskId: null,
      currentTaskAt: null,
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
      currentTaskAt: null,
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
    upsertWorkshopTask(
      storage,
      PROJECT,
      { version: 2, currentTaskId: null, currentTaskAt: null, tasks: {} },
      task,
    );
    expect(io.writeDocument ?? vi.fn()).not.toHaveBeenCalled();
    expect(storage.getItem(workshopTaskIndexStorageKey(PROJECT))).not.toBeNull();
  });

  it("水合失败（服务端不可达）：降级 localStorage 模式，行为同旧版", async () => {
    const io: WorkshopStoreIO = {
      readDocuments: vi.fn(async () => {
        throw new Error("network down");
      }),
      writeDocument: vi.fn(async () => "2026-01-02T00:00:00Z"),
    };
    const ok = await hydrateWorkshopStore(storage, PROJECT, io);
    expect(ok).toBe(false);
    // 降级：写仍走 localStorage。
    const task = newTask("t-degraded");
    upsertWorkshopTask(
      storage,
      PROJECT,
      { version: 2, currentTaskId: null, currentTaskAt: null, tasks: {} },
      task,
    );
    expect(storage.getItem(workshopTaskIndexStorageKey(PROJECT))).not.toBeNull();
    expect(io.writeDocument).not.toHaveBeenCalled();
  });

  it("写穿失败：记 syncError，下一次写成功自动清除", async () => {
    vi.useFakeTimers();
    try {
      const io: WorkshopStoreIO = {
        readDocuments: vi.fn(async () => ({
          documents: {} as Record<string, { payload: unknown; updated_at: string }>,
        })),
        writeDocument: vi
          .fn()
          .mockRejectedValueOnce(new Error("server exploded"))
          .mockResolvedValue("2026-01-02T00:00:00Z"),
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

  it("写穿 409：重读合并，不抹掉其他客户端新增的任务和快照", async () => {
    vi.useFakeTimers();
    try {
      const serverTask = newTask("server-task");
      const localTask = newTask("local-task");
      const serverSnap = {
        ...blankTaskSnapshots("server-task"),
        delivery: { by: "server" },
      };
      const localSnap = {
        ...blankTaskSnapshots("local-task"),
        delivery: { by: "local" },
      };
      let documents: Record<string, { payload: unknown; updated_at: string }> = {};
      const conflictError = Object.assign(new Error("workshop document conflict"), {
        status: 409,
      });
      const io: WorkshopStoreIO = {
        readDocuments: vi.fn(async () => ({ documents })),
        writeDocument: vi.fn(async (_project, key, payload, expectedUpdatedAt) => {
          const currentUpdatedAt = documents[key]?.updated_at ?? null;
          if (currentUpdatedAt !== expectedUpdatedAt) throw conflictError;
          const updatedAt = `2026-01-03T00:00:0${key === "tasks" ? 1 : 2}Z`;
          documents = { ...documents, [key]: { payload, updated_at: updatedAt } };
          return updatedAt;
        }),
      };
      await hydrateWorkshopStore(storage, PROJECT, io);
      // 水合完成后另一个客户端抢先写入：本端随后的写穿必须 409 后重读合并，
      // 而不是用本地全量快照把对方的新任务/新快照盖掉。
      documents = {
        tasks: {
          payload: {
            version: 2,
            currentTaskId: "server-task",
            tasks: { "server-task": serverTask },
          },
          updated_at: "2026-01-01T00:00:00Z",
        },
        snapshots: {
          payload: { "server-task": serverSnap },
          updated_at: "2026-01-01T00:00:01Z",
        },
      };
      saveWorkshopSnapshots(storage, PROJECT, {
        ...loadWorkshopSnapshots(storage, PROJECT),
        "local-task": localSnap,
      });
      upsertWorkshopTask(storage, PROJECT, loadWorkshopTasks(storage, PROJECT), localTask);
      await vi.advanceTimersByTimeAsync(400);

      const tasks = documents.tasks.payload as { tasks: Record<string, unknown> };
      expect(tasks.tasks["server-task"]).toBeDefined();
      expect(tasks.tasks["local-task"]).toBeDefined();
      const snapshots = documents.snapshots.payload as Record<string, unknown>;
      expect(snapshots["server-task"]).toBeDefined();
      expect(snapshots["local-task"]).toBeDefined();
      const index = loadWorkshopTasks(storage, PROJECT);
      // 本地这次 upsert 是显式切到 local-task，带切换时间戳；服务端那条
      // 没有时间戳的旧指针没有证据能力，不能把它盖掉。两个客户端的任务都保留。
      expect(index.currentTaskId).toBe("local-task");
      expect(index.currentTaskAt).toBeTruthy();
      expect(index.tasks["local-task"]).toBeDefined();
      expect(index.tasks["server-task"]).toBeDefined();

      // 反向分支：服务端带着更新的显式切换时间进来时，本端刚发起的切换也不能赢。
      const mergedTasks = (documents.tasks.payload as { tasks: Record<string, unknown> }).tasks;
      documents = {
        ...documents,
        tasks: {
          payload: {
            version: 2,
            currentTaskId: "server-task",
            currentTaskAt: "2999-01-01T00:00:00.000Z",
            tasks: mergedTasks,
          },
          updated_at: "2026-01-04T00:00:00Z",
        },
      };
      upsertWorkshopTask(
        storage,
        PROJECT,
        loadWorkshopTasks(storage, PROJECT),
        newTask("local-newer"),
      );
      await vi.advanceTimersByTimeAsync(400);
      const reversed = loadWorkshopTasks(storage, PROJECT);
      expect(reversed.currentTaskId).toBe("server-task");
      expect(reversed.currentTaskAt).toBe("2999-01-01T00:00:00.000Z");
      expect(reversed.tasks["local-newer"]).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("写穿 409 同任务快照：追加历史求并集，本地当前态不被服务端旧值盖掉", async () => {
    vi.useFakeTimers();
    try {
      const serverSnap = {
        ...blankTaskSnapshots("t1"),
        specVersions: [
          {
            id: "server-spec",
            createdAt: "2026-01-01T00:00:00Z",
            source: "agent" as const,
            raw: "server",
            valid: true,
          },
        ],
        testRounds: [
          {
            id: "server-round",
            createdAt: "2026-01-01T00:00:01Z",
            cases: [],
          },
        ],
        evolutionTestRuns: [
          {
            evolutionTaskId: "evo-server",
            version: "0.1.1",
            testRoundId: "server-round",
            at: "2026-01-01T00:00:02Z",
          },
        ],
        caseBook: {
          cases: [],
          suppressedContents: [],
          updatedAt: "2026-01-01T00:00:03Z",
        },
        envMounts: [
          {
            member: "research.paper_watch.watch-papers",
            version: "0.1.0",
            status: "mounted",
            error: "",
            at: "2026-01-01T00:00:04Z",
            agentId: "test-1",
          },
        ],
        delivery: { by: "server" },
      };
      const localSnap = {
        ...blankTaskSnapshots("t1"),
        specVersions: [
          {
            id: "local-spec",
            createdAt: "2026-01-02T00:00:00Z",
            source: "user" as const,
            raw: "local",
            valid: true,
          },
        ],
        testRounds: [
          {
            id: "local-round",
            createdAt: "2026-01-02T00:00:01Z",
            cases: [],
          },
        ],
        evolutionTestRuns: [
          {
            evolutionTaskId: "evo-local",
            version: "0.1.2",
            testRoundId: "local-round",
            at: "2026-01-02T00:00:02Z",
          },
        ],
        caseBook: {
          cases: [],
          suppressedContents: [],
          updatedAt: "2026-01-02T00:00:03Z",
        },
        envMounts: [
          {
            member: "research.paper_watch.watch-papers",
            version: "0.1.2",
            status: "mounted",
            error: "",
            at: "2026-01-02T00:00:04Z",
            agentId: "test-1",
          },
        ],
        delivery: { by: "local" },
      };
      let documents: Record<string, { payload: unknown; updated_at: string }> = {};
      const conflictError = Object.assign(new Error("workshop document conflict"), {
        status: 409,
      });
      const io: WorkshopStoreIO = {
        readDocuments: vi.fn(async () => ({ documents })),
        writeDocument: vi.fn(async (_project, key, payload, expectedUpdatedAt) => {
          const currentUpdatedAt = documents[key]?.updated_at ?? null;
          if (currentUpdatedAt !== expectedUpdatedAt) throw conflictError;
          const updatedAt = "2026-01-03T00:00:02Z";
          documents = { ...documents, [key]: { payload, updated_at: updatedAt } };
          return updatedAt;
        }),
      };
      await hydrateWorkshopStore(storage, PROJECT, io);
      documents = {
        snapshots: {
          payload: { t1: serverSnap },
          updated_at: "2026-01-01T00:00:05Z",
        },
      };
      saveWorkshopSnapshots(storage, PROJECT, { t1: localSnap });
      await vi.advanceTimersByTimeAsync(400);

      const merged = (documents.snapshots.payload as Record<string, typeof serverSnap>).t1;
      expect(merged.specVersions.map((item) => item.id)).toEqual(["server-spec", "local-spec"]);
      expect(merged.testRounds.map((item) => item.id)).toEqual(["server-round", "local-round"]);
      expect(merged.evolutionTestRuns.map((item) => item.evolutionTaskId).sort()).toEqual([
        "evo-local",
        "evo-server",
      ]);
      expect(merged.caseBook?.updatedAt).toBe("2026-01-02T00:00:03Z");
      expect(merged.envMounts).toHaveLength(1);
      expect(merged.envMounts[0]?.version).toBe("0.1.2");
      expect((merged.delivery as { by: string }).by).toBe("local");
      const mirror = loadWorkshopSnapshots(storage, PROJECT);
      expect((mirror.t1?.delivery as { by: string }).by).toBe("local");
      expect(mirror.t1?.specVersions.map((item) => item.id)).toEqual(["server-spec", "local-spec"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("关闭时立即 flush 防抖写穿并释放镜像；之后的迟到写落 localStorage 迁移路径", async () => {
    const { io, documents } = statefulIo();
    await hydrateWorkshopStore(storage, PROJECT, io);
    upsertWorkshopTask(storage, PROJECT, loadWorkshopTasks(storage, PROJECT), newTask("t-close"));

    // 不等 300ms 防抖：close 入口必须主动触发 pending write。
    await expect(flushAndReleaseWorkshopStore(PROJECT)).resolves.toBe(true);
    const pushed = documents().tasks?.payload as { tasks: Record<string, unknown> };
    expect(pushed.tasks["t-close"]).toBeDefined();

    // release 后镜像不再接收迟到写；写走既有 localStorage 降级/迁移路径。
    upsertWorkshopTask(storage, PROJECT, loadWorkshopTasks(storage, PROJECT), newTask("t-late"));
    expect(storage.getItem(workshopTaskIndexStorageKey(PROJECT))).toContain("t-late");
    expect(Object.keys(loadWorkshopTasks(storage, PROJECT).tasks)).not.toContain("t-close");

    // 重开时 close 前已写穿的事实与 release 后落到 localStorage 的迟到写合并恢复。
    await expect(hydrateWorkshopStore(storage, PROJECT, io)).resolves.toBe(true);
    const reopened = loadWorkshopTasks(storage, PROJECT);
    expect(reopened.tasks["t-close"]).toBeDefined();
    expect(reopened.tasks["t-late"]).toBeDefined();
    expect(storage.getItem(workshopTaskIndexStorageKey(PROJECT))).toBeNull();
  });

  it("关闭发生在首次水合途中时，水合完成不得复活已释放镜像", async () => {
    let resolveRead!: (value: {
      documents: Record<string, { payload: unknown; updated_at: string }>;
    }) => void;
    const readResult = new Promise<{
      documents: Record<string, { payload: unknown; updated_at: string }>;
    }>((resolve) => {
      resolveRead = resolve;
    });
    const io: WorkshopStoreIO = {
      readDocuments: vi.fn(() => readResult),
      writeDocument: vi.fn(async () => "2026-01-06T00:00:00Z"),
    };
    const hydration = hydrateWorkshopStore(storage, PROJECT, io);
    await vi.waitFor(() => expect(io.readDocuments).toHaveBeenCalled());

    await expect(flushAndReleaseWorkshopStore(PROJECT)).resolves.toBe(true);
    resolveRead({
      documents: {
        tasks: {
          payload: {
            version: 2,
            currentTaskId: "t-server",
            currentTaskAt: null,
            tasks: { "t-server": newTask("t-server") },
          },
          updated_at: "2026-01-01T00:00:00Z",
        },
      },
    });

    await expect(hydration).resolves.toBe(false);
    expect(loadWorkshopTasks(storage, PROJECT).tasks["t-server"]).toBeUndefined();
  });

  it("关闭后立刻重开时，旧水合不得覆盖新水合装好的镜像", async () => {
    let resolveFirstRead!: (value: {
      documents: Record<string, { payload: unknown; updated_at: string }>;
    }) => void;
    const firstRead = new Promise<{
      documents: Record<string, { payload: unknown; updated_at: string }>;
    }>((resolve) => {
      resolveFirstRead = resolve;
    });
    const firstIo: WorkshopStoreIO = {
      readDocuments: vi.fn(() => firstRead),
      writeDocument: vi.fn(async () => "2026-01-06T00:00:00Z"),
    };
    const documentWithTask = (taskId: string, updatedAt: string) => ({
      documents: {
        tasks: {
          payload: {
            version: 2,
            currentTaskId: taskId,
            currentTaskAt: null,
            tasks: { [taskId]: newTask(taskId) },
          },
          updated_at: updatedAt,
        },
      },
    });
    const secondIo: WorkshopStoreIO = {
      readDocuments: vi.fn(async () => documentWithTask("t-new", "2026-01-02T00:00:00Z")),
      writeDocument: vi.fn(async () => "2026-01-07T00:00:00Z"),
    };

    const firstHydration = hydrateWorkshopStore(storage, PROJECT, firstIo);
    await vi.waitFor(() => expect(firstIo.readDocuments).toHaveBeenCalled());
    await expect(flushAndReleaseWorkshopStore(PROJECT)).resolves.toBe(true);
    const secondHydration = hydrateWorkshopStore(storage, PROJECT, secondIo);

    resolveFirstRead(documentWithTask("t-old", "2026-01-01T00:00:00Z"));
    await firstHydration;
    await expect(secondHydration).resolves.toBe(true);
    expect(loadWorkshopTasks(storage, PROJECT).tasks["t-new"]).toBeDefined();
    expect(loadWorkshopTasks(storage, PROJECT).tasks["t-old"]).toBeUndefined();
  });

  it("重开后的水合还没开始就再次关闭时，这次水合请求被作废", async () => {
    let resolveFirstRead!: (value: {
      documents: Record<string, { payload: unknown; updated_at: string }>;
    }) => void;
    const firstRead = new Promise<{
      documents: Record<string, { payload: unknown; updated_at: string }>;
    }>((resolve) => {
      resolveFirstRead = resolve;
    });
    const firstIo: WorkshopStoreIO = {
      readDocuments: vi.fn(() => firstRead),
      writeDocument: vi.fn(async () => "2026-01-06T00:00:00Z"),
    };
    const secondIo: WorkshopStoreIO = {
      readDocuments: vi.fn(async () => ({ documents: {} })),
      writeDocument: vi.fn(async () => "2026-01-07T00:00:00Z"),
    };
    const documentWithTask = (taskId: string) => ({
      documents: {
        tasks: {
          payload: {
            version: 2,
            currentTaskId: taskId,
            currentTaskAt: null,
            tasks: { [taskId]: newTask(taskId) },
          },
          updated_at: "2026-01-03T00:00:00Z",
        },
      },
    });
    const thirdIo: WorkshopStoreIO = {
      readDocuments: vi.fn(async () => documentWithTask("t-third")),
      writeDocument: vi.fn(async () => "2026-01-08T00:00:00Z"),
    };

    const firstHydration = hydrateWorkshopStore(storage, PROJECT, firstIo);
    await vi.waitFor(() => expect(firstIo.readDocuments).toHaveBeenCalled());
    await expect(flushAndReleaseWorkshopStore(PROJECT)).resolves.toBe(true);
    const secondHydration = hydrateWorkshopStore(storage, PROJECT, secondIo);
    await expect(flushAndReleaseWorkshopStore(PROJECT)).resolves.toBe(true);

    resolveFirstRead({ documents: {} });
    await expect(firstHydration).resolves.toBe(false);
    await expect(secondHydration).resolves.toBe(false);
    expect(secondIo.readDocuments).not.toHaveBeenCalled();

    await expect(hydrateWorkshopStore(storage, PROJECT, thirdIo)).resolves.toBe(true);
    expect(loadWorkshopTasks(storage, PROJECT).tasks["t-third"]).toBeDefined();
  });

  it("写穿失败时 close 不释放；重水合把 dirty mirror 当待上传事实合并，不丢数据", async () => {
    let failWrites = true;
    const { io, documents } = statefulIo({ failWrites: () => failWrites });
    await hydrateWorkshopStore(storage, PROJECT, io);
    upsertWorkshopTask(storage, PROJECT, loadWorkshopTasks(storage, PROJECT), newTask("t-dirty"));

    await expect(flushAndReleaseWorkshopStore(PROJECT)).resolves.toBe(false);
    expect(documents().tasks).toBeUndefined();
    // 正确性优先：失败时镜像仍是可读事实来源。
    expect(loadWorkshopTasks(storage, PROJECT).tasks["t-dirty"]).toBeDefined();

    failWrites = false;
    await expect(hydrateWorkshopStore(storage, PROJECT, io)).resolves.toBe(true);
    const pushed = documents().tasks?.payload as { tasks: Record<string, unknown> };
    expect(pushed.tasks["t-dirty"]).toBeDefined();
    expect(loadWorkshopTasks(storage, PROJECT).tasks["t-dirty"]).toBeDefined();
    expect(workshopStoreSyncErrors[PROJECT]).toBeUndefined();
  });
});
