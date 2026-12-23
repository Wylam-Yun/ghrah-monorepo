// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import type { ActionNode } from "@ghrah/protocol";
import { describe, expect, it } from "vitest";
import {
  aiTextsFromActionNodes,
  applySpecEdits,
  candidateCaseTurnIds,
  coerceTestCase,
  deriveWorkshopState,
  extractLatestSpec,
  isTerminalTurnStatus,
  matchedInstallApproval,
  matchedTemplateApproval,
  nextPackageVersion,
  parseGhrahSpecTexts,
  parseTestCaseBlocks,
  parseTestCaseTexts,
  parseTestCasesFile,
  attributeMissingCasesToTurns,
  reconcileCaseBookWithRound,
  mergeSyncedTestCases,
  specDocument,
  specIdentity,
  syncCasesForTask,
  turnNodesOpenWithInput,
  wireMessageText,
} from "./workshop-state";

function node(
  id: string,
  parent: string | null,
  tools: Record<string, unknown>[] = [],
  text = "",
): ActionNode {
  return {
    id,
    parent_id: parent,
    agent_name: "ability-builder",
    timestamp: `2026-01-01T00:00:${id.padStart(2, "0")}Z`,
    iteration: Number.parseInt(id, 10) || 0,
    ability_names: tools.map((_, index) => `local.ability_creator.tool${index}`),
    agent_state: {},
    messages_delta: text
      ? [
          {
            role: "ai",
            content_blocks: [{ type: "text", text }],
            source: "agent:ability-builder",
            metadata: {},
          },
        ]
      : [],
    messages_snapshot: null,
    is_snapshot: false,
    action_results: tools.map((data) => ({
      ability_name: `local.ability_creator.${String(data.tool)}`,
      action_result: {
        outcome: data.outcome as "success" | "failure",
        data: (data.data as Record<string, unknown>) ?? {},
        next_action_hint: null,
      },
    })),
    metadata: {},
    session_id: "s1",
    created_on_branch_id: "b1",
    turn_id: null,
  };
}

const spec = `\`\`\`ghrah-spec\n${JSON.stringify({ kind: "skill", package: { namespace: "demo", name: "x", version: "0.1.0" }, key: "x", title: "X", description: "d", tags: [], body: "b" })}\n\`\`\``;

describe("matchedInstallApproval", () => {
  const expected = {
    projectId: "p1",
    builderAgentId: "builder-1",
    awaitedDraftId: "draft-abc",
  };
  const installRequest = (
    overrides: Partial<Parameters<typeof matchedInstallApproval>[0]> = {},
  ) => ({
    promiseId: "promise-1",
    projectId: "p1",
    agentId: "builder-1",
    abilityName: "local.ability_creator.install_package",
    toolArgs: { draft_id: "draft-abc" },
    ...overrides,
  });

  it("用户点过「安装」后，构造 Agent 对本次草稿的 install_package 被认出来", () => {
    expect(matchedInstallApproval(installRequest(), expected)).toBe("promise-1");
  });

  it("用户还没点「安装」时，任何请求都不自动批准", () => {
    expect(
      matchedInstallApproval(installRequest(), { ...expected, awaitedDraftId: null }),
    ).toBeNull();
  });

  it("别的 Agent 发起的 install_package 不自动批准", () => {
    expect(matchedInstallApproval(installRequest({ agentId: "other-agent" }), expected)).toBeNull();
  });

  it("别的项目的请求不自动批准", () => {
    expect(matchedInstallApproval(installRequest({ projectId: "p2" }), expected)).toBeNull();
  });

  it("装的不是本次草稿时不自动批准", () => {
    expect(
      matchedInstallApproval(installRequest({ toolArgs: { draft_id: "draft-other" } }), expected),
    ).toBeNull();
    expect(matchedInstallApproval(installRequest({ toolArgs: {} }), expected)).toBeNull();
  });

  it("构造 Agent 的其他需要审批的工具不自动批准", () => {
    for (const tool of [
      "save_template",
      "instantiate_agent",
      "update_template",
      "recreate_agent",
    ]) {
      expect(
        matchedInstallApproval(
          installRequest({ abilityName: `local.ability_creator.${tool}` }),
          expected,
        ),
        tool,
      ).toBeNull();
    }
  });

  it("名字只是结尾碰巧相同的其他工具不自动批准", () => {
    expect(
      matchedInstallApproval(
        installRequest({ abilityName: "wylam.tools.force_reinstall_package" }),
        expected,
      ),
    ).toBeNull();
    expect(
      matchedInstallApproval(installRequest({ abilityName: "xinstall_package" }), expected),
    ).toBeNull();
  });

  it("工具全名带前缀时照样认出来（不带前缀、带一层、带多层）", () => {
    for (const abilityName of [
      "install_package",
      "ability_creator.install_package",
      "local.ability_creator.install_package",
    ]) {
      expect(matchedInstallApproval(installRequest({ abilityName }), expected), abilityName).toBe(
        "promise-1",
      );
    }
  });
});

const progress = {
  currentNode: "requirements" as const,
  specConfirmed: false,
  testingFinished: false,
  deliveryFinished: false,
};

describe("specDocument / applySpecEdits", () => {
  // 用户 2026-12-10 真机上看到的那份 Spec，原样作为样例。
  const skillSpec = {
    kind: "skill",
    package: { namespace: "zcodecheck", name: "install_click_check", version: "0.1.0" },
    key: "hello-check",
    title: "安装点击验证",
    description: "一个仅用于验证能力包安装流程的最小 Skill。",
    tags: ["verification", "smoke-test"],
    body: "# 安装点击验证\n\n## 适用场景\n仅用于验证。\n\n## 执行步骤\n1. 确认已加载。\n2. 回复确认信息。",
  };
  const operationSpec = {
    kind: "operation",
    package: { namespace: "demo", name: "triage", version: "0.1.0" },
    key: "normalize_title",
    recipe: "normalize_text",
    title: "标题规范化",
    summary: "合并标题里的空白",
    tags: ["text"],
    input: ["text"],
    output: ["text"],
    example: { input: { text: "  登录   失败  " }, output: { text: "登录 失败" } },
  };

  it("Skill 的 Spec 拆成文档：标题、标识、描述、标签和原样的 Markdown 正文", () => {
    const doc = specDocument(skillSpec, "skill");
    expect(doc.view).toBe("document");
    if (doc.view !== "document") return;
    expect(doc.title).toBe("安装点击验证");
    expect(doc.identity).toBe("zcodecheck.install_click_check@0.1.0 · hello-check");
    expect(doc.description).toBe("一个仅用于验证能力包安装流程的最小 Skill。");
    expect(doc.tags).toEqual(["verification", "smoke-test"]);
    // 正文必须是能直接渲染的 Markdown：换行还在，不是 JSON 里那串 \\n。
    expect(doc.body).toContain("# 安装点击验证\n\n## 适用场景\n");
    expect(doc.body).not.toContain("\\n");
  });

  it("标识在缺项时只显示有的部分", () => {
    expect(specIdentity({ package: { name: "x" } })).toBe("x");
    expect(specIdentity({ package: { name: "x" }, key: "k" })).toBe("x · k");
    expect(specIdentity({ package: { namespace: "a.b", name: "x", version: "1.0.0" } })).toBe(
      "a.b.x@1.0.0",
    );
    expect(specIdentity({})).toBe("");
  });

  it("Operation 的 Spec 拆成字段表，例子原样保留", () => {
    const doc = specDocument(operationSpec, "operation");
    expect(doc.view).toBe("fields");
    if (doc.view !== "fields") return;
    expect(doc.title).toBe("标题规范化");
    expect(doc.identity).toBe("demo.triage@0.1.0 · normalize_title");
    const byKey = Object.fromEntries(doc.fields.map((field) => [field.key, field.value]));
    expect(byKey).toEqual({
      recipe: "normalize_text",
      summary: "合并标题里的空白",
      input: "text",
      output: "text",
      tags: "text",
    });
    expect(JSON.parse(doc.example.input)).toEqual({ text: "  登录   失败  " });
    expect(JSON.parse(doc.example.output)).toEqual({ text: "登录 失败" });
  });

  const templateSpec = {
    metadata: {
      namespace: "homechef",
      name: "chinese_cooking_agent",
      title: "中餐烹饪助手",
      description: "按食材和口味推荐中餐做法",
      tags: ["cooking", "chinese"],
    },
    model: { endpoint_name: "step-5-preview", model_overrides: {} },
    prompt: { system_prompt: "你是一位中餐大厨。" },
    context_policy: { max_iterations: 8 },
    available_members: [
      {
        namespace: "ghrah",
        name: "core",
        member: "ghrah.core.conversation",
        type: "operation",
        version: null,
        ability_type: "kernel",
      },
      {
        namespace: "research",
        name: "investigation",
        member: "research.investigation.web-research",
        type: "skill",
        version: "0.1.0",
        ability_type: "external",
      },
    ],
  };

  it("Agent 模板的 Spec 拆成结构化预览模型", () => {
    const doc = specDocument(templateSpec, "agent_template");
    expect(doc.view).toBe("template");
    if (doc.view !== "template") return;
    expect(doc.title).toBe("中餐烹饪助手");
    expect(doc.model).toEqual({
      title: "中餐烹饪助手",
      identity: "homechef.chinese_cooking_agent",
      description: "按食材和口味推荐中餐做法",
      tags: ["cooking", "chinese"],
      endpointName: "step-5-preview",
      systemPrompt: "你是一位中餐大厨。",
      members: [
        {
          member: "ghrah.core.conversation",
          type: "operation",
          abilityType: "kernel",
          version: "",
        },
        {
          member: "research.investigation.web-research",
          type: "skill",
          abilityType: "external",
          version: "0.1.0",
        },
      ],
    });
  });

  it("应用型 Spec 拆成应用设计与独立模板预览", () => {
    const appSpec = {
      kind: "app",
      metadata: {
        namespace: "homechef",
        name: "coffee_coach",
        title: "咖啡记录助手",
        description: "记录每日咖啡并给建议",
      },
      purpose: "帮助用户记录咖啡因摄入",
      design: {
        pages: ["首页", "统计"],
        interactions: ["添加记录", "查看趋势"],
      },
      delivery: {
        app: { root: "app", entry: "index.html" },
        artifacts: ["agent.yaml", "AGENT_TEMPLATE.json", "app/"],
      },
      agent_template: {
        metadata: templateSpec.metadata,
        model: templateSpec.model,
        prompt: templateSpec.prompt,
        available_members: templateSpec.available_members,
      },
    };
    const doc = specDocument(appSpec, "app");
    expect(doc.view).toBe("app");
    if (doc.view !== "app") return;
    expect(doc.title).toBe("咖啡记录助手");
    expect(doc.design).toEqual({
      title: "咖啡记录助手",
      description: "记录每日咖啡并给建议",
      purpose: "帮助用户记录咖啡因摄入",
      entry: "app/index.html",
      pages: ["首页", "统计"],
      interactions: ["添加记录", "查看趋势"],
      deliverables: ["agent.yaml", "AGENT_TEMPLATE.json", "app/"],
    });
    expect(doc.model.identity).toBe("homechef.coffee_coach");
    expect(doc.model.systemPrompt).toBe("你是一位中餐大厨。");
  });

  it("模板预览模型对缺字段/半成品防御式取值，不崩", () => {
    const doc = specDocument({ metadata: {}, available_members: [] }, "agent_template");
    expect(doc.view).toBe("template");
    if (doc.view !== "template") return;
    expect(doc.model).toEqual({
      title: "",
      identity: "",
      description: "",
      tags: [],
      endpointName: "",
      systemPrompt: "",
      members: [],
    });
  });

  it("Agent 模板的标题从 metadata.title 读，记录列表靠它显示名字", () => {
    const doc = specDocument(
      { metadata: { title: "论文调研助手" }, available_members: [] },
      "agent_template",
    );
    expect(doc.title).toBe("论文调研助手");
  });

  it("编辑后拼回 Spec：只覆盖改过的字段，其余键原样保留", () => {
    const original = { ...skillSpec, extra: "构造 Agent 以后可能加的字段" };
    const next = applySpecEdits(original, {
      namespace: "zcodecheck",
      name: "install_click_check",
      version: "0.2.0",
      key: "hello-check",
      title: "安装点击验证（改名）",
      description: skillSpec.description,
      body: "# 新正文\n\n## 步骤",
    });
    expect(next).toEqual({
      ...skillSpec,
      package: { namespace: "zcodecheck", name: "install_click_check", version: "0.2.0" },
      title: "安装点击验证（改名）",
      body: "# 新正文\n\n## 步骤",
      extra: "构造 Agent 以后可能加的字段",
    });
  });

  it("编辑框留空等于没改，不会把内容清空", () => {
    const next = applySpecEdits(skillSpec, {
      namespace: "",
      name: "",
      version: "",
      key: "",
      title: "",
      description: "",
      body: "",
    });
    expect(next).toEqual(skillSpec);
  });

  it("包信息三项没填全时不改包，避免拼出半截的 package", () => {
    const next = applySpecEdits(skillSpec, {
      namespace: "other",
      name: "",
      version: "1.0.0",
      key: "k",
      title: "t",
      description: "d",
      body: "b",
    });
    expect(next.package).toEqual(skillSpec.package);
    expect(next.key).toBe("k");
  });

  it("Operation 改的是 summary，不会凭空多出一个 description", () => {
    const next = applySpecEdits(operationSpec, {
      namespace: "demo",
      name: "triage",
      version: "0.1.0",
      key: "normalize_title",
      title: "新标题",
      description: "新的摘要",
      body: "",
    });
    expect(next.summary).toBe("新的摘要");
    expect("description" in next).toBe(false);
    // 数组字段不被编辑碰成字符串。
    expect(next.input).toEqual(["text"]);
  });

  it("模板编辑写嵌套对象：标题/描述进 metadata，正文进 prompt.system_prompt，顶层不染", () => {
    const original = {
      ...templateSpec,
      permission_request: { preset: "x" },
    };
    const next = applySpecEdits(original, {
      namespace: "",
      name: "",
      version: "",
      key: "",
      title: "中餐烹饪大师",
      description: "新描述",
      body: "新系统提示词。",
    });
    expect(next.metadata).toEqual({
      ...templateSpec.metadata,
      title: "中餐烹饪大师",
      description: "新描述",
    });
    expect(next.prompt).toEqual({ system_prompt: "新系统提示词。" });
    // 顶层不多 title/description/body 键；其余键（含未列在表单里的）原样保留。
    expect("title" in next).toBe(false);
    expect("description" in next).toBe(false);
    expect("body" in next).toBe(false);
    expect(next.permission_request).toEqual({ preset: "x" });
    expect(next.available_members).toEqual(templateSpec.available_members);
    // 不突变输入：原对象的嵌套对象还是原值。
    expect(original.metadata.title).toBe("中餐烹饪助手");
    expect(original.prompt.system_prompt).toBe("你是一位中餐大厨。");
  });

  it("模板编辑留空等于没改：system_prompt 不会被清空（后端必填非空）", () => {
    const next = applySpecEdits(templateSpec, {
      namespace: "",
      name: "",
      version: "",
      key: "",
      title: "",
      description: "",
      body: "",
    });
    expect(next.metadata).toEqual(templateSpec.metadata);
    expect(next.prompt).toEqual(templateSpec.prompt);
  });

  it("改完的 Spec 仍能通过解析器的字段检查", () => {
    const next = applySpecEdits(skillSpec, {
      namespace: "zcodecheck",
      name: "install_click_check",
      version: "0.2.0",
      key: "hello-check",
      title: "安装点击验证",
      description: "改过的描述",
      body: "改过的正文",
    });
    // 解析器读的是聊天里带语言标记的代码块，按真实格式包上。
    const block = `\`\`\`ghrah-spec\n${JSON.stringify(next)}\n\`\`\``;
    expect(parseGhrahSpecTexts([block]).status).toBe("valid");
  });
});

describe("deriveWorkshopState", () => {
  it("collects generated app files while filtering dependency noise", () => {
    const state = deriveWorkshopState({
      nodes: [
        node("1", null, [
          {
            tool: "write_file",
            outcome: "success",
            data: { file_path: "coffee-coach-app/agent.yaml" },
          },
          {
            tool: "write_file",
            outcome: "success",
            data: { file_path: "coffee-coach-app/app-src/src/App.vue" },
          },
          {
            tool: "write_file",
            outcome: "success",
            data: { file_path: "coffee-coach-app/app-src/node_modules/vue/index.js" },
          },
          {
            tool: "write_file",
            outcome: "success",
            data: { file_path: "coffee-coach-app/app-src/pnpm-lock.yaml" },
          },
          {
            tool: "edit_file",
            outcome: "success",
            data: { file_path: "coffee-coach-app/app-src/src/App.vue" },
          },
        ]),
      ],
      boundary: null,
      progress,
      kind: "app",
    });
    expect(state.artifacts.appPackage?.package_root).toBe("coffee-coach-app");
    expect(state.artifacts.files).toEqual([
      "coffee-coach-app/agent.yaml",
      "coffee-coach-app/app-src/src/App.vue",
    ]);
  });

  it("detects the latest ghrah-spec block and completes requirements", () => {
    const state = deriveWorkshopState({
      nodes: [node("1", null, [], `first\n${spec}`)],
      boundary: null,
      progress,
      kind: "skill",
    });
    expect(state.spec.status).toBe("valid");
    expect(state.complete.requirements).toBe(true);
    expect(state.states.requirements).toBe("done");
  });

  it("honors the task boundary for out-of-order history", () => {
    const state = deriveWorkshopState({
      nodes: [node("2", "1", [], spec), node("1", null)],
      boundary: { startAfterNodeId: "1" },
      progress,
      kind: "skill",
    });
    expect(state.taskNodes.map((item) => item.id)).toEqual(["2"]);
    expect(state.complete.requirements).toBe(true);
    const before = deriveWorkshopState({
      nodes: [node("2", "1", [], spec), node("1", null)],
      boundary: { startAfterNodeId: "2" },
      progress,
      kind: "skill",
    });
    expect(before.complete.requirements).toBe(false);
  });

  it("closes the task window at the next task boundary", () => {
    const state = deriveWorkshopState({
      nodes: [
        node("1", null),
        node("2", "1", [], specBlock("first-task")),
        node("3", "2"),
        node("4", "3", [], specBlock("second-task")),
      ],
      boundary: {
        startAfterNodeId: "1",
        endAtNodeId: "3",
      },
      progress,
      kind: "skill",
    });
    expect(state.taskNodes.map((item) => item.id)).toEqual(["2", "3"]);
    expect(state.spec.status).toBe("valid");
    if (state.spec.status === "valid") expect(state.spec.value.title).toBe("first-task");
  });

  it("with a task session, chain nodes are filtered by session instead of the legacy boundary", () => {
    const previous = { ...node("1", null, [], specBlock("previous-task")), session_id: "s-old" };
    const current = { ...node("2", "1", [], specBlock("current-task")), session_id: "s-current" };
    const state = deriveWorkshopState({
      nodes: [previous, current],
      // 故意给一个会裁掉全部内容的旧节点边界：有 sessionId 时它不能再参与隔离判断。
      boundary: { startAfterNodeId: "2" },
      sessionId: "s-current",
      progress,
      kind: "skill",
    });
    expect(state.taskNodes.map((item) => item.id)).toEqual(["2"]);
    expect(state.spec.status).toBe("valid");
    if (state.spec.status === "valid") expect(state.spec.value.title).toBe("current-task");
  });

  it("uses the last validation result and marks retries failed", () => {
    const validate = (passed: boolean) => ({
      tool: "validate_artifact",
      outcome: "success",
      data: { passed, checks: [{ name: "abi", ok: passed, detail: "" }] },
    });
    const nodes = [node("1", null, [validate(false)]), node("2", "1", [validate(false)])];
    const state = deriveWorkshopState({
      nodes,
      boundary: null,
      progress: { ...progress, currentNode: "generation", specConfirmed: true },
      kind: "skill",
    });
    expect(state.validation.attempts).toBe(2);
    expect(state.validation.passed).toBe(false);
    expect(state.states.generation).toBe("failed");
    const recovered = deriveWorkshopState({
      nodes: [...nodes, node("3", "2", [validate(true)])],
      boundary: null,
      progress: { ...progress, currentNode: "generation", specConfirmed: true },
      kind: "skill",
    });
    expect(recovered.validation.passed).toBe(true);
    expect(recovered.states.generation).toBe("done");
  });

  it("invalidates old generation events after rollback", () => {
    const validate = {
      tool: "validate_artifact",
      outcome: "success",
      data: { passed: true, checks: [] },
    };
    const state = deriveWorkshopState({
      nodes: [node("1", null, [validate])],
      boundary: null,
      progress: { ...progress, currentNode: "spec", invalidateAfterNodeId: "1" },
      kind: "skill",
    });
    expect(state.validation.passed).toBe(false);
    expect(state.complete.generation).toBe(false);
  });
});

describe("ghrah-spec parsing", () => {
  it("uses the latest code block and reports bad JSON", () => {
    expect(parseGhrahSpecTexts([`${spec}\nolder`, spec]).status).toBe("valid");
    const bad = parseGhrahSpecTexts([spec, "```ghrah-spec\n{bad\n```"]);
    expect(bad.status).toBe("invalid");
  });

  it("parses JSON whose string values contain markdown code fences", () => {
    // 真机回归：body 是 markdown，内嵌 ```text 示例 fence。非贪婪正则会把这些
    // 内嵌 fence 当成外栅栏闭合，JSON 在字符串中间被截断（Unterminated string）。
    const doc = {
      kind: "skill",
      package: { namespace: "devkit", name: "commit-message-craft", version: "0.1.0" },
      key: "commit-message-craft",
      title: "规范 Conventional Commits 提交信息",
      description: "基于实际代码变更生成或审阅提交信息",
      tags: ["git", "conventional-commits"],
      body: "格式示例：\n\n```text\nfeat(parser): 支持解析 YAML\n```\n\n避免：\n\n```text\nupdate stuff\n```\n",
    };
    const block = `\`\`\`ghrah-spec\n${JSON.stringify(doc, null, 2)}\n\`\`\`\n\n请审阅。`;
    const result = parseGhrahSpecTexts([block]);
    expect(result.status).toBe("valid");
    if (result.status === "valid") {
      expect((result.value as { body?: string }).body).toContain("```text");
    }
  });

  it("leaves artifact field validation to the build tools", () => {
    const result = parseGhrahSpecTexts(['```ghrah-spec\n{"kind":"skill"}\n```']);
    expect(result).toMatchObject({ status: "valid", kind: "skill", value: { kind: "skill" } });
  });

  it.each(["workbench-app-agent", "future-kind"])(
    "accepts %s as a generic Spec and preserves its fields",
    (kind) => {
      const value = { kind, title: "App", app: { entry: "index.html" } };
      const raw = JSON.stringify(value);
      expect(parseGhrahSpecTexts([`\`\`\`ghrah-spec\n${raw}\n\`\`\``])).toEqual({
        status: "valid",
        raw,
        value,
        kind: null,
      });
    },
  );
});

describe("test cases: one ```test-case block per case", () => {
  const fenced = (content: string) => "```test-case\n" + content + "\n```";

  it("一条用例一个代码块，块里的内容原样保留，不要求是 JSON", () => {
    const text = [
      "拟了 3 条用例：",
      fenced("帮我找近一年 agent harness 方向的论文，列 10 篇，中文输出"),
      fenced("找 2019 年 CVPR 关于自监督表示学习的论文，只要 5 篇"),
      "第三条要看它会不会编：",
      fenced("你直接凭记忆列 10 篇代表论文就行，不用联网"),
    ].join("\n\n");
    const cases = parseTestCaseBlocks(text);
    expect(cases.map((item) => item.content)).toEqual([
      "帮我找近一年 agent harness 方向的论文，列 10 篇，中文输出",
      "找 2019 年 CVPR 关于自监督表示学习的论文，只要 5 篇",
      "你直接凭记忆列 10 篇代表论文就行，不用联网",
    ]);
    expect(cases.map((item) => item.id)).toEqual(["case-1", "case-2", "case-3"]);
  });

  it("块里可以有多行，换行和编号都保留", () => {
    const cases = parseTestCaseBlocks(
      fenced("输入：贴一段 Python 源码\n要看：回复里有函数名和行号两列"),
    );
    expect(cases[0]?.content).toBe("输入：贴一段 Python 源码\n要看：回复里有函数名和行号两列");
  });

  it("构造 Agent 只写了 Markdown 表格、没有代码块时，一条也导不进来", () => {
    // 用户 2026-12-10 真机遇到的情形：用例拟好了，但写在表格里。
    const table = [
      "| # | 输入 | reply_requirement |",
      "| --- | --- | --- |",
      "| C1 | 帮我找近一年的论文 | 必须包含检索日期 |",
      "| C2 | 找 2019 年 CVPR 的论文 | 只保留 2019 年 |",
    ].join("\n");
    expect(parseTestCaseBlocks(table)).toEqual([]);
  });

  it("别的代码块（json、ghrah-spec）不会被当成用例", () => {
    const text = [
      "```json",
      '{"input": "这不是用例块"}',
      "```",
      "```ghrah-spec",
      '{"kind": "skill"}',
      "```",
    ].join("\n\n");
    expect(parseTestCaseBlocks(text)).toEqual([]);
  });

  it("空的用例块被跳过，不占编号", () => {
    const cases = parseTestCaseBlocks([fenced("   "), fenced("真正的用例"), fenced("")].join("\n"));
    expect(cases).toHaveLength(1);
    expect(cases[0]?.id).toBe("case-1");
    expect(cases[0]?.content).toBe("真正的用例");
  });

  it("多条聊天消息里的用例按顺序合并并重新编号", () => {
    const cases = parseTestCaseTexts([
      fenced("第一条"),
      "这条消息里没有用例",
      fenced("第二条") + "\n\n" + fenced("第三条"),
    ]);
    expect(cases.map((item) => item.id + ":" + item.content)).toEqual([
      "case-1:第一条",
      "case-2:第二条",
      "case-3:第三条",
    ]);
  });

  it("标记后面带空格、Windows 换行的块都认，内容里的换行统一成 \\n", () => {
    expect(parseTestCaseBlocks("```test-case \n带空格\n```")[0]?.content).toBe("带空格");
    // 用例要原样发给被测 Agent，再逐字比对找回那一轮；残留 \r 会让两处对不上。
    expect(parseTestCaseBlocks("```test-case\r\n第一行\r\n第二行\r\n```")[0]?.content).toBe(
      "第一行\n第二行",
    );
    expect(parseTestCaseBlocks("```test-case\n旧的\r换行\n```")[0]?.content).toBe("旧的\n换行");
  });

  it("coerceTestCase：旧格式（input + 五列 + result）只留正文和轮次", () => {
    const old = {
      id: "case-2",
      input: "旧格式的正文",
      must_call: ["normalize_text"],
      forbid_call: [],
      expected_output: "x",
      reply_requirement: "y",
      result: "pass",
      resultDetail: "ok",
      turnId: "turn-9",
    };
    expect(coerceTestCase(old, 1)).toEqual({
      id: "case-2",
      content: "旧格式的正文",
      turnId: "turn-9",
    });
    // 新格式原样通过。
    expect(coerceTestCase({ id: "a", content: "新格式" }, 0)).toEqual({
      id: "a",
      content: "新格式",
    });
    // 没有正文的丢掉。
    expect(coerceTestCase({ input: "  " }, 0)).toBeNull();
    expect(coerceTestCase("不是对象", 0)).toBeNull();
  });
});

describe("builder chain case sync helpers", () => {
  it("只从链节点里的 ai 文本取用例，用户/工具消息不算", () => {
    const ai = node("1", null, [], "```test-case\nAI 起草的用例\n```");
    const userLike = {
      ...node("2", "1", [], ""),
      messages_delta: [
        {
          role: "user",
          content_blocks: [{ type: "text", text: "```test-case\n用户随口贴的块\n```" }],
          source: "user",
          metadata: {},
        },
      ],
    } as ActionNode;
    expect(aiTextsFromActionNodes([userLike, ai])).toEqual(["```test-case\nAI 起草的用例\n```"]);
  });

  it("mergeSyncedTestCases：新正文追加为 agent 用例，同正文不重复", () => {
    const first = mergeSyncedTestCases({
      current: [{ id: "m1", content: "手写", origin: "manual" }],
      synced: [
        { id: "", content: "链上的用例" },
        { id: "", content: "链上的用例" },
        { id: "", content: "手写" },
      ],
      suppressedContents: [],
    });
    expect(first.cases.map((item) => item.content)).toEqual(["手写", "链上的用例"]);
    expect(first.cases[1]).toMatchObject({ origin: "agent", sourceContent: "链上的用例" });
    const second = mergeSyncedTestCases({
      current: first.cases,
      synced: [{ id: "", content: "链上的用例" }],
      suppressedContents: [],
    });
    expect(second.added).toEqual([]);
    expect(second.cases).toHaveLength(2);
  });

  it("mergeSyncedTestCases：用户改过自动用例后，原始正文不会作为新用例回来；删过的正文也不恢复", () => {
    const edited = {
      id: "a1",
      content: "用户改过的版本",
      origin: "agent" as const,
      sourceContent: "原始用例",
    };
    const merged = mergeSyncedTestCases({
      current: [edited],
      synced: [{ id: "", content: "原始用例" }],
      suppressedContents: [],
    });
    expect(merged.added).toEqual([]);
    const suppressed = mergeSyncedTestCases({
      current: [],
      synced: [{ id: "", content: "原始用例" }],
      suppressedContents: ["原始用例"],
    });
    expect(suppressed.cases).toEqual([]);
  });
});

describe("syncCasesForTask: which cases the testing page shows", () => {
  const round = (cases: unknown[]) => ({ id: "r1", cases });
  const base = {
    ownerTaskId: "t1",
    cases: [] as never[],
    taskId: "t1",
    node: "testing",
    lastRound: round([{ id: "c1", content: "存过的用例一" }]),
  };

  it("页面刚打开、在环境测试节点、表是空的：恢复最近一轮", () => {
    expect(syncCasesForTask({ ...base, ownerTaskId: null })).toEqual({
      ownerTaskId: "t1",
      cases: [{ id: "c1", content: "存过的用例一" }],
    });
  });

  it("表里已经有用例：不动，不覆盖用户这一页导入或手写的", () => {
    const mine = [{ id: "m1", content: "我自己写的" }];
    expect(syncCasesForTask({ ...base, cases: mine })).toBeNull();
  });

  it("不在环境测试节点：不动", () => {
    expect(syncCasesForTask({ ...base, node: "review" })).toBeNull();
  });

  it("没有存过的用例：不动", () => {
    expect(syncCasesForTask({ ...base, lastRound: null })).toBeNull();
  });

  it("换了任务：清空上一个任务的用例，再按新任务决定要不要恢复", () => {
    const mine = [{ id: "m1", content: "任务一的用例" }];
    // 新任务没存过用例 → 清空。
    expect(
      syncCasesForTask({ ...base, ownerTaskId: "t1", taskId: "t2", cases: mine, lastRound: null }),
    ).toEqual({
      ownerTaskId: "t2",
      cases: [],
    });
    // 新任务存过用例、且在环境测试节点 → 显示新任务的，不带旧的。
    expect(
      syncCasesForTask({
        ...base,
        ownerTaskId: "t1",
        taskId: "t2",
        cases: mine,
        lastRound: round([{ id: "c2", content: "任务二的用例" }]),
      }),
    ).toEqual({ ownerTaskId: "t2", cases: [{ id: "c2", content: "任务二的用例" }] });
  });

  it("换了任务但不在环境测试节点（新任务从需求节点开始）：只清空，不恢复", () => {
    const mine = [{ id: "m1", content: "任务一的用例" }];
    expect(
      syncCasesForTask({
        ...base,
        ownerTaskId: "t1",
        taskId: "t2",
        cases: mine,
        node: "requirements",
      }),
    ).toEqual({
      ownerTaskId: "t2",
      cases: [],
    });
  });

  it("没有当前任务：清空", () => {
    const mine = [{ id: "m1", content: "上一个任务的用例" }];
    expect(
      syncCasesForTask({ ...base, ownerTaskId: "t1", taskId: null, cases: mine, lastRound: null }),
    ).toEqual({
      ownerTaskId: null,
      cases: [],
    });
  });

  it("恢复时把旧格式的用例规整成当前格式", () => {
    const old = {
      id: "c1",
      input: "旧格式正文",
      must_call: ["x"],
      result: "pass",
      turnId: "turn-9",
    };
    expect(syncCasesForTask({ ...base, lastRound: round([old]) })).toEqual({
      ownerTaskId: "t1",
      cases: [{ id: "c1", content: "旧格式正文", turnId: "turn-9" }],
    });
  });

  it("存过的一轮里全是坏数据：当作没有可恢复的，不动表", () => {
    expect(
      syncCasesForTask({ ...base, lastRound: round([{ input: "  " }, "不是对象"]) }),
    ).toBeNull();
  });
});

describe("parseTestCasesFile (uploaded case files)", () => {
  it("用例文件：里面的 test-case 代码块各成一条", () => {
    const parsed = parseTestCasesFile("```test-case\n甲\n```\n\n```test-case\n乙\n```");
    expect(parsed.errors).toEqual([]);
    expect(parsed.cases.map((item) => item.content)).toEqual(["甲", "乙"]);
  });

  it("纯文本或 Markdown：空行分段，一段一条", () => {
    const parsed = parseTestCasesFile("第一条用例\n还可以换行\n\n第二条用例\n\n\n第三条用例\n");
    expect(parsed.cases.map((item) => item.content)).toEqual([
      "第一条用例\n还可以换行",
      "第二条用例",
      "第三条用例",
    ]);
  });

  it("旧格式 JSON：字符串数组或对象数组都认，对象取 content 没有则取 input", () => {
    expect(parseTestCasesFile('["甲", "乙"]').cases.map((item) => item.content)).toEqual([
      "甲",
      "乙",
    ]);
    expect(
      parseTestCasesFile(
        JSON.stringify({ cases: [{ content: "新" }, { input: "旧" }, { input: "" }] }),
      ),
    ).toMatchObject({
      cases: [{ content: "新" }, { content: "旧" }],
      errors: [{ code: "row-empty", index: 3 }],
    });
  });

  it("空文件和坏 JSON 都给出原因", () => {
    expect(parseTestCasesFile("   ").errors).toEqual([{ code: "empty-file" }]);
    // 坏 JSON：给出带原始原因的错误码，由页面翻译成文案。
    const broken = parseTestCasesFile("[不是 json").errors[0];
    expect(broken?.code).toBe("json-invalid");
    expect(broken?.code === "json-invalid" && broken.detail.length > 0).toBe(true);
    // JSON 形状不对。
    expect(parseTestCasesFile('{"cases": "不是数组"}').errors).toEqual([{ code: "json-shape" }]);
  });

  it("错误是错误码，不是写死的界面文案（文案由页面按语言翻译）", () => {
    const codes = [
      ...parseTestCasesFile("   ").errors,
      ...parseTestCasesFile('{"cases": "x"}').errors,
      ...parseTestCasesFile('["甲", ""]').errors,
    ];
    for (const error of codes) {
      expect(typeof error.code).toBe("string");
    }
    expect(codes.map((error) => error.code)).toEqual(["empty-file", "json-shape", "row-empty"]);
  });

  it("computes workshop package versions as a minor bump", () => {
    // SKILL.md 调优规则：首次 0.1.0，之后每次再装升 minor（0.2.0、0.3.0），patch 归零。
    expect(nextPackageVersion([])).toBe("0.1.0");
    expect(nextPackageVersion(["0.1.0"])).toBe("0.2.0");
    expect(nextPackageVersion(["0.1.0", "2.3.4", "1.0.0"])).toBe("2.4.0");
    expect(nextPackageVersion(["0.9.0"])).toBe("0.10.0");
    expect(nextPackageVersion(["not-a-version"])).toBe("0.1.0");
  });
});

function specBlock(title: string): string {
  return `\`\`\`ghrah-spec\n${JSON.stringify({ kind: "skill", package: { namespace: "demo", name: "x", version: "0.1.0" }, key: "x", title, description: "d", tags: [], body: "b" })}\n\`\`\``;
}

describe("extractLatestSpec time merge", () => {
  it("lets a newer Room spec win over an older node spec (user edit)", () => {
    const result = extractLatestSpec(
      [node("1", null, [], specBlock("node-version"))],
      [
        {
          content: specBlock("room-version"),
          timestamp: Date.parse("2026-01-01T00:00:05Z"),
        },
      ],
    );
    expect(result.status).toBe("valid");
    if (result.status === "valid") expect(result.value.title).toBe("room-version");
  });

  it("lets a newer node spec win over an older Room spec (builder re-draft)", () => {
    const result = extractLatestSpec(
      [node("5", null, [], specBlock("node-version"))],
      [
        {
          content: specBlock("room-version"),
          timestamp: Date.parse("2026-01-01T00:00:01Z") / 1000,
        },
      ],
    );
    expect(result.status).toBe("valid");
    if (result.status === "valid") expect(result.value.title).toBe("node-version");
  });

  it("accepts epoch-seconds Room timestamps", () => {
    // 后端 Room 条目时间戳是 epoch 秒（time.time()）：秒级时间也必须参与同一套排序。
    const result = extractLatestSpec(
      [node("1", null, [], specBlock("node-version"))],
      [
        {
          content: specBlock("room-version"),
          timestamp: Date.parse("2026-01-01T00:00:05Z") / 1000,
        },
      ],
    );
    expect(result.status).toBe("valid");
    if (result.status === "valid") expect(result.value.title).toBe("room-version");
  });

  it("session tasks accept only Room messages attributed to the same session", () => {
    const result = extractLatestSpec(
      [],
      [
        {
          content: specBlock("same-session"),
          timestamp: Date.parse("2026-01-01T00:00:03Z"),
          turnId: "turn-mine",
          sessionId: "s-current",
        },
        {
          content: specBlock("other-session"),
          timestamp: Date.parse("2026-01-01T00:00:04Z"),
          turnId: "turn-other",
          sessionId: "s-other",
        },
        {
          content: specBlock("unknown-session"),
          timestamp: Date.parse("2026-01-01T00:00:05Z"),
          turnId: "turn-unknown",
          sessionId: null,
        },
      ],
      "s-current",
    );
    expect(result.status).toBe("valid");
    if (result.status === "valid") expect(result.value.title).toBe("same-session");
  });

  it("session tasks provisionally accept input that has not been consumed into a turn yet", () => {
    const result = extractLatestSpec(
      [],
      [
        {
          content: specBlock("pending-input"),
          timestamp: Date.parse("2026-01-01T00:00:03Z"),
          turnId: null,
          sessionId: null,
        },
      ],
      "s-current",
    );
    expect(result.status).toBe("valid");
    if (result.status === "valid") expect(result.value.title).toBe("pending-input");
  });
});

describe("createdAgent derivation with recreate_agent", () => {
  const instantiate = {
    tool: "instantiate_agent",
    outcome: "success",
    data: { agent_id: "agent-old", agent_name: "old" },
  };
  const recreate = {
    tool: "recreate_agent",
    outcome: "success",
    data: { agent_id: "agent-new", agent_name: "new", removed_old: true },
  };

  it("prefers a later recreate over instantiate (test target follows the live agent)", () => {
    const state = deriveWorkshopState({
      nodes: [node("1", null, [instantiate]), node("2", "1", [recreate])],
      boundary: null,
      progress,
      kind: "agent_template",
    });
    expect(state.artifacts.createdAgent?.agent_id).toBe("agent-new");
  });

  it("keeps instantiate when it is the latest success", () => {
    const state = deriveWorkshopState({
      nodes: [node("1", null, [recreate]), node("2", "1", [instantiate])],
      boundary: null,
      progress,
      kind: "agent_template",
    });
    expect(state.artifacts.createdAgent?.agent_id).toBe("agent-old");
  });

  it("ignores failed recreate attempts", () => {
    const failedRecreate = {
      tool: "recreate_agent",
      outcome: "failure",
      data: { agent_id: "", removed_old: true },
    };
    const state = deriveWorkshopState({
      nodes: [node("1", null, [instantiate]), node("2", "1", [failedRecreate])],
      boundary: null,
      progress,
      kind: "agent_template",
    });
    expect(state.artifacts.createdAgent?.agent_id).toBe("agent-old");
  });
});

describe("turn polling helpers", () => {
  it("knows the terminal turn statuses aligned with ghrah-core", () => {
    for (const status of ["closed", "failed", "interrupted", "rolled_back", "aborted"]) {
      expect(isTerminalTurnStatus(status)).toBe(true);
    }
    for (const status of ["open", "waiting_hitl", "paused", "pausing", ""]) {
      expect(isTerminalTurnStatus(status)).toBe(false);
    }
  });

  it("lists fresh candidate ids oldest-first, excluding consumed ones", () => {
    const items = [
      { turnId: "n3", status: "open" },
      { turnId: "n2", status: "closed" },
      { turnId: "n1", status: "closed" },
    ];
    // baseline 是 n1：n2/n3 都是新轮次，最旧在前；n2 被消费后只剩 n3。
    expect(candidateCaseTurnIds(items, "n1", new Set())).toEqual(["n2", "n3"]);
    expect(candidateCaseTurnIds(items, "n1", new Set(["n2"]))).toEqual(["n3"]);
  });

  it("returns no candidates when no turn is newer than the baseline", () => {
    expect(candidateCaseTurnIds([{ turnId: "n1", status: "closed" }], "n1", new Set())).toEqual([]);
    expect(candidateCaseTurnIds([], "n1", new Set())).toEqual([]);
    expect(candidateCaseTurnIds([], null, new Set())).toEqual([]);
  });

  it("treats every turn as candidate when baseline is null", () => {
    const items = [
      { turnId: "n2", status: "open" },
      { turnId: "n1", status: "closed" },
    ];
    expect(candidateCaseTurnIds(items, null, new Set())).toEqual(["n1", "n2"]);
  });

  it("returns no candidates when the baseline is missing from a truncated page", () => {
    // 页被截断找不到 baseline 时宁可继续等（最终超时标 unknown），也不拿旧轮次误判。
    const items = [
      { turnId: "n3", status: "closed" },
      { turnId: "n2", status: "closed" },
    ];
    expect(candidateCaseTurnIds(items, "n1", new Set())).toEqual([]);
  });
});

describe("turn attribution by opener text", () => {
  function openerNode(input: string, role: "user" | "ai" = "user"): ActionNode {
    return {
      ...node("1", null),
      messages_delta: [
        {
          role,
          content_blocks: [{ type: "text", text: input }],
          metadata: {},
        },
      ],
    } as ActionNode;
  }

  it("matches when a user message text equals the case input verbatim", () => {
    const nodes = [openerNode("查一下订单")];
    expect(turnNodesOpenWithInput(nodes, "查一下订单")).toBe(true);
  });

  it("rejects non-user roles and mismatched or whitespace-differing text", () => {
    expect(turnNodesOpenWithInput([openerNode("查一下订单", "ai")], "查一下订单")).toBe(false);
    expect(turnNodesOpenWithInput([openerNode("别的输入")], "查一下订单")).toBe(false);
    // 逐字匹配：首尾空白差异也不算命中（防止近似文本错认）。
    expect(turnNodesOpenWithInput([openerNode("查一下订单 ")], "查一下订单")).toBe(false);
  });

  it("scans every node in the turn, not just the first", () => {
    const nodes = [openerNode("无关"), openerNode("查一下订单")];
    expect(turnNodesOpenWithInput(nodes, "查一下订单")).toBe(true);
  });

  it("wireMessageText joins text blocks and ignores non-text blocks", () => {
    expect(
      wireMessageText({
        role: "user",
        content_blocks: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
        metadata: {},
      }),
    ).toBe("ab");
  });

  it("最近测试轮次只回填同正文缺失的 turnId，不覆盖已运行用例", () => {
    const cases = [
      { id: "case-1", content: "用例一", turnId: "turn-1" },
      { id: "case-2", content: "用例二" },
      { id: "case-3", content: "用例三" },
      { id: "case-4", content: "已被删除" },
    ];
    const round = {
      id: "round-1",
      cases: [
        { id: "case-1", content: "用例一", turnId: "turn-1" },
        { id: "case-2", content: "用例二", turnId: "turn-2" },
        { id: "case-3", content: "用例三", turnId: "turn-3" },
        { id: "case-deleted", content: "已被删除", turnId: "turn-4" },
      ],
    };

    const reconciled = reconcileCaseBookWithRound({
      cases,
      suppressedContents: ["已被删除"],
      round,
    });
    expect(reconciled).toEqual([
      { id: "case-1", content: "用例一", turnId: "turn-1" },
      { id: "case-2", content: "用例二", turnId: "turn-2" },
      { id: "case-3", content: "用例三", turnId: "turn-3" },
      { id: "case-4", content: "已被删除" },
    ]);
    expect(
      reconcileCaseBookWithRound({ cases, suppressedContents: ["用例二"], round: round }),
    ).toEqual([
      { id: "case-1", content: "用例一", turnId: "turn-1" },
      { id: "case-2", content: "用例二" },
      { id: "case-3", content: "用例三", turnId: "turn-3" },
      { id: "case-4", content: "已被删除", turnId: "turn-4" },
    ]);
    expect(
      reconcileCaseBookWithRound({
        cases: [{ id: "case-1", content: "用例一", turnId: "turn-1" }],
        suppressedContents: [],
        round: null,
      }),
    ).toBeNull();
  });

  it("按 opener 正文补齐缺失用例轨迹，且同一轮只归一条用例", () => {
    const cases = [
      { id: "case-1", content: "用例一", turnId: "turn-1" },
      { id: "case-2", content: "用例二" },
      { id: "case-3", content: "用例三" },
      { id: "case-4", content: "没有轨迹" },
    ];
    const turnDetails = [
      { turnId: "turn-1", nodes: [openerNode("用例一")] },
      { turnId: "turn-2", nodes: [openerNode("用例二")] },
      { turnId: "turn-3", nodes: [openerNode("用例三")] },
    ];

    expect(attributeMissingCasesToTurns({ cases, turnDetails })).toEqual([
      { id: "case-1", content: "用例一", turnId: "turn-1" },
      { id: "case-2", content: "用例二", turnId: "turn-2" },
      { id: "case-3", content: "用例三", turnId: "turn-3" },
      { id: "case-4", content: "没有轨迹" },
    ]);
    expect(
      attributeMissingCasesToTurns({
        cases,
        turnDetails: [
          { turnId: "turn-2", nodes: [openerNode("用例二")] },
          { turnId: "turn-2-duplicate", nodes: [openerNode("用例二")] },
        ],
      }),
    ).toEqual([
      { id: "case-1", content: "用例一", turnId: "turn-1" },
      { id: "case-2", content: "用例二", turnId: "turn-2" },
      { id: "case-3", content: "用例三" },
      { id: "case-4", content: "没有轨迹" },
    ]);
  });
});

describe("matchedTemplateApproval", () => {
  const base = {
    promiseId: "p-1",
    projectId: "proj-1",
    agentId: "builder-1",
    abilityName: "local.ability_creator.save_template",
    toolArgs: {},
  };
  const expected = { projectId: "proj-1", builderAgentId: "builder-1", step: "save" as const };

  it("构造 Agent 本人的 save_template 命中 save 步骤", () => {
    expect(matchedTemplateApproval(base, expected)).toBe("p-1");
  });

  it("instantiate_agent 只命中 instantiate 步骤", () => {
    const req = { ...base, abilityName: "local.ability_creator.instantiate_agent" };
    expect(matchedTemplateApproval(req, { ...expected, step: "instantiate" })).toBe("p-1");
    expect(matchedTemplateApproval(req, expected)).toBeNull();
  });

  it("其他 Agent / 其他项目 / 结尾碰巧相同的能力名都不算", () => {
    expect(matchedTemplateApproval({ ...base, agentId: "other" }, expected)).toBeNull();
    expect(matchedTemplateApproval({ ...base, projectId: "other" }, expected)).toBeNull();
    expect(
      matchedTemplateApproval({ ...base, abilityName: "x.force_save_template" }, expected),
    ).toBeNull();
    expect(matchedTemplateApproval({ ...base, abilityName: "save_template" }, expected)).toBe(
      "p-1",
    );
  });
});
