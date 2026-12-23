# @ghrah/workbench-app-sdk

应用型 Workbench Agent 的前端 SDK。项目在 Workbench 里运行时走宿主 MessagePort；独立打开时直连本机 Subject。

```js
import { connect, connectSubject } from "@ghrah/workbench-app-sdk";

const hosted = await connect();
const client =
  hosted ??
  (await connectSubject({
    endpoint: "ws://127.0.0.1:4112/ws",
    projectId: "proj_x",
    roomId: "room_y",
  }));

await client.agent.sendTurn({
  name: "requirement.saved",
  reason: "需求已保存，请核对",
  payload: { requirementId: "R-1024" },
});
```

- `sendTurn` 只把动作交给 Workbench 聊天栏，不返回 Agent 回复。
- 独立模式没有 Workbench 的文件预览与返回栈，相关调用返回 `UNAVAILABLE`。
- 独立模式需要可选依赖 `@ghrah/protocol`。

## 应用内路由交接

Agent 回复里可以写 `[打开需求详情](ghrah-app-route:/req/REQ-1024)`。用户点击后，Workbench 不会直接操作你的界面，而是把目标路由交给应用，由应用自己跳转：

```js
const stop = client.onRoute(({ route }) => router.push(route));
// 组件卸载或切换项目时 stop()
```

- 只放行宿主登记过的业务路由（当前是 `/`、`/tasks/req`、`/tasks/design`、`/req/*`、`/design/*`），其它路由会被拒绝并在聊天栏提示；
- 注册时如果宿主已经发过路由，会立即回调一次，不会错过首帧；`client.currentRoute()` 返回最近一次路由；
- 独立模式没有宿主路由：`onRoute` 是空操作，`currentRoute()` 恒为 `null`。

完整约束与包结构见仓库内 `developer-skills/workbench-app-agent/SKILL.md`。
