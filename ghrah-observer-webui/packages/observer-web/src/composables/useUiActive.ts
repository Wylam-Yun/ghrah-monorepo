// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import {
  computed,
  getCurrentInstance,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  ref,
} from "vue";

const documentHidden = ref(typeof document === "undefined" ? false : document.hidden);
let visibilityListenerInstalled = false;

function installVisibilityListener() {
  if (visibilityListenerInstalled || typeof document === "undefined") return;
  visibilityListenerInstalled = true;
  documentHidden.value = document.hidden;
  document.addEventListener("visibilitychange", () => {
    documentHidden.value = document.hidden;
  });
}

/** 浏览器标签页是否隐藏。模块级共享一个监听，所有轮询 gate 读同一份事实。 */
export function useDocumentHidden() {
  installVisibilityListener();
  return documentHidden;
}

/**
 * 当前调用组件是否处于活跃树冠。KeepAlive 切走时变 false；普通组件在卸载前一直 true。
 * 在组件外调用（纯逻辑单测）没有宿主可跟踪，保守按活跃处理。
 */
export function useComponentActive() {
  const active = ref(true);
  if (getCurrentInstance()) {
    onActivated(() => {
      active.value = true;
    });
    onDeactivated(() => {
      active.value = false;
    });
    onBeforeUnmount(() => {
      active.value = false;
    });
  }
  return active;
}

/** 页面可见且组件仍在活跃树冠时，被动 UI 刷新才允许运行。 */
export function useUiActive() {
  const hidden = useDocumentHidden();
  const componentActive = useComponentActive();
  return computed(() => !hidden.value && componentActive.value);
}
