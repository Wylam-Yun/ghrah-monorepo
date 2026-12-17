---
name: material-html
description: 为九夏工作台创建或改造第三方物料 HTML，将按钮和表单接入 action/schema、window.ghrah SDK、项目数据订阅和聊天动作回执。用于 AI 辅助开发物料页面，不负责创建或授权运行时 Ability。
---

# 九夏物料 HTML 开发

把用户提供的页面接入九夏，保留原有设计和业务语义。交付 HTML、物料清单、初始数据及必要的 schema。本技能供开发 AI 使用，和运行中的九夏 Agent 所获授的 Skill 是两件事。

## 接入流程

1. 阅读现有 HTML、物料清单和 [SDK 参考](references/sdk-v1.md)。先列出“按钮/表单 → action → 输入参数 → 成功依据”；多个入口表达同一业务动作时共用 action，不为每个 DOM 元素创建动作。
2. 确认哪些字段是项目运行时数据，哪些操作会改变外部系统。已有字段、接口或 Ability 声明以用户提供的契约为准；信息不足时明确缺项，不编造可调用的能力。
3. 修改实际生效的清单：有 workbench.material.yaml 时以它为准，否则使用 manifest.yaml。保留原有 Ability、archive、Agent 和版本声明。增加 ui.protocol、ui.entry、ui.actions 及 data 声明；HTML 可以放在 prototype/。
4. 用 window.ghrah 提交动作，订阅快照和动作回执。页面自己决定何时提交；SDK 由工作台注入，不拷贝握手、MessagePort 或 Electron IPC 实现。
5. 在可用的工作台源码和依赖环境里运行本技能的校验脚本；随后通过工作台检查交互。分别报告静态校验、真实 Agent 保存、外部 API 调用的验证结果，未执行的部分注明。

新建页面可复制 [物料模板](assets/material-template/)。改造现有物料时只取所需文件，勿用模板覆盖原有资源声明。模板中的数据是样例，生成交付物时应换成用户的数据和字段。

## 两类动作

| 业务意图                  | 清单 kind       | 当前行为                                                 |
| ------------------------- | --------------- | -------------------------------------------------------- |
| 请聊天 Agent 修改项目数据 | agent.request   | 交给默认 Agent；Subject 校验、保存后返回执行回执         |
| 通过能力访问外部系统      | capability.call | 声明包、版本和 Operation；当前宿主未接通执行，返回不可用 |

外部调用的声明例子在 SDK 参考中。不要将外部操作改为 agent.request 来绕过执行缺口，也不要在页面直连外部 API。安装 Ability、给 Agent 授权和具备可执行接口须分别确认。

## 生成代码时保留的约束

- 已保存内容只从 onSnapshot 的 data 渲染；表单编辑值可在页面暂存。不要把本地 JSON、localStorage 或模型自然语言当作当前权威数据。
- dispatch 的 accepted 仅表示请求被受理。只有 applied/unchanged 回执才能显示“已保存/无需修改”。replied 显示“已回复，请查看聊天”，rejected/failed 展示失败。
- 使用 requestId 关联每次提交和结果，不能按“最后一条回复”猜测。订阅 onAction 后，在 dispatch 返回时补查 getAction，避免快速回执丢失。
- 只发送普通 JSON 数据，不传 DOM、Event、Vue Proxy、函数或整个表单对象。提交期间阻止重复点击；RESULT_UNKNOWN 不自动重发，提示先检查聊天。
- 宿主禁用原生表单提交。保存按钮使用 type="button" 并在 click 回调调用 SDK；需要回车提交时显式处理按键，不依赖 form 的 submit 事件。
- 快照刷新时保留未提交的表单编辑，成功后再与已保存值对齐。业务动作较多时按 action/requestId 管理状态，各表单共用 SDK。
- 首版每物料最多 32 个 action；输入 schema 是封闭、扁平的标量对象。不生成嵌套对象、数组、data.patch、executor、output_schema 或 expected_revision 等未实现契约。复杂表单先拆分业务动作，并说明限制。
- 当前入口是自包含 HTML：脚本和样式内联，图像用内嵌数据；无 CDN、外链脚本、远程字体或 fetch。外部地址和密钥由部署端能力管理。

## 校验与交付

需要 Node >= 26，以及与目标客户端版本一致、已安装依赖的工作台源码。脚本复用工作台加载器，不维护第二套 schema 校验规则，也不执行 HTML 或发请求。

```sh
node /path/to/ghrah-material-html/scripts/validate-material.mjs \
  --workbench /path/to/ghrah-monorepo/ghrah-workbench-desktop \
  /path/to/material
```

若没有工作台源码，仍可生成物料，但明确“尚未通过宿主校验”，不要以模拟结果代替。

交付文件和简短的动作映射表，并说明需安装/授权的能力、未验证项。验收至少检查页面初始值、点击后的聊天记录与 requestId、真实保存回执和重开后的快照；声明外部调用时还要检查不可用提示。
