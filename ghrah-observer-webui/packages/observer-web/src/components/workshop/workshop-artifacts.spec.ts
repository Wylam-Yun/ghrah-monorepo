// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import {
  artifactFormat,
  buildWorkshopArtifactTree,
  defaultArtifactForNode,
  findArtifactNode,
  WORKSHOP_ARTIFACT_SECTIONS,
} from "./workshop-artifacts";

const baseInput = {
  files: [] as string[],
  kind: "skill" as const,
  currentNode: "requirements" as const,
  furthestNode: "requirements" as const,
};

describe("buildWorkshopArtifactTree", () => {
  it("固定生成五个逻辑分区", () => {
    const tree = buildWorkshopArtifactTree(baseInput);
    expect(tree.map((node) => node.id)).toEqual([...WORKSHOP_ARTIFACT_SECTIONS]);
    expect(tree.every((node) => node.kind === "section")).toBe(true);
  });

  it("spec:current 永远存在且 selectable", () => {
    const tree = buildWorkshopArtifactTree(baseInput);
    const spec = findArtifactNode(tree, "spec:current");
    expect(spec).not.toBeNull();
    expect(spec?.selectable).toBe(true);
  });

  it("requirements 阶段 spec:current 不被阶段门控禁用，stage 归 requirements", () => {
    const tree = buildWorkshopArtifactTree({ ...baseInput, currentNode: "requirements" });
    const spec = findArtifactNode(tree, "spec:current");
    expect(spec?.stage).toBe("requirements");
    expect(spec?.selectable).toBe(true);
  });

  it("进入 spec 后 spec:current 的 stage 归 spec，可从别处点击回到 spec 上下文", () => {
    const tree = buildWorkshopArtifactTree({
      ...baseInput,
      currentNode: "spec",
      furthestNode: "review",
    });
    const spec = findArtifactNode(tree, "spec:current");
    expect(spec?.stage).toBe("spec");
  });

  it("文件路径展开为嵌套目录树，目录不可选择", () => {
    const tree = buildWorkshopArtifactTree({
      ...baseInput,
      files: ["SKILL.md", "src/utils/helper.py", "src/main.py", "binary.png"],
      furthestNode: "review",
    });
    const artifacts = tree.find((node) => node.id === "artifacts")!;
    expect(artifacts.children?.map((n) => n.id)).toEqual([
      "dir:src",
      "file:binary.png",
      "file:SKILL.md",
    ]);
    const srcDir = findArtifactNode(tree, "dir:src")!;
    expect(srcDir.kind).toBe("directory");
    expect(srcDir.selectable).toBe(false);
    expect(srcDir.children?.map((n) => n.id)).toEqual(["dir:src/utils", "file:src/main.py"]);
    expect(findArtifactNode(tree, "file:src/utils/helper.py")?.label).toBe("helper.py");
  });

  it("文件节点生成即解锁：selectable 不受阶段门控，editable 仍门控", () => {
    // 用户 2026-12-15 决定：文件既然已经生成，任何阶段都该能点开看；
    // 查看不绑流程阶段，编辑权限仍只在 review 解锁后放开。
    const locked = buildWorkshopArtifactTree({
      ...baseInput,
      files: ["SKILL.md"],
      furthestNode: "spec",
    });
    expect(findArtifactNode(locked, "file:SKILL.md")?.selectable).toBe(true);
    expect(findArtifactNode(locked, "file:SKILL.md")?.editable).toBe(false);

    const unlocked = buildWorkshopArtifactTree({
      ...baseInput,
      files: ["SKILL.md"],
      furthestNode: "review",
    });
    expect(findArtifactNode(unlocked, "file:SKILL.md")?.selectable).toBe(true);
    expect(findArtifactNode(unlocked, "file:SKILL.md")?.editable).toBe(true);
  });

  it("Agent Template 任务出现虚拟模板节点，普通任务没有", () => {
    const templateTree = buildWorkshopArtifactTree({
      ...baseInput,
      kind: "agent_template",
      furthestNode: "review",
    });
    expect(findArtifactNode(templateTree, "artifact:agent-template")).not.toBeNull();

    const fileTree = buildWorkshopArtifactTree({ ...baseInput, furthestNode: "review" });
    expect(findArtifactNode(fileTree, "artifact:agent-template")).toBeNull();
  });

  it("Markdown 标记为 markdown/editable；常见文本标记为 text；未知扩展不可编辑", () => {
    const tree = buildWorkshopArtifactTree({
      ...baseInput,
      files: ["SKILL.md", "script.py", "conf.yaml", "data.bin", "image.png"],
      furthestNode: "review",
    });
    expect(findArtifactNode(tree, "file:SKILL.md")?.format).toBe("markdown");
    expect(findArtifactNode(tree, "file:SKILL.md")?.editable).toBe(true);
    expect(findArtifactNode(tree, "file:script.py")?.format).toBe("text");
    expect(findArtifactNode(tree, "file:conf.yaml")?.format).toBe("text");
    expect(findArtifactNode(tree, "file:data.bin")?.format).toBe("unknown");
    expect(findArtifactNode(tree, "file:data.bin")?.editable).toBeFalsy();
    expect(artifactFormat("noext")).toBe("unknown");
    expect(artifactFormat(".md")).toBe("unknown");
  });

  it("section/directory/empty 不可选择", () => {
    const tree = buildWorkshopArtifactTree(baseInput);
    for (const node of tree) expect(node.selectable).toBe(false);
    expect(findArtifactNode(tree, "artifact:empty")?.selectable).toBe(false);
    expect(findArtifactNode(tree, "artifact:empty")?.kind).toBe("empty");
  });

  it("validation/testing/delivery 对象受各自阶段门控", () => {
    const early = buildWorkshopArtifactTree(baseInput);
    expect(findArtifactNode(early, "validation:current")?.selectable).toBe(false);
    expect(findArtifactNode(early, "testing:trace")?.selectable).toBe(false);
    expect(findArtifactNode(early, "delivery:summary")?.selectable).toBe(false);

    const late = buildWorkshopArtifactTree({
      ...baseInput,
      currentNode: "delivery",
      furthestNode: "delivery",
    });
    expect(findArtifactNode(late, "validation:current")?.selectable).toBe(true);
    expect(findArtifactNode(late, "testing:trace")?.selectable).toBe(true);
    expect(findArtifactNode(late, "delivery:summary")?.selectable).toBe(true);
  });
});

describe("defaultArtifactForNode", () => {
  it("requirements/spec 默认 spec:current；generation 默认 validation:current", () => {
    expect(defaultArtifactForNode("requirements", "skill", [])).toBe("spec:current");
    expect(defaultArtifactForNode("spec", "skill", [])).toBe("spec:current");
    expect(defaultArtifactForNode("generation", "skill", [])).toBe("validation:current");
  });

  it("review：模板任务默认 agent-template，普通任务默认第一个文件，没文件为 empty", () => {
    expect(defaultArtifactForNode("review", "agent_template", ["SKILL.md"])).toBe(
      "artifact:agent-template",
    );
    expect(defaultArtifactForNode("review", "skill", ["SKILL.md", "other.md"])).toBe(
      "file:SKILL.md",
    );
    expect(defaultArtifactForNode("review", "skill", [])).toBe("artifact:empty");
  });

  it("testing 默认 testing:trace；delivery 默认 delivery:summary", () => {
    expect(defaultArtifactForNode("testing", "skill", [])).toBe("testing:trace");
    expect(defaultArtifactForNode("delivery", "skill", [])).toBe("delivery:summary");
  });
});

describe("findArtifactNode", () => {
  it("嵌套路径能找到叶子", () => {
    const tree = buildWorkshopArtifactTree({
      ...baseInput,
      files: ["src/helper.py"],
      furthestNode: "review",
    });
    expect(findArtifactNode(tree, "file:src/helper.py")?.label).toBe("helper.py");
  });

  it("找不到返回 null", () => {
    expect(findArtifactNode(buildWorkshopArtifactTree(baseInput), "nope")).toBeNull();
  });
});
