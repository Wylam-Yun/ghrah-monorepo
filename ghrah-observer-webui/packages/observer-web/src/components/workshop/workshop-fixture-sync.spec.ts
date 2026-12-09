// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

// 防漂移门禁：workshop-nodes.ts / stop-points.ts 改了之后必须重跑
// `pnpm export:workshop-nodes` 重新生成 ghrah-subject 侧的 fixture，
// 否则 Python 一致性测试消费的是过期快照，漂移不会被任何一侧发现。

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { WORKSHOP_STOP_POINTS } from "./stop-points";
import { WORKSHOP_NODES } from "./workshop-nodes";

const fixturePath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../../../ghrah-subject/tests/fixtures/workshop-nodes.json",
);

describe("workshop fixture 同步", () => {
  it("导出的 JSON 与 TS 单一声明源一致（改了 TS 要重跑 export:workshop-nodes）", () => {
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
    expect(fixture.format).toBe("ghrah.workshop-nodes.v1");
    expect(fixture.nodes).toEqual(JSON.parse(JSON.stringify(WORKSHOP_NODES)));
    expect(fixture.stopPoints).toEqual(JSON.parse(JSON.stringify(WORKSHOP_STOP_POINTS)));
  });
});
