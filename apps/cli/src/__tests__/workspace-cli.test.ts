/**
 * 工作空间 scope 的 CLI 行为测试（apps/cli/src/__tests__/workspace-cli.test.ts）
 *
 * 隔离是**读写全链**的契约（docs/design/workspaces-implementation-contract.md），
 * 而 CLI 是 Agent 的主入口——这里漏一条路径，Agent 就会跨空间读到别人的数据。
 * 故这些用例断言的是可观察行为，不是实现细节：
 *   1. 每条业务请求都带 X-Workspace-Id；workspace 管理入口豁免，**family 不豁免**；
 *   2. 优先级 flag > XCART_WORKSPACE_ID > 按 server 的配置；配置按 server 分区，
 *      切 server 不沿用旧选择；
 *   3. 缺 scope 本地失败：非 0 退出、零业务请求、不按 product 反推；
 *   4. 旧网关（GET /api/workspaces 404 或形状不符）报 workspace_scope_unsupported，
 *      不发任何业务请求；
 *   5. 归属写入真的进 body（workspaceId 与 header 一致、familyId 可为 null），
 *      product PATCH 拒绝改 workspace；
 *   6. context export 单空间：对端漏出别空间产品时本地拒绝导出；
 *   7. JSON 输出是纯可解析 JSON；跨空间错误不回显外域字段。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHarness, TEST_WORKSPACE, type Harness } from './support/harness';

const OTHER_WORKSPACE = 'WS-OTHER';

let harness: Harness;
let oldGateway: Harness;

/** 记录 /api/product-transfers 收到的 body，用于断言「显式闭包原样透传」 */
let lastTransferBody: Record<string, unknown> | null = null;

beforeAll(() => {
  harness = createHarness((url, req) => {
    const path = url.pathname;
    // —— workspace 管理入口（免 scope）：harness 已回放 GET，这里补其余方法
    if (path === '/api/workspaces') {
      if (req.method === 'POST') return Response.json({ success: true, id: 'WS-NEW' }, { status: 201 });
      return Response.json([]);
    }
    if (path.startsWith('/api/workspaces/')) {
      const id = decodeURIComponent(path.split('/').pop() ?? '');
      if (id === 'WS-MISSING') return Response.json(null);
      if (path.endsWith('/archive') || path.endsWith('/restore')) return Response.json({ success: true });
      if (req.method === 'DELETE') return Response.json({ success: true });
      if (req.method === 'PATCH') return Response.json({ id, name: 'renamed' });
      return Response.json({ id, name: '测试空间', status: id === 'WS-ARCHIVED' ? 'archived' : 'active' });
    }

    // —— family（需 scope）
    if (path === '/api/product-families') {
      if (req.method === 'POST') return Response.json({ success: true, id: 'FAM-001' }, { status: 201 });
      return Response.json([{ id: 'FAM-001', workspace_id: TEST_WORKSPACE, name: '生态', status: 'active', product_count: 2 }]);
    }
    if (path.startsWith('/api/product-families/')) {
      const id = decodeURIComponent(path.split('/').pop() ?? '');
      if (id === 'FAM-FOREIGN') return Response.json(null);
      if (path.endsWith('/archive') || path.endsWith('/restore')) return Response.json({ success: true });
      if (req.method === 'DELETE') return Response.json({ success: true });
      if (req.method === 'PATCH') return Response.json({ id, name: 'renamed' });
      return Response.json({ id, workspace_id: TEST_WORKSPACE, name: '生态', status: 'active' });
    }

    // —— products
    if (path === '/api/products') {
      if (req.method === 'POST') return Response.json({ success: true, id: 'PROD-NEW' }, { status: 201 });
      return Response.json([]);
    }
    if (path === '/api/products/profile-directory') return Response.json([]);
    // 跨空间产品的 GET 契约是 200 + null；这里是「服务端漏出别空间产品」的坏响应
    if (path === '/api/products/PROD-FOREIGN-LEAK') {
      return Response.json({ id: 'PROD-FOREIGN-LEAK', name: '别空间产品', workspace_id: OTHER_WORKSPACE });
    }
    if (path.startsWith('/api/products/PROD-')) {
      const id = decodeURIComponent(path.split('/')[3] ?? '');
      if (path.endsWith('/transfer-preflight')) {
        return Response.json({
          product_id: id,
          source_workspace_id: TEST_WORKSPACE,
          target_workspace_id: url.searchParams.get('targetWorkspaceId'),
          allowed: false,
          blockers: [{
            code: 'cross_workspace_relationship',
            message: '存在外部空间的关系对端',
            entity_type: 'product_relationship',
            entity_id: 'REL-001',
          }],
          closure: { product_ids: [id, 'PROD-PEER'], complete: false },
          relationships: { total: 1, by_status: { active: 1, planned: 0, retired: 0 }, internal: [], cross_workspace: [] },
          dependencies: { upstream: [], downstream: [], cross_workspace: [] },
          counts: {
            user_activities: 1, user_tasks: 0, stories: 2, dev_tasks: 3,
            milestones: 0, adrs: 1, system_modules: 0, status_changes: 4,
          },
          profile: { english_name: 'x-a', chinese_name: '甲', naming_rationale: 'r', tech_stack: [] },
          generated_at: '2026-11-09T00:00:00.000Z',
        });
      }
      if (req.method === 'PATCH') return Response.json({ success: true, id });
      if (req.method === 'DELETE') return Response.json({ success: true });
      return Response.json({ id, name: '产品', workspace_id: TEST_WORKSPACE, family_id: null, user_activities: [] });
    }

    if (path === '/api/product-transfers') {
      lastTransferBody = harness.sent.at(-1)?.body ?? null;
      return Response.json({
        success: true,
        moved_product_ids: ['PROD-1', 'PROD-PEER'],
        target_workspace_id: 'WS-B',
        updated: { products: 2, status_changes: 1, relationship_events: 0 },
      });
    }

    // —— 其它业务端点：只要能记录请求即可
    if (path === '/api/milestones') return Response.json([]);
    if (path === '/api/adr-records/current') {
      return Response.json({ tech_stack: [], architecture_principles: [], modules: [] });
    }
    if (path === '/api/dev-tasks/all' || path === '/api/dev-tasks/next') return Response.json([]);
    if (path === '/api/product-relationships') return Response.json([]);
    if (path === '/api/status-changes') return Response.json([]);
    return Response.json({ ok: true });
  });

  // 旧网关：没有 workspace 路由（404），但业务端点照样 200 全量
  oldGateway = createHarness(
    () => Response.json([{ id: 'PROD-OLD', name: '旧网关产品' }]),
    { workspacesAvailable: false },
  );
});

afterAll(() => {
  harness.stop();
  oldGateway.stop();
});

/** 从输出里取 JSON（--format json 必须是纯 JSON） */
function json<T = Record<string, unknown>>(stdout: string): T {
  return JSON.parse(stdout) as T;
}

describe('header 传递：业务命令必须带 scope', () => {
  const representative: Array<[string, string[]]> = [
    ['product list', ['product', 'list']],
    ['product info', ['product', 'info', 'PROD-1']],
    ['product consumers', ['product', 'consumers', 'PROD-1']],
    ['product directory', ['product', 'directory']],
    ['product create', ['product', 'create', '--name', 'n']],
    ['product update', ['product', 'update', 'PROD-1', '--name', 'n']],
    ['product delete', ['product', 'delete', 'PROD-1']],
    ['activity list', ['activity', 'list', '--product', 'PROD-1']],
    ['story list', ['story', 'list', '--activity', 'UA-1']],
    ['story status', ['story', 'status', 'US-1', 'accepted', '--reason', 'r']],
    ['dev-task list', ['dev-task', 'list', '--story', 'US-1']],
    ['dev-task next', ['dev-task', 'next', '--project', 'PROD-1']],
    ['dev-task summary', ['dev-task', 'summary', '--project', 'PROD-1']],
    ['milestone list', ['milestone', 'list', '--project', 'PROD-1']],
    ['module list', ['module', 'list', '--project', 'PROD-1']],
    ['adr current', ['adr', 'current', '--project', 'PROD-1']],
    ['relation list', ['relation', 'list']],
    ['status history', ['status', 'history', 'TASK-1']],
    ['trace', ['trace', 'story', 'US-1']],
    ['ctx', ['ctx', 'TASK-1']],
    ['overview', ['overview', '--project', 'PROD-1']],
    ['context export', ['context', 'export', 'PROD-1']],
    ['family list', ['family', 'list']],
    ['family create', ['family', 'create', '--name', 'f']],
    ['family add', ['family', 'add', 'FAM-001', '--product', 'PROD-1']],
    ['family remove', ['family', 'remove', '--product', 'PROD-1']],
    ['transfer preflight', ['transfer', 'preflight', 'PROD-1', '--target', 'WS-B']],
  ];

  for (const [name, args] of representative) {
    it(`${name} 的每条业务请求都带 X-Workspace-Id`, async () => {
      const { reqs, exitCode, stderr } = await harness.run(args);
      expect(stderr).not.toContain('需要工作空间 scope');
      // 能力探测本身不带 scope（它是发现端点），业务请求则必须逐条带
      const business = reqs.filter((r) => r.path !== '/api/workspaces');
      expect(business.length).toBeGreaterThan(0);
      for (const req of business) {
        expect(req.workspace).toBe(TEST_WORKSPACE);
      }
      void exitCode;
    });
  }

  it('workspace 管理入口不需要 scope（发现与选择的前提）', async () => {
    for (const args of [
      ['workspace', 'list'],
      ['workspace', 'info', 'WS-TEST'],
      ['workspace', 'create', '--name', '新空间'],
      ['workspace', 'rename', 'WS-TEST', '--name', '改名'],
      ['workspace', 'archive', 'WS-TEST'],
      ['workspace', 'restore', 'WS-TEST'],
      ['workspace', 'delete', 'WS-TEST'],
    ]) {
      const { reqs, exitCode } = await harness.run(args, { workspaceFlag: null, env: { XCART_WORKSPACE_ID: undefined } });
      expect(exitCode).toBe(0);
      expect(reqs.length).toBeGreaterThan(0);
      // 管理入口不能带 scope header：那会让「选择 scope」本身依赖 scope
      for (const req of reqs) expect(req.workspace).toBeNull();
    }
  });
});

describe('trace：模块复合键必须带产品键', () => {
  /**
   * 服务端 `GET /api/trace` 用 `moduleId` + `productId` 定位模块（身份是复合键），
   * 只给 slug 时回「entity not found in current workspace」——读起来像「模块不存在」，
   * 实际是缺产品键。CLI 必须本地拒绝并给出正确用法，而不是把误导性错误透传出去。
   */
  it('trace module 缺 --product 时本地失败且不发请求', async () => {
    const { reqs, exitCode, stderr } = await harness.run(['trace', 'module', 'cli']);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('--product');
    expect(stderr).toContain('复合键');
    expect(reqs.filter((r) => r.path.startsWith('/api/trace'))).toHaveLength(0);
  });

  it('trace module 带 --product 时同时送 moduleId 与 productId', async () => {
    const { reqs } = await harness.run(['trace', 'module', 'cli', '--product', 'PROD-1']);
    const traceReq = reqs.find((r) => r.path.startsWith('/api/trace'));
    expect(traceReq?.query).toEqual({ moduleId: 'cli', productId: 'PROD-1' });
  });

  it('trace story 不需要 --product（可经父链解析），且不会多送 productId', async () => {
    const { reqs } = await harness.run(['trace', 'story', 'US-1']);
    const traceReq = reqs.find((r) => r.path.startsWith('/api/trace'));
    expect(traceReq?.query).toEqual({ storyId: 'US-1' });
  });
});

describe('scope 优先级：flag > env > 按 server 的配置', () => {
  it('flag 优先于 env', async () => {
    const { reqs } = await harness.run(['product', 'list'], {
      workspaceFlag: 'WS-FLAG',
      env: { XCART_WORKSPACE_ID: 'WS-ENV' },
    });
    expect(reqs.find((r) => r.path === '/api/products')?.workspace).toBe('WS-FLAG');
  });

  it('env 优先于配置', async () => {
    const { reqs } = await harness.run(['product', 'list'], {
      workspaceFlag: null,
      useConfig: true,
      env: { XCART_WORKSPACE_ID: 'WS-ENV' },
    });
    expect(reqs.find((r) => r.path === '/api/products')?.workspace).toBe('WS-ENV');
  });

  it('仅配置时使用配置中的选择', async () => {
    const { reqs } = await harness.run(['product', 'list'], {
      workspaceFlag: null,
      useConfig: true,
      env: { XCART_WORKSPACE_ID: undefined },
    });
    expect(reqs.find((r) => r.path === '/api/products')?.workspace).toBe(TEST_WORKSPACE);
  });

  it('配置按 server 分区：切到另一个 server 不沿用旧选择（本地失败）', async () => {
    // 配置里只为 harness 的 server 选了空间；这里用另一个 server 地址调用
    const configHome = mkdtempSync(join(tmpdir(), 'xcart-scope-server-'));
    try {
      mkdirSync(join(configHome, 'xcart'), { recursive: true });
      writeFileSync(
        join(configHome, 'xcart', 'config.toml'),
        `\n[workspaces]\n"http://elsewhere.invalid:9" = "WS-FROM-OTHER-SERVER"\n`,
      );
      const result = await harness.run(['product', 'list'], {
        workspaceFlag: null,
        env: { XCART_WORKSPACE_ID: undefined, XDG_CONFIG_HOME: configHome },
      });
      // 另一个 server 的选择不能被套用到当前 server
      expect(result.reqs.filter((r) => r.path !== '/api/workspaces' && r.path !== '/api/product-families')).toHaveLength(0);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('需要工作空间 scope');
    } finally {
      rmSync(configHome, { recursive: true, force: true });
    }
  });
});

describe('缺 scope：本地 fail-closed，不发业务请求', () => {
  it('无 flag/env/config 时报可读错误、非 0 退出、零业务请求', async () => {
    const { reqs, exitCode, stderr } = await harness.run(['product', 'list'], {
      workspaceFlag: null,
      env: { XCART_WORKSPACE_ID: undefined },
    });
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('需要工作空间 scope');
    expect(stderr).toContain('--workspace');
    expect(stderr).toContain('XCART_WORKSPACE_ID');
    expect(stderr).toContain('workspace use');
    // 只允许能力探测；绝不能有业务端点请求
    expect(reqs.filter((r) => r.path !== '/api/workspaces')).toHaveLength(0);
  });

  it('不按 product id 反推归属：给了 --product 仍然失败', async () => {
    const { reqs, exitCode } = await harness.run(
      ['dev-task', 'list', '--product', 'PROD-1'],
      { workspaceFlag: null, env: { XCART_WORKSPACE_ID: undefined } },
    );
    expect(exitCode).not.toBe(0);
    expect(reqs.filter((r) => r.path !== '/api/workspaces')).toHaveLength(0);
  });

  it('family 缺 scope 也失败（family 不豁免）', async () => {
    const { reqs, exitCode, stderr } = await harness.run(['family', 'list'], {
      workspaceFlag: null,
      env: { XCART_WORKSPACE_ID: undefined },
    });
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('需要工作空间 scope');
    expect(reqs.filter((r) => r.path.startsWith('/api/product-families'))).toHaveLength(0);
  });
});

describe('旧网关：报版本不支持，绝不降级', () => {
  it('GET /api/workspaces 404 → workspace_scope_unsupported，且零业务请求', async () => {
    const { reqs, exitCode, stderr } = await oldGateway.run(
      ['product', 'list'],
      { workspaceFlag: 'WS-1' },
    );
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('不支持工作空间');
    expect(stderr).toContain('不会用「无 scope」请求绕过边界');
    // 唯一允许的请求是能力探测本身；绝不能有业务端点请求
    expect(reqs.filter((r) => r.path !== '/api/workspaces')).toEqual([]);
  });

  it('不带 scope 也先报版本不支持（而不是先报缺 scope，暗示可绕过）', async () => {
    const { exitCode, stderr } = await oldGateway.run(
      ['product', 'list'],
      { workspaceFlag: 'WS-1', env: {} },
    );
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('不支持工作空间');
  });
});

describe('归属写入：真的进 body 且与 scope 一致', () => {
  it('product create 带 workspaceId 与 familyId', async () => {
    const { reqs, exitCode } = await harness.run([
      'product', 'create', '--name', '新产品', '--family', 'FAM-001',
    ]);
    expect(exitCode).toBe(0);
    const post = reqs.find((r) => r.method === 'POST' && r.path === '/api/products');
    expect(post?.body).toEqual({ name: '新产品', workspaceId: TEST_WORKSPACE, familyId: 'FAM-001' });
    expect(post?.workspace).toBe(TEST_WORKSPACE);
  });

  it('product create --family none 送 familyId: null（未归族是合法状态）', async () => {
    const { reqs } = await harness.run(['product', 'create', '--name', 'n', '--family', 'none']);
    const post = reqs.find((r) => r.method === 'POST' && r.path === '/api/products');
    expect(post?.body?.familyId).toBeNull();
  });

  it('product create 的 --workspace-id 与 header 不一致 → 本地拒绝，不发请求', async () => {
    const { reqs, exitCode, stderr } = await harness.run([
      'product', 'create', '--name', 'n', '--workspace-id', OTHER_WORKSPACE,
    ]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('不一致');
    expect(reqs.filter((r) => r.path === '/api/products' && r.method === 'POST')).toHaveLength(0);
  });

  it('product update --family none 送 familyId: null（移出族）', async () => {
    const { reqs } = await harness.run(['product', 'update', 'PROD-1', '--family', 'none']);
    expect(reqs.find((r) => r.method === 'PATCH')?.body).toEqual({ familyId: null });
  });

  it('product update 不能改 workspace：本地拒绝并指向 transfer', async () => {
    const { reqs, exitCode, stderr } = await harness.run([
      'product', 'update', 'PROD-1', '--workspace-id', 'WS-B',
    ]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('transfer');
    expect(reqs.filter((r) => r.method === 'PATCH')).toHaveLength(0);
  });

  it('未提交的字段不出现在 PATCH body（不擦兄弟字段）', async () => {
    const { reqs } = await harness.run(['product', 'update', 'PROD-1', '--name', '新名']);
    expect(reqs.find((r) => r.method === 'PATCH')?.body).toEqual({ name: '新名' });
  });
});

describe('迁移：预检只读、提交显式闭包', () => {
  it('preflight 用源空间 scope，target 只作为查询参数', async () => {
    const { reqs, exitCode, stdout } = await harness.run([
      'transfer', 'preflight', 'PROD-1', '--target', 'WS-B', '--format', 'json',
    ]);
    expect(exitCode).toBe(0);
    const business = reqs.filter((r) => r.path !== '/api/workspaces');
    expect(business).toHaveLength(1);
    expect(business[0]?.path).toBe('/api/products/PROD-1/transfer-preflight');
    expect(business[0]?.query).toEqual({ targetWorkspaceId: 'WS-B' });
    // 预检是只读：不允许任何写请求
    expect(reqs.every((r) => r.method === 'GET')).toBe(true);
    // scope 不被临时切换成目标空间
    expect(business[0]?.workspace).toBe(TEST_WORKSPACE);
    const data = json(stdout);
    expect(data.allowed).toBe(false);
    expect(data.closure).toEqual({ product_ids: ['PROD-1', 'PROD-PEER'], complete: false });
  });

  it('preflight 人类视图如实展示阻断项与闭包，不装成成功', async () => {
    const { stdout } = await harness.run(['transfer', 'preflight', 'PROD-1', '--target', 'WS-B']);
    expect(stdout).toContain('被阻断');
    expect(stdout).toContain('cross_workspace_relationship');
    expect(stdout).toContain('PROD-PEER');
  });

  it('commit 原样透传显式闭包与目标族', async () => {
    const { exitCode, reqs } = await harness.run([
      'transfer', 'commit', '--products', 'PROD-1,PROD-PEER', '--target', 'WS-B', '--family', 'FAM-B',
    ]);
    expect(exitCode).toBe(0);
    expect(reqs.find((r) => r.path === '/api/product-transfers')).toBeDefined();
    expect(lastTransferBody).toEqual({
      productIds: ['PROD-1', 'PROD-PEER'],
      targetWorkspaceId: 'WS-B',
      familyId: 'FAM-B',
    });
  });

  it('commit 无 --family → familyId: null（目标空间未归族，原族留在源空间）', async () => {
    await harness.run(['transfer', 'commit', '--products', 'PROD-1', '--target', 'WS-B']);
    expect(lastTransferBody?.familyId).toBeNull();
  });

  it('commit 缺 --products 时本地拒绝（服务端不替用户补全闭包）', async () => {
    const { reqs, exitCode, stderr } = await harness.run([
      'transfer', 'commit', '--target', 'WS-B',
    ]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('完整闭包');
    expect(reqs.filter((r) => r.path === '/api/product-transfers')).toHaveLength(0);
  });
});

describe('迁移：预检阻断 ⇒ 提交必须同样失败（design-audit P0 回归）', () => {
  /**
   * 曾经的缺陷形态：preflight 报 `allowed:false`，同一闭包的 commit 却 `success:true`
   * ——「预检只是给你看的，服务端没兜住」。
   *
   * CLI 侧能守住的边界在这里：服务端返回阻断时，
   * 1) 退出码非 0（调用方的自动化不能继续）；
   * 2) 错误码透出 `workspace_migration_blocked`（脚本可按码分支，不解析中文）；
   * 3) stdout 不得出现成功回执（不得打印 moved_product_ids / success）。
   * 服务端侧「事务内重算并回滚」由 QA 的审计套件覆盖，此处不重复。
   */
  it('服务端 409 时：非 0 退出、错误码透出、stdout 无伪成功', async () => {
    const blocked = createHarness((url) => {
      if (url.pathname.startsWith('/api/products/') && url.pathname.endsWith('/transfer-preflight')) {
        return Response.json({
          product_id: 'PROD-1',
          source_workspace_id: TEST_WORKSPACE,
          target_workspace_id: 'WS-B',
          allowed: false,
          blockers: [{
            code: 'cross_workspace_dependency',
            message: '闭包外任务依赖闭包内任务',
            entity_type: 'dev_task',
            entity_id: 'TASK-9',
          }],
          closure: { product_ids: ['PROD-1'], complete: true },
          relationships: { total: 0, by_status: { active: 0, planned: 0, retired: 0 }, internal: [], cross_workspace: [] },
          dependencies: { upstream: [], downstream: [], cross_workspace: [] },
          counts: {
            user_activities: 0, user_tasks: 0, stories: 0, dev_tasks: 0,
            milestones: 0, adrs: 0, system_modules: 0, status_changes: 0,
          },
          profile: { english_name: '', chinese_name: '', naming_rationale: '', tech_stack: [] },
          generated_at: '2026-11-09T00:00:00.000Z',
        });
      }
      if (url.pathname === '/api/product-transfers') {
        // 服务端拒绝：连带 blockers（契约 §1 新形状）
        return Response.json({
          error: {
            code: 'workspace_migration_blocked',
            message: '迁移被阻断：1 项',
            blockers: [{
              code: 'incomplete_closure',
              message: '缺少闭包内产品 PROD-2',
              entity_type: 'product',
              entity_id: 'PROD-2',
            }],
          },
        }, { status: 409 });
      }
      return Response.json([]);
    });
    try {
      const pre = await blocked.run(['transfer', 'preflight', 'PROD-1', '--target', 'WS-B', '--format', 'json']);
      expect(pre.exitCode).toBe(0);
      expect(json<Record<string, unknown>>(pre.stdout).allowed).toBe(false);

      const commit = await blocked.run([
        'transfer', 'commit', '--products', 'PROD-1', '--target', 'WS-B',
      ]);
      expect(commit.exitCode).not.toBe(0);
      expect(commit.stderr).toContain('workspace_migration_blocked');
      // 关键：不得在 stdout 伪造成功
      expect(commit.stdout).not.toContain('moved_product_ids');
      expect(commit.stdout.trim()).toBe('');
    } finally {
      blocked.stop();
    }
  });
});

describe('context export：单空间隔离', () => {
  it('服务端漏出别空间产品时本地拒绝导出（纵深防御）', async () => {
    const { exitCode, stderr, stdout } = await harness.run([
      'context', 'export', 'PROD-FOREIGN-LEAK',
    ]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('不属于当前工作空间');
    // 不能把别空间内容写进 stdout
    expect(stdout).not.toContain('别空间产品');
    // 错误信息不回显对端空间字段
    expect(stderr).not.toContain(OTHER_WORKSPACE);
  });

  it('缺 scope 时导出失败（绝不导出全部）', async () => {
    const { reqs, exitCode } = await harness.run(['context', 'export', 'PROD-1'], {
      workspaceFlag: null,
      env: { XCART_WORKSPACE_ID: undefined },
    });
    expect(exitCode).not.toBe(0);
    expect(reqs.filter((r) => r.path === '/api/products/PROD-1')).toHaveLength(0);
  });

  it('导出请求全程只带一个 scope', async () => {
    const { reqs, exitCode } = await harness.run(['context', 'export', 'PROD-1']);
    expect(exitCode).toBe(0);
    const business = reqs.filter((r) => r.path !== '/api/workspaces');
    expect(business.length).toBeGreaterThan(1);
    expect(new Set(business.map((r) => r.workspace))).toEqual(new Set([TEST_WORKSPACE]));
  });
});

describe('配置写入只由 workspace use 触发', () => {
  it('业务命令不写配置文件；workspace use 才写', async () => {
    const configHome = mkdtempSync(join(tmpdir(), 'xcart-config-write-'));
    try {
      mkdirSync(join(configHome, 'xcart'), { recursive: true });
      const configPath = join(configHome, 'xcart', 'config.toml');
      writeFileSync(configPath, 'token = "t"\n');
      const before = readFileSync(configPath, 'utf8');

      // 一批业务命令（含失败路径）
      await harness.run(['product', 'list'], {
        env: { XDG_CONFIG_HOME: configHome },
      });
      await harness.run(['product', 'list'], {
        workspaceFlag: null,
        env: { XDG_CONFIG_HOME: configHome, XCART_WORKSPACE_ID: undefined },
      });
      expect(readFileSync(configPath, 'utf8')).toBe(before);

      // 只有 use 会写
      const used = await harness.run(['workspace', 'use', 'WS-TEST'], {
        workspaceFlag: null,
        env: { XDG_CONFIG_HOME: configHome, XCART_WORKSPACE_ID: undefined },
      });
      expect(used.exitCode).toBe(0);
      const after = readFileSync(configPath, 'utf8');
      expect(after).not.toBe(before);
      expect(after).toContain(TEST_WORKSPACE);
      // token 不被 use 命令擦掉
      expect(after).toContain('"t"');
      // 选择按 server 分区记录
      expect(after).toContain(harness.baseUrl);
    } finally {
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it('workspace use 拒绝不存在的 id（不把错 id 写进配置）', async () => {
    const configHome = mkdtempSync(join(tmpdir(), 'xcart-config-baduse-'));
    try {
      mkdirSync(join(configHome, 'xcart'), { recursive: true });
      const configPath = join(configHome, 'xcart', 'config.toml');
      writeFileSync(configPath, 'token = "t"\n');
      const before = readFileSync(configPath, 'utf8');
      const result = await harness.run(['workspace', 'use', 'WS-MISSING'], {
        workspaceFlag: null,
        env: { XDG_CONFIG_HOME: configHome, XCART_WORKSPACE_ID: undefined },
      });
      expect(result.exitCode).not.toBe(0);
      expect(readFileSync(configPath, 'utf8')).toBe(before);
    } finally {
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it('workspace use 拒绝归档空间（只读不能设为当前）', async () => {
    const { exitCode, stderr } = await harness.run(['workspace', 'use', 'WS-ARCHIVED'], {
      workspaceFlag: null,
    });
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('已归档');
  });
});

describe('JSON 输出与错误可读性', () => {
  it('workspace list --format json 是纯 JSON 且标出当前选择', async () => {
    const { stdout, exitCode } = await harness.run(['workspace', 'list', '--format', 'json']);
    expect(exitCode).toBe(0);
    const rows = json<Array<Record<string, unknown>>>(stdout);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.find((r) => r.id === TEST_WORKSPACE)?.selected).toBe(true);
  });

  it('family list --format json 是纯 JSON', async () => {
    const { stdout, exitCode } = await harness.run(['family', 'list', '--format', 'json']);
    expect(exitCode).toBe(0);
    const rows = json<Array<Record<string, unknown>>>(stdout);
    expect(rows[0]?.id).toBe('FAM-001');
  });

  it('跨空间的 family 与未知 id 给同一可读错误，不回显别处信息', async () => {
    const { exitCode, stderr } = await harness.run(['family', 'info', 'FAM-FOREIGN']);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('产品族不存在: FAM-FOREIGN');
    expect(stderr).not.toContain(OTHER_WORKSPACE);
  });
});
