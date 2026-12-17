# 物料 HTML SDK v1

此参考对应协议 ghrah.material-ui/1。若同时持有工作台源码，可对照 electron/materials.mjs、electron/contracts.mjs、src/material-ui-sdk.js 和 src/components/ViewHost.vue。源码与目标客户端版本应一致。

## 物料声明

```yaml
id: vendor.parameters
version: 1.0.0
data:
  source: data/initial.json
  schema: schema/data.json
  patch_schema: schema/patch.json
ui:
  entry: prototype/page.html
  title: 加工参数
  protocol: ghrah.material-ui/1
  actions:
    parameters.save:
      title: 保存加工参数
      kind: agent.request
      input_schema: schema/save.input.json
```

所有文件路径相对物料根，禁止路径穿越。HTML 上限 1 MiB；action 输入 schema 上限 64 KiB；一次 payload 上限 16 KiB。已有 workbench.material.yaml 时，它优先于 MANIFEST.yaml，二者不会合并。

data.source 是首次初始化数据，不是后续写入文件。当前值由 Subject 项目库保存；相同版本/契约重新加载会保留当前值，变更契约需正式迁移或用新项目验证，不能靠重载重置。

data.schema 约束完整数据，必填字段要给 default，并与 initial.json 一致。data.patch_schema 限定 Agent 允许修改的字段；通常不把部分更新字段设为 required。input_schema 约束该按钮提交的参数，和可写字段契约分开。

输入 schema 示例：

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["helix_angle"],
  "properties": {
    "helix_angle": {
      "title": "螺旋角",
      "type": "number",
      "minimum": 0,
      "maximum": 80
    }
  }
}
```

首版仅支持 string/integer/number/boolean。输入属性可用 title、description、enum；字符串可用 minLength/maxLength，数字可用 minimum/maximum。输入 schema 不支持 default、pattern、嵌套或数组。根可用 $schema、title、description、type、properties、required、additionalProperties。每个对象最多 64 个字段。

action 名 3–128 字符，字母开头，后接字母、数字、下划线、点或连字符；title 非空且最多 120 字符。v1 动作只接受 title、kind、input_schema、capability 四个键；agent.request 不能声明 capability。

## SDK

window.ghrah 在页面脚本执行前注入；直接用它，不引用远程 SDK 文件。离开九夏打开 HTML 时应显示“请在九夏工作台加载”，不能模拟保存成功。

iframe 仅允许脚本，禁止原生表单提交。用 type="button" 的 click 回调提交 SDK 动作；不要只监听 form.submit。回车触发业务动作须手工处理并阻止原生提交。

| 调用                                    | 返回/通知                                                                               |
| --------------------------------------- | --------------------------------------------------------------------------------------- |
| await ghrah.getContext()                | projectId、roomId、protocol、actions；每项有 action、title、kind、capability、available |
| await ghrah.getSnapshot()               | projectId、roomId、data、revision、demo、canDispatch                                    |
| ghrah.onSnapshot(fn)                    | 通知快照；已有快照时立即调用；返回取消订阅函数                                          |
| await ghrah.dispatch({action, payload}) | {state: "accepted", requestId}；受理阶段失败抛 Error，带 code                           |
| ghrah.onAction(fn)                      | 动作状态变化；返回取消订阅函数                                                          |
| ghrah.onPresent(fn)                     | 接收呈现步骤；返回取消订阅函数                                                          |
| await ghrah.getAction(requestId)        | 最近聊天窗口内的动作状态，未找到返回 undefined                                          |

异步读取/提交方法会等待宿主初始化。actions.available 是各动作可用性；canDispatch 是页面总体可提交状态，不代表全部动作都可用。重新加载后的可用性可以在快照通知后再次读取 getContext。

```js
const sdk = window.ghrah;
let requestId;
sdk.onSnapshot(({ data, revision }) => renderSavedData(data, revision));
sdk.onAction((update) => {
  if (update.requestId === requestId) showResult(update);
});

// 在页面自己的表单回调中：
const receipt = await sdk.dispatch({
  action: "parameters.save",
  payload: { helix_angle: 32 },
});
requestId = receipt.requestId;
showResult((await sdk.getAction(requestId)) ?? receipt);
```

showResult 处理的数据：

```js
{
  requestId: "RoomLog entry id",
  action: "parameters.save",
  materialId: "vendor.parameters",
  materialVersion: "1.0.0",
  state: "applied",
  result: {
    revision: 1,
    fields: [{ key: "helix_angle", label: "螺旋角", value: 32 }]
  }
}
```

| state                 | 页面含义                                    |
| --------------------- | ------------------------------------------- |
| accepted / processing | 已受理 / 正在处理，尚未确认保存             |
| applied               | 后端已保存，result 带字段和数据版本         |
| unchanged             | 当前数据已满足要求，result 带字段和数据版本 |
| replied               | Agent 已回复，但未提供可执行的数据补丁      |
| rejected              | 后端校验拒绝，可展示 error                  |
| failed                | 请求投递失败，可展示 error                  |

onAction 不自动重放全部历史，getAction 仅覆盖当前最近 200 条聊天窗口。页面渲染始终依赖持久数据快照；不要用窗口内是否有动作记录推断当前值。

Error.code：ACTION_NOT_DECLARED、INVALID_ARGUMENTS、ACTION_UNAVAILABLE、CAPABILITY_NOT_AVAILABLE、RESULT_UNKNOWN。40 秒未确认受理会得到 RESULT_UNKNOWN，这不等于未执行，禁止自动重发。

## 外部能力声明

只在已有真实能力契约时填写包名、版本、Operation。下面是格式例子，vendor.erp 并非预装能力：

```yaml
ui:
  # 保留 entry、protocol 和其他现有动作
  actions:
    order.submit:
      title: 提交到 ERP
      kind: capability.call
      input_schema: schema/order.input.json
      capability: erp_submit_order
requires:
  capabilities:
    erp_submit_order:
      package: vendor.erp
      version: 1.0.0
      operation: submit_order
```

capability 是 requires.capabilities 中的别名；定义只接受 package、version、operation。version 为数字三段，Operation 为小写 snake_case。不要在 HTML 放系统地址、密钥或直接发外部网络请求。

当前宿主可读取并校验声明，但始终把 capability.call 标为 available: false，dispatch 返回 CAPABILITY_NOT_AVAILABLE。外部执行、结果写回和正式幂等语义尚未接入，不能显示真实业务成功。不要为了让按钮可用而替换为普通聊天。
