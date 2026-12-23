// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

export const WORKSHOP_NODE_KEYS = [
  "requirements",
  "spec",
  "generation",
  "review",
  "testing",
  "delivery",
] as const;

export type WorkshopNodeKey = (typeof WORKSHOP_NODE_KEYS)[number];
export type WorkshopArtifactKind = "skill" | "operation" | "agent_template" | "app";

export interface WorkshopNodeDefinition {
  key: WorkshopNodeKey;
  order: number;
  /** SKILL.md \u4e2d Skill/Operation \u5206\u652f\u6216\u5171\u7528\u8282\u7684\u5b8c\u6574\u6807\u9898\u884c。 */
  skillSection: string;
  /** Agent Template \u5206\u652f\u6807\u9898\u4e0e\u9ed8\u8ba4\u5206\u652f\u4e0d\u540c\u7684\u65f6\u5019\u5355\u5217。 */
  templateSection?: string;
  /** \u8be5\u8282\u70b9\u8de8\u7c7b\u578b\u4f1a\u51fa\u73b0\u7684\u5de5\u5177\u5168\u96c6；\u7cbe\u786e\u5230\u5206\u652f\u65f6\u7528 branchTools。 */
  tools: string[];
  branchTools: Partial<Record<WorkshopArtifactKind, string[]>>;
  completion: string;
}

/**
 * \u80fd\u529b\u5de5\u574a\u516d\u8282\u70b9\u7684\u5355\u4e00\u58f0\u660e\u6e90。
 *
 * `skillSection`/`templateSection` \u4fdd\u5b58 SKILL.md \u7684\u5b8c\u6574\u6807\u9898\u884c（\u542b Markdown
 * \u4e95\u53f7），\u4e00\u81f4\u6027\u6d4b\u8bd5\u6309\u539f\u5b57\u7b26\u4e32\u56de\u67e5，\u4e0d\u80fd\u53ea\u5199\u4e0d\u5e26\u5c42\u7ea7\u7684\u524d\u7f00。
 */
export const WORKSHOP_NODES: WorkshopNodeDefinition[] = [
  {
    key: "requirements",
    order: 1,
    skillSection: "## \u8282\u70b9 1 \u9700\u6c42",
    tools: [],
    branchTools: { skill: [], operation: [], agent_template: [], app: [] },
    completion: "first-ghrah-spec-block",
  },
  {
    key: "spec",
    order: 2,
    skillSection: "## \u8282\u70b9 2 Spec → \u505c\u6b62\u70b9 ②",
    tools: ["author_template"],
    branchTools: { skill: [], operation: [], agent_template: ["author_template"], app: [] },
    completion: "user-confirms-spec",
  },
  {
    key: "generation",
    order: 3,
    skillSection: "## \u8282\u70b9 3 \u751f\u6210\u4e0e\u6821\u9a8c",
    tools: [
      "create_draft",
      "author_skill",
      "author_operation",
      "author_template",
      "build_package",
      "validate_artifact",
    ],
    branchTools: {
      skill: ["create_draft", "author_skill", "build_package", "validate_artifact"],
      operation: ["create_draft", "author_operation", "build_package", "validate_artifact"],
      agent_template: ["author_template"],
      app: ["author_template", "build_package"],
    },
    completion: "validation-passed",
  },
  {
    key: "review",
    order: 4,
    skillSection:
      "## \u8282\u70b9 4 \u4e0a\u7ebf → \u505c\u6b62\u70b9 ③（\u6a21\u677f\u4ea7\u7269\uff1a③ ④）",
    tools: ["install_package", "save_template", "instantiate_agent"],
    branchTools: {
      skill: ["install_package"],
      operation: ["install_package"],
      agent_template: ["save_template", "instantiate_agent"],
      app: ["save_template", "instantiate_agent"],
    },
    completion: "install-or-instantiate-succeeded",
  },
  {
    key: "testing",
    order: 5,
    skillSection: "## \u8282\u70b9 5 \u73af\u5883\u6d4b\u8bd5",
    tools: ["read_trace", "room_inspect", "update_template", "recreate_agent"],
    branchTools: {
      skill: ["read_trace", "room_inspect", "update_template", "recreate_agent"],
      operation: ["read_trace", "room_inspect", "update_template", "recreate_agent"],
      agent_template: ["read_trace", "room_inspect", "update_template", "recreate_agent"],
      app: ["read_trace", "room_inspect", "update_template", "recreate_agent"],
    },
    completion: "user-finishes-testing",
  },
  {
    key: "delivery",
    order: 6,
    skillSection: "## \u8282\u70b9 6 \u4ea4\u4ed8",
    tools: [],
    branchTools: { skill: [], operation: [], agent_template: [], app: [] },
    completion: "user-finishes-delivery",
  },
];

export function workshopNode(key: WorkshopNodeKey): WorkshopNodeDefinition {
  const node = WORKSHOP_NODES.find((item) => item.key === key);
  if (!node) throw new Error(`unknown workshop node: ${key}`);
  return node;
}
