// SPDX-FileCopyrightText: 2026 chenxya <chenxya@ghrah.org>
//
// SPDX-License-Identifier: Apache-2.0

export function turnDetailCacheKey(projectId: string, agentId: string, turnId: string): string {
  return `${projectId}\u0000${agentId}\u0000${turnId}`;
}

export function writeLruCache<K, V>(
  cache: ReadonlyMap<K, V>,
  key: K,
  value: V,
  limit: number,
): Map<K, V> {
  const next = new Map(cache);
  next.delete(key);
  next.set(key, value);
  while (next.size > limit) {
    const oldest = next.keys().next().value as K | undefined;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
}
