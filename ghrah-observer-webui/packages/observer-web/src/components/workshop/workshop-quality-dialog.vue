<!--
SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>

SPDX-License-Identifier: Apache-2.0
-->

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import BaseModal from "@/components/ui/base-modal.vue";
import UiButton from "@/components/ui/button.vue";
import UiSelect from "@/components/ui/select.vue";
import {
  useQualityCheck,
  type CreateQualityTaskInput,
  type QualityEndpointOption,
  type QualityTask,
} from "@/composables/useQualityCheck";

const props = defineProps<{
  /** 工坊任务给的能力身份：ability（ns.name）、version、skill 成员键。 */
  ability: string;
  abilityVersion: string;
  skill: string;
  projectId: string | null;
}>();

const emit = defineEmits<{
  close: [];
  /** 任务创建成功后回传句柄（父级可据此轮询并打开报告）。 */
  created: [task: QualityTask];
}>();

const { t } = useI18n();
const quality = useQualityCheck();
const endpoints = ref<QualityEndpointOption[]>([]);
const modelEndpoint = ref("");
const loadingEndpoints = ref(true);
const submitting = ref(false);
const submitError = ref<string | null>(null);
const createdTask = ref<QualityTask | null>(null);

// 真机实测默认 300s 预算在慢网关下必超时；900s 稳定（2026-12-17 验证结论）。
const timeoutSeconds = ref("900");
const autoStart = ref(true);

const canSubmit = computed(
  () => props.ability !== "" && props.skill !== "" && !submitting.value && !createdTask.value,
);

watch(
  () => props.projectId,
  (id) => {
    void quality.connect(id);
  },
  { immediate: true },
);

onMounted(async () => {
  try {
    endpoints.value = await quality.loadEndpoints();
    modelEndpoint.value =
      endpoints.value.find((item) => item.name.includes("glm"))?.name ??
      endpoints.value[0]?.name ??
      "";
  } catch {
    endpoints.value = [];
  } finally {
    loadingEndpoints.value = false;
  }
});

async function submit(): Promise<void> {
  submitError.value = null;
  if (!canSubmit.value) {
    submitError.value = t("workshop.quality.errorMissing");
    return;
  }
  submitting.value = true;
  const input: CreateQualityTaskInput = {
    ability: props.ability,
    ability_version: props.abilityVersion,
    skill: props.skill,
    model_endpoint: modelEndpoint.value || null,
    max_turns: null,
    max_tool_calls: null,
    timeout_s: Number(timeoutSeconds.value) || null,
    auto_start: autoStart.value,
  };
  try {
    const created = await quality.create(input);
    if (!created) {
      submitError.value = quality.error.value ?? t("workshop.quality.errorCreate");
      return;
    }
    createdTask.value = created;
    if (!autoStart.value) await quality.start(created.check_id);
    emit("created", created);
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <BaseModal :title="t('workshop.quality.title')" size="md" @request-close="emit('close')">
    <p class="workshop-quality-target">
      {{ t("workshop.quality.target") }}
      <code>{{ props.ability }}@{{ props.abilityVersion }}</code>
      ·
      <code>{{ props.skill }}</code>
    </p>

    <label class="quality-field">
      <span>{{ t("quality.dialog.model") }}</span>
      <UiSelect v-model="modelEndpoint" :disabled="loadingEndpoints">
        <option value="">{{ t("quality.dialog.modelDefault") }}</option>
        <option v-for="endpoint in endpoints" :key="endpoint.id" :value="endpoint.name">
          {{ endpoint.name }} · {{ endpoint.modelName }} · {{ endpoint.providerName }}
        </option>
      </UiSelect>
    </label>

    <label class="quality-field">
      <span>{{ t("workshop.quality.timeout") }}</span>
      <UiSelect v-model="timeoutSeconds">
        <option value="300">300s</option>
        <option value="900">900s（推荐）</option>
        <option value="1800">1800s</option>
      </UiSelect>
    </label>

    <label class="quality-field quality-inline">
      <input v-model="autoStart" type="checkbox" />
      <span>{{ t("workshop.quality.autoStart") }}</span>
    </label>

    <p v-if="submitError" class="workshop-quality-error" role="alert">{{ submitError }}</p>

    <p v-if="createdTask" class="workshop-quality-done">
      {{ t("workshop.quality.created", { id: createdTask.check_id }) }}
    </p>

    <template #footer>
      <UiButton variant="ghost" size="sm" @click="emit('close')">
        {{ createdTask ? t("common.close") : t("common.cancel") }}
      </UiButton>
      <UiButton
        v-if="!createdTask"
        variant="primary"
        size="sm"
        :disabled="!canSubmit"
        @click="submit"
      >
        {{ t("workshop.quality.submit") }}
      </UiButton>
    </template>
  </BaseModal>
</template>

<style scoped>
.quality-field {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  margin-bottom: 0.75rem;
  font-size: var(--font-size-sm);
}
.quality-inline {
  flex-direction: row;
  align-items: center;
  gap: 0.5rem;
}
.workshop-quality-target {
  margin: 0 0 0.75rem;
  font-size: var(--font-size-sm);
  word-break: break-all;
}
.workshop-quality-error {
  color: var(--color-danger, #c53030);
  margin: 0.5rem 0;
}
.workshop-quality-done {
  color: var(--color-success, #2f855a);
  margin: 0.5rem 0;
  word-break: break-all;
}
</style>
