<script setup>
import { onMounted, ref } from "vue";
import { connect, connectSubject } from "@ghrah/workbench-app-sdk";

/**
 * 示例页面：一个输入 + 一个“交给 Agent”的动作。
 * 注意：这里不实现聊天窗口，也不接收 Agent 回复；回复在工作台聊天栏。
 */
const client = ref(null);
const mode = ref("connecting");
const requirementId = ref("");
const note = ref("");

onMounted(async () => {
  const hosted = await connect();
  if (hosted) {
    client.value = hosted;
    mode.value = "host";
    return;
  }
  // 独立打开：手动选择 Subject 与任务（示例给默认值，实际项目应做成配置页）。
  const params = new URLSearchParams(location.search);
  const endpoint = params.get("subject") || "ws://127.0.0.1:4112/ws";
  const projectId = params.get("project");
  const roomId = params.get("room");
  if (!projectId || !roomId) {
    mode.value = "standalone-unconfigured";
    return;
  }
  client.value = await connectSubject({ endpoint, projectId, roomId });
  mode.value = "standalone";
});

async function submit() {
  if (!client.value || !requirementId.value.trim()) return;
  await client.value.agent.sendTurn({
    name: "requirement.saved",
    reason: `需求 ${requirementId.value.trim()} 已保存，请核对${note.value ? `：${note.value}` : "。"}`,
    payload: { requirementId: requirementId.value.trim(), note: note.value },
  });
  requirementId.value = "";
  note.value = "";
}
</script>

<template>
  <main class="shell">
    <header>
      <h1>刀具需求助手</h1>
      <span class="mode">{{ mode }}</span>
    </header>

    <p v-if="mode === 'standalone-unconfigured'" class="hint">
      独立模式需要在地址栏提供 <code>?project=&amp;room=</code>，例如
      <code>?project=proj_x&amp;room=room_y</code>。
    </p>

    <form v-else @submit.prevent="submit">
      <label>
        需求编号
        <input v-model="requirementId" placeholder="R-1024" />
      </label>
      <label>
        备注
        <textarea v-model="note" rows="3" placeholder="材料、批量、交期…" />
      </label>
      <button type="submit" :disabled="!client">交给 Agent 核对</button>
    </form>
  </main>
</template>

<style>
body {
  margin: 0;
  font-family: system-ui, sans-serif;
  background: #f6f8fb;
  color: #0f172a;
}
.shell {
  max-width: 640px;
  margin: 0 auto;
  padding: 32px 24px;
}
header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
}
h1 {
  font-size: 20px;
}
.mode {
  color: #64748b;
  font-size: 12px;
}
form {
  display: grid;
  gap: 16px;
  margin-top: 24px;
}
label {
  display: grid;
  gap: 6px;
  font-size: 13px;
  color: #475569;
}
input,
textarea {
  padding: 8px 10px;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  font: inherit;
}
button {
  justify-self: start;
  padding: 8px 16px;
  border: 0;
  border-radius: 8px;
  background: #1d4ed8;
  color: #fff;
  font: inherit;
  cursor: pointer;
}
button:disabled {
  background: #94a3b8;
  cursor: not-allowed;
}
.hint {
  margin-top: 24px;
  color: #92400e;
  background: #fef3c7;
  padding: 12px;
  border-radius: 8px;
}
</style>
