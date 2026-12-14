// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

// @vitest-environment happy-dom

import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";

import WorkshopArtifactTree from "./workshop-artifact-tree.vue";
import { buildWorkshopArtifactTree } from "./workshop-artifacts";

function treeWithFiles(files: string[]) {
  return buildWorkshopArtifactTree({
    files,
    kind: "skill",
    currentNode: "review",
    furthestNode: "review",
  });
}

function rowByText(wrapper: ReturnType<typeof mount>, text: string) {
  const row = wrapper.findAll(".workshop-artifact-row").find((item) => item.text().includes(text));
  if (!row) throw new Error(`artifact row "${text}" not found`);
  return row;
}

describe("WorkshopArtifactTree", () => {
  it("目录折叠状态是响应式的，且树数据重建后按节点 id 保留", async () => {
    const wrapper = mount(WorkshopArtifactTree, {
      props: { nodes: treeWithFiles(["src/a.py", "src/b.py"]), selectedId: "" },
    });

    expect(
      wrapper.findAll(".workshop-artifact-row").some((row) => row.text().includes("a.py")),
    ).toBe(true);
    await rowByText(wrapper, "src").trigger("click");
    expect(
      wrapper.findAll(".workshop-artifact-row").some((row) => row.text().includes("a.py")),
    ).toBe(false);

    // 构造 Agent 继续写文件后父组件会重建整棵 nodes；dir:src 的收起状态不能丢。
    await wrapper.setProps({ nodes: treeWithFiles(["src/a.py", "src/b.py", "src/new.py"]) });
    expect(
      wrapper.findAll(".workshop-artifact-row").some((row) => row.text().includes("new.py")),
    ).toBe(false);

    await rowByText(wrapper, "src").trigger("click");
    expect(
      wrapper.findAll(".workshop-artifact-row").some((row) => row.text().includes("new.py")),
    ).toBe(true);
  });

  it("文件叶子生成即解锁不受门控；阶段别名叶子未解锁仍禁用并带提示", async () => {
    // 用户 2026-12-15 决定：文件一旦生成任何阶段都可点开查看（查看不绑流程）；
    // validation/testing/delivery 是阶段别名而非文件，仍按各自阶段门控。
    const locked = buildWorkshopArtifactTree({
      files: ["SKILL.md"],
      kind: "skill",
      currentNode: "spec",
      furthestNode: "spec",
    });
    const wrapper = mount(WorkshopArtifactTree, {
      props: { nodes: locked, selectedId: "" },
    });
    const file = rowByText(wrapper, "SKILL.md");
    expect(file.attributes("disabled")).toBeUndefined();
    // 叶子文案 "Generation and validation"（小写 v），与分区标题 "Validation" 区分。
    const validation = rowByText(wrapper, "Generation and validation");
    expect(validation.attributes("disabled")).toBeDefined();
    expect(validation.attributes("title")).toBeTruthy();
    expect(rowByText(wrapper, "Artifacts").attributes("disabled")).toBeUndefined();
  });
});
