// @vitest-environment jsdom
/**
 * 中央 API client 的 scope 契约（US-479 AC2/AC4）。
 *
 * 断言的是**真实发出的请求**，不是内部实现：用假的 fetch 捕获 URL/headers，
 * 按契约 §1 校验「哪些路径必须带 X-Workspace-Id、哪些允许无 scope」。
 *
 * 这些断言是本轮隔离的最小防线：任何新增 client/遗漏 header 都会在这里失败，
 * 而且不依赖服务端是否已实现（mock 客户端行为）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch, apiBaseUrl, requestPath } from '@/lib/api/client';
import {
  WORKSPACE_HEADER,
  WorkspaceScopeError,
  requiresWorkspace,
  useWorkspaceScope,
} from '@/lib/api/workspace-scope';

const calls: Array<{ url: string; headers: Headers }> = [];

function installFetch(response: () => Response = () => new Response('[]', { status: 200 })) {
  calls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers) });
      return response();
    }),
  );
}

beforeEach(() => {
  useWorkspaceScope.getState().setWorkspaceId(null);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('scope 判定', () => {
  it('把业务路径判为需要 scope，只豁免发现/管理面', () => {
    // 业务：必须带 header
    for (const path of [
      '/api/products',
      '/api/products/PROD-1',
      '/api/products/search?q=x',
      '/api/products/profile-directory',
      '/api/dev-tasks/active',
      '/api/product-families',
      '/api/product-relationships?status=all',
      '/api/adr-records/current?productId=PROD-1',
      '/api/status-changes',
      '/api/system-modules?productId=PROD-1',
    ])
      expect(requiresWorkspace(path), path).toBe(true);

    // 豁免：workspace 发现/管理、健康检查、token、metrics
    for (const path of [
      '/api/workspaces',
      '/api/workspaces/WS-001',
      '/api/workspaces/WS-001/archive',
      '/api/settings/token',
      '/health',
      '/health/ready',
      '/metrics',
    ])
      expect(requiresWorkspace(path), path).toBe(false);
  });

  it('family 不被豁免（族必须属于某个空间）', () => {
    expect(requiresWorkspace('/api/product-families')).toBe(true);
    expect(requiresWorkspace('/api/product-families/FAM-1')).toBe(true);
  });

  it('解析绝对与相对 URL 的 path', () => {
    expect(requestPath('/api/products?x=1')).toBe('/api/products?x=1');
    expect(requestPath('http://localhost:3001/api/products?x=1')).toBe('/api/products?x=1');
  });
});

describe('apiFetch', () => {
  it('有 scope 时给业务请求注入 X-Workspace-Id', async () => {
    installFetch();
    useWorkspaceScope.getState().setWorkspaceId('WS-002');
    await apiFetch('/api/products');
    expect(calls).toHaveLength(1);
    expect(calls[0].headers.get(WORKSPACE_HEADER)).toBe('WS-002');
  });

  it('无 scope 时业务请求**本地拒绝**，且不发出任何网络请求', async () => {
    installFetch();
    await expect(apiFetch('/api/products')).rejects.toBeInstanceOf(WorkspaceScopeError);
    expect(calls).toHaveLength(0);
  });

  it('无 scope 时允许发现接口（GET /api/workspaces）', async () => {
    installFetch();
    const res = await apiFetch('/api/workspaces');
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    // 无 scope 时不发空 header（空值会被服务端当成「指定了空间」）
    expect(calls[0].headers.get(WORKSPACE_HEADER)).toBeNull();
  });

  it('显式 header 优先，且不因全局 scope 覆盖它（迁移预检的一次性目标 scope）', async () => {
    installFetch();
    useWorkspaceScope.getState().setWorkspaceId('WS-SOURCE');
    await apiFetch('/api/product-families', {
      headers: { [WORKSPACE_HEADER]: 'WS-TARGET' },
    });
    expect(calls[0].headers.get(WORKSPACE_HEADER)).toBe('WS-TARGET');
    // 全局 scope 未被修改
    expect(useWorkspaceScope.getState().workspaceId).toBe('WS-SOURCE');
  });

  it('带 body 的写请求同样带 scope（POST 不会被漏掉）', async () => {
    installFetch();
    useWorkspaceScope.getState().setWorkspaceId('WS-003');
    await apiFetch('/api/product-families', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x' }),
    });
    expect(calls[0].headers.get(WORKSPACE_HEADER)).toBe('WS-003');
    expect(calls[0].headers.get('Content-Type')).toBe('application/json');
  });

  it('type 化的 hc client 走同一出口（api.api.products 也带 header）', async () => {
    // mock hc 的底层 fetch：只要能观察到 header，就证明 hc 复用了 apiFetch
    const { api } = await import('@/lib/api/client');
    installFetch();
    useWorkspaceScope.getState().setWorkspaceId('WS-004');
    await api.api.products.$get();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${apiBaseUrl}/api/products`);
    expect(calls[0].headers.get(WORKSPACE_HEADER)).toBe('WS-004');
  });

  it('hc 在无 scope 时同样被拦截（不发无 scope 业务请求）', async () => {
    const { api } = await import('@/lib/api/client');
    installFetch();
    await expect(api.api["dev-tasks"].active.$get()).rejects.toBeInstanceOf(WorkspaceScopeError);
    expect(calls).toHaveLength(0);
  });
});
