// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

import { defineStore } from "pinia";
import { ref } from "vue";

import { deriveHttpBase } from "../http.js";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting";

function readWsQueryParam(): string {
  const search = (globalThis as { window?: { location?: { search?: string } } }).window?.location
    ?.search;
  if (!search) return "";
  const match = /[?&]ws=([^&]*)/u.exec(search);
  if (!match?.[1]) return "";
  try {
    return decodeURIComponent(match[1]).trim();
  } catch {
    return "";
  }
}

export const useConnectionStore = defineStore("ghrah-connection", () => {
  const state = ref<ConnectionState>("disconnected");
  const injectedUrl = readWsQueryParam();
  const serverUrl = ref(
    injectedUrl ||
      (import.meta.env?.VITE_GHRAH_SUBJECT_WS_URL as string | undefined) ||
      (globalThis as { __GHRAH_SUBJECT_WS_URL__?: string }).__GHRAH_SUBJECT_WS_URL__ ||
      "ws://localhost:4112/ws",
  );
  const apiToken = ref<string | undefined>(
    (import.meta.env?.VITE_GHRAH_SUBJECT_HTTP_API_TOKEN as string | undefined) ??
      (globalThis as { __GHRAH_SUBJECT_HTTP_API_TOKEN__?: string })
        .__GHRAH_SUBJECT_HTTP_API_TOKEN__,
  );
  const configuredHttpBase = (
    (import.meta.env?.VITE_GHRAH_SUBJECT_HTTP_URL as string | undefined) ??
    (globalThis as { __GHRAH_SUBJECT_HTTP_URL__?: string }).__GHRAH_SUBJECT_HTTP_URL__
  )?.trim();
  /** 管理面 HTTP base。未单独配置时从 WS 地址派生。 */
  const httpBaseUrl = ref(
    configuredHttpBase ? configuredHttpBase.replace(/\/$/, "") : deriveHttpBase(serverUrl.value),
  );

  function setConnected() {
    state.value = "connected";
  }

  function setDisconnected() {
    state.value = "disconnected";
  }

  function setConnecting() {
    state.value = "connecting";
  }

  function setReconnecting() {
    state.value = "reconnecting";
  }

  function setServerUrl(url: string) {
    serverUrl.value = url;
    httpBaseUrl.value = deriveHttpBase(url);
  }

  function setApiToken(token: string | undefined) {
    apiToken.value = token;
  }

  return {
    state,
    serverUrl,
    httpBaseUrl,
    apiToken,
    setConnected,
    setDisconnected,
    setConnecting,
    setReconnecting,
    setServerUrl,
    setApiToken,
  };
});
