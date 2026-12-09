<!--
SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>

SPDX-License-Identifier: Apache-2.0
-->

<script setup lang="ts">
import type { QualityCheckStatusView, QualityCheckSummaryView } from "@ghrah/protocol";
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import StageStepper from "@/components/ui/stage-stepper.vue";
import type { StageStepperNode, StageStepperState } from "@/components/ui/stage-stepper";

const props = defineProps<{
  task: QualityCheckSummaryView;
  status?: QualityCheckStatusView;
}>();

const { t } = useI18n();

const STAGES = ["create", "facts", "agent", "verify", "persist", "verdict"] as const;
const TOTAL_ITEMS = 6;

type QualityStageKey = (typeof STAGES)[number];

type QualityStageNode = StageStepperNode & {
  key: QualityStageKey;
  order: number;
  state: StageStepperState;
};

const nodes = computed<QualityStageNode[]>(() => {
  const { task, status } = props;
  const list: QualityStageNode[] = STAGES.map((key, index) => ({
    key,
    order: index + 1,
    state: "idle",
    note: t(`quality.stageSub.${key}`),
    glyph: String(index + 1),
    label: t(`quality.stage.${key}`),
  }));
  const markDone = (until: number) => {
    for (let index = 0; index < until && index < list.length; index += 1) {
      list[index].state = "done";
      list[index].glyph = "✓";
    }
  };
  const itemsDone = status?.progress?.items_done ?? 0;

  if (task.state === "pending") {
    markDone(2);
    list[2].state = "waiting";
    list[2].note = t("quality.note.waitStart");
  } else if (task.state === "queued") {
    markDone(2);
    list[2].state = "active";
    list[2].note = t("quality.note.queued");
  } else if (task.state === "running") {
    const active = 2;
    markDone(active);
    list[active].state = "active";
    list[active].note = `${itemsDone}/${TOTAL_ITEMS}`;
  } else if (task.state === "done") {
    markDone(6);
    const rejected = status?.error?.code === "rejected" || task.verdict === "reject";
    list[5].state = rejected ? "failed" : "done";
    list[5].glyph = rejected ? "✕" : "✓";
    list[5].note = task.verdict ? t(`quality.verdict.${task.verdict}`) : t("quality.note.done");
  } else if (task.state === "failed") {
    markDone(2);
    list[2].state = "failed";
    list[2].glyph = "✕";
    list[2].note = status?.error?.code ?? t("quality.state.failed");
  } else if (task.state === "interrupted") {
    markDone(2);
    list[2].state = "interrupted";
    list[2].glyph = "!";
    list[2].note = t("quality.note.interrupted");
  } else {
    markDone(2);
    list[2].note = t("quality.note.stale");
  }
  return list;
});

const currentNote = computed(() => {
  const { task, status } = props;
  if (task.state === "running") return status?.progress?.current || t("quality.note.running");
  if (task.state === "queued") return t("quality.note.queued");
  if (task.state === "pending") return t("quality.note.waitStart");
  if (task.state === "done") return t("quality.note.done");
  if (task.state === "failed") return status?.error?.detail ?? t("quality.state.failed");
  if (task.state === "interrupted") return t("quality.note.interrupted");
  return t("quality.note.stale");
});

const itemsLabel = computed(() => {
  const done =
    props.task.state === "done" ? TOTAL_ITEMS : (props.status?.progress?.items_done ?? 0);
  return `${done}/${TOTAL_ITEMS}`;
});
</script>

<template>
  <StageStepper :nodes="nodes" :current-note="currentNote" :items-label="itemsLabel" />
</template>
