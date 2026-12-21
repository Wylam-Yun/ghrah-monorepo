<!--
SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>

SPDX-License-Identifier: Apache-2.0
-->

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { useConnectionStore } from "@ghrah/observer-core";
import BaseModal from "@/components/ui/base-modal.vue";
import UiButton from "@/components/ui/button.vue";
import UiSelect from "@/components/ui/select.vue";

interface TrajectoryItem {
  session_id: string;
  project_id: string;
  project_name?: string;
  branch_id: string;
  title: string;
  node_count: number;
  started_at?: string;
  updated_at?: string;
  ability_names?: string[];
  source_db: string;
}

const props = defineProps<{
  /** 目标能力全名（ns.name）；目录接口按它解析 package_root。 */
  abilityFullName: string;
  /** 当前工坊任务已执行的测试轮次；用于反查本任务轨迹。 */
  testTurnIds: string[];
  /** 由父组件读取轮次详情，弹窗不感知测试目标 Agent。 */
  readTurnDetail: (turnId: string) => Promise<{ turn: { session_id: string } }>;
}>();

const emit = defineEmits<{
  close: [];
  created: [taskId: string];
}>();

const { t } = useI18n();
const connection = useConnectionStore();
const apiBase = computed(() => (connection.httpBaseUrl || "").replace(/\/$/, ""));

const tab = ref<"upload" | "instance">("instance");
const uploading = ref(false);
const uploadError = ref("");
const uploadedSourceDb = ref("");
const uploadedSessions = ref<TrajectoryItem[]>([]);
const taskTrajectories = ref<TrajectoryItem[]>([]);
const taskTrajectoryLoading = ref(false);
const taskTrajectoryError = ref("");
const models = ref<Array<{ name: string; model_name?: string }>>([]);
const modelEndpoint = ref("");
const submitting = ref(false);
const formError = ref("");
const createdTaskId = ref("");

function apiUrl(path: string): string {
  return `${apiBase.value}${path}`;
}

// eslint-disable-next-line no-undef -- RequestInit 是 DOM lib 环境类型；no-undef 不识别 vue script 块的类型位用法（typescript-eslint 官方建议 TS 关闭该规则）。
async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(apiUrl(path), init);
  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const payload = (await response.json()) as { detail?: string };
      detail = typeof payload.detail === "string" ? payload.detail : detail;
    } catch {
      /* keep status text */
    }
    throw new Error(detail);
  }
  return (await response.json()) as T;
}

async function handleFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  uploadError.value = "";
  if (!file) return;
  uploading.value = true;
  try {
    const body = new FormData();
    body.append("file", file, file.name);
    const payload = await api<{ source_db: string; sessions: TrajectoryItem[] }>(
      "/api/v1/evolution/trajectories/import",
      { method: "POST", body },
    );
    uploadedSourceDb.value = payload.source_db;
    uploadedSessions.value = payload.sessions;
  } catch (cause) {
    uploadedSourceDb.value = "";
    uploadedSessions.value = [];
    uploadError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    uploading.value = false;
    input.value = "";
  }
}

async function loadInstance(): Promise<void> {
  taskTrajectoryLoading.value = true;
  taskTrajectoryError.value = "";
  try {
    const sessionIds = new Set<string>();
    for (const turnId of props.testTurnIds) {
      const detail = await props.readTurnDetail(turnId);
      if (detail.turn.session_id) sessionIds.add(detail.turn.session_id);
    }
    const payload = await api<TrajectoryItem[]>("/api/v1/evolution/catalog/trajectories");
    taskTrajectories.value = payload.filter((item) => sessionIds.has(item.session_id));
  } catch (cause) {
    taskTrajectories.value = [];
    taskTrajectoryError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    taskTrajectoryLoading.value = false;
  }
}

onMounted(async () => {
  try {
    const payload = await api<Array<{ name: string; model_name?: string }>>(
      "/api/v1/evolution/models",
    );
    models.value = payload;
    modelEndpoint.value =
      payload.find((item) => item.name.includes("glm"))?.name ?? payload[0]?.name ?? "";
  } catch {
    models.value = [];
  }
  void loadInstance();
});

const canCreate = computed(() => {
  if (submitting.value || createdTaskId.value) return false;
  if (!props.abilityFullName) return false;
  return tab.value === "upload" ? uploadedSourceDb.value !== "" : taskTrajectories.value.length > 0;
});

async function submit(): Promise<void> {
  formError.value = "";
  if (!canCreate.value) {
    formError.value = t("workshop.evolution.errorNoTrajectory");
    return;
  }
  submitting.value = true;
  try {
    let body: Record<string, unknown>;
    if (tab.value === "upload") {
      // 上传路径：全部纳入（P0 目标判定会自动过滤不相关轨迹）。
      body = {
        source_db: uploadedSourceDb.value,
        ability_root: null,
        model_endpoint: modelEndpoint.value || null,
        mode: "full",
      };
      // ability_root 需要真实包目录：从 abilities 目录接口按全名解析。
      const abilities = await api<Array<{ full_name: string; package_root: string }>>(
        "/api/v1/evolution/catalog/abilities",
      );
      const matched = abilities.find((item) => item.full_name === props.abilityFullName);
      if (!matched) {
        formError.value = t("workshop.evolution.errorNoAbility");
        return;
      }
      body.ability_root = matched.package_root;
    } else {
      // 本任务选择：只提交测试轮次反查出的 session，让后端按 project+session 精选。
      const abilities = await api<Array<{ full_name: string; package_root: string }>>(
        "/api/v1/evolution/catalog/abilities",
      );
      const matched = abilities.find((item) => item.full_name === props.abilityFullName);
      if (!matched) {
        formError.value = t("workshop.evolution.errorNoAbility");
        return;
      }
      body = {
        ability_full_name: props.abilityFullName,
        selections: taskTrajectories.value.map((item) => ({
          project_id: item.project_id,
          session_id: item.session_id,
        })),
        model_endpoint: modelEndpoint.value || null,
        mode: "full",
      };
    }
    const created = await api<{ task_id: string }>("/api/v1/evolution/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    createdTaskId.value = created.task_id;
    await api(`/api/v1/evolution/tasks/${encodeURIComponent(created.task_id)}/start`, {
      method: "POST",
    });
    emit("created", created.task_id);
  } catch (cause) {
    formError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <BaseModal :title="t('workshop.evolution.title')" size="lg" @request-close="emit('close')">
    <p class="workshop-evolution-target">
      {{ t("workshop.quality.target") }}
      <code>{{ props.abilityFullName }}</code>
    </p>

    <div class="workshop-evolution-tabs" role="tablist">
      <button
        type="button"
        :class="{ active: tab === 'upload' }"
        role="tab"
        :aria-selected="tab === 'upload'"
        @click="tab = 'upload'"
      >
        {{ t("workshop.evolution.tabUpload") }}
      </button>
      <button
        type="button"
        :class="{ active: tab === 'instance' }"
        role="tab"
        :aria-selected="tab === 'instance'"
        @click="tab = 'instance'"
      >
        {{ t("workshop.evolution.tabInstance") }}
      </button>
    </div>

    <div v-if="tab === 'upload'" class="workshop-evolution-tabpanel">
      <p class="workshop-evolution-hint">{{ t("workshop.evolution.uploadHint") }}</p>
      <input
        class="workshop-evolution-file"
        type="file"
        :disabled="uploading"
        @change="handleFile"
      />
      <p v-if="uploading" class="workshop-muted">{{ t("common.loading") }}</p>
      <p v-if="uploadError" class="workshop-evolution-error" role="alert">
        {{ t("workshop.evolution.uploadFailed", { detail: uploadError }) }}
      </p>
      <p v-if="uploadedSourceDb" class="workshop-evolution-done">
        {{ t("workshop.evolution.uploaded", { count: uploadedSessions.length }) }}
      </p>
      <ul v-if="uploadedSessions.length" class="workshop-evolution-session-list">
        <li v-for="item in uploadedSessions.slice(0, 8)" :key="item.session_id">
          <span>{{ item.title }}</span>
          <span class="workshop-muted">· {{ item.node_count }} nodes</span>
        </li>
        <li v-if="uploadedSessions.length > 8" class="workshop-muted">
          + {{ uploadedSessions.length - 8 }} …
        </li>
      </ul>
    </div>

    <div v-else class="workshop-evolution-tabpanel">
      <p v-if="taskTrajectoryLoading" class="workshop-muted">{{ t("common.loading") }}</p>
      <p v-else-if="taskTrajectoryError" class="workshop-evolution-error" role="alert">
        {{ taskTrajectoryError }}
      </p>
      <p v-else-if="!taskTrajectories.length" class="workshop-muted">
        {{ t("workshop.evolution.instanceEmpty") }}
      </p>
      <ul v-else class="workshop-evolution-session-list">
        <li
          v-for="item in taskTrajectories.slice(0, 8)"
          :key="`${item.project_id}:${item.session_id}`"
        >
          <span>{{ item.title }}</span>
          <span class="workshop-muted">· {{ item.node_count }} nodes</span>
        </li>
        <li v-if="taskTrajectories.length > 8" class="workshop-muted">
          + {{ taskTrajectories.length - 8 }} …
        </li>
      </ul>
    </div>

    <label class="workshop-evolution-field">
      <span>{{ t("quality.dialog.model") }}</span>
      <UiSelect v-model="modelEndpoint">
        <option value="">{{ t("quality.dialog.modelDefault") }}</option>
        <option v-for="item in models" :key="item.name" :value="item.name">
          {{ item.name }}<template v-if="item.model_name"> · {{ item.model_name }}</template>
        </option>
      </UiSelect>
    </label>

    <p v-if="formError" class="workshop-evolution-error" role="alert">{{ formError }}</p>
    <p v-if="createdTaskId" class="workshop-evolution-done">
      {{ t("workshop.evolution.created", { id: createdTaskId }) }}
    </p>

    <template #footer>
      <UiButton variant="ghost" size="sm" @click="emit('close')">
        {{ createdTaskId ? t("common.close") : t("common.cancel") }}
      </UiButton>
      <UiButton
        v-if="!createdTaskId"
        variant="primary"
        size="sm"
        :disabled="!canCreate"
        @click="submit"
      >
        {{ submitting ? t("workshop.evolution.creating") : t("workshop.evolution.confirm") }}
      </UiButton>
    </template>
  </BaseModal>
</template>

<style scoped>
.workshop-evolution-target {
  margin: 0 0 0.75rem;
  font-size: var(--font-size-sm);
  word-break: break-all;
}
.workshop-evolution-tabs {
  display: flex;
  gap: 0.5rem;
  margin-bottom: 0.75rem;
}
.workshop-evolution-tabs button {
  border: 1px solid var(--color-border);
  background: transparent;
  border-radius: 6px;
  padding: 0.25rem 0.75rem;
  font-size: var(--font-size-sm);
  cursor: pointer;
}
.workshop-evolution-tabs button.active {
  background: var(--color-selected);
  border-color: var(--color-selected-line);
}
.workshop-evolution-tabpanel {
  margin-bottom: 0.75rem;
}
.workshop-evolution-hint {
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
  margin: 0 0 0.5rem;
}
.workshop-evolution-file {
  font-size: var(--font-size-sm);
}
.workshop-evolution-session-list {
  list-style: none;
  margin: 0.5rem 0 0;
  padding: 0;
  max-height: 12rem;
  overflow-y: auto;
  font-size: var(--font-size-sm);
}
.workshop-evolution-session-list li {
  display: flex;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.15rem 0;
  border-bottom: 1px solid var(--color-border);
}
.workshop-evolution-field {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  font-size: var(--font-size-sm);
  margin-bottom: 0.5rem;
}
.workshop-evolution-error {
  color: var(--color-danger);
  margin: 0.5rem 0;
}
.workshop-evolution-done {
  color: var(--color-success);
  margin: 0.5rem 0;
  word-break: break-all;
}
</style>
