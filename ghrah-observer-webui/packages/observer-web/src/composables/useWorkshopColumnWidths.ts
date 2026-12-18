// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import { ref } from "vue";

/**
 * 工坊 IDE 三栏的两侧栏宽（左导航树、右聊天）。中间工作区弹性吃剩余宽度，
 * 所以只持久化这两列；列宽是用户在同一块屏幕上的偏好，不按任务/项目分键。
 *
 * 交互模式与 useConversationWidth 一致：拖拽过程只写内联变量（预览），
 * 松手/键盘才提交响应式状态并写盘；宽度经 CSS 变量流进样式表，
 * 窄屏单列堆叠由容器查询覆盖，变量自然失效。
 */
const TREE_STORAGE_KEY = "ghrah.workspace.workshop-tree-width";
const CHAT_STORAGE_KEY = "ghrah.workspace.workshop-chat-width";

export const WORKSHOP_TREE_WIDTH_DEFAULT_REM = 10.5;
export const WORKSHOP_TREE_WIDTH_MIN_REM = 9;
/** 中间工作区必须保留的最小宽度；两侧栏的最大宽度由工坊自身宽度动态推导。 */
export const WORKSHOP_MAIN_WIDTH_MIN_REM = 24;
/** 栅格两条列间距合计；与 workshop-ide-main 的 gap 保持一致。 */
export const WORKSHOP_COLUMN_GAP_REM = 1;

export const WORKSHOP_CHAT_WIDTH_DEFAULT_REM = 30;
export const WORKSHOP_CHAT_WIDTH_MIN_REM = 18;

/** 方向键每按一次的步长。 */
export const WORKSHOP_COLUMN_WIDTH_STEP_REM = 1;

export const workshopTreeWidthRem = ref(WORKSHOP_TREE_WIDTH_DEFAULT_REM);
export const workshopChatWidthRem = ref(WORKSHOP_CHAT_WIDTH_DEFAULT_REM);

/** 是否已有用户明确提交的宽度。false 时取消预览必须移除变量，回到流体默认。 */
export const workshopTreeWidthHasPreference = ref(false);
export const workshopChatWidthHasPreference = ref(false);

function readStored(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null; // 嵌入/隐私上下文可能禁用存储
  }
}

function writeStored(key: string, value: number) {
  try {
    globalThis.localStorage?.setItem(key, String(value));
  } catch {
    // 存不下就只保留内存状态，交互不受影响
  }
}

function clearStored(key: string) {
  try {
    globalThis.localStorage?.removeItem(key);
  } catch {
    // 同上：存储不可用时内存状态已足够
  }
}

function normalize(
  value: string | number | null | undefined,
  fallback: number,
  min: number,
  max: number | null,
): number {
  if (value == null || (typeof value === "string" && value.trim() === "")) return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  if (max === null) return Number(Math.max(min, parsed).toFixed(2));
  // 两位小数足够，避免拖拽产生的浮点噪声写进存储。
  return Number(Math.min(max, Math.max(min, parsed)).toFixed(2));
}

function applyTreeWidth(value: number) {
  document.documentElement.style.setProperty("--workshop-tree-width", `${value}rem`);
}

function applyChatWidth(value: number) {
  document.documentElement.style.setProperty("--workshop-chat-width", `${value}rem`);
}

export function normalizeWorkshopTreeWidth(value: string | number | null | undefined): number {
  return normalize(value, WORKSHOP_TREE_WIDTH_DEFAULT_REM, WORKSHOP_TREE_WIDTH_MIN_REM, null);
}

export function normalizeWorkshopChatWidth(value: string | number | null | undefined): number {
  return normalize(value, WORKSHOP_CHAT_WIDTH_DEFAULT_REM, WORKSHOP_CHAT_WIDTH_MIN_REM, null);
}

function hasStoredWidth(value: string | null): boolean {
  return value !== null && value.trim() !== "" && Number.isFinite(Number(value));
}

export function initWorkshopColumnWidths() {
  // 没有用户偏好时【不写】CSS 变量：样式表的 fallback 表达式随工坊自身宽度响应式变化，
  // 一旦写了变量就把响应式默认钉死了。
  const treeStored = readStored(TREE_STORAGE_KEY);
  const chatStored = readStored(CHAT_STORAGE_KEY);
  const treeHasPreference = hasStoredWidth(treeStored);
  const chatHasPreference = hasStoredWidth(chatStored);
  workshopTreeWidthRem.value = normalizeWorkshopTreeWidth(treeStored);
  workshopChatWidthRem.value = normalizeWorkshopChatWidth(chatStored);
  workshopTreeWidthHasPreference.value = treeHasPreference;
  workshopChatWidthHasPreference.value = chatHasPreference;
  if (treeHasPreference) applyTreeWidth(workshopTreeWidthRem.value);
  if (chatHasPreference) applyChatWidth(workshopChatWidthRem.value);
}

export function setWorkshopTreeWidth(value: number) {
  workshopTreeWidthRem.value = normalizeWorkshopTreeWidth(value);
  workshopTreeWidthHasPreference.value = true;
  applyTreeWidth(workshopTreeWidthRem.value);
  writeStored(TREE_STORAGE_KEY, workshopTreeWidthRem.value);
}

export function setWorkshopChatWidth(value: number) {
  workshopChatWidthRem.value = normalizeWorkshopChatWidth(value);
  workshopChatWidthHasPreference.value = true;
  applyChatWidth(workshopChatWidthRem.value);
  writeStored(CHAT_STORAGE_KEY, workshopChatWidthRem.value);
}

/** 复位 = 回到「无用户偏好」：清存储并移除变量，列宽重新跟随响应式默认。 */
export function resetWorkshopTreeWidth() {
  workshopTreeWidthRem.value = WORKSHOP_TREE_WIDTH_DEFAULT_REM;
  workshopTreeWidthHasPreference.value = false;
  document.documentElement.style.removeProperty("--workshop-tree-width");
  clearStored(TREE_STORAGE_KEY);
}

export function resetWorkshopChatWidth() {
  workshopChatWidthRem.value = WORKSHOP_CHAT_WIDTH_DEFAULT_REM;
  workshopChatWidthHasPreference.value = false;
  document.documentElement.style.removeProperty("--workshop-chat-width");
  clearStored(CHAT_STORAGE_KEY);
}

/** 拖拽预览：只写内联变量，不碰响应式状态也不写盘，每帧不引起重渲染。 */
export function previewWorkshopTreeWidth(value: number) {
  applyTreeWidth(normalizeWorkshopTreeWidth(value));
}

export function previewWorkshopChatWidth(value: number) {
  applyChatWidth(normalizeWorkshopChatWidth(value));
}

/** 取消拖拽预览：有已提交偏好就回到它；没有偏好则移除变量，重新跟随流体默认。 */
export function cancelWorkshopTreeWidthPreview() {
  if (workshopTreeWidthHasPreference.value) {
    applyTreeWidth(workshopTreeWidthRem.value);
    return;
  }
  document.documentElement.style.removeProperty("--workshop-tree-width");
}

export function cancelWorkshopChatWidthPreview() {
  if (workshopChatWidthHasPreference.value) {
    applyChatWidth(workshopChatWidthRem.value);
    return;
  }
  document.documentElement.style.removeProperty("--workshop-chat-width");
}
