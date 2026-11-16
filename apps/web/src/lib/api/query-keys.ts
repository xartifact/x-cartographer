/**
 * React Query key 工厂 —— 全部业务 key 带 `server + workspace` 两个维度。
 *
 * 为什么必须进 key 而不是只清缓存（spec §4.3）：
 * 只清缓存挡不住**并发回包**——切到 B 之后，A 的慢请求仍会 resolve 并把 A 的数据
 * 写进缓存；如果 key 不含 workspace，B 的组件就会读到 A 的数据。key 含 scope 后，
 * A 的回包写的是 A 的条目，B 永远不会读它。
 *
 * 结构：`['w', server, workspaceId, ...业务维度]`（业务，必须有 scope）
 *       `['s', server, ...业务维度]`（免 scope 的发现/管理类）
 * - 第一段让「整棵业务缓存」可按前缀失效或移除；
 * - server 在 workspace 之前：同一浏览器切 gateway 时整棵子树一起隔离。
 */

import { useWorkspaceScope } from './workspace-scope';
import { serverIdentity } from './workspace-scope';

export interface ScopeKey {
  server: string;
  workspaceId: string | null;
}

/** 业务 key：scope 缺失时用占位串，避免不同 hook 生成相同 key */
export function scopedKey(scope: ScopeKey, ...parts: readonly unknown[]): readonly unknown[] {
  return ['w', scope.server, scope.workspaceId ?? 'no-scope', ...parts] as const;
}

/** 仅按 server 隔离（免 scope 的发现/管理类查询） */
export function serverKey(
  scope: { server: string },
  ...parts: readonly unknown[]
): readonly unknown[] {
  return ['s', scope.server, ...parts] as const;
}

/** 某个空间全部业务缓存的键前缀（切空间时按它移除） */
export function scopePrefix(scope: ScopeKey): readonly unknown[] {
  return ['w', scope.server, scope.workspaceId ?? 'no-scope'] as const;
}

/**
 * React 侧读取当前 scope。
 *
 * 不做 memo：query key 是**值比较**，只要 server/workspaceId 不变，生成的 key 就相同；
 * 多一层 memo 只会引入「memo 失效导致 key 抖动」的隐患。
 */
export function useQueryScope(): ScopeKey {
  const server = useWorkspaceScope((state) => state.server);
  const workspaceId = useWorkspaceScope((state) => state.workspaceId);
  return { server, workspaceId };
}

export { serverIdentity };
