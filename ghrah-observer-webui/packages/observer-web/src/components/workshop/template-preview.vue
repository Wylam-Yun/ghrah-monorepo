<!--
SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>

SPDX-License-Identifier: Apache-2.0
-->

<script setup lang="ts">
import { useI18n } from "vue-i18n";
import type { TemplatePreviewModel } from "./workshop-state";

defineOptions({ name: "WorkshopTemplatePreview" });

defineProps<{
  model: TemplatePreviewModel;
}>();

const { t } = useI18n();
</script>

<template>
  <article class="template-preview">
    <header class="template-preview-head">
      <h4>{{ model.title || "—" }}</h4>
      <p v-if="model.identity" class="template-preview-identity">{{ model.identity }}</p>
      <p v-if="model.tags.length" class="template-preview-identity">
        {{ model.tags.join(" · ") }}
      </p>
    </header>
    <p v-if="model.description" class="template-preview-lead">{{ model.description }}</p>

    <dl class="template-preview-fields">
      <dt>{{ t("workshop.templatePreview.endpoint") }}</dt>
      <dd>{{ model.endpointName || "—" }}</dd>
    </dl>

    <details v-if="model.systemPrompt" class="template-preview-prompt">
      <summary>{{ t("workshop.templatePreview.systemPrompt") }}</summary>
      <pre class="template-preview-prompt-body">{{ model.systemPrompt }}</pre>
    </details>

    <section class="template-preview-members">
      <h5>{{ t("workshop.templatePreview.members", { n: model.members.length }) }}</h5>
      <p v-if="model.members.length === 0" class="template-preview-muted">
        {{ t("workshop.templatePreview.noMembers") }}
      </p>
      <table v-else>
        <thead>
          <tr>
            <th>{{ t("workshop.templatePreview.member") }}</th>
            <th>{{ t("workshop.templatePreview.memberType") }}</th>
            <th>{{ t("workshop.templatePreview.memberSource") }}</th>
            <th>{{ t("workshop.templatePreview.memberVersion") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(item, index) in model.members" :key="`${item.member}#${index}`">
            <td class="template-preview-member-key">{{ item.member }}</td>
            <td>{{ item.type || "—" }}</td>
            <td>{{ item.abilityType || "—" }}</td>
            <td>{{ item.version || "—" }}</td>
          </tr>
        </tbody>
      </table>
    </section>
  </article>
</template>

<style scoped>
.template-preview-head h4 {
  margin: 0;
}

.template-preview-identity {
  margin: 0.25rem 0 0;
  color: var(--color-text-muted);
  font-family: var(--font-ui-code);
  font-size: var(--font-ui-note);
}

.template-preview-lead {
  margin: var(--spacing-2) 0 0;
}

.template-preview-fields {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 0.25rem var(--spacing-3);
  margin: var(--spacing-3) 0 0;
}

.template-preview-fields dt {
  color: var(--color-text-muted);
  font-size: var(--font-ui-note);
}

.template-preview-fields dd {
  margin: 0;
  overflow-wrap: anywhere;
  font-family: var(--font-ui-code);
  font-size: var(--font-ui-note);
}

.template-preview-prompt {
  margin-top: var(--spacing-3);
}

.template-preview-prompt summary {
  cursor: pointer;
  color: var(--color-text-muted);
  font-size: var(--font-ui-note);
}

.template-preview-prompt-body {
  margin: 0.25rem 0 0;
  padding: var(--spacing-2);
  background: var(--color-surface-2);
  border-radius: var(--radius-md);
  font-family: var(--font-ui-code);
  font-size: var(--font-ui-note);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 16rem;
  overflow-y: auto;
}

.template-preview-members {
  margin-top: var(--spacing-3);
}

.template-preview-members h5 {
  margin: 0 0 0.25rem;
  font-weight: 600;
}

.template-preview-muted {
  color: var(--color-text-muted);
  font-size: var(--font-ui-note);
}

.template-preview-members table {
  border-collapse: collapse;
  width: 100%;
}

.template-preview-members th,
.template-preview-members td {
  border: 1px solid var(--color-border);
  padding: 0.125rem 0.375rem;
  text-align: left;
  font-size: var(--font-ui-note);
}

.template-preview-members th {
  color: var(--color-text-muted);
  font-weight: 500;
}

.template-preview-member-key {
  font-family: var(--font-ui-code);
  overflow-wrap: anywhere;
}
</style>
