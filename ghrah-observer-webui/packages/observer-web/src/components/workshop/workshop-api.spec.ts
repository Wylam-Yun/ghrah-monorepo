// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import {
  BUILDER_OPERATION_KEYS,
  BuilderEndpointMissingError,
  chooseBuilderModel,
} from "./workshop-api";

describe("chooseBuilderModel", () => {
  it("copies the first resolvable agent model config", () => {
    const resolution = chooseBuilderModel(
      [
        null,
        { agentName: "agent-a", endpointName: "", modelOverrides: null },
        { agentName: "agent-b", endpointName: "main-llm", modelOverrides: { temperature: 0.3 } },
        { agentName: "agent-c", endpointName: "other-llm", modelOverrides: null },
      ],
      ["catalog-llm"],
    );
    expect(resolution.source).toBe("existing-agent");
    expect(resolution.endpointName).toBe("main-llm");
    expect(resolution.modelOverrides).toEqual({ temperature: 0.3 });
    expect(resolution.agentName).toBe("agent-b");
  });

  it("uses the sole catalog endpoint when no agent yields one", () => {
    const resolution = chooseBuilderModel([], ["only-llm"]);
    expect(resolution.source).toBe("single-endpoint");
    expect(resolution.endpointName).toBe("only-llm");
    expect(resolution.endpointCount).toBe(1);
  });

  it("uses the first of several catalog endpoints and keeps the count visible", () => {
    const resolution = chooseBuilderModel([], ["first-llm", "second-llm"]);
    expect(resolution.source).toBe("first-endpoint");
    expect(resolution.endpointName).toBe("first-llm");
    expect(resolution.endpointCount).toBe(2);
  });

  it("throws BuilderEndpointMissingError when nothing is configured", () => {
    expect(() => chooseBuilderModel([], [])).toThrow(BuilderEndpointMissingError);
    expect(() => chooseBuilderModel([null], [])).toThrow(BuilderEndpointMissingError);
  });
});

describe("BUILDER_OPERATION_KEYS", () => {
  it("covers the tune-loop tools the builder needs during testing", () => {
    for (const key of ["read_trace", "update_template", "recreate_agent"]) {
      expect(BUILDER_OPERATION_KEYS).toContain(key);
    }
  });
});
