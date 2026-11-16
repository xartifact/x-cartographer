// @vitest-environment jsdom
/**
 * 迁移预检解析与提交选择（P3 / US-479 AC6）。
 *
 * 契约 §3 的响应键名一字不能错：预检里「退役关系」也必须在 total/by_status 里，
 * 依赖必须同时有 upstream 与 downstream，闭包必须显式提交。
 */
import { describe, expect, it } from 'vitest';
import { parseApiErrorBody } from '@/lib/api/workspace-errors';
import { parseTransferPreflight } from '../use-transfer';
import { buildTransferBody, compareClosure, safeFamilyId } from '../transfer-selection';

const PREFLIGHT = {
  product_id: 'PROD-1',
  source_workspace_id: 'WS-A',
  target_workspace_id: 'WS-B',
  allowed: false,
  blockers: [
    {
      code: 'cross_workspace_relationship',
      message: '该产品的关系对端不在目标工作空间',
      entity_type: 'product_relationship',
      entity_id: 'REL-1',
    },
  ],
  closure: { product_ids: ['PROD-1', 'PROD-2'], complete: true },
  relationships: {
    total: 3,
    by_status: { active: 1, planned: 1, retired: 1 },
    internal: [
      {
        id: 'REL-2',
        kind: 'uses_library',
        status: 'active',
        consumer_product_id: 'PROD-1',
        provider_product_id: 'PROD-2',
      },
    ],
    cross_workspace: [
      {
        id: 'REL-1',
        kind: 'calls_service',
        status: 'retired',
        counterpart_product_id: 'PROD-9',
      },
    ],
  },
  dependencies: {
    upstream: [{ task_id: 'TASK-1', product_id: 'PROD-1', status: 'done' }],
    downstream: [{ task_id: 'TASK-2', product_id: 'PROD-1', status: 'in_progress' }],
    cross_workspace: [
      {
        task_id: 'TASK-1',
        counter_task_id: 'TASK-9',
        direction: 'upstream',
        counterpart_product_id: 'PROD-9',
      },
    ],
  },
  counts: {
    user_activities: 1,
    user_tasks: 2,
    stories: 3,
    dev_tasks: 4,
    milestones: 5,
    adrs: 55,
    system_modules: 7,
    status_changes: 8,
  },
  profile: {
    english_name: 'x-courier',
    chinese_name: '驿使',
    naming_rationale: '传递信息',
    tech_stack: ['Bun'],
  },
  generated_at: '2026-11-09T00:00:00.000Z',
};

describe('parseTransferPreflight', () => {
  it('保留全状态关系（retired 也计入，因为它仍是历史端点）', () => {
    const parsed = parseTransferPreflight(PREFLIGHT);
    expect(parsed.relationships.total).toBe(3);
    expect(parsed.relationships.byStatus).toEqual({ active: 1, planned: 1, retired: 1 });
    expect(parsed.relationships.crossWorkspace[0].status).toBe('retired');
  });

  it('保留正反向依赖与跨空间依赖方向', () => {
    const parsed = parseTransferPreflight(PREFLIGHT);
    expect(parsed.dependencies.upstream).toHaveLength(1);
    expect(parsed.dependencies.downstream).toHaveLength(1);
    expect(parsed.dependencies.crossWorkspace[0]).toMatchObject({
      direction: 'upstream',
      counterpartTaskId: 'TASK-9',
    });
  });

  it('闭包与阻断项按契约取出（提交必须显式等于闭包）', () => {
    const parsed = parseTransferPreflight(PREFLIGHT);
    expect(parsed.closureProductIds).toEqual(['PROD-1', 'PROD-2']);
    expect(parsed.closureComplete).toBe(true);
    expect(parsed.blockers[0]).toMatchObject({
      code: 'cross_workspace_relationship',
      entityType: 'product_relationship',
      entityId: 'REL-1',
    });
    expect(parsed.allowed).toBe(false);
  });

  it('计数与资料完整保留（迁移不改写它们）', () => {
    const parsed = parseTransferPreflight(PREFLIGHT);
    expect(parsed.counts).toEqual({
      userActivities: 1,
      userTasks: 2,
      stories: 3,
      devTasks: 4,
      milestones: 5,
      adrs: 55,
      systemModules: 7,
      statusChanges: 8,
    });
    expect(parsed.profile.techStack).toEqual(['Bun']);
  });

  it('格式异常不抛错但给出空默认值（渲染时不崩，缺项不伪造数字）', () => {
    const parsed = parseTransferPreflight({});
    expect(parsed.allowed).toBe(false);
    expect(parsed.blockers).toEqual([]);
    expect(parsed.closureProductIds).toEqual([]);
    expect(parsed.counts.stories).toBe(0);
  });
});

describe('提交选择', () => {
  it('未归族发送 null（不是空串）', () => {
    expect(safeFamilyId('__none__')).toBeNull();
    expect(safeFamilyId('')).toBeNull();
    expect(safeFamilyId('FAM-1')).toBe('FAM-1');
  });

  it('闭包必须被完整选中：缺少或多出都不能提交', () => {
    expect(compareClosure(['P1', 'P2'], ['P1', 'P2']).complete).toBe(true);
    const missing = compareClosure(['P1', 'P2'], ['P1']);
    expect(missing.complete).toBe(false);
    expect(missing.missing).toEqual(['P2']);
    const extra = compareClosure(['P1'], ['P1', 'P9']);
    expect(extra.complete).toBe(false);
    expect(extra.extra).toEqual(['P9']);
  });

  it('空闭包不可提交（避免发出空迁移）', () => {
    expect(compareClosure([], []).complete).toBe(false);
  });

  it('请求体显式携带 productIds（服务端不代补）', () => {
    expect(buildTransferBody(['P1', 'P2'], 'WS-B', '__none__')).toEqual({
      productIds: ['P1', 'P2'],
      targetWorkspaceId: 'WS-B',
      familyId: null,
    });
  });
});

describe('迁移阻断错误解析（error.blockers[]）', () => {
  it('新错误体：code + blockers 在 error 内', () => {
    const parsed = parseApiErrorBody(
      {
        error: {
          code: 'workspace_migration_blocked',
          message: '存在阻断项',
          blockers: [
            {
              code: 'incomplete_closure',
              message: '缺 PROD-2',
              entity_type: 'product',
              entity_id: 'PROD-2',
            },
          ],
        },
      },
      '迁移失败',
      409,
    );
    expect(parsed.code).toBe('workspace_migration_blocked');
    expect(parsed.blockers).toEqual([
      { code: 'incomplete_closure', message: '缺 PROD-2', entityType: 'product', entityId: 'PROD-2' },
    ]);
  });

  it('旧错误体（zod / 字符串 error）仍能被解析，不误报未知失败', () => {
    expect(parseApiErrorBody({ error: { name: 'ZodError', message: '参数不合法' } }, 'x', 400)).toMatchObject(
      { message: '参数不合法' },
    );
    expect(parseApiErrorBody({ error: '删除失败', detail: '仍被引用' }, 'x', 409).message).toBe(
      '仍被引用',
    );
  });
});
