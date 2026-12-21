// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import {
  buildEvolutionVersionRows,
  canAutoAssociate,
  evolutionBaseVersion,
  evolutionPhase,
  evolutionSourceSessions,
  evolvedVersionOf,
  isEvolutionRetestValid,
  isEvolvedVersionSelectable,
  memberKeyOf,
  packageAliasOfMember,
  packageFullNameOfMember,
  validRetestForVersion,
  verifyMountedMembers,
  type WorkshopEvolutionTaskSummary,
} from "./workshop-evolution";

function task(overrides: Partial<WorkshopEvolutionTaskSummary>): WorkshopEvolutionTaskSummary {
  return {
    task_id: "evo-1",
    status: "done",
    decision: "adopt",
    verification_ok: true,
    adopted_version: "0.1.1",
    candidate_version: "0.1.1",
    result_version: "0.1.1",
    created_at: "2026-01-04T00:00:00Z",
    ...overrides,
  };
}

describe("evolutionPhase 五相位映射", () => {
  it("把后端真实状态映射到五个阶段", () => {
    expect(evolutionPhase("created")).toBe("ingest");
    expect(evolutionPhase("queued")).toBe("ingest");
    expect(evolutionPhase("ingesting")).toBe("ingest");
    expect(evolutionPhase("analyzing")).toBe("analyze");
    expect(evolutionPhase("running")).toBe("synthesize");
    expect(evolutionPhase("aggregating")).toBe("packaging");
    expect(evolutionPhase("evaluating")).toBe("evaluate");
    expect(evolutionPhase("done")).toBe("terminal");
    expect(evolutionPhase("rejected")).toBe("terminal");
    expect(evolutionPhase("failed")).toBe("terminal");
    expect(evolutionPhase("something-else")).toBe("unknown");
  });
});

describe("isEvolvedVersionSelectable", () => {
  it("done + adopt + verification_ok + 有版本才可选", () => {
    expect(isEvolvedVersionSelectable(task({}))).toBe(true);
  });

  it.each([
    ["状态非 done", { status: "evaluating" }],
    ["决策非 adopt", { decision: "manual_review" }],
    ["决策 reject", { decision: "reject" }],
    ["验证失败", { verification_ok: false }],
    ["验证未知（旧后端缺字段）", { verification_ok: null }],
    ["验证字段缺失", { verification_ok: undefined }],
    ["无版本", { adopted_version: null, candidate_version: null, result_version: null }],
  ])("%s 不可选", (_label, overrides) => {
    expect(isEvolvedVersionSelectable(task(overrides))).toBe(false);
  });

  it("版本取值优先 adopted_version，其次 candidate/result", () => {
    expect(evolvedVersionOf(task({ adopted_version: "0.2.0", candidate_version: "0.1.1" }))).toBe(
      "0.2.0",
    );
    expect(evolvedVersionOf(task({ adopted_version: null, candidate_version: "0.1.1" }))).toBe(
      "0.1.1",
    );
    expect(
      evolvedVersionOf(
        task({ adopted_version: null, candidate_version: null, result_version: "0.1.3" }),
      ),
    ).toBe("0.1.3");
  });
});

describe("buildEvolutionVersionRows", () => {
  it("原始版本在前，可选择版本去重且按任务时间倒序", () => {
    const rows = buildEvolutionVersionRows(
      [
        task({ task_id: "evo-new", created_at: "2026-01-05T00:00:00Z", adopted_version: "0.1.2" }),
        task({ task_id: "evo-old", created_at: "2026-01-04T00:00:00Z", adopted_version: "0.1.1" }),
      ],
      "0.1.0",
    );
    expect(rows.map((row) => row.version)).toEqual(["0.1.0", "0.1.2", "0.1.1"]);
    expect(rows[0]!.isOriginal).toBe(true);
    expect(rows[1]!.evolutionTaskId).toBe("evo-new");
  });

  it("同一版本被多个任务产出时只保留最新任务", () => {
    const rows = buildEvolutionVersionRows(
      [
        task({ task_id: "evo-new", created_at: "2026-01-05T00:00:00Z" }),
        task({ task_id: "evo-old", created_at: "2026-01-04T00:00:00Z" }),
      ],
      "0.1.0",
    );
    expect(rows.filter((row) => row.version === "0.1.1")).toHaveLength(1);
    expect(rows.find((row) => row.version === "0.1.1")?.evolutionTaskId).toBe("evo-new");
  });

  it("不可选任务不贡献版本；与原始版本相同的进化版本被跳过", () => {
    const rows = buildEvolutionVersionRows(
      [
        task({ task_id: "evo-reject", decision: "reject" }),
        task({ task_id: "evo-same", adopted_version: "0.1.0" }),
      ],
      "0.1.0",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.isOriginal).toBe(true);
  });

  it("没有基线版本时为空", () => {
    expect(buildEvolutionVersionRows([task({})], "")).toEqual([]);
  });
});

describe("verifyMountedMembers 权威核验", () => {
  const versionDigests = {
    "0.1.0": ["sha256:aaa"],
    "0.1.1": ["sha256:bbb", "sha256:bbb-actual"],
  };

  function entry(digest: string, keys: string[] = ["watch-research"]) {
    return {
      alias: "watch_research",
      instance_id: `inst-${digest}`,
      version_digest: digest,
      skills: keys.map((key) => ({ key })),
      operations: [],
    };
  }

  it("只剩目标版本且成员齐全时 ok", () => {
    const result = verifyMountedMembers({
      treeAbilities: [entry("sha256:bbb"), { alias: "core", version_digest: "sha256:core" }],
      versionDigests,
      packageAlias: "watch_research",
      memberKeys: ["watch-research"],
      targetVersion: "0.1.1",
    });
    expect(result.ok).toBe(true);
    expect(result.mountedVersion).toBe("0.1.1");
    expect(result.conflictingVersions).toEqual([]);
    expect(result.missingKeys).toEqual([]);
  });

  it("实算 digest 与 lock digest 任一命中都算目标版本", () => {
    const result = verifyMountedMembers({
      treeAbilities: [entry("sha256:bbb-actual")],
      versionDigests,
      packageAlias: "watch_research",
      memberKeys: ["watch-research"],
      targetVersion: "0.1.1",
    });
    expect(result.ok).toBe(true);
  });

  it("旧版本仍挂载时不 ok 并指出冲突版本", () => {
    const result = verifyMountedMembers({
      treeAbilities: [entry("sha256:aaa")],
      versionDigests,
      packageAlias: "watch_research",
      memberKeys: ["watch-research"],
      targetVersion: "0.1.1",
    });
    expect(result.ok).toBe(false);
    expect(result.conflictingVersions).toEqual(["0.1.0"]);
    expect(result.mountedVersion).toBe("0.1.0");
  });

  it("目标成员键缺失时不 ok", () => {
    const result = verifyMountedMembers({
      treeAbilities: [entry("sha256:bbb", ["other-key"])],
      versionDigests,
      packageAlias: "watch_research",
      memberKeys: ["watch-research"],
      targetVersion: "0.1.1",
    });
    expect(result.ok).toBe(false);
    expect(result.missingKeys).toEqual(["watch-research"]);
  });

  it("别名被未知 digest 占用时按未知占用者处理（保守不通过）", () => {
    const result = verifyMountedMembers({
      treeAbilities: [entry("sha256:zzz")],
      versionDigests,
      packageAlias: "watch_research",
      memberKeys: ["watch-research"],
      targetVersion: "0.1.1",
    });
    expect(result.ok).toBe(false);
    expect(result.unknownOccupier).toBe(true);
    expect(result.mountedVersion).toBeNull();
  });

  it("操作类成员键也计入覆盖", () => {
    const result = verifyMountedMembers({
      treeAbilities: [
        {
          alias: "pkg",
          version_digest: "sha256:bbb",
          skills: [],
          operations: [{ key: "op-key" }],
        },
      ],
      versionDigests,
      packageAlias: "pkg",
      memberKeys: ["op-key"],
      targetVersion: "0.1.1",
    });
    expect(result.ok).toBe(true);
  });

  it("什么都没挂时不 ok 且 mountedVersion 为 null", () => {
    const result = verifyMountedMembers({
      treeAbilities: [],
      versionDigests,
      packageAlias: "watch_research",
      memberKeys: ["watch-research"],
      targetVersion: "0.1.1",
    });
    expect(result.ok).toBe(false);
    expect(result.mountedVersion).toBeNull();
  });
});

describe("成员名拆解", () => {
  it("三段成员名", () => {
    expect(packageAliasOfMember("local.watch_research.watch-research")).toBe("watch_research");
    expect(packageFullNameOfMember("local.watch_research.watch-research")).toBe(
      "local.watch_research",
    );
    expect(memberKeyOf("local.watch_research.watch-research")).toBe("watch-research");
  });

  it("键里带点时按前两段切", () => {
    expect(memberKeyOf("ns.pkg.key.with.dots")).toBe("key.with.dots");
    expect(packageFullNameOfMember("ns.pkg.key.with.dots")).toBe("ns.pkg");
  });

  it("单层身份包 ns.key", () => {
    expect(packageAliasOfMember("ghrah.shell")).toBe("ghrah");
    expect(packageFullNameOfMember("ghrah.shell")).toBe("ghrah");
    expect(memberKeyOf("ghrah.shell")).toBe("shell");
  });
});

describe("复测记录有效性", () => {
  const rounds = [
    {
      id: "round-ok",
      createdAt: "2026-01-04T00:11:00Z",
      cases: [{ id: "c1", content: "x", turnId: "turn-1" }],
    },
    {
      id: "round-empty",
      createdAt: "2026-01-04T00:12:00Z",
      cases: [{ id: "c2", content: "y" }],
    },
  ];

  it("轮次在且有归属轨迹才有效", () => {
    expect(
      isEvolutionRetestValid(
        { evolutionTaskId: "evo-1", version: "0.1.1", testRoundId: "round-ok", at: "" },
        rounds,
      ),
    ).toBe(true);
  });

  it("整轮没有任何归属轨迹不算复测", () => {
    expect(
      isEvolutionRetestValid(
        { evolutionTaskId: "evo-1", version: "0.1.1", testRoundId: "round-empty", at: "" },
        rounds,
      ),
    ).toBe(false);
  });

  it("轮次快照缺失/字段为空不算复测", () => {
    expect(
      isEvolutionRetestValid(
        { evolutionTaskId: "evo-1", version: "0.1.1", testRoundId: "round-gone", at: "" },
        rounds,
      ),
    ).toBe(false);
    expect(
      isEvolutionRetestValid(
        { evolutionTaskId: "", version: "0.1.1", testRoundId: "round-ok", at: "" },
        rounds,
      ),
    ).toBe(false);
  });

  it("validRetestForVersion 取该版本最近一条有效记录", () => {
    const runs = [
      { evolutionTaskId: "evo-1", version: "0.1.1", testRoundId: "round-empty", at: "1" },
      { evolutionTaskId: "evo-1", version: "0.1.1", testRoundId: "round-ok", at: "2" },
      { evolutionTaskId: "evo-2", version: "0.1.2", testRoundId: "round-ok", at: "3" },
    ];
    expect(validRetestForVersion("0.1.1", runs, rounds)?.testRoundId).toBe("round-ok");
    // 0.1.2 的记录指向有效轮次，也有效
    expect(validRetestForVersion("0.1.2", runs, rounds)?.evolutionTaskId).toBe("evo-2");
    expect(validRetestForVersion("0.1.3", runs, rounds)).toBeUndefined();
  });
});

describe("旧任务归属证据", () => {
  it("三项证据齐备才允许自动关联", () => {
    expect(
      canAutoAssociate({
        projectMatches: true,
        baseVersionMatches: true,
        caseContentMatches: true,
      }),
    ).toBe(true);
    expect(
      canAutoAssociate({
        projectMatches: true,
        baseVersionMatches: true,
        caseContentMatches: false,
      }),
    ).toBe(false);
    expect(
      canAutoAssociate({
        projectMatches: false,
        baseVersionMatches: true,
        caseContentMatches: true,
      }),
    ).toBe(false);
    expect(
      canAutoAssociate({
        projectMatches: true,
        baseVersionMatches: false,
        caseContentMatches: true,
      }),
    ).toBe(false);
  });

  it("evolutionSourceSessions 去重并容忍脏数据", () => {
    const detail = {
      pool: {
        refs: [
          { project_id: "p1", session_id: "s1" },
          { project_id: "p1", session_id: "s1" },
          { project_id: "p1", session_id: "s2" },
          { project_id: 1, session_id: "s3" },
          "junk",
        ],
      },
    };
    expect(evolutionSourceSessions(detail)).toEqual([
      { projectId: "p1", sessionId: "s1" },
      { projectId: "p1", sessionId: "s2" },
    ]);
    expect(evolutionSourceSessions(null)).toEqual([]);
    expect(evolutionSourceSessions({})).toEqual([]);
  });

  it("evolutionBaseVersion 读 context.ability.version", () => {
    expect(evolutionBaseVersion({ ability: { version: "0.1.0" } })).toBe("0.1.0");
    expect(evolutionBaseVersion({})).toBe("");
    expect(evolutionBaseVersion(null)).toBe("");
  });
});
