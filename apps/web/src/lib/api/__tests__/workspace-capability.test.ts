// @vitest-environment jsdom
/**
 * 能力握手（contract §1「能力握手」）。
 *
 * 为什么必须单独测：旧网关判定曾经想用「响应里有没有 workspace_id」，
 * 那会把合法的新网关响应（`{success:true}`、只含 `{id,name,status}` 的列表）误判成旧版。
 * 这里逐条锁死***唯一***判据：GET /api/workspaces 的形状。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureWorkspaceCapability,
  resetCapabilityCache,
} from '@/lib/api/workspace-capability';
import { useWorkspaceScope } from '@/lib/api/workspace-scope';

function stubFetch(handler: () => Response) {
  vi.stubGlobal('fetch', vi.fn(async () => handler()));
}

beforeEach(() => {
  resetCapabilityCache();
  useWorkspaceScope.getState().setWorkspaceId(null);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('能力握手判据', () => {
  it('数组 + 每项有 id → supported（计数键缺失也接受）', async () => {
    // 契约明确：WorkspaceJson 的 count 键缺省也接受，不能因为它不在就判旧网关
    stubFetch(
      () =>
        new Response(JSON.stringify([{ id: 'WS-000', name: '待归类', status: 'active' }]), {
          status: 200,
        }),
    );
    await expect(ensureWorkspaceCapability('')).resolves.toEqual({ supported: true });
  });

  it('空数组也是 supported（一个空间都没有 ≠ 不支持）', async () => {
    stubFetch(() => new Response('[]', { status: 200 }));
    await expect(ensureWorkspaceCapability('')).resolves.toEqual({ supported: true });
  });

  it('200 + null → unsupported', async () => {
    stubFetch(() => new Response('null', { status: 200 }));
    const result = await ensureWorkspaceCapability('');
    expect(result.supported).toBe(false);
    expect(result.code).toBe('workspace_scope_unsupported');
  });

  it('404 → unsupported', async () => {
    stubFetch(() => new Response('Not Found', { status: 404 }));
    const result = await ensureWorkspaceCapability('');
    expect(result.supported).toBe(false);
    expect(result.code).toBe('workspace_scope_unsupported');
  });

  it('HTML 回退（非 JSON）→ unsupported', async () => {
    stubFetch(
      () =>
        new Response('<!doctype html><html><body>app</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
    );
    const result = await ensureWorkspaceCapability('');
    expect(result.supported).toBe(false);
    expect(result.code).toBe('workspace_scope_unsupported');
  });

  it('非数组 JSON → unsupported', async () => {
    stubFetch(() => new Response(JSON.stringify({ workspaces: [] }), { status: 200 }));
    await expect(ensureWorkspaceCapability('')).resolves.toMatchObject({ supported: false });
  });

  it('数组元素缺 id → unsupported（形状不符，不是「反正是列表」）', async () => {
    stubFetch(() => new Response(JSON.stringify([{ name: 'x' }]), { status: 200 }));
    await expect(ensureWorkspaceCapability('')).resolves.toMatchObject({ supported: false });
  });

  it('同一 server 只握手一次；force 才重发', async () => {
    const fetchMock = vi.fn(async () => new Response('[]', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await ensureWorkspaceCapability('http://a.test');
    await ensureWorkspaceCapability('http://a.test');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await ensureWorkspaceCapability('http://a.test', { force: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('不同 server 分开缓存（切换网关要重新验证）', async () => {
    const fetchMock = vi.fn(async () => new Response('[]', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await ensureWorkspaceCapability('http://a.test');
    await ensureWorkspaceCapability('http://b.test');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('网络失败不缓存（可重试，不被永久判成不支持）', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response('[]', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const first = await ensureWorkspaceCapability('');
    expect(first.supported).toBe(false);
    const second = await ensureWorkspaceCapability('');
    expect(second.supported).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('握手请求本身不带 X-Workspace-Id（即使已选空间）', async () => {
    const seen: Array<Headers> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(new Headers(init?.headers));
        return new Response('[]', { status: 200 });
      }),
    );
    useWorkspaceScope.getState().setWorkspaceId('WS-009');
    await ensureWorkspaceCapability('', { force: true });
    expect(seen[0].get('X-Workspace-Id')).toBeNull();
  });
});
