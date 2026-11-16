/**
 * 产品关系 CLI 行为测试（apps/cli/src/__tests__/relation-cli.test.ts）
 *
 * 与 flag-wiring 同一动机：CLI 曾多次出现「宣传的 flag 没进请求体」。
 * 这里起一个**记录请求的 stub server**，跑真 CLI 子进程，断言：
 *   - create/update/retire 的每个 flag 都进入请求体（含 --idempotency-key、--expected-revision）；
 *   - 幂等键语义：未显式给键时生成一次并打印；重试同一请求必须复用该键；
 *   - list 的 direction/status 过滤接线正确；
 *   - 未知 id 给可读错误（服务端返回 null，不是 404）；
 *   - context export 关系读取失败显式报错，不静默降级为空关系；
 *   - context export 追加关系节的同时保持原有字段兼容；
 *   - status history 的人类表格能读到关系修订与前后变化。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { createHarness, type Harness } from './support/harness';

let harness: Harness;
let baseUrl: string;
/** 已创建的关系（内存回放：写后读回） */
const store = new Map<string, Record<string, unknown>>();
/** 关系读取失败开关（验证不静默降级） */
let failRelationshipRead = false;

const RELATION: Record<string, unknown> = {
  id: 'REL-001',
  consumer_product_id: 'PROD-1',
  provider_product_id: 'PROD-2',
  kind: 'consumes_data',
  name: '频道实时消息',
  description: '订阅频道',
  status: 'active',
  provenance: 'human_asserted',
  basis: '仓库依赖声明',
  revision: 2,
  created_at: '2026-10-30T00:00:00.000Z',
  updated_at: '2026-10-30T00:00:00.000Z',
  consumer: { id: 'PROD-1', name: '使用方产品' },
  provider: { id: 'PROD-2', name: '提供方产品' },
};

beforeAll(() => {
  // harness 统一记录请求（含 X-Workspace-Id）；这里只回放业务端点与内存回放存储
  harness = createHarness((url, req) => {
      const query = Object.fromEntries(url.searchParams.entries());
      // 写请求体的解析在 harness 里已做过，这里从记录中取同一条请求的 body
      const body = harness.sent.at(-1)?.body ?? null;

      if (url.pathname === '/api/products/PROD-1') {
        return Response.json({
          id: 'PROD-1',
          name: '使用方产品',
          description: 'd',
          user_activities: [],
        });
      }
      // 产品目录（US-456）：context export 会读它；stub 需提供合法数组，
      // 否则按设计会显式报错（读取失败不得静默降级）
      if (url.pathname === '/api/products/profile-directory') {
        return Response.json([
          {
            id: 'PROD-1',
            name: '使用方产品',
            description: 'd',
            profile: { english_name: 'x-consumer' },
            tech_stack: [],
          },
        ]);
      }
      if (url.pathname === '/api/milestones') return Response.json([]);
      if (url.pathname === '/api/adr-records/current') {
        return Response.json({ tech_stack: [], architecture_principles: [], modules: [] });
      }
      if (url.pathname === '/api/dev-tasks/all') return Response.json([]);

      if (url.pathname === '/api/product-relationships') {
        if (req.method === 'POST') {
          const id = `REL-${String(store.size + 2).padStart(3, '0')}`;
          const relationship = {
            ...RELATION,
            id,
            kind: body?.kind ?? RELATION.kind,
            name: body?.name ?? RELATION.name,
            status: body?.status ?? 'planned',
            revision: 1,
          };
          store.set(id, relationship);
          return Response.json({ success: true, id, relationship, duplicate: false }, { status: 201 });
        }
        if (failRelationshipRead) return Response.json({ error: 'boom' });
        const status = query.status ?? 'active';
        const rows = [...store.values()].filter((r) =>
          status === 'all' ? true : r.status === status,
        );
        return Response.json(rows.length ? rows : status === 'active' ? [RELATION] : []);
      }

      const retireMatch = url.pathname.match(/^\/api\/product-relationships\/([^/]+)\/retire$/);
      if (retireMatch) {
        return Response.json({
          success: true,
          id: retireMatch[1],
          relationship: { ...RELATION, id: retireMatch[1], status: 'retired', revision: 3 },
          duplicate: false,
        });
      }

      const idMatch = url.pathname.match(/^\/api\/product-relationships\/([^/]+)$/);
      if (idMatch) {
        const id = idMatch[1];
        if (req.method === 'PATCH') {
          return Response.json({
            success: true,
            id,
            relationship: { ...RELATION, id, revision: 3 },
            duplicate: false,
          });
        }
        const found = store.get(id) ?? (id === 'REL-001' ? RELATION : null);
        return Response.json(found);
      }

      if (url.pathname === '/api/status-changes') {
        return Response.json([
          // 既有实体的历史记录（回归：JSON 必须原样保留这些 snake_case 字段）
          {
            id: 'SC-100',
            entity_id: 'TASK-042',
            entity_type: 'task',
            previous_status: 'todo',
            new_status: 'in_progress',
            reason: '认领',
            changed_by: '{"agent_id":"codex","session_id":"s-1"}',
            changed_at: '2026-10-30T01:00:00.000Z',
          },
          {
            id: 'RELEV-003',
            entity_id: 'REL-001',
            entity_type: 'product_relationship',
            previous_status: 'planned',
            new_status: 'active',
            reason: '确认当前使用',
            changed_at: '2026-10-30T02:00:00.000Z',
            action: 'updated',
            revision: 2,
            previous: { ...RELATION, status: 'planned', basis: '旧依据', revision: 1 },
            current: { ...RELATION, status: 'active', basis: '新依据', revision: 2 },
          },
        ]);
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

describe('relation create 的 flag 接线与幂等键', () => {
  it('全部 flag 进入请求体，status/provenance 不被推断', async () => {
    const { reqs, exitCode } = await runCli([
      'relation', 'create',
      '--consumer', 'PROD-1',
      '--provider', 'PROD-2',
      '--kind', 'consumes_data',
      '--name', '频道实时消息',
      '--basis', '仓库依赖声明',
      '--reason', '登记已确认的数据消费',
      '--description', '订阅频道并落库',
      '--status', 'active',
      '--provenance', 'human_asserted',
      '--idempotency-key', 'fixed-key-1',
      '--format', 'json',
    ]);
    expect(exitCode).toBe(0);
    const post = reqs.find((r) => r.method === 'POST' && r.path === '/api/product-relationships');
    expect(post?.body).toMatchObject({
      consumerProductId: 'PROD-1',
      providerProductId: 'PROD-2',
      kind: 'consumes_data',
      name: '频道实时消息',
      basis: '仓库依赖声明',
      reason: '登记已确认的数据消费',
      description: '订阅频道并落库',
      status: 'active',
      provenance: 'human_asserted',
      idempotencyKey: 'fixed-key-1',
    });
  });

  it('未给 --idempotency-key 时生成一次并打印；重试复用同一键而非随机换键', async () => {
    const first = await runCli([
      'relation', 'create',
      '--consumer', 'PROD-1',
      '--provider', 'PROD-2',
      '--kind', 'uses_library',
      '--name', '共享库',
      '--basis', 'b',
      '--reason', '登记',
      '--format', 'json',
    ]);
    expect(first.exitCode).toBe(0);
    const output = JSON.parse(first.stdout) as { idempotency_key: string };
    expect(output.idempotency_key).toStartWith('cli-');
    const firstBody = first.reqs.find((r) => r.method === 'POST')?.body;
    // 生成的键确实进入请求体，且与回执一致——调用方才能用它重试
    expect(firstBody?.idempotencyKey).toBe(output.idempotency_key);

    const retry = await runCli([
      'relation', 'create',
      '--consumer', 'PROD-1',
      '--provider', 'PROD-2',
      '--kind', 'uses_library',
      '--name', '共享库',
      '--basis', 'b',
      '--reason', '登记',
      '--idempotency-key', output.idempotency_key,
      '--format', 'json',
    ]);
    expect(retry.exitCode).toBe(0);
    expect(retry.reqs.find((r) => r.method === 'POST')?.body?.idempotencyKey).toBe(
      output.idempotency_key,
    );
  });

  it('缺必填 flag 时报可读错误且不发请求', async () => {
    const { reqs, exitCode, stderr } = await runCli([
      'relation', 'create',
      '--consumer', 'PROD-1',
      '--provider', 'PROD-2',
      '--kind', 'uses_library',
      '--name', '共享库',
      '--reason', '登记',
    ]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('--basis');
    expect(reqs).toEqual([]);
  });
});

describe('relation update / retire 的 CAS 与幂等键', () => {
  it('update 传 expectedRevision（数字）与全部可选字段', async () => {
    const { reqs, exitCode } = await runCli([
      'relation', 'update', 'REL-001',
      '--expected-revision', '2',
      '--reason', '确认当前使用',
      '--description', '新用途',
      '--basis', '新依据',
      '--status', 'active',
      '--provenance', 'human_asserted',
      '--idempotency-key', 'upd-key',
      '--format', 'json',
    ]);
    expect(exitCode).toBe(0);
    const patch = reqs.find((r) => r.method === 'PATCH');
    expect(patch?.path).toBe('/api/product-relationships/REL-001');
    expect(patch?.body).toMatchObject({
      expectedRevision: 2,
      reason: '确认当前使用',
      description: '新用途',
      basis: '新依据',
      status: 'active',
      provenance: 'human_asserted',
      idempotencyKey: 'upd-key',
    });
  });

  it('retire 传 expectedRevision/reason/idempotencyKey', async () => {
    const { reqs, exitCode } = await runCli([
      'relation', 'retire', 'REL-001',
      '--expected-revision', '2',
      '--reason', '停止使用',
      '--idempotency-key', 'ret-key',
      '--format', 'json',
    ]);
    expect(exitCode).toBe(0);
    const post = reqs.find((r) => r.method === 'POST' && r.path.endsWith('/retire'));
    expect(post?.body).toMatchObject({
      expectedRevision: 2,
      reason: '停止使用',
      idempotencyKey: 'ret-key',
    });
  });
});

describe('relation list / info 读取契约', () => {
  it('list 缺省不带 status（服务端默认 active），过滤 flag 正确接线', async () => {
    const plain = await runCli(['relation', 'list', '--product', 'PROD-1', '--format', 'json']);
    expect(plain.exitCode).toBe(0);
    const plainReq = plain.reqs.find((r) => r.path === '/api/product-relationships');
    expect(plainReq?.query).toEqual({ productId: 'PROD-1' });

    const filtered = await runCli([
      'relation', 'list',
      '--product', 'PROD-2',
      '--direction', 'incoming',
      '--kind', 'consumes_data',
      '--status', 'all',
      '--format', 'json',
    ]);
    expect(filtered.exitCode).toBe(0);
    expect(filtered.reqs.find((r) => r.path === '/api/product-relationships')?.query).toEqual({
      productId: 'PROD-2',
      direction: 'incoming',
      kind: 'consumes_data',
      status: 'all',
    });
  });

  it('info 对未知 id 给可读错误（服务端 200+null 不产生裸 null 输出）', async () => {
    const { exitCode, stdout, stderr } = await runCli([
      'relation', 'info', 'REL-999',
      '--format', 'json',
    ]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('关系不存在: REL-999');
    expect(stdout).toBe('');
  });

  it('info 回读创建后的关系（写后读回一致）', async () => {
    const created = await runCli([
      'relation', 'create',
      '--consumer', 'PROD-1',
      '--provider', 'PROD-2',
      '--kind', 'consumes_data',
      '--name', '回读协作',
      '--basis', 'b',
      '--reason', '登记',
      '--idempotency-key', 'roundtrip-key',
      '--format', 'json',
    ]);
    const createdId = (JSON.parse(created.stdout) as { id: string }).id;
    const info = await runCli(['relation', 'info', createdId, '--format', 'json']);
    expect(info.exitCode).toBe(0);
    const detail = JSON.parse(info.stdout) as Record<string, unknown>;
    expect(detail.id).toBe(createdId);
    expect(detail.name).toBe('回读协作');
    expect(detail.consumer_product_id).toBe('PROD-1');
  });
});

describe('status history：JSON 原样保留、人类视图做投影', () => {
  it('table 输出含修订号与前后变化，而不是只把新字段塞进 JSON', async () => {
    const { exitCode, stdout } = await runCli(['status', 'history', 'REL-001']);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('revision');
    expect(stdout).toContain('change');
    // 前后快照的差异必须出现在人类视图里（依据 planned → active）
    expect(stdout).toContain('planned → active');
    expect(stdout).toContain('旧依据');
    expect(stdout).toContain('新依据');
  });

  /**
   * 回归：JSON 输出曾被人类视图的扁平列替换，导致
   *   - 既有消费者按 snake_case 读 id/entity_id/entity_type 等字段全部消失；
   *   - 关系事件的 previous/current 快照丢失、revision 变成字符串。
   * JSON 必须原样透传服务端数据（只允许格式化，不允许投影）。
   */
  it('JSON 保留既有记录全部原字段（id/entity_id/entity_type/状态/changed_by/changed_at）', async () => {
    const { exitCode, stdout } = await runCli(['status', 'history', 'REL-001', '--format', 'json']);
    expect(exitCode).toBe(0);
    const entries = JSON.parse(stdout) as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(2);

    const legacy = entries.find((e) => e.entity_type === 'task');
    expect(legacy).toMatchObject({
      id: 'SC-100',
      entity_id: 'TASK-042',
      entity_type: 'task',
      previous_status: 'todo',
      new_status: 'in_progress',
      reason: '认领',
      changed_by: '{"agent_id":"codex","session_id":"s-1"}',
      changed_at: '2026-10-30T01:00:00.000Z',
    });
    // 不得出现人类视图的投影列
    expect(legacy).not.toHaveProperty('at');
    expect(legacy).not.toHaveProperty('change');
    expect(legacy).not.toHaveProperty('status');
  });

  it('JSON 的关系事件保留 action、revision(数字) 与前后快照', async () => {
    const { exitCode, stdout } = await runCli(['status', 'history', 'REL-001', '--format', 'json']);
    expect(exitCode).toBe(0);
    const entries = JSON.parse(stdout) as Array<Record<string, unknown>>;
    const rel = entries.find((e) => e.entity_type === 'product_relationship');
    expect(rel).toBeDefined();
    expect(rel!.action).toBe('updated');
    // revision 必须是数字（人类视图才转字符串）
    expect(typeof rel!.revision).toBe('number');
    expect(rel!.revision).toBe(2);
    expect(rel!.previous_status).toBe('planned');
    expect(rel!.new_status).toBe('active');
    expect(rel!.previous).toMatchObject({ status: 'planned', basis: '旧依据', revision: 1 });
    expect(rel!.current).toMatchObject({ status: 'active', basis: '新依据', revision: 2 });
  });
});

describe('context export 的关系节', () => {
  it('JSON 同时返回 active 与 planned、范围说明，并保留原有字段', async () => {
    const { exitCode, stdout } = await runCli([
      'context', 'export', 'PROD-1',
      '--format', 'json',
    ]);
    expect(exitCode).toBe(0);
    const out = JSON.parse(stdout) as Record<string, unknown>;
    // 原有字段保持兼容
    expect(out).toHaveProperty('product');
    expect(out).toHaveProperty('milestones');
    expect(out).toHaveProperty('constitution');
    expect(out).toHaveProperty('activities');
    expect(out).toHaveProperty('module_anchored_tasks');
    // 新增关系节：两个状态各查一次，范围自我限定，对端只给摘要
    const relationships = out.product_relationships as Array<Record<string, unknown>>;
    expect(Array.isArray(relationships)).toBe(true);
    const scope = out.product_relationship_scope as Record<string, unknown>;
    expect(scope.statuses).toEqual(['active', 'planned']);
    expect(scope.depth).toBe(1);
    expect(String(scope.note)).toContain('未登记不等于无依赖');
    expect(scope.queried_at).toBeTruthy();
    const rel = relationships[0];
    expect(rel?.consumer).toHaveProperty('name');
    expect(rel?.provider).toHaveProperty('name');
    // 对端摘要：不递归带故事树
    expect(rel?.provider).not.toHaveProperty('user_activities');
    // 只查 active / planned 两态，不查 retired
    expect(harness.sent.filter((r) => r.path === '/api/product-relationships').map((r) => r.query?.status))
      .toEqual(['active', 'planned']);
  });

  it('Markdown 含关系节，且标注范围边界', async () => {
    const { exitCode, stdout } = await runCli(['context', 'export', 'PROD-1']);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('直接协作关系');
    expect(stdout).toContain('当前使用（active）');
    expect(stdout).toContain('计划采用（planned）');
    expect(stdout).toContain('未登记不代表无依赖');
  });

  it('关系读取失败显式报错，不静默降级为空关系', async () => {
    failRelationshipRead = true;
    try {
      const { exitCode, stderr, stdout } = await runCli([
        'context', 'export', 'PROD-1',
        '--format', 'json',
      ]);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain('产品关系读取失败');
      expect(stdout).toBe('');
    } finally {
      failRelationshipRead = false;
    }
  });
});

/**
 * 未知网络结果下的幂等键可获得性（reviewer P1）。
 *
 * 场景：服务端收到写请求、记下请求体，然后**直接断开 TCP 连接**——CLI 拿不到响应。
 * 若键只在成功回执里打印，调用方就永久失去它，只能换新键重试，服务端幂等门禁
 * 被绕过（可能多落一条关系与事件）。因此键必须在发送前写 stderr。
 *
 * 用裸 TCP 服务（node:net）而不是 Bun.serve：后者的 handler 抛错在客户端表现为
 * 连接被中止，但请求体读取与错误传播的时序不可控；裸 socket 在读到写请求字节后
 * 立刻 destroy，行为确定。真子进程 + 真断连，不 mock fetch。
 */
describe('写请求断连：stderr 仍可取到与服务端一致的幂等键', () => {
  const KEY_PATTERN = /xcart idempotency_key=(\S+)/;
  const BODY_KEY_PATTERN = /"idempotencyKey":"([^"]+)"/;

  let dropServer: import('node:net').Server;
  let dropUrl: string;
  /** 服务端收到的请求体原文（已解析出 key 的那次请求） */
  let receivedBodies: string[] = [];

  beforeAll(async () => {
    const { createServer } = await import('node:net');
    dropServer = createServer((socket) => {
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        // 能力探测（GET /api/workspaces）是每个进程的第一次请求，必须正常应答：
        // 否则 CLI 会卡在探测上，测的就不是「写请求断连」而是「探测失败」。
        if (/^GET \/api\/workspaces\b/.test(buffer)) {
          const body = JSON.stringify([{ id: 'WS-TEST', name: 't', status: 'active' }]);
          socket.write(
            'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n'
            + `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
          );
          socket.end();
          buffer = '';
          return;
        }
        // 读到完整写请求体（含 idempotencyKey）后记录并断开，不回任何响应
        if (BODY_KEY_PATTERN.test(buffer)) {
          receivedBodies.push(buffer);
          socket.destroy();
        }
      });
      socket.on('error', () => {});
    });
    await new Promise<void>((resolve) => dropServer.listen(0, '127.0.0.1', resolve));
    const address = dropServer.address();
    if (!address || typeof address === 'string') throw new Error('dropServer 未监听 TCP 端口');
    dropUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => dropServer.close(() => resolve()));
  });

  async function runAgainstDropServer(args: string[]) {
    receivedBodies = [];
    const cliPath = join(import.meta.dir, '..', 'index.ts');
    // scope 必须显式给：缺 scope 时 CLI 会在发送前本地失败，测不到「断连」
    const proc = Bun.spawn(['bun', 'run', cliPath, '--server', dropUrl, '--workspace', 'WS-TEST', ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode, bodies: [...receivedBodies] };
  }

  const cases: Array<{ name: string; args: string[]; expectBody: (raw: string) => void }> = [
    {
      name: 'create',
      args: [
        'relation', 'create',
        '--consumer', 'PROD-1', '--provider', 'PROD-2',
        '--kind', 'uses_library', '--name', '共享库',
        '--basis', 'b', '--reason', '登记',
        '--format', 'json',
      ],
      expectBody: (raw) => {
        expect(raw).toContain('"consumerProductId":"PROD-1"');
        expect(raw).toContain('"basis":"b"');
      },
    },
    {
      name: 'update',
      args: [
        'relation', 'update', 'REL-001',
        '--expected-revision', '2', '--reason', '更新',
        '--format', 'json',
      ],
      expectBody: (raw) => {
        expect(raw).toContain('"expectedRevision":2');
      },
    },
    {
      name: 'retire',
      args: [
        'relation', 'retire', 'REL-001',
        '--expected-revision', '2', '--reason', '撤销',
        '--format', 'json',
      ],
      expectBody: (raw) => {
        expect(raw).toContain('"expectedRevision":2');
        expect(raw).toContain('/retire');
      },
    },
  ];

  for (const testCase of cases) {
    it(`${testCase.name}：非 0 退出、stdout 无伪成功、stderr 的键与服务端收到的一致`, async () => {
      const result = await runAgainstDropServer(testCase.args);
      expect(result.exitCode).not.toBe(0);
      // stdout 不能伪造成功回执
      expect(result.stdout.trim()).toBe('');
      // stderr 仍能取到键，且与服务端实际收到的键完全一致
      const announcedKey = KEY_PATTERN.exec(result.stderr)?.[1];
      expect(announcedKey).toBeString();
      expect(result.bodies).toHaveLength(1);
      const raw = result.bodies[0]!;
      expect(BODY_KEY_PATTERN.exec(raw)?.[1]).toBe(announcedKey);
      testCase.expectBody(raw);
      // 错误本身仍照常报告（未改全局错误契约）
      expect(result.stderr).toContain('错误:');
    });
  }

  it('用 stderr 取到的键重试时请求复用该键（不会随机换键）', async () => {
    const first = await runAgainstDropServer(cases[0]!.args);
    const announced = KEY_PATTERN.exec(first.stderr)?.[1];
    expect(announced).toBeString();

    const retry = await runAgainstDropServer([...cases[0]!.args, '--idempotency-key', announced!]);
    expect(retry.exitCode).not.toBe(0);
    expect(KEY_PATTERN.exec(retry.stderr)?.[1]).toBe(announced!);
    expect(BODY_KEY_PATTERN.exec(retry.bodies[0]!)![1]).toBe(announced!);
  });

  it('显式 --idempotency-key 也在发送前回显（调用方可确认实际使用的键）', async () => {
    const result = await runAgainstDropServer([
      ...cases[1]!.args,
      '--idempotency-key', 'explicit-key-42',
    ]);
    expect(result.exitCode).not.toBe(0);
    expect(KEY_PATTERN.exec(result.stderr)?.[1]).toBe('explicit-key-42');
    expect(result.stderr).toContain('explicit');
    expect(BODY_KEY_PATTERN.exec(result.bodies[0]!)![1]).toBe('explicit-key-42');
  });

  it('缺必填 flag 时不发请求、不出键', async () => {
    const result = await runAgainstDropServer([
      'relation', 'create',
      '--consumer', 'PROD-1', '--provider', 'PROD-2',
      '--kind', 'uses_library', '--name', '共享库',
      '--reason', '登记',
    ]);
    expect(result.exitCode).not.toBe(0);
    expect(result.bodies).toEqual([]);
    expect(KEY_PATTERN.test(result.stderr)).toBe(false);
    expect(result.stderr).toContain('--basis');
  });
});
