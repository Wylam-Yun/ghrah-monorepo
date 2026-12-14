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

  it("未解锁的叶子对象禁用并带提示；目录仍可折叠", async () => {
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
    expect(file.attributes("disabled")).toBeDefined();
    expect(file.attributes("title")).toBeTruthy();
    expect(rowByText(wrapper, "Artifacts").attributes("disabled")).toBeUndefined();
  });
});
