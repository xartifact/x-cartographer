/**
 * 工作空间 scope —— Web 端唯一的 scope 事实源。
 *
 * 设计约束（docs/design/workspaces-and-product-families.md §4、§6；
 * 键名与错误码以 docs/design/workspaces-implementation-contract.md 为准）：
 * - 业务读写一律显式携带 `X-Workspace-Id`；缺失时**本地拒绝**，不发送无 scope 业务请求；
 * - 免 scope 的只有：`/health*`、`/metrics`、`/api/workspaces*`（发现+管理）、`/api/settings/token`；
 *   **family 不豁免**（`/api/product-families` 每个方法都要 scope）；
 * - token 与 workspace 正交：前者覆盖全部空间，不能用它推断空间；
 * - 首期是单用户**逻辑隔离**，不是访问控制（不承诺保密隔离）。
 *
 * 为什么用 zustand 而不是 React context：中央 api client 在 React 之外执行
 * （fetch 包装、react-query 的 queryFn），必须能同步读取当前 scope。store 的 getState()
 * 就是该读取点，避免「context 一份 + 模块变量一份」两个事实源。
 */

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import {
  PENDING_WORKSPACE_ID,
  WORKSPACE_ERROR_CODES,
  WORKSPACE_HEADER,
  type WorkspaceErrorCode,
} from '@x-cartographer/shared';

/**
 * header 名、兜底空间 id、错误码都来自 `@x-cartographer/shared`（三端唯一来源）。
 * 这里只 re-export：Web 端不得自己再写一份字符串常量，否则契约改动会出现三处漂移。
 */
export { PENDING_WORKSPACE_ID, WORKSPACE_ERROR_CODES, WORKSPACE_HEADER };
export type { WorkspaceErrorCode };

/**
 * scope 缺失/不合法时抛出的错误。
 *
 * 它是**本地**错误：请求根本没有发出去，因此不能与「服务端拒绝」混为一谈
 * （后者说明 scope 有效但操作被拒）。UI 据此进入「选择/创建工作空间」，而不是报接口故障。
 */
export class WorkspaceScopeError extends Error {
  constructor(
    public code: WorkspaceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceScopeError';
  }
}

/**
 * 免 scope 的 API 路径（前缀匹配）。
 *
 * `product-families` 刻意不在列：族必须属于某个空间，放进来会让「无 scope 也能列族」
 * 变成事实上的隔离缺口。
 */
const SCOPE_FREE_PREFIXES = [
  '/api/workspaces',
  '/api/settings/token',
  '/api/health',
  '/health',
  '/metrics',
  '/api/docs',
];

/** 路径是否需要 workspace scope（业务读写） */
export function requiresWorkspace(pathname: string): boolean {
  const path = pathname.split('?')[0] ?? '';
  if (!path.startsWith('/api/') && !path.startsWith('/health') && !path.startsWith('/metrics'))
    return false;
  return !SCOPE_FREE_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/** 网关身份：同一浏览器可能连不同 gateway，缓存与选择都必须按 server 再分一层 */
export function serverIdentity(baseUrl: string): string {
  return baseUrl.trim() === '' ? 'same-origin' : baseUrl.replace(/\/+$/, '');
}

interface WorkspaceScopeState {
  /** 当前 server（query key 的隔离维度之一） */
  server: string;
  workspaceId: string | null;
  /** 最近一次切换时间：用于诊断与陈旧判定 */
  switchedAt: number;
  setWorkspaceId: (id: string | null) => void;
  setServer: (server: string) => void;
}

export const useWorkspaceScope = create<WorkspaceScopeState>()(
  persist(
    (set) => ({
      server: 'same-origin',
      workspaceId: null,
      switchedAt: 0,
      setWorkspaceId: (workspaceId) => set({ workspaceId, switchedAt: Date.now() }),
      setServer: (server) => set({ server }),
    }),
    {
      name: 'xcart-workspace-scope',
      // 只持久化选择本身；switchedAt 是运行时判定依据，刷新后重置无害
      partialize: (state) => ({ server: state.server, workspaceId: state.workspaceId }),
    },
  ),
);

/** 中央 client 的同步读取点 */
export function currentWorkspaceId(): string | null {
  return useWorkspaceScope.getState().workspaceId;
}

export function currentServer(): string {
  return useWorkspaceScope.getState().server;
}

/**
 * 请求头：有 scope 才带 header（不发空值，避免把空字符串当成「指定了空间」）。
 */
export function workspaceHeaders(): Record<string, string> {
  const id = currentWorkspaceId();
  return id ? { [WORKSPACE_HEADER]: id } : {};
}

/**
 * 守卫：请求发出前校验 scope；业务请求缺 scope 直接抛本地错误。
 * `pathname` 可用完整 URL 或路径（只取 path 部分）。
 */
export function assertScopeFor(pathname: string): void {
  if (!requiresWorkspace(pathname)) return;
  if (!currentWorkspaceId())
    throw new WorkspaceScopeError(
      'workspace_required',
      '请先选择工作空间：业务数据都归属于某个工作空间，不会跨空间读取。',
    );
}

export interface ScopeSnapshot {
  workspaceId: string | null;
  server: string;
}

/** 异步流程开始时记下 scope，回包后比对 */
export function scopeSnapshot(): ScopeSnapshot {
  const state = useWorkspaceScope.getState();
  return { workspaceId: state.workspaceId, server: state.server };
}

/**
 * 陈旧判定：true 表示「请求发出后空间或网关已变」，调用方必须丢弃结果，
 * 不能把它写进新空间的状态（不能把 A 空间的数据/草稿落到 B）。
 */
export function isStale(snapshot: ScopeSnapshot): boolean {
  const state = useWorkspaceScope.getState();
  return state.workspaceId !== snapshot.workspaceId || state.server !== snapshot.server;
}

/** 切换空间：唯一入口（清上下文由调用方通过 onSwitch 负责，这里只管 scope 本身） */
export function selectWorkspace(workspaceId: string | null): void {
  useWorkspaceScope.getState().setWorkspaceId(workspaceId);
}
