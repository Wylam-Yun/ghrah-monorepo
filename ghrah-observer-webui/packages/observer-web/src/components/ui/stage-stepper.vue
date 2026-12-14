<!--
SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>

SPDX-License-Identifier: Apache-2.0
-->

<script setup lang="ts">
import type { StageStepperNode } from "./stage-stepper";

const props = defineProps<{
  nodes: StageStepperNode[];
  currentNote?: string;
  itemsLabel?: string;
  ariaLabel?: string;
  selectableKeys?: readonly string[];
  compact?: boolean;
}>();

const emit = defineEmits<{
  select: [key: string];
}>();

function select(key: string) {
  if (props.selectableKeys?.includes(key)) emit("select", key);
}
</script>

<template>
  <div
    class="stage-stepper quality-stepper"
    :class="{ 'stage-stepper--compact': compact }"
    role="list"
    :aria-label="ariaLabel"
  >
    <div
      v-for="node in nodes"
      :key="node.key"
      :class="[
        'stage-step',
        'quality-step',
        `is-${node.state}`,
        { 'stage-step-selectable': selectableKeys?.includes(node.key) },
      ]"
      role="listitem"
      @click="select(node.key)"
    >
      <span class="stage-step-node quality-step-node" aria-hidden="true">{{ node.glyph }}</span>
      <span class="stage-step-label quality-step-label">{{ node.label ?? node.key }}</span>
      <span class="stage-step-note quality-step-note" :class="{ 'sr-only': compact }">{{
        node.note
      }}</span>
    </div>
  </div>
  <p v-if="currentNote || itemsLabel" class="stage-step-current quality-step-current">
    <span>{{ currentNote }}</span>
    <span v-if="itemsLabel" class="stage-step-count quality-step-count">{{ itemsLabel }}</span>
  </p>
</template>

<style scoped>
.stage-stepper {
  display: flex;
  padding-top: var(--spacing-2);
}

.stage-step {
  position: relative;
  flex: 1;
  min-width: 0;
  text-align: center;
}

.stage-step::after {
  content: "";
  position: absolute;
  top: 0.7rem;
  left: calc(50% + 0.9rem);
  right: calc(-50% + 0.9rem);
  height: 1px;
  background: var(--color-border);
}

.stage-step:last-child::after {
  display: none;
}

.stage-step-selectable {
  cursor: pointer;
}

.stage-step-node {
  position: relative;
  z-index: 1;
  display: grid;
  place-items: center;
  width: 1.4rem;
  height: 1.4rem;
  margin: 0 auto;
  border: 1px solid var(--color-border-strong);
  border-radius: 50%;
  background: var(--color-surface);
  color: var(--color-text-subtle);
  font-family: var(--font-ui-code);
  font-size: var(--font-ui-eyebrow);
}

.stage-step-label {
  display: block;
  margin-top: var(--spacing-2);
  color: var(--color-text-muted);
  font-size: var(--font-ui-note);
}

.stage-step-note {
  display: block;
  margin-top: 0.125rem;
  color: var(--color-text-subtle);
  font-family: var(--font-ui-code);
  font-size: var(--font-ui-eyebrow);
  overflow-wrap: anywhere;
}

.stage-step.is-done .stage-step-node {
  border-color: var(--color-success);
  color: var(--color-success);
}

.stage-step.is-done::after {
  background: var(--color-success);
}

.stage-step.is-active .stage-step-node {
  border-color: var(--color-action);
  color: var(--color-action);
  animation: stage-pulse 1.8s ease-in-out infinite;
}

.stage-step.is-waiting .stage-step-node {
  border-color: var(--color-warn);
  color: var(--color-warn);
}

.stage-step.is-failed .stage-step-node {
  border-color: var(--color-danger);
  color: var(--color-danger);
}

.stage-step.is-failed .stage-step-label {
  color: var(--color-danger);
}

.stage-step.is-interrupted .stage-step-node {
  border-color: var(--color-warn);
  color: var(--color-warn);
}

.stage-stepper--compact {
  padding-top: 0;
}

.stage-stepper--compact .stage-step::after {
  top: 0.625rem;
  left: calc(50% + 0.75rem);
  right: calc(-50% + 0.75rem);
}

.stage-stepper--compact .stage-step-node {
  width: 1.25rem;
  height: 1.25rem;
  font-size: 0.6875rem;
}

.stage-stepper--compact .stage-step-label {
  margin-top: 0.25rem;
  font-size: var(--font-ui-eyebrow);
  line-height: 1.2;
}

.stage-step-current {
  display: flex;
  gap: var(--spacing-3);
  align-items: baseline;
  margin: var(--spacing-3) 0 0;
  color: var(--color-text-muted);
  font-size: var(--font-ui-note);
}

.stage-step-count {
  margin-left: auto;
  font-family: var(--font-ui-code);
  font-size: var(--font-ui-eyebrow);
  color: var(--color-text-subtle);
}

@keyframes stage-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--color-action) 18%, transparent);
  }
  50% {
    box-shadow: 0 0 0 0.25rem color-mix(in srgb, var(--color-action) 6%, transparent);
  }
}
</style>
