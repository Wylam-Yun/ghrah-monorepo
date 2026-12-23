// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

/** 能力包/模板包导出端点的路径构造与带鉴权下载（GET 导出端点通用）。 */

import { useConnectionStore } from "@ghrah/observer-core";

export function packageExportPath(namespace: string, name: string, version: string): string {
  return `/api/v1/ability-creator/export/package/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
}

export function agentBundleExportPath(templateId: string): string {
  return `/api/v1/ability-creator/export/agent-bundle/${encodeURIComponent(templateId)}`;
}

export function agentAppBundleExportPath(
  projectId: string,
  templateId: string,
  packageRoot: string,
): string {
  const query = new URLSearchParams({ package_root: packageRoot });
  return `/api/v1/ability-creator/projects/${encodeURIComponent(projectId)}/export/agent-app/${encodeURIComponent(templateId)}?${query.toString()}`;
}

export async function downloadAuthenticatedFile(path: string, filename: string): Promise<void> {
  const connection = useConnectionStore();
  const base = connection.httpBaseUrl.endsWith("/")
    ? connection.httpBaseUrl.slice(0, -1)
    : connection.httpBaseUrl;
  const headers: Record<string, string> = {};
  if (connection.apiToken) headers.Authorization = `Bearer ${connection.apiToken}`;
  const response = await fetch(`${base}${path}`, { headers });
  if (!response.ok) throw new Error(`Export failed with HTTP ${response.status}`);
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
  } finally {
    URL.revokeObjectURL(url);
  }
}
