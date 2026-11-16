/**
 * `xcart product consumers <id>` 行为测试（apps/cli/src/__tests__/product-consumers-cli.test.ts）
 *
 * 与 relation-cli.test.ts 同一手法：起一个记录请求的 stub server，跑真 CLI 子进程，
 * 断言命令面的可观察行为（不是实现细节）：
 *   - 请求打到的路径与查询参数正确（GET，无写请求）；
 *   - JSON 输出原样保留服务端契约（product_id/depth/consumers/planned_consumers/note/queried_at），
 *     关系依据逐条保留，不被 CLI 折叠掉；
 *   - 人类视图区分 active / planned，空结果写成「登记范围内无匹配」而不是「无影响」；
 *   - 未知产品（服务端 200 + null）给可读错误且非 0 退出，不打印 "null"；
 *   - 命令不产生任何写请求（无副作用）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createHarness, type Harness } from './support/harness';

let harness: Harness;
let baseUrl: string;

const NOTE =
  '仅覆盖已登记关系（提供方 → 使用方，一跳）；未登记关系不在本结果内，空结果表示当前登记范围内无匹配使用方，不代表无影响。结果只是候选复核对象，需人工或外部 Agent 核对接口、版本与环境。';

/** 两个使用方：一个双关系（含一条 imported 来源），一个单关系 */
const ACTIVE_CONSUMERS = [
  {
    product: { id: 'PROD-C1', name: '使用方一' },
    relationships: [
      {
        id: 'REL-001',
        consumer_product_id: 'PROD-C1',
        provider_product_id: 'PROD-P1',
        kind: 'calls_service',
        name: '频道实时消息',
        description: '订阅频道',
        status: 'active',
        provenance: 'human_asserted',
        basis: 'docs/architecture/messaging.md',
        revision: 2,
        created_at: '2026-10-30T00:00:00.000Z',
        updated_at: '2026-10-30T01:00:00.000Z',
        consumer: { id: 'PROD-C1', name: '使用方一' },
        provider: { id: 'PROD-P1', name: '提供方' },
      },
      {
        id: 'REL-002',
        consumer_product_id: 'PROD-C1',
        provider_product_id: 'PROD-P1',
        kind: 'uses_library',
        name: '共享工具库',
        description: '引用库',
        status: 'active',
        provenance: 'imported',
        basis: 'package.json 依赖',
        revision: 1,
        created_at: '2026-10-30T00:30:00.000Z',
        updated_at: '2026-10-30T00:30:00.000Z',
        consumer: { id: 'PROD-C1', name: '使用方一' },
        provider: { id: 'PROD-P1', name: '提供方' },
      },
    ],
  },
  {
    product: { id: 'PROD-C2', name: '使用方二' },
    relationships: [
      {
        id: 'REL-003',
        consumer_product_id: 'PROD-C2',
        provider_product_id: 'PROD-P1',
        kind: 'consumes_data',
        name: '报表数据',
        description: '导入数据',
        status: 'active',
        provenance: 'agent_inferred',
        basis: '仓库扫描候选',
        revision: 1,
        created_at: '2026-10-30T02:00:00.000Z',
        updated_at: '2026-10-30T02:00:00.000Z',
        consumer: { id: 'PROD-C2', name: '使用方二' },
        provider: { id: 'PROD-P1', name: '提供方' },
      },
    ],
  },
];

const PLANNED_CONSUMERS = [
  {
    product: { id: 'PROD-C3', name: '计划使用方' },
    relationships: [
      {
        id: 'REL-004',
        consumer_product_id: 'PROD-C3',
        provider_product_id: 'PROD-P1',
        kind: 'calls_service',
        name: '计划集成',
        description: '待接入',
        status: 'planned',
        provenance: 'agent_inferred',
        basis: '设计文档提案',
        revision: 1,
        created_at: '2026-10-31T00:00:00.000Z',
        updated_at: '2026-10-31T00:00:00.000Z',
        consumer: { id: 'PROD-C3', name: '计划使用方' },
        provider: { id: 'PROD-P1', name: '提供方' },
      },
    ],
  },
];

function consumersView(productId: string) {
  return {
    product_id: productId,
    depth: 1,
    consumers: ACTIVE_CONSUMERS,
    planned_consumers: PLANNED_CONSUMERS,
    note: NOTE,
    queried_at: '2026-11-04T00:00:00.000Z',
  };
}

beforeAll(() => {
  // harness 统一记录请求（含 X-Workspace-Id header）；这里只回放业务端点
  harness = createHarness((url) => {
      const match = url.pathname.match(/^\/api\/products\/([^/]+)\/consumers$/);
      if (match) {
        const id = decodeURIComponent(match[1]);
        // 未知产品：全站契约是 200 + null（CLI 负责变成可读错误）
        if (id === 'PROD-MISSING') return Response.json(null);
        if (id === 'PROD-EMPTY') {
          return Response.json({
            product_id: id,
            depth: 1,
            consumers: [],
            planned_consumers: [],
            note: NOTE,
            queried_at: '2026-11-04T00:00:00.000Z',
          });
        }
        return Response.json(consumersView(id));
      }
      return Response.json({ ok: true });
  });
  baseUrl = harness.baseUrl;
});

afterAll(() => {
  harness.stop();
});

async function runCli(args: string[]) {
  const result = await harness.run(args);
  // 只断言业务请求：GET /api/workspaces 是能力探测，不属于被测命令
  return { ...result, reqs: result.reqs.filter((r) => r.path !== '/api/workspaces') };
}

describe('product consumers：请求接线', () => {
  it('GET /api/products/:id/consumers，只读且不带多余查询参数', async () => {
    const { reqs, exitCode, stderr } = await runCli(['product', 'consumers', 'PROD-P1', '--format', 'json']);
    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toMatchObject({
      method: 'GET',
      path: '/api/products/PROD-P1/consumers',
      body: null,
      workspace: 'WS-TEST',
    });
  });

  it('产品 id 做 URL 编码，不拼接进路径其他段', async () => {
    const { reqs } = await runCli(['product', 'consumers', 'PROD P/1', '--format', 'json']);
    expect(reqs[0].path).toBe('/api/products/PROD%20P%2F1/consumers');
  });

  it('--product 与 --id 也能给出产品 id', async () => {
    const viaFlag = await runCli(['product', 'consumers', '--product', 'PROD-P1']);
    expect(viaFlag.reqs[0].path).toBe('/api/products/PROD-P1/consumers');
    const viaId = await runCli(['product', 'consumers', '--id', 'PROD-P1']);
    expect(viaId.reqs[0].path).toBe('/api/products/PROD-P1/consumers');
  });

  it('缺少产品 id 时给用法错误，不发请求', async () => {
    const { reqs, exitCode, stderr } = await runCli(['product', 'consumers']);
    expect(exitCode).not.toBe(0);
    expect(reqs).toHaveLength(0);
    expect(stderr).toContain('product consumers <productId>');
  });
});

describe('product consumers：JSON 契约', () => {
  it('原样保留服务端形状与全部命中关系', async () => {
    const { stdout } = await runCli(['product', 'consumers', 'PROD-P1', '--format', 'json']);
    const parsed = JSON.parse(stdout) as Record<string, unknown>;

    expect(Object.keys(parsed).sort()).toEqual([
      'consumers',
      'depth',
      'note',
      'planned_consumers',
      'product_id',
      'queried_at',
    ]);
    expect(parsed.product_id).toBe('PROD-P1');
    expect(parsed.depth).toBe(1);
    expect(parsed.queried_at).toBe('2026-11-04T00:00:00.000Z');
    expect(parsed.note).toBe(NOTE);

    const consumers = parsed.consumers as Array<Record<string, any>>;
    expect(consumers).toHaveLength(2);
    // 同一使用方的两条关系都保留，不只留一条代表
    expect(consumers[0].relationships.map((r: Record<string, any>) => r.id)).toEqual([
      'REL-001',
      'REL-002',
    ]);
    expect(consumers[0].relationships[1]).toMatchObject({
      kind: 'uses_library',
      name: '共享工具库',
      basis: 'package.json 依赖',
      provenance: 'imported',
    });
    expect(consumers[1].relationships.map((r: Record<string, any>) => r.id)).toEqual(['REL-003']);

    const planned = parsed.planned_consumers as Array<Record<string, any>>;
    expect(planned.map((g) => g.product.id)).toEqual(['PROD-C3']);
    expect(planned[0].relationships[0].status).toBe('planned');
  });
});

describe('product consumers：人类视图', () => {
  it('active 与 planned 分段，逐条给出依据/来源/关系 ID', async () => {
    const { stdout } = await runCli(['product', 'consumers', 'PROD-P1']);
    expect(stdout).toContain('当前使用（active）：2 个使用方 / 3 条关系');
    expect(stdout).toContain('计划采用（planned，不属于当前使用方）：1 个使用方 / 1 条关系');
    expect(stdout).toContain('使用方一（PROD-C1）— 2 条关系');
    expect(stdout).toContain('docs/architecture/messaging.md');
    expect(stdout).toContain('package.json 依赖');
    expect(stdout).toContain('REL-001');
    expect(stdout).toContain('计划集成');
    expect(stdout).toContain(NOTE);
  });

  it('空结果说明「登记范围内无匹配」，不声称无影响', async () => {
    const { stdout, exitCode } = await runCli(['product', 'consumers', 'PROD-EMPTY']);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('登记范围内无匹配使用方');
    expect(stdout).toContain('不代表无影响');
    expect(stdout).toContain('说明: 仅覆盖已登记关系');
  });
});

describe('product consumers：未知产品与无副作用', () => {
  it('未知产品（200 + null）给可读错误并非 0 退出', async () => {
    const { stdout, stderr, exitCode } = await runCli(['product', 'consumers', 'PROD-MISSING']);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('产品不存在: PROD-MISSING');
    expect(stdout.trim()).toBe('');
  });

  it('命令不发出任何写请求', async () => {
    const { reqs } = await runCli(['product', 'consumers', 'PROD-P1', '--format', 'json']);
    expect(reqs.every((r) => r.method === 'GET')).toBe(true);
    expect(reqs.map((r) => r.path)).toEqual(['/api/products/PROD-P1/consumers']);
  });
});
