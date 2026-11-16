/**
 * 工作空间/产品族/迁移的 REST 调用层（typed by contract, not by AppType）。
 *
 * 为什么不用 `api.api.workspaces`：这些端点在 server 侧由并行的 builder 实现，
 * `AppType` 在它合并前不存在这些路由；用 hc 会让我这边无法编译，或逼我 `as never`
 * 把类型检查关掉（那等于放弃契约校验）。
 *
 * 关键点：**仍然经过 `apiFetch`**（client.ts 的唯一 HTTP 出口），因此
 * scope 守卫、`X-Workspace-Id` 注入、旧网关判定全部照常生效——不存在第二个 client。
 * 路径字符串集中在 `workspaceEndpoints`，server 若改路径只有这一处变。
 */

import { apiFetch } from './client';
import { toWorkspaceApiError, type WorkspaceApiError } from './workspace-errors';

export const workspaceEndpoints = {
  workspaces: '/api/workspaces',
  workspace: (id: string) => `/api/workspaces/${encodeURIComponent(id)}`,
  workspaceArchive: (id: string) => `/api/workspaces/${encodeURIComponent(id)}/archive`,
  workspaceRestore: (id: string) => `/api/workspaces/${encodeURIComponent(id)}/restore`,
  families: '/api/product-families',
  family: (id: string) => `/api/product-families/${encodeURIComponent(id)}`,
  familyArchive: (id: string) => `/api/product-families/${encodeURIComponent(id)}/archive`,
  familyRestore: (id: string) => `/api/product-families/${encodeURIComponent(id)}/restore`,
  productTransferPreflight: (productId: string) =>
    `/api/products/${encodeURIComponent(productId)}/transfer-preflight`,
  productTransfers: '/api/product-transfers',
} as const;

export interface RestResponse<T> {
  status: number;
  ok: boolean;
  body: T;
  error: WorkspaceApiError | null;
}

/**
 * 单次 REST 调用。
 *
 * `scopeOverride` 用于「按用户显式选择的目标空间做一次性查询」（迁移预检/目标族清单）：
 * 只给这次请求加 header，**不改**全局 active scope，否则会把源页面的缓存与请求一起污染。
 */
async function request<T>(
  path: string,
  init: {
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    body?: unknown;
    scopeOverride?: string;
    fallback: string;
  },
): Promise<RestResponse<T>> {
  const headers = new Headers();
  if (init.body !== undefined) headers.set('Content-Type', 'application/json');
  if (init.scopeOverride) headers.set('X-Workspace-Id', init.scopeOverride);

  const res = await apiFetch(path, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

  if (!res.ok) {
    const error = await toWorkspaceApiError(res, init.fallback);
    return { status: res.status, ok: false, body: null as T, error };
  }
  // 204 / 空体：调用方按 null 处理（删除类端点）
  const text = await res.text();
  const body = text.length > 0 ? (JSON.parse(text) as T) : (null as T);
  return { status: res.status, ok: true, body, error: null };
}

export const workspaceRest = {
  list: () => request<unknown>(workspaceEndpoints.workspaces, { fallback: '工作空间列表读取失败' }),
  create: (body: { name: string; note?: string; provenance?: string }) =>
    request<{ success: boolean; id: string }>(workspaceEndpoints.workspaces, {
      method: 'POST',
      body,
      fallback: '创建工作空间失败',
    }),
  get: (id: string) =>
    request<unknown>(workspaceEndpoints.workspace(id), { fallback: '工作空间读取失败' }),
  update: (id: string, body: { name?: string; note?: string; provenance?: string }) =>
    request<unknown>(workspaceEndpoints.workspace(id), {
      method: 'PATCH',
      body,
      fallback: '保存工作空间失败',
    }),
  archive: (id: string) =>
    request<unknown>(workspaceEndpoints.workspaceArchive(id), {
      method: 'POST',
      body: {},
      fallback: '归档工作空间失败',
    }),
  restore: (id: string) =>
    request<unknown>(workspaceEndpoints.workspaceRestore(id), {
      method: 'POST',
      body: {},
      fallback: '解归档工作空间失败',
    }),
  remove: (id: string) =>
    request<unknown>(workspaceEndpoints.workspace(id), {
      method: 'DELETE',
      fallback: '删除工作空间失败',
    }),
};

export const familyRest = {
  /** 族列表始终按**当前 header scope** 读取；`?includeArchived=true` 才含归档族 */
  list: (includeArchived: boolean) =>
    request<unknown>(
      includeArchived ? `${workspaceEndpoints.families}?includeArchived=true` : workspaceEndpoints.families,
      { fallback: '产品族列表读取失败' },
    ),
  /**
   * 目标空间的族清单（迁移向导用）：一次性显式 scope，不修改全局 active scope。
   */
  listInWorkspace: (workspaceId: string, includeArchived = false) =>
    request<unknown>(
      includeArchived ? `${workspaceEndpoints.families}?includeArchived=true` : workspaceEndpoints.families,
      { fallback: '目标工作空间的产品族读取失败', scopeOverride: workspaceId },
    ),
  create: (body: { name: string; note?: string; provenance?: string }) =>
    request<{ success: boolean; id: string }>(workspaceEndpoints.families, {
      method: 'POST',
      body,
      fallback: '创建产品族失败',
    }),
  get: (id: string) => request<unknown>(workspaceEndpoints.family(id), { fallback: '产品族读取失败' }),
  update: (id: string, body: { name?: string; note?: string }) =>
    request<unknown>(workspaceEndpoints.family(id), {
      method: 'PATCH',
      body,
      fallback: '保存产品族失败',
    }),
  archive: (id: string) =>
    request<unknown>(workspaceEndpoints.familyArchive(id), {
      method: 'POST',
      body: {},
      fallback: '归档产品族失败',
    }),
  restore: (id: string) =>
    request<unknown>(workspaceEndpoints.familyRestore(id), {
      method: 'POST',
      body: {},
      fallback: '解归档产品族失败',
    }),
  remove: (id: string) =>
    request<unknown>(workspaceEndpoints.family(id), {
      method: 'DELETE',
      fallback: '删除产品族失败',
    }),
};

export const transferRest = {
  preflight: (productId: string, targetWorkspaceId: string) =>
    request<unknown>(
      `${workspaceEndpoints.productTransferPreflight(productId)}?targetWorkspaceId=${encodeURIComponent(targetWorkspaceId)}`,
      { fallback: '迁移预检失败' },
    ),
  submit: (body: { productIds: string[]; targetWorkspaceId: string; familyId: string | null }) =>
    request<{
      success: boolean;
      moved_product_ids: string[];
      target_workspace_id: string;
      updated?: Record<string, number>;
    }>(workspaceEndpoints.productTransfers, {
      method: 'POST',
      body,
      fallback: '迁移失败',
    }),
};
