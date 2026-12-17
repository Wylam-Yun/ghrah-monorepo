#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

async function main() {
  const { values, positionals } = parseArgs({
    options: { workbench: { type: "string" }, help: { type: "boolean", short: "h" } },
    allowPositionals: true,
  });
  if (values.help) {
    process.stdout.write(
      "Usage: node validate-material.mjs --workbench /path/to/ghrah-workbench-desktop /path/to/material\n",
    );
    return;
  }
  if (Number(process.versions.node.split(".")[0]) < 26)
    throw new Error("Use Node >= 26, matching the workbench toolchain.");
  if (!values.workbench || positionals.length !== 1)
    throw new Error("Provide --workbench and exactly one material directory. Use --help.");

  const workbench = path.resolve(values.workbench);
  let runtime;
  try {
    runtime = await import(pathToFileURL(path.join(workbench, "electron/materials.mjs")).href);
  } catch (error) {
    throw new Error(
      "Cannot load the workbench validator. Check the path and install its dependencies.",
      {
        cause: error,
      },
    );
  }
  const { MATERIAL_UI_PROTOCOL } = await import(
    pathToFileURL(path.join(workbench, "electron/contracts.mjs")).href
  );
  const material = await runtime.readMaterial(path.resolve(positionals[0]));
  if (material.uiProtocol !== MATERIAL_UI_PROTOCOL || material.uiProtocol !== "ghrah.material-ui/1")
    throw new Error("This skill targets ui.protocol: ghrah.material-ui/1.");
  if (!material.html || !material.initialData || !material.dataSchema || !material.patchSchema)
    throw new Error(
      "Declare ui.entry and data.source/schema/patch_schema for a data-editing page.",
    );
  if (!Object.keys(material.actions ?? {}).length)
    throw new Error("Declare at least one ui.actions entry.");

  process.stdout.write(
    JSON.stringify(
      {
        validation: "passed",
        scope:
          "Workbench manifest, resource paths, schemas and initial data; HTML is not executed.",
        material: { id: material.id, version: material.version, protocol: material.uiProtocol },
        actions: Object.entries(material.actions).map(([action, definition]) => ({
          action,
          kind: definition.kind,
          inputFields: Object.keys(definition.inputSchema.properties),
          ...(definition.capability ? { capability: definition.capability } : {}),
        })),
        runtimeVerification: "not_performed",
        capabilityExecution: "not_available",
      },
      null,
      2,
    ) + "\n",
  );
}

main().catch((error) => {
  process.stderr.write(error.message + (error.cause ? " " + error.cause.message : "") + "\n");
  process.exitCode = 1;
});
