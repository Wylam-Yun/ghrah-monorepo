// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

// 把 workshop-nodes.ts / stop-points.ts 的单一声明源导出成 JSON，供 Python 一致性测试消费。
// 默认输出路径按实施契约指向 ghrah-subject fixtures；也可显式传其他路径。

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
// scripts/ 上四级才是 monorepo 根：scripts → observer-web → packages → ghrah-observer-webui → 根。
const defaultOutput = resolve(here, "../../../../ghrah-subject/tests/fixtures/workshop-nodes.json");
const outputPath = resolve(process.argv[2] ?? defaultOutput);

async function importTsModule(relativePath, fileName) {
  const source = readFileSync(resolve(here, relativePath), "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ES2022,
      target: ts.ScriptTarget.ES2022,
      strict: true,
    },
    fileName,
  }).outputText;
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(transpiled).toString("base64")}`;
  return import(moduleUrl);
}

const { WORKSHOP_NODES } = await importTsModule(
  "../src/components/workshop/workshop-nodes.ts",
  "workshop-nodes.ts",
);
const { WORKSHOP_STOP_POINTS } = await importTsModule(
  "../src/components/workshop/stop-points.ts",
  "stop-points.ts",
);

mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(
  outputPath,
  `${JSON.stringify(
    {
      format: "ghrah.workshop-nodes.v1",
      nodes: WORKSHOP_NODES,
      stopPoints: WORKSHOP_STOP_POINTS,
    },
    null,
    2,
  )}\n`,
);
console.log(
  `exported ${WORKSHOP_NODES.length} workshop nodes and ${WORKSHOP_STOP_POINTS.length} stop points to ${outputPath}`,
);
