// @vitest-environment jsdom
/**
 * 切空间语义（US-479 AC4 / W1–W3）。
 *
 * 用真实 QueryClient 断言缓存行为，而不是断言「调用了某个函数」：
 * 用户可见的后果是「新空间读不到旧空间数据」「旧草稿不会写进新空间」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import {
  clearDraftGuards,
  collectDraftBlockers,
  performWorkspaceSwitch,
  useWorkspaceDraftGuard,
} from '@/features/workspaces/lib/use-workspace-switch';
import { scopedKey, scopePrefix } from '@/lib/api/query-keys';
import { useWorkspaceScope } from '@/lib/api/workspace-scope';

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
}

const source = { server: 'same-origin', workspaceId: 'WS-A' };
const target = { server: 'same-origin', workspaceId: 'WS-B' };

beforeEach(() => {
  clearDraftGuards();
  useWorkspaceScope.getState().setWorkspaceId('WS-A');
});

afterEach(() => {
  clearDraftGuards();
  vi.restoreAllMocks();
});

describe('query key 空间隔离', () => {
  it('不同空间与不同 server 生成不同 key（同一份业务维度）', () => {
    const a = scopedKey(source, 'products');
    const b = scopedKey(target, 'products');
    const otherServer = scopedKey({ server: 'http://other', workspaceId: 'WS-A' }, 'products');
    expect(a).not.toEqual(b);
    expect(a).not.toEqual(otherServer);
    // 结构：['w', server, workspaceId, ...业务维度]
    expect(a).toEqual(['w', 'same-origin', 'WS-A', 'products']);
  });

  it('无 scope 时用占位串，不会与任何真实空间 key 相同', () => {
    expect(scopedKey({ server: 'same-origin', workspaceId: null }, 'products')).toEqual([
      'w',
      'same-origin',
      'no-scope',
      'products',
    ]);
  });
});

describe('performWorkspaceSwitch', () => {
  it('移除旧空间缓存、失效业务子树、清 activeProduct', async () => {
    const queryClient = makeClient();
    queryClient.setQueryData(scopedKey(source, 'products'), [{ id: 'PROD-A' }]);
    const clearActiveProduct = vi.fn();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    const result = await performWorkspaceSwitch(
      { workspaceId: 'WS-B' },
      {
        queryClient,
        previousScope: source,
        setWorkspaceId: (id) => useWorkspaceScope.getState().setWorkspaceId(id),
        clearActiveProduct,
      },
    );

    expect(result.ok).toBe(true);
    // 旧空间的条目已不存在（不是「仍在但没人读」——那样切回去会看到半新半旧的数据）
    expect(queryClient.getQueryData(scopedKey(source, 'products'))).toBeUndefined();
    expect(clearActiveProduct).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['w'] });
    expect(useWorkspaceScope.getState().workspaceId).toBe('WS-B');
  });

  it('只移除旧空间前缀，不影响其他空间的缓存', async () => {
    const queryClient = makeClient();
    queryClient.setQueryData(scopedKey(source, 'products'), ['A']);
    queryClient.setQueryData(scopedKey(target, 'products'), ['B']);
    queryClient.setQueryData(scopedKey({ server: 'same-origin', workspaceId: 'WS-C' }, 'products'), [
      'C',
    ]);

    await performWorkspaceSwitch(
      { workspaceId: 'WS-B' },
      {
        queryClient,
        previousScope: source,
        setWorkspaceId: (id) => useWorkspaceScope.getState().setWorkspaceId(id),
        clearActiveProduct: () => {},
      },
    );

    expect(queryClient.getQueryData(scopedKey(source, 'products'))).toBeUndefined();
    expect(queryClient.getQueryData(scopedKey(target, 'products'))).toEqual(['B']);
    expect(
      queryClient.getQueryData(scopedKey({ server: 'same-origin', workspaceId: 'WS-C' }, 'products')),
    ).toEqual(['C']);
  });

  it('有未保存草稿时阻断，且不改变 scope、不清缓存', async () => {
    const queryClient = makeClient();
    queryClient.setQueryData(scopedKey(source, 'products'), ['A']);
    useWorkspaceDraftGuard('probe-form', () => '产品资料的修改尚未保存');

    const result = await performWorkspaceSwitch(
      { workspaceId: 'WS-B' },
      {
        queryClient,
        previousScope: source,
        setWorkspaceId: (id) => useWorkspaceScope.getState().setWorkspaceId(id),
        clearActiveProduct: () => {},
      },
    );

    expect(result.ok).toBe(false);
    expect(result.blockedBy).toEqual(['产品资料的修改尚未保存']);
    expect(useWorkspaceScope.getState().workspaceId).toBe('WS-A');
    expect(queryClient.getQueryData(scopedKey(source, 'products'))).toEqual(['A']);
  });

  it('用户确认丢弃后可切换（discardDrafts）', async () => {
    useWorkspaceDraftGuard('probe-form', () => '协作关系的修改尚未保存');
    const result = await performWorkspaceSwitch(
      { workspaceId: 'WS-B', discardDrafts: true },
      {
        queryClient: makeClient(),
        previousScope: source,
        setWorkspaceId: (id) => useWorkspaceScope.getState().setWorkspaceId(id),
        clearActiveProduct: () => {},
      },
    );
    expect(result.ok).toBe(true);
    expect(useWorkspaceScope.getState().workspaceId).toBe('WS-B');
  });

  it('多个草稿守卫的去重与聚合', () => {
    useWorkspaceDraftGuard('a', () => '产品资料的修改尚未保存');
    useWorkspaceDraftGuard('b', () => '产品资料的修改尚未保存');
    useWorkspaceDraftGuard('c', () => null);
    expect(collectDraftBlockers()).toEqual(['产品资料的修改尚未保存']);
  });

  it('切到同一空间不清 activeProduct（避免误清用户上下文）', async () => {
    const clearActiveProduct = vi.fn();
    const result = await performWorkspaceSwitch(
      { workspaceId: 'WS-A' },
      {
        queryClient: makeClient(),
        previousScope: source,
        setWorkspaceId: (id) => useWorkspaceScope.getState().setWorkspaceId(id),
        clearActiveProduct,
      },
    );
    expect(result.ok).toBe(true);
    expect(clearActiveProduct).not.toHaveBeenCalled();
  });
});

describe('陈旧响应（W2）', () => {
  it('A 空间发出、B 空间回包：结果写入 A 的 key，B 读不到', async () => {
    const queryClient = makeClient();
    // A 的请求「回包」由测试显式控制：不使用真实计时器，避免把竞态绑到墙钟
    const pendingA = Promise.withResolvers<string[]>();
    await performWorkspaceSwitch(
      { workspaceId: 'WS-B' },
      {
        queryClient,
        previousScope: source,
        setWorkspaceId: (id) => useWorkspaceScope.getState().setWorkspaceId(id),
        clearActiveProduct: () => {},
      },
    );
    // 切换完成后 A 才回包：写入的是 A 的 key（此时已无人读取），B 的 key 保持干净
    pendingA.resolve(['A-product']);
    queryClient.setQueryData(scopedKey(source, 'products'), await pendingA.promise);

    expect(queryClient.getQueryData(scopedKey(target, 'products'))).toBeUndefined();
    expect(queryClient.getQueryData(scopedKey(source, 'products'))).toEqual(['A-product']);
  });

  it('scopePrefix 只匹配该空间（用于精确移除）', () => {
    expect(scopePrefix(source)).toEqual(['w', 'same-origin', 'WS-A']);
    expect(scopePrefix(source)).not.toEqual(scopePrefix(target));
  });
});
