<!--
SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>

SPDX-License-Identifier: Apache-2.0
-->

<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";

/**
 * 工坊 IDE 三栏的宽度手柄：树|中间 一条，中间|聊天 一条。
 *
 * 交互协议与 chat/conversation-resizer 相同（拖拽预览、松手提交、键盘步进、双击复位），
 * 区别在于列不是居中的：位移 1:1 映射到列宽，左手柄向右拖变宽、右手柄向左拖变宽。
 *
 * 只负责交互，不持有状态：preview 由父级写内联变量，commit 才写响应式状态与存储。
 */
const props = defineProps<{
  /** tree：树|中间手柄，向右拖树变宽；chat：中间|聊天手柄，向左拖聊天变宽。 */
  side: "tree" | "chat";
  /** 已提交的列宽（rem）。 */
  width: number;
  min: number;
  /** 动态上限；null 表示父网格无法解析宽度，退回只按最小值限制。 */
  max: number | null;
  step: number;
}>();

const emit = defineEmits<{
  preview: [width: number];
  commit: [width: number];
  cancel: [];
  reset: [];
}>();

const { t } = useI18n();

// 抓手只在悬停、拖拽或键盘聚焦时渲染；命中区本身常驻（否则无从悬停）。
const hovering = ref(false);
const dragging = ref(false);
const focused = ref(false);
const gripVisible = computed(() => hovering.value || dragging.value || focused.value);

const rootEl = ref<HTMLElement | null>(null);
/** separator 报给辅助技术的当前宽度：优先跟实际列宽，而不是无偏好时的名义默认值。 */
const measuredWidth = ref(props.width);
let gridObserver: ResizeObserver | null = null;

function measureCurrentWidth() {
  // 拖拽中不写响应式量：preview 的设计是只改内联 CSS 变量，不触发 Vue 重渲染。
  if (dragging.value) return;
  if (rootEl.value) measuredWidth.value = currentWidthRem(rootEl.value);
}

function scheduleMeasureCurrentWidth() {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(measureCurrentWidth);
    return;
  }
  measureCurrentWidth();
}

onMounted(() => {
  measureCurrentWidth();
  // 首帧再量一次：嵌入页或测试环境的样式计算可能在 mounted 后才完全落地。
  scheduleMeasureCurrentWidth();
  const grid = rootEl.value?.parentElement;
  if (grid && typeof ResizeObserver === "function") {
    gridObserver = new ResizeObserver(measureCurrentWidth);
    gridObserver.observe(grid);
  }
});

function cancelActiveDrag() {
  if (!dragging.value) return;
  dragging.value = false;
  // 取消时让父级回到拖拽前的提交态：有偏好回偏好，无偏好回流体默认。
  emit("cancel");
  scheduleMeasureCurrentWidth();
}

onBeforeUnmount(() => {
  cancelActiveDrag();
  gridObserver?.disconnect();
  gridObserver = null;
});

onDeactivated(cancelActiveDrag);

/** tree 列在左，右移变宽；chat 列在右，左移变宽。 */
const direction = computed(() => (props.side === "tree" ? 1 : -1));
const growKey = computed(() => (props.side === "tree" ? "ArrowRight" : "ArrowLeft"));
const shrinkKey = computed(() => (props.side === "tree" ? "ArrowLeft" : "ArrowRight"));

let startX = 0;
let startWidth = 0;
let pending = 0;

function clamp(value: number): number {
  const upper = props.max ?? Number.POSITIVE_INFINITY;
  return Math.min(upper, Math.max(props.min, value));
}

function commitWidth(width: number) {
  emit("commit", width);
  scheduleMeasureCurrentWidth();
}

/** 1px 折合多少 rem：以根字号为准，字号缩放后拖拽手感保持一致。 */
function pxToRem(): number {
  const root = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Number.isFinite(root) && root > 0 ? 1 / root : 1 / 16;
}

/**
 * 读出父网格此刻的真实列宽。无用户偏好时列宽是容器查询算出来的流体值，
 * 不能只拿 props 里的名义默认值当拖拽起点，否则手柄一碰就先跳一档。
 */
function currentWidthRem(handle: HTMLElement): number {
  const grid = handle.parentElement;
  if (!grid) return props.width;
  const columns = getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/);
  const column = props.side === "tree" ? columns[0] : columns.at(-1);
  const px = Number.parseFloat(column ?? "");
  if (!Number.isFinite(px) || px <= 0) return props.width;
  return clamp(px * pxToRem());
}

function onPointerDown(event: PointerEvent) {
  if (event.button !== 0) return;
  dragging.value = true;
  startX = event.clientX;
  startWidth = currentWidthRem(event.currentTarget as HTMLElement);
  pending = startWidth;
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  // 拖拽时不要选中文本，也不要触发浏览器的原生拖拽。
  event.preventDefault();
}

function onPointerMove(event: PointerEvent) {
  if (!dragging.value) return;
  pending = clamp(startWidth + (event.clientX - startX) * pxToRem() * direction.value);
  emit("preview", pending);
}

function onPointerUp(event: PointerEvent) {
  if (!dragging.value) return;
  const widthChanged = Math.abs(pending - startWidth) >= 0.01;
  dragging.value = false;
  const target = event.currentTarget as HTMLElement;
  if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
  if (!widthChanged) {
    emit("cancel");
    scheduleMeasureCurrentWidth();
    return;
  }
  commitWidth(pending);
}

function onPointerCancel(event: PointerEvent) {
  if (!dragging.value) return;
  const target = event.currentTarget as HTMLElement;
  if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
  cancelActiveDrag();
}

function onLostPointerCapture() {
  cancelActiveDrag();
}

function onKeydown(event: KeyboardEvent) {
  const width = currentWidthRem(event.currentTarget as HTMLElement);
  if (event.key === growKey.value) {
    event.preventDefault();
    commitWidth(clamp(width + props.step));
    return;
  }
  if (event.key === shrinkKey.value) {
    event.preventDefault();
    commitWidth(clamp(width - props.step));
    return;
  }
  if (event.key === "Home") {
    event.preventDefault();
    commitWidth(props.min);
    return;
  }
  if (event.key === "End") {
    event.preventDefault();
    if (props.max !== null) commitWidth(props.max);
  }
}

function onDoubleClick() {
  emit("reset");
  scheduleMeasureCurrentWidth();
}
</script>

<template>
  <div
    ref="rootEl"
    :class="['workshop-column-resizer', `is-${side}`, { 'is-active': dragging }]"
    role="separator"
    aria-orientation="vertical"
    :aria-label="t('workshop.ide.resize.handle')"
    :aria-valuenow="Math.round(measuredWidth)"
    :aria-valuemin="min"
    :aria-valuemax="max ?? undefined"
    :title="t('workshop.ide.resize.hint')"
    tabindex="0"
    @pointerenter="hovering = true"
    @pointerleave="hovering = false"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerCancel"
    @lostpointercapture="onLostPointerCapture"
    @keydown="onKeydown"
    @focus="focused = true"
    @blur="focused = false"
    @dblclick="onDoubleClick"
  >
    <span v-if="gripVisible" class="workshop-column-grip" />
  </div>
</template>

<style scoped>
/*
 * 手柄跨在网格间隙上：命中区宽 0.75rem 居中于间隙，两侧各压栏内 0.125rem，
 * 不挡滚动条（栏自身的滚动条在内侧 padding 里）。位置用与列宽相同的 CSS 变量
 * 推算，列宽变化（含拖拽预览）手柄同步跟住。
 */
.workshop-column-resizer {
  position: absolute;
  inset-block: 0;
  display: flex;
  width: 0.75rem;
  align-items: center;
  justify-content: center;
  cursor: col-resize;
  touch-action: none;
  user-select: none;
  z-index: 4;
}

.workshop-column-resizer.is-tree {
  left: calc(
    var(--workshop-tree-width, var(--workshop-tree-width-fallback, 10.5rem)) + var(--spacing-2) /
      2 - 0.375rem
  );
}

.workshop-column-resizer.is-chat {
  right: calc(
    var(--workshop-chat-width, var(--workshop-chat-width-fallback, 30rem)) + var(--spacing-2) / 2 -
      0.375rem
  );
}

.workshop-column-grip {
  width: 0.1875rem;
  height: 2.5rem;
  border-radius: 999px;
  background: var(--color-border-strong);
  transition:
    background-color 0.15s ease,
    height 0.15s ease;
}

.workshop-column-resizer:hover .workshop-column-grip,
.workshop-column-resizer.is-active .workshop-column-grip,
.workshop-column-resizer:focus-visible .workshop-column-grip {
  height: 4rem;
  background: var(--color-text-subtle);
}

.workshop-column-resizer:focus-visible {
  outline: 0.125rem solid var(--color-selected-line);
  outline-offset: 0.125rem;
  border-radius: 0.25rem;
}

/* 窄屏单列堆叠时没有列宽可调，手柄隐藏；断点与 workshop-ide-main 保持一致。 */
@container workshop-shell (max-width: 54rem) {
  .workshop-column-resizer {
    display: none;
  }
}
</style>
