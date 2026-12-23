---
name: workbench-app-agent
description: "开发九夏工作台「应用型 Agent（kind: app）」：一个提示词加一个可独立打开的 Vue 项目，应用负责全部交互与渲染、自带存储，聊天仍在工作台聊天栏，MCP 工具经工作台代理注册。用于创建、改造、打包、校验这类 Agent，不负责实现 Workbench 宿主本身。"
---

# 应用型 Workbench Agent 开发

应用型 Agent 不是“换一种物料页”，而是第二种 Agent 类型：

> **提示词 + 一个纯 Vue 项目 + 自带 MCP 工具。Agent 只说话和调工具，不渲染、不交互。**

| 维度       | 物料型 Agent                                         | 应用型 Agent（本技能）                 |
| ---------- | ---------------------------------------------------- | -------------------------------------- |
| 呈现       | 工作台校验并渲染 HTML / 组合块                       | 应用自己渲染，工作台只托管静态产物     |
| 数据       | 工作台持有 `material.json`，应用 `requirement.patch` | **应用自带存储**，工作台不碰           |
| 聊天       | 工作台聊天栏                                         | **仍然是工作台聊天栏**（应用不画聊天） |
| Agent 职责 | 生成页面、提呈现块                                   | 只输出文字、调 MCP 工具                |
| 页面粒度   | 多视图 / 组合                                        | 一个 SPA，路由自己管                   |

## 1. 判型约定（硬规则）

`agent.yaml` 的 `kind` 是唯一权威：

- `kind: app` → 应用型，**必须**有 `app.root` + `app.entry`；
- 缺省或 `kind: material` → 物料型；
- 同时声明 `app` 段与 `material` 成员 → 安装失败；
- 旧物料包缺省 `kind` 仍按 material 处理；
- 应用型**不允许**靠目录名推断，必须显式写。

三层必须一致：包清单 `kind` → 本机安装记录 → 项目绑定 `app.json`。任何一层不一致都明确失败，不静默降级。

## 2. 包结构

```text
tool-app/
  agent.yaml
  agent_template.json
  app/                 # vite build 产物（index.html + assets/**）
```

`app/` 必须是**构建产物**，不要提交 `src/`、`node_modules`、sourcemap。单文件 ≤ 32 MB，总量 ≤ 256 MB，不允许符号链接。

### agent.yaml

```yaml
format: ghrah.agent-package
schema_version: "1"
kind: app
identity:
  namespace: demo
  name: tool-app
  version: 1.0.0
title: 刀具需求助手
description: 需求录入与查询

app:
  root: app
  entry: index.html
  network: # 应用自己的后端；不写则 connect-src 'none'
    allowed_origins:
      - http://127.0.0.1:8787

mcp: # 可选；有工具才写
  url: http://127.0.0.1:8787/mcp
  tools: [requirement.query, requirement.save]

members:
  - type: agent-template
    member: demo.tool_app
    data:
      path: agent_template.json

dependencies:
  - ghrah-workbench.app-bridge@0.1.0 # MCP 代理成员由它提供
```

规则：

- `app.network.allowed_origins` 只接受 scheme + host（`http/https/ws/wss`），最多 16 个；
- `mcp.url` 必须是 http(s)，工具名会作为白名单；代理另发一次性 token，**不要把 token 写进清单**；
- `mcp.tools` 变更要升版本，重新安装后项目绑定才会更新。

### agent_template.json 的提示词

- 只写业务判断、输入输出口径、工具使用规则；
- **不要**写 `workbench_present`、`workbench.view`、页面/组件/布局、HTML；
- 需要用户打开应用页面时，可以输出 `[打开需求详情](ghrah-app-route:/req/REQ-…)`；用户点击后由 Workbench 触发应用路由，不要在文字里声称已经跳转。
- 不要承诺“我会把结果画出来”；结果由应用自己渲染；
- 需要应用状态时，让用户或页面上报，不臆造数据。

## 3. 前端工程约定

| 项   | 要求                                                | 原因                                  |
| ---- | --------------------------------------------------- | ------------------------------------- |
| 构建 | Vite / Vue 3，`base: '/'`                           | `ghrah-app://<host>/` 的根就是 `app/` |
| 路由 | history 或 hash 均可；无扩展名路径回退 `index.html` | 宿主只做静态服务                      |
| 脚本 | 只用外链模块脚本，**不要内联 `<script>`**           | CSP `script-src 'self'`               |
| 网络 | 只能访问 `app.network.allowed_origins` 里的来源     | 其他 `connect-src` 被拒               |
| 存储 | localStorage / IndexedDB 均可                       | origin 按项目稳定，不会每次打开换     |
| 聊天 | 不实现聊天 UI                                       | 聊天固定在工作台聊天栏                |
| 主题 | 可选读取 `prefers-color-scheme`                     | 工作台不注入样式                      |

> 嵌入与独立打开是两个 origin，`localStorage` 不互通。需要同一份数据时，把真源放在应用自己的后端，浏览器只做缓存。

## 4. SDK

模板已内置本地 SDK：

```text
vendor/workbench-app-sdk/
```

`package.json` 中的依赖是 `file:./vendor/workbench-app-sdk`。复制模板后直接运行
`pnpm install`；不要从公共 npm 安装 `@ghrah/workbench-app-sdk`。生成
`pnpm-lock.yaml` 后，后续构建统一使用 `pnpm install --frozen-lockfile`。若安装
脚本被环境策略阻止，改用 `pnpm install --frozen-lockfile --ignore-scripts`。

入口：

```js
import { connect, connectSubject } from "@ghrah/workbench-app-sdk";

const host = await connect(); // 工作台内运行 → HostClient；独立打开 → null
const client =
  host ??
  (await connectSubject({
    endpoint: "ws://127.0.0.1:4112/ws", // 本机 Subject
    projectId: "proj_...",
    roomId: "room_...",
    target: "agent-id", // 可选：指定房间里的 Agent
  }));

await client.agent.sendTurn({
  name: "requirement.saved",
  reason: "需求已保存，请核对下一项",
  payload: { requirementId: "R-1024" },
});
```

| 能力                            | 宿主模式                       | 独立模式                  |
| ------------------------------- | ------------------------------ | ------------------------- |
| `agent.sendTurn`                | 发到 Workbench 当前项目聊天栏  | 直连 Subject 发到同一房间 |
| `agent.onRoomLog`               | —                              | 读房间日志事件            |
| `surface.openFile/back/showApp` | 打开工作区产物、返回应用       | `UNAVAILABLE`             |
| `http` / `mcp` 桥               | 本期不开放，使用应用自己的后端 | 不适用                    |

约定：

- `sendTurn` 只是“把动作交给 Agent”，不返回 Agent 回复；回复在聊天栏；
- 不轮询“最后一条回复”，业务结果由应用自己的存储/后端推送刷新；
- 错误码：`NOT_HOSTED` / `HANDSHAKE_TIMEOUT` / `TIMEOUT` / `UNAVAILABLE` / `PROTOCOL_MISSING`；
- 独立模式没装 `@ghrah/protocol` 时明确报 `PROTOCOL_MISSING`，不假装发送成功。

## 5. MCP 工具怎么接

1. 应用实现自己的 MCP Server（JSON-RPC over HTTP），工具列表写进 `agent.yaml.mcp.tools`；
2. 安装时 Workbench 把应用产物、MCP 地址和白名单登记到本机；
3. 打开项目时按项目写绑定（`userData/projects/<id>/app.json` + 工作区 `.ghrah/app-agent.json`），并起回环代理；
4. Agent 的模板获得 `app_mcp_call` 成员（只有本机装了 `ghrah-workbench.app-bridge` 才补）；
5. 调用链：Agent → `app_mcp_call` → Workbench 本机通道 `/v1/app/call` → 项目绑定 + allowlist → 应用 MCP Server。提示词里给出明确调用形状，例如：
   `app_mcp_call({"tool":"verify.save","arguments":{"text":"..."}})`。

要求：

- 工具名稳定、参数用扁平 JSON；
- 写操作要幂等（同一请求重试不重复写）；
- 应用后端不可用时返回结构化错误，不要返回空成功；
- 不把密钥放进工具参数或清单；凭证由应用后端自己管理。

> `app_mcp_call` 能力包属于跨仓交付。仓库内已实现宿主侧代理、绑定与白名单；若本机未装该能力包，安装报告会明确缺成员，不会装出一个调不到工具的 Agent。

## 6. 构建与打包

```sh
pnpm build                 # 产出 dist/
rm -rf app && cp -R dist app
zip -r tool-app-1.0.0.zip agent.yaml agent_template.json app
node scripts/publish-agent-package.mjs tool-app-1.0.0.zip --uploaded-by=<name>
```

发布门禁会检查：清单格式、成员路径、依赖覆盖、`kind: app` 的 `app.entry` 是否存在、是否混入 `material` 成员、是否携带 sourcemap/源码目录。

## 7. 验证清单

- [ ] 本机安装后在资产/Agent 列表能看到该 Agent，安装报告 `app` 步骤为 ok；
- [ ] 新建任务后主区域是应用页面，不是空态或物料页；
- [ ] 页面内点击动作后，Workbench 聊天栏出现用户消息，Agent 有回复；
- [ ] 应用刷新/重开项目后仍加载同一应用版本；
- [ ] 独立 `pnpm dev` 打开能连 Subject 并发送同一条消息；
- [ ] Agent 调用 MCP 工具时，代理只放行白名单内工具；
- [ ] 应用后端关闭时，建任务和聊天不失败，工具调用给出明确错误；
- [ ] 旧物料型项目打开行为不变

离线自查可直接跑仓库内的验证包：

```sh
pnpm test:app-agent        # 判型 + 宿主 + 绑定 + 真实 SSE MCP 代理
```

验证包源码与人工步骤见 `examples/app-agent-verify/`。。

## 8. 常见错误

| 现象                                 | 原因                                         | 处理                                              |
| ------------------------------------ | -------------------------------------------- | ------------------------------------------------- |
| 页面白屏、控制台报 CSP               | 用了内联脚本或外链 CDN                       | 改外链模块脚本，资源放 `app/`                     |
| `assets/index-xxx.js` 404            | 用了 `base: './'` 且开了 history 路由        | 改 `base: '/'`                                    |
| `connect-src` 拒绝                   | 后端地址没写进 `app.network.allowed_origins` | 补清单并升版本重装                                |
| 项目同时有 app.json 和 material.json | 类型冲突                                     | 重新安装或清理其中一种，不手工删一半              |
| 安装成功但工具调不到                 | `app-bridge` 未安装                          | 安装 `ghrah-workbench.app-bridge` 后重装 Agent 包 |
| 独立模式 `PROTOCOL_MISSING`          | 没装 `@ghrah/protocol`                       | `pnpm add @ghrah/protocol`                        |
| 独立模式数据与嵌入不一致             | 用了浏览器本地存储                           | 把真源放到应用后端                                |

## 9. 边界

- 不在应用里实现聊天、审批、模型端点管理；
- 不在 Workbench 里写业务数据、应用 `requirement.patch`、导出呈现快照；
- 不让 Agent 输出 HTML/页面/布局；
- 不绕过 `mcp.tools` 白名单，不把系统能力（文件、网络代理）透给应用；
- 不把“安装成功”当成“Agent 已能用”：成员、端点、项目绑定分别验证。
