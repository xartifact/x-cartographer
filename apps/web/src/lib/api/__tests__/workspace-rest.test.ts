// @vitest-environment jsdom
/**
 * Workspace 管理写入（P1 / US-479 AC1）。
 *
 * 断言的是**发出的真实 HTTP 请求**（方法 + 路径 + body），而不是「调用了某个 hook」：
 * 本项目最高频缺陷就是「200 成功但字段没落库」，所以请求体必须是可读回的契约形状。
 * 这里用 apiFetch 之上的 workspaceRest，因此也顺带验证了「新端点同样经过中央出口」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceRest, familyRest, transferRest, workspaceEndpoints } from '@/lib/api/workspace-rest';
import { useWorkspaceScope } from '@/lib/api/workspace-scope';

interface Captured {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
}

const calls: Captured[] = [];

function stubFetch(status = 200, body: unknown = { success: true }) {
  calls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? init.body : null,
      });
      return new Response(JSON.stringify(body), { status });
    }),
  );
}

beforeEach(() => {
  useWorkspaceScope.getState().setWorkspaceId('WS-CURRENT');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useWorkspaceScope.getState().setWorkspaceId(null);
});

describe('workspace CRUD 请求形状', () => {
  it('创建：POST /api/workspaces，body 带 name/note/provenance', async () => {
    stubFetch(201, { success: true, id: 'WS-101' });
    const result = await workspaceRest.create({ name: '工作', note: '客户项目', provenance: 'human_asserted' });
    expect(result.ok).toBe(true);
    expect(result.body).toEqual({ success: true, id: 'WS-101' });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toBe('/api/workspaces');
    expect(JSON.parse(calls[0].body!)).toEqual({
      name: '工作',
      note: '客户项目',
      provenance: 'human_asserted',
    });
    // workspace 管理豁免 scope
    expect(calls[0].headers.get('X-Workspace-Id')).toBeNull();
  });

  it('改名：PATCH 只发送实际改动的字段（不擦兄弟字段）', async () => {
    stubFetch();
    await workspaceRest.update('WS-101', { name: '新名字' });
    expect(calls[0].method).toBe('PATCH');
    expect(calls[0].url).toBe('/api/workspaces/WS-101');
    expect(JSON.parse(calls[0].body!)).toEqual({ name: '新名字' });
  });

  it('归档/解归档走专门的动作端点（不靠 PATCH status）', async () => {
    stubFetch();
    await workspaceRest.archive('WS-101');
    await workspaceRest.restore('WS-101');
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'POST /api/workspaces/WS-101/archive',
      'POST /api/workspaces/WS-101/restore',
    ]);
  });

  it('删除：DELETE /api/workspaces/:id', async () => {
    stubFetch();
    await workspaceRest.remove('WS-101');
    expect(calls[0].method).toBe('DELETE');
    expect(calls[0].url).toBe('/api/workspaces/WS-101');
  });

  it('错误码透出（workspace_last_active / workspace_not_empty），UI 才能给可读文案', async () => {
    stubFetch(409, { error: { code: 'workspace_last_active', message: '至少保留一个可用空间' } });
    const result = await workspaceRest.archive('WS-101');
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('workspace_last_active');
    expect(result.error?.message).toBe('至少保留一个可用空间');
  });

  it('DELETE 空体响应按 null 处理（不崩在 JSON 解析）', async () => {
    calls.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    const result = await workspaceRest.remove('WS-101');
    expect(result.ok).toBe(true);
    expect(result.body).toBeNull();
  });
});

describe('family 请求形状（必须带 scope）', () => {
  it('列表默认不带 includeArchived，且**不带** ?workspaceId=', async () => {
    stubFetch(200, []);
    await familyRest.list(false);
    expect(calls[0].url).toBe('/api/product-families');
    expect(calls[0].headers.get('X-Workspace-Id')).toBe('WS-CURRENT');
  });

  it('包含归档族时加 ?includeArchived=true', async () => {
    stubFetch(200, []);
    await familyRest.list(true);
    expect(calls[0].url).toBe('/api/product-families?includeArchived=true');
  });

  it('目标空间的族用一次性显式 scope，且不改全局 active scope', async () => {
    stubFetch(200, []);
    await familyRest.listInWorkspace('WS-TARGET');
    expect(calls[0].headers.get('X-Workspace-Id')).toBe('WS-TARGET');
    expect(useWorkspaceScope.getState().workspaceId).toBe('WS-CURRENT');
  });

  it('创建族：body 无 workspaceId（空间取自 header，防止跨空间创建）', async () => {
    stubFetch(201, { success: true, id: 'FAM-001' });
    await familyRest.create({ name: '生态族' });
    expect(calls[0].url).toBe('/api/product-families');
    expect(calls[0].headers.get('X-Workspace-Id')).toBe('WS-CURRENT');
    expect(JSON.parse(calls[0].body!)).toEqual({ name: '生态族' });
  });

  it('族归档/解归档/删除路径', async () => {
    stubFetch();
    await familyRest.archive('FAM-001');
    await familyRest.restore('FAM-001');
    await familyRest.remove('FAM-001');
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'POST /api/product-families/FAM-001/archive',
      'POST /api/product-families/FAM-001/restore',
      'DELETE /api/product-families/FAM-001',
    ]);
  });
});

describe('迁移请求形状', () => {
  it('预检：GET 带 targetWorkspaceId 查询参数，副作用为零', async () => {
    stubFetch(200, { product_id: 'PROD-1' });
    await transferRest.preflight('PROD-1', 'WS-B');
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url).toBe('/api/products/PROD-1/transfer-preflight?targetWorkspaceId=WS-B');
  });

  it('提交：body 显式 productIds + targetWorkspaceId + familyId(null 允许)', async () => {
    stubFetch(200, { success: true, moved_product_ids: ['PROD-1'], target_workspace_id: 'WS-B' });
    await transferRest.submit({ productIds: ['PROD-1', 'PROD-2'], targetWorkspaceId: 'WS-B', familyId: null });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toBe('/api/product-transfers');
    expect(JSON.parse(calls[0].body!)).toEqual({
      productIds: ['PROD-1', 'PROD-2'],
      targetWorkspaceId: 'WS-B',
      familyId: null,
    });
  });

  it('提交被阻断时 error.blockers 透出（前端如实展示，不谎报部分成功）', async () => {
    stubFetch(409, {
      error: {
        code: 'workspace_migration_blocked',
        message: '阻断',
        blockers: [{ code: 'incomplete_closure', message: '缺 PROD-2', entity_type: 'product', entity_id: 'PROD-2' }],
      },
    });
    const result = await transferRest.submit({
      productIds: ['PROD-1'],
      targetWorkspaceId: 'WS-B',
      familyId: null,
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('workspace_migration_blocked');
    expect(result.error?.blockers).toEqual([
      { code: 'incomplete_closure', message: '缺 PROD-2', entityType: 'product', entityId: 'PROD-2' },
    ]);
  });
});

describe('端点集中定义', () => {
  it('所有 workspace/family/迁移路径来自同一处（改路径只改一个地方）', () => {
    expect(workspaceEndpoints).toMatchObject({
      workspaces: '/api/workspaces',
      families: '/api/product-families',
      productTransfers: '/api/product-transfers',
    });
  });
});
