// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import type { WorkshopArtifactKind, WorkshopNodeKey } from "./workshop-nodes";

export const WORKSHOP_ARTIFACT_SECTIONS = [
  "spec",
  "artifacts",
  "validation",
  "testing",
  "delivery",
] as const;

export type WorkshopArtifactSection = (typeof WORKSHOP_ARTIFACT_SECTIONS)[number];

export type WorkshopArtifactNodeKind =
  | "section"
  | "directory"
  | "spec"
  | "file"
  | "agent-template"
  | "validation"
  | "testing"
  | "delivery"
  | "empty";

/** 文件预览形态：markdown 单独渲染，其他常见文本用源码预览，其余未知。 */
export type WorkshopArtifactFormat = "markdown" | "text" | "unknown";

export interface WorkshopArtifactNode {
  id: string;
  /** 文件/目录等真实名字。 */
  label?: string;
  /** 虚拟节点走 i18n。 */
  labelKey?: string;
  kind: WorkshopArtifactNodeKind;
  section: WorkshopArtifactSection;
  /** 点击后应切到哪个节点。 */
  stage?: WorkshopNodeKey;
  format?: WorkshopArtifactFormat;
  path?: string;
  selectable: boolean;
  /** 第一版只用于文本文件内容编辑。 */
  editable?: boolean;
  children?: WorkshopArtifactNode[];
}

const TEXT_EXTENSIONS = new Set([
  "py",
  "yaml",
  "yml",
  "json",
  "txt",
  "toml",
  "cfg",
  "ini",
  "csv",
  "ts",
  "js",
  "mjs",
  "cjs",
  "vue",
  "sh",
  "html",
  "css",
]);

/** Markdown → markdown；常见文本扩展 → text；其余 → unknown。 */
export function artifactFormat(path: string): WorkshopArtifactFormat {
  const dot = path.lastIndexOf(".");
  if (dot <= 0) return "unknown";
  const extension = path.slice(dot + 1).toLowerCase();
  if (extension === "md" || extension === "markdown") return "markdown";
  return TEXT_EXTENSIONS.has(extension) ? "text" : "unknown";
}

function sectionNode(
  id: string,
  labelKey: string,
  children: WorkshopArtifactNode[],
): WorkshopArtifactNode {
  return {
    id,
    labelKey,
    kind: "section",
    section: id as WorkshopArtifactSection,
    selectable: false,
    children,
  };
}

function leafNode(
  id: string,
  labelKey: string,
  kind: WorkshopArtifactNodeKind,
  section: WorkshopArtifactSection,
  stage: WorkshopNodeKey,
  selectable: boolean,
): WorkshopArtifactNode {
  return { id, labelKey, kind, section, stage, selectable };
}

/** spec:current 的归属节点按任务实际进度动态给：requirements 阶段也在 requirements 下可用。 */
function specStage(currentNode: WorkshopNodeKey): WorkshopNodeKey {
  const order: WorkshopNodeKey[] = ["requirements", "spec"];
  return order.includes(currentNode) ? currentNode : "spec";
}

/** 把文件路径列表展开为嵌套目录树；目录节点不可作为对象打开。 */
function buildFileTree(
  files: readonly string[],
  unlocked: WorkshopNodeKey,
): WorkshopArtifactNode[] {
  const root: WorkshopArtifactNode[] = [];
  // 同一路径只保留第一个；目录占位用 path+"|" 避免与同名文件 id 相撞。
  const findOrCreateDir = (nodes: WorkshopArtifactNode[], name: string, dirPath: string) => {
    const existing = nodes.find((n) => n.kind === "directory" && n.label === name);
    if (existing) return existing;
    const created: WorkshopArtifactNode = {
      id: `dir:${dirPath}`,
      label: name,
      kind: "directory",
      section: "artifacts",
      selectable: false,
      children: [],
    };
    nodes.push(created);
    return created;
  };
  for (const path of files) {
    const segments = path.split("/").filter(Boolean);
    if (segments.length === 0) continue;
    let level = root;
    let dirPath = "";
    for (let i = 0; i < segments.length - 1; i++) {
      dirPath = dirPath ? `${dirPath}/${segments[i]}` : segments[i];
      level = findOrCreateDir(level, segments[i], dirPath).children!;
    }
    const name = segments[segments.length - 1];
    if (level.some((n) => n.kind === "file" && n.path === path)) continue;
    level.push({
      id: `file:${path}`,
      label: name,
      kind: "file",
      section: "artifacts",
      // stage 只作归属标记（决定何时可编辑、预览横幅何时出现），不再用于门控查看：
      // 文件既然已经生成，任何阶段都该能点开看。
      stage: "review",
      path,
      format: artifactFormat(path),
      selectable: true,
      editable:
        (artifactFormat(path) === "markdown" || artifactFormat(path) === "text") &&
        nodeUnlocked("review", unlocked),
    });
  }
  sortTree(root);
  return root;
}

function sortTree(nodes: WorkshopArtifactNode[]) {
  nodes.sort((left, right) => {
    // 目录先于文件，同级按名字：和常见文件树一致。
    const kindRank = (n: WorkshopArtifactNode) => (n.kind === "directory" ? 0 : 1);
    return (
      kindRank(left) - kindRank(right) ||
      (left.label ?? left.id).localeCompare(right.label ?? right.id)
    );
  });
  for (const node of nodes) if (node.children) sortTree(node.children);
}

export interface WorkshopArtifactTreeInput {
  /** 任务产出的文件路径（来自 derived.artifacts.files）。 */
  files: readonly string[];
  /** 任务类型：模板类任务出现虚拟模板节点。 */
  kind: WorkshopArtifactKind;
  /** 任务实际推进到的节点：决定 spec:current 的归属和各阶段门控。 */
  currentNode: WorkshopNodeKey;
  /** 用户在流程上已到过的最远节点：门控可查看范围（含）。 */
  furthestNode: WorkshopNodeKey;
}

const NODE_ORDER: WorkshopNodeKey[] = [
  "requirements",
  "spec",
  "generation",
  "review",
  "testing",
  "delivery",
];

function nodeUnlocked(viewing: WorkshopNodeKey, furthest: WorkshopNodeKey): boolean {
  return NODE_ORDER.indexOf(viewing) <= NODE_ORDER.indexOf(furthest);
}

/**
 * 归一化五个逻辑分区的产物树。阶段门控在这里算好 selectable：
 * 树组件只照此禁用，不理解阶段语义。
 */
export function buildWorkshopArtifactTree(
  input: WorkshopArtifactTreeInput,
): WorkshopArtifactNode[] {
  const specChildren: WorkshopArtifactNode[] = [
    {
      id: "spec:current",
      labelKey: "workshop.ide.currentSpec",
      kind: "spec",
      section: "spec",
      // requirements 阶段的例外：需求阶段 Spec 正在成形，不能被自己的门控禁用。
      stage: specStage(input.currentNode),
      selectable: true,
    },
  ];

  const artifactChildren: WorkshopArtifactNode[] = buildFileTree(input.files, input.furthestNode);
  if (input.kind === "agent_template" || input.kind === "app") {
    artifactChildren.unshift({
      id: "artifact:agent-template",
      labelKey: "workshop.ide.agentTemplate",
      kind: "agent-template",
      section: "artifacts",
      stage: "review",
      // 与文件同一规则：产物一旦存在就全程可查看，stage 只作归属标记。
      selectable: true,
    });
  }
  if (artifactChildren.length === 0) {
    artifactChildren.push({
      id: "artifact:empty",
      labelKey: "workshop.ide.emptyArtifacts",
      kind: "empty",
      section: "artifacts",
      selectable: false,
    });
  }

  const validationChildren: WorkshopArtifactNode[] = [
    leafNode(
      "validation:current",
      "workshop.ide.validation",
      "validation",
      "validation",
      "generation",
      nodeUnlocked("generation", input.furthestNode),
    ),
  ];

  const testingChildren: WorkshopArtifactNode[] = [
    leafNode(
      "testing:trace",
      "workshop.ide.testingTrace",
      "testing",
      "testing",
      "testing",
      nodeUnlocked("testing", input.furthestNode),
    ),
  ];

  const deliveryChildren: WorkshopArtifactNode[] = [
    leafNode(
      "delivery:summary",
      "workshop.ide.deliverySummary",
      "delivery",
      "delivery",
      "delivery",
      nodeUnlocked("delivery", input.furthestNode),
    ),
  ];

  return [
    sectionNode("spec", "workshop.ide.sections.spec", specChildren),
    sectionNode("artifacts", "workshop.ide.sections.artifacts", artifactChildren),
    sectionNode("validation", "workshop.ide.sections.validation", validationChildren),
    sectionNode("testing", "workshop.ide.sections.testing", testingChildren),
    sectionNode("delivery", "workshop.ide.sections.delivery", deliveryChildren),
  ];
}

/** 在整棵树里按 id 找节点。 */
export function findArtifactNode(
  nodes: readonly WorkshopArtifactNode[],
  id: string,
): WorkshopArtifactNode | null {
  for (const node of nodes) {
    if (node.id === id) return node;
    if (node.children) {
      const found = findArtifactNode(node.children, id);
      if (found) return found;
    }
  }
  return null;
}

/**
 * 各节点的默认对象。树还没有用户主动选中时（刚切节点/换任务），中间工作区
 * 落到当前节点的默认对象上。
 */
export function defaultArtifactForNode(
  key: WorkshopNodeKey,
  kind: WorkshopArtifactKind,
  files: readonly string[],
): string {
  switch (key) {
    case "requirements":
    case "spec":
      return "spec:current";
    case "generation":
      return files.length > 0 ? `file:${files[0]}` : "validation:current";
    case "review":
      if (kind === "agent_template" || kind === "app") return "artifact:agent-template";
      return files.length > 0 ? `file:${files[0]}` : "artifact:empty";
    case "testing":
      return "testing:trace";
    case "delivery":
      return "delivery:summary";
  }
}
