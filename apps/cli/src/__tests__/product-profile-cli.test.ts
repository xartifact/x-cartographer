/**
 * 产品目录与产品资料 CLI 行为测试（apps/cli/src/__tests__/product-profile-cli.test.ts）
 *
 * 与 relation-cli / product-consumers-cli 同一手法：stub server + 真 CLI 子进程，
 * 断言命令面的可观察行为：
 *   - 宣传的每个 flag 都进入请求体（flag 接线，历史上多次「宣传但不读」）；
 *   - profile set 只提交显式给出的子键（空串 = 清空，未提交 → 不出现该键）；
 *   - directory 一次请求拿全，五列语义正确、缺失显示「未填写」、技术栈空显示「未登记」；
 *   - 未知产品给可读错误，不打印裸 null；
 *   - context export 的 product_profiles 节与技术栈来源标注正确，读取失败显式报错。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createHarness, type Harness } from './support/harness';

let harness: Harness;
let baseUrl: string;
/** 目录读取失败开关（验证不静默降级） */
let failDirectory = false;

const DIRECTORY = [
  {
    id: 'PROD-A',
    name: '现有展示名 A',
    description: '人工维护的产品定位',
    profile: { english_name: 'x-alpha', chinese_name: '阿尔法', naming_rationale: '按希腊字母顺排' },
    tech_stack: ['Bun', 'React'],
  },
  {
    // 三项资料都未填写；技术栈未登记
    id: 'PROD-B',
    name: '现有展示名 B',
    description: '',
    profile: {},
    tech_stack: [],
  },
];

const PRODUCT_A = {
  id: 'PROD-A',
  name: '现有展示名 A',
  description: '人工维护的产品定位',
  metadata: { profile: { english_name: 'x-alpha', chinese_name: '阿尔法', naming_rationale: '按希腊字母顺排' } },
  settings: {},
  user_activities: [],
};

beforeAll(() => {
  // harness 已记录 method/path/query/body/header，这里只回放业务端点
  harness = createHarness((url, req) => {
  if (url.pathname === '/api/products/profile-directory') {
    if (failDirectory) return Response.json({ error: 'boom' });
    return Response.json(DIRECTORY);
  }
  if (url.pathname === '/api/adr-records/current') {
    return Response.json({
      tech_stack: [{ id: 'bun', layer: 'backend', choice: 'Bun' }],
      architecture_principles: [],
      modules: [],
    });
  }
  if (url.pathname === '/api/milestones') return Response.json([]);
  if (url.pathname === '/api/dev-tasks/all') return Response.json([]);
  if (url.pathname === '/api/product-relationships') return Response.json([]);
  if (url.pathname === '/api/products/PROD-A') {
    if (req.method === 'PATCH') return Response.json({ success: true });
    return Response.json(PRODUCT_A);
  }
  if (url.pathname === '/api/products/PROD-999') return Response.json(null);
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

describe('product directory', () => {
  it('一次 GET 拿全目录，JSON 原样五列语义', async () => {
    const { reqs, exitCode, stdout } = await runCli(['product', 'directory', '--format', 'json']);
    expect(exitCode).toBe(0);
    // 只读、单次请求、无查询参数（聚合在服务端）
    expect(reqs).toEqual([
      { method: 'GET', path: '/api/products/profile-directory', body: null, workspace: 'WS-TEST' },
    ]);
    const rows = JSON.parse(stdout) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: 'PROD-A',
      name: '现有展示名 A',
      description: '人工维护的产品定位',
      profile: { english_name: 'x-alpha', chinese_name: '阿尔法', naming_rationale: '按希腊字母顺排' },
      tech_stack: ['Bun', 'React'],
    });
    // 未填写保持空，不被编造
    expect(rows[1]!.profile).toEqual({});
    expect(rows[1]!.tech_stack).toEqual([]);
  });

  it('人类表格按固定五列输出，缺失显示「未填写」/「未登记」，并保留产品名对位', async () => {
    const { exitCode, stdout } = await runCli(['product', 'directory']);
    expect(exitCode).toBe(0);
    const header = stdout.split('\n')[0]!;
    // 列顺序固定：英文名 → 中文名 → 命名思路 → 本质 → 技术栈
    expect(header.indexOf('english_name')).toBeLessThan(header.indexOf('chinese_name'));
    expect(header.indexOf('chinese_name')).toBeLessThan(header.indexOf('naming_rationale'));
    expect(header.indexOf('naming_rationale')).toBeLessThan(header.indexOf('essence'));
    expect(header.indexOf('essence')).toBeLessThan(header.indexOf('tech_stack'));
    expect(stdout).toContain('x-alpha');
    expect(stdout).toContain('未填写');
    expect(stdout).toContain('未登记');
    // 现有产品名作为识别辅助（不冒充英文名）
    expect(stdout).toContain('现有展示名 B（PROD-B）');
  });
});

describe('product profile', () => {
  it('set 只提交显式给出的子键，键名进请求体（snake_case）', async () => {
    const { reqs, exitCode } = await runCli([
      'product', 'profile', 'set', 'PROD-A',
      '--english-name', 'x-alpha',
      '--naming-rationale', '按希腊字母顺排',
    ]);
    expect(exitCode).toBe(0);
    const patch = reqs.find((r) => r.method === 'PATCH');
    expect(patch?.path).toBe('/api/products/PROD-A');
    expect(patch?.body).toEqual({
      metadata: { profile: { english_name: 'x-alpha', naming_rationale: '按希腊字母顺排' } },
    });
    // 未提交的 chinese_name 不得出现在请求体里（否则会用空值覆盖）
    expect(JSON.stringify(patch?.body)).not.toContain('chinese_name');
  });

  it('空串表示显式清空，并原样进入请求体', async () => {
    const { reqs } = await runCli([
      'product', 'profile', 'set', 'PROD-A', '--chinese-name', '',
    ]);
    const patch = reqs.find((r) => r.method === 'PATCH');
    const body = patch?.body as { metadata?: { profile?: Record<string, string> } } | null | undefined;
    expect(body?.metadata?.profile).toEqual({
      chinese_name: '',
    });
  });

  it('--description 单独提交时也进请求体（本质列编辑）', async () => {
    const { reqs } = await runCli([
      'product', 'profile', 'set', 'PROD-A', '--description', '新的产品定位',
    ]);
    expect(reqs.find((r) => r.method === 'PATCH')?.body).toEqual({ description: '新的产品定位' });
  });

  /**
   * `--format json` 必须是可解析 JSON（reviewer 实际观察到「✓ 已更新」文字混进
   * JSON 模式）。断言：解析成功、字段是读回的真实值、不含文字前缀。
   */
  it('--format json 输出可解析 JSON 且为读回的真实值（不输出「✓ 已更新」文字）', async () => {
    const { stdout, exitCode, reqs } = await runCli([
      'product', 'profile', 'set', 'PROD-A', '--naming-rationale', '按希腊字母顺排', '--format', 'json',
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).not.toContain('✓');
    const out = JSON.parse(stdout) as Record<string, unknown>;
    expect(out).toMatchObject({
      success: true,
      id: 'PROD-A',
      name: '现有展示名 A',
      // 读回值来自服务端（stub 返回的 PRODUCT_A），不是客户端臆造
      english_name: 'x-alpha',
      chinese_name: '阿尔法',
      naming_rationale: '按希腊字母顺排',
      essence: '人工维护的产品定位',
    });
    // 成功路径确实发生了 PATCH + 一次读回
    expect(reqs.filter((r) => r.method === 'PATCH')).toHaveLength(1);
    expect(reqs.filter((r) => r.method === 'GET' && r.path === '/api/products/PROD-A').length).toBeGreaterThan(0);
  });

  it('table 模式仍保留人类可读的成功提示', async () => {
    const { stdout, exitCode } = await runCli([
      'product', 'profile', 'set', 'PROD-A', '--english-name', 'x-alpha',
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('✓ 已更新 PROD-A 的产品资料');
  });

  it('没有任何资料 flag 时报用法错误且不发写请求', async () => {
    const { reqs, exitCode, stderr } = await runCli(['product', 'profile', 'set', 'PROD-A']);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('用法: xcart product profile set');
    expect(reqs.filter((r) => r.method === 'PATCH')).toEqual([]);
  });

  it('未知产品给可读错误，不打印裸 null', async () => {
    const { exitCode, stdout, stderr } = await runCli([
      'product', 'profile', 'set', 'PROD-999', '--english-name', 'x',
    ]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('产品不存在: PROD-999');
    expect(stdout).toBe('');
  });

  it('get 回读三项资料 + 本质，并标注技术栈来源为 ADR current', async () => {
    const { exitCode, stdout } = await runCli([
      'product', 'profile', 'get', 'PROD-A', '--format', 'json',
    ]);
    expect(exitCode).toBe(0);
    const view = JSON.parse(stdout) as Record<string, unknown>;
    expect(view).toMatchObject({
      id: 'PROD-A',
      english_name: 'x-alpha',
      chinese_name: '阿尔法',
      naming_rationale: '按希腊字母顺排',
      essence: '人工维护的产品定位',
      tech_stack: ['Bun'],
      tech_stack_source: 'adr-current',
    });
  });
});

describe('context export 的产品资料节', () => {
  it('JSON 含 product_profiles 且标注技术栈来源', async () => {
    const { exitCode, stdout } = await runCli([
      'context', 'export', 'PROD-A', '--format', 'json',
    ]);
    expect(exitCode).toBe(0);
    const out = JSON.parse(stdout) as Record<string, unknown>;
    const profiles = out.product_profiles as Array<Record<string, unknown>>;
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({
      id: 'PROD-A',
      english_name: 'x-alpha',
      chinese_name: '阿尔法',
      naming_rationale: '按希腊字母顺排',
      essence: '人工维护的产品定位',
      tech_stack: ['Bun', 'React'],
      tech_stack_source: 'adr-current',
    });
    // 原有字段不回归
    expect(out).toHaveProperty('activities');
    expect(out).toHaveProperty('constitution');
  });

  it('Markdown 含「产品资料」节并说明技术栈只读来源', async () => {
    const { exitCode, stdout } = await runCli(['context', 'export', 'PROD-A']);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('## 产品资料');
    expect(stdout).toContain('英文名: x-alpha');
    expect(stdout).toContain('来源：ADR current');
  });

  it('目录读取失败显式报错，不静默降级成「未填写」', async () => {
    failDirectory = true;
    try {
      const { exitCode, stdout, stderr } = await runCli([
        'context', 'export', 'PROD-A', '--format', 'json',
      ]);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain('产品目录读取失败');
      expect(stdout).toBe('');
    } finally {
      failDirectory = false;
    }
  });
});
