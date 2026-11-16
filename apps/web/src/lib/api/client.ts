// Gateway typed API client (web)
// 基于 Hono 的 RPC client，替代 tRPC
// 用法: api.api.products.$get() / api.api.workspaces.$post({...}) 等
//
// ── 工作空间 scope（docs/design/workspaces-and-product-families.md §4）─────────
// 这里是**唯一**的 HTTP 出口，全部请求都经过 `apiFetch`：
//   1. 解析请求路径，业务路径缺 scope 时本地拒绝（抛 WorkspaceScopeError），不发无 scope 请求；
//   2. 自动注入 canonical header `X-Workspace-Id`；
//   3. 允许无 scope 的只有 workspace 发现/管理（SCOPE_FREE_PREFIXES）。
// 任何新增的客户端（备用 client、导出下载、后续 RPC 变体）都必须复用 `apiFetch`，
// 否则就会出现「某些请求不带 header」的隔离缺口。

import { hc } from 'hono/client';
import type { AppType } from '@x-cartographer/gateway';
import {
  WORKSPACE_HEADER,
  assertScopeFor,
  currentServer,
  currentWorkspaceId,
  requiresWorkspace,
} from './workspace-scope';

// 开发环境走 Vite proxy（/api → localhost:8787），生产配置同源或网关地址
export const apiBaseUrl = import.meta.env.VITE_API_URL ?? '';

/** 从请求 URL 取 path（相对与绝对都能处理），失败时返回空串（= 不判定为业务路径） */
export function requestPath(input: RequestInfo | URL): string {
  const raw =
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  try {
    const base = typeof location !== 'undefined' ? location.origin : 'http://localhost';
    const url = new URL(raw, base);
    return `${url.pathname}${url.search}`;
  } catch {
    return '';
  }
}

/**
 * 中央 fetch：scope 守卫 + header 注入。
 *
 * 返回的 Response 由 hc/调用方照常解析（非 2xx 不抛错），本函数只负责「该不该发」与「带什么头」。
 */
export async function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const path = requestPath(input);
  // 业务路径缺 scope：本地拒绝（工作空间选择器接管 UI，而不是让请求打出去被 400）
  assertScopeFor(path);
  const headers = new Headers(init?.headers);
  // 只有业务路径才注入 scope：发现/管理类请求（握手、workspace 管理、health）不带 header，
  // 否则「验证网关能力」的请求本身就被打上了未经验证的 scope。
  if (requiresWorkspace(path) && !headers.has(WORKSPACE_HEADER)) {
    const workspaceId = currentWorkspaceId();
    if (workspaceId) headers.set(WORKSPACE_HEADER, workspaceId);
  }

  return fetch(input, { ...init, headers });
}

export const api = hc<AppType>(apiBaseUrl, { fetch: apiFetch });

// 具名类型：跨文件消费时避免条件类型推断退化
export type Api = typeof api;

export { currentServer, currentWorkspaceId, WORKSPACE_HEADER };
