/**
 * CLI flag 接线测试（apps/cli/src/__tests__/flag-wiring.test.ts）
 *
 * 存在问题：CLI 多次出现「help/skill 宣传某 flag，但解析分支根本没读它」——
 * 命令返回 success，调用方以为生效，实际写入被静默丢弃。历史实例：
 *   --activity（story update）、--affected-modules（story create）、
 *   --assignee（task next，服务端也漏读）、--module / --module-id（task update）
 *
 * 这类 bug 服务端测试抓不到：服务端字段是通的，遗漏纯在客户端解析层。
 * 故此处用**真实行为**验证——起一个记录请求的 echo 服务，跑真 CLI 子进程，
 * 断言 flag 确实进了请求体。不是断言源码文本（那只是实现的代理）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHarness, type Harness } from './support/harness';

/**
 * 所有 CLI 测试经共享 harness：它回放 /api/workspaces（能力探测判据）、记录每条
 * 请求的 X-Workspace-Id、并隔离 XDG_CONFIG_HOME（绝不写真实配置）。
 */
let harness: Harness;
let baseUrl: string;

beforeAll(() => {
  harness = createHarness((url) => {
    // 真实服务端对「查不到」返回 200 + null（不是 404）——按同样契约回放，
    // 否则「不存在的 id」类缺陷在测试里永远复现不出来。
    const last = url.pathname.split('/').pop() ?? '';
    if (last.endsWith('9999') || last === 'PROD-999') return Response.json(null);
    return Response.json({ id: 'ECHO', ok: true });
  });
  baseUrl = harness.baseUrl;
});

afterAll(() => {
  harness.stop();
});
let sent: Harness['sent'] = [];

/** 同 runCli，但带回退出码与输出——用于断言「报错而非静默/崩溃」 */
async function runCliResult(args: string[]) {
  const result = await harness.run(args);
  // 这些用例断言「业务请求」的条数与内容；能力探测（GET /api/workspaces）不计入
  const business = result.reqs.filter((r) => r.path !== '/api/workspaces');
  sent = business;
  return { ...result, reqs: business };
}
async function runCli(args: string[]) {
  return (await runCliResult(args)).reqs;
}

/**
 * 配置/环境变量用例：**不**注入 --workspace，让 scope 真的来自 env 或 config
 * （否则 flag 永远压过它们，优先级根本没被验证）。useConfig 时也不注入 --server，
 * 由测试自己的 config.toml 提供 server。
 */
async function runCliWithEnv(
  args: string[],
  env: Record<string, string | undefined>,
  options: { serverFromConfig?: boolean } = {},
) {
  const result = await harness.run(args, {
    env,
    workspaceFlag: null,
    withServer: !options.serverFromConfig,
  });
  // 同样只断言业务请求：能力探测不是被测行为
  const business = result.reqs.filter((r) => r.path !== '/api/workspaces');
  sent = business;
  return { ...result, reqs: business };
}

describe('CLI version', () => {
  it('prints the version declared in package metadata', async () => {
    const packageMetadata: unknown = await Bun.file(new URL('../../package.json', import.meta.url)).json();
    if (
      !packageMetadata
      || typeof packageMetadata !== 'object'
      || !('version' in packageMetadata)
      || typeof packageMetadata.version !== 'string'
    ) {
      throw new Error('CLI package metadata has no version');
    }
    const cliPath = new URL('../index.ts', import.meta.url).pathname;
    const proc = Bun.spawn(['bun', 'run', cliPath, '--version'], { stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    expect(stdout.trim()).toBe(`xcart ${packageMetadata.version}`);
  });
});

describe('CLI TOML 配置与旧配置迁移', () => {
  it('读取 config.toml 的 server，且配置优先于环境变量', async () => {
    const configHome = mkdtempSync(join(tmpdir(), 'xcart-config-test-'));
    try {
      mkdirSync(join(configHome, 'xcart'));
      writeFileSync(
        join(configHome, 'xcart', 'config.toml'),
        `server = "${baseUrl}"\ntoken = "toml-token"\n\n[workspaces]\n"${baseUrl}" = "WS-TEST"\n`,
      );
      const result = await runCliWithEnv(['product', 'list'], {
        ...process.env,
        XDG_CONFIG_HOME: configHome,
        XCART_API_URL: 'http://127.0.0.1:1',
      }, { serverFromConfig: true });
      expect(result.exitCode).toBe(0);
      // scope 来自配置（按 server 分区），证明 config 是第三优先级且真的进了 header
      expect(result.reqs).toEqual([
        { method: 'GET', path: '/api/products', body: null, workspace: 'WS-TEST' },
      ]);
    } finally {
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it('首次读取旧 config 时自动创建等价 config.toml，且保留旧文件', async () => {
    const configHome = mkdtempSync(join(tmpdir(), 'xcart-config-migrate-test-'));
    const configDir = join(configHome, 'xcart');
    const legacyPath = join(configDir, 'config');
    const tomlPath = join(configDir, 'config.toml');
    try {
      mkdirSync(configDir);
      writeFileSync(legacyPath, `# legacy config\nserver=${baseUrl}\ntoken=legacy-token\n`);
      const result = await runCliWithEnv(['product', 'list'], {
        ...process.env,
        XDG_CONFIG_HOME: configHome,
        XCART_API_URL: 'http://127.0.0.1:1',
        // 旧 key=value 配置无法表达按 server 的 workspace 选择，用 env 提供 scope
        XCART_WORKSPACE_ID: 'WS-ENV',
      }, { serverFromConfig: true });
      expect(result.exitCode).toBe(0);
      expect(result.reqs).toEqual([
        { method: 'GET', path: '/api/products', body: null, workspace: 'WS-ENV' },
      ]);
      expect(readFileSync(legacyPath, 'utf8')).toContain(`server=${baseUrl}`);
      expect(readFileSync(tomlPath, 'utf8')).toBe(`server = "${baseUrl}"\ntoken = "legacy-token"\n`);
    } finally {
      rmSync(configHome, { recursive: true, force: true });
    }
  });


  it('拒绝无效 TOML，且不发送请求', async () => {
    const configHome = mkdtempSync(join(tmpdir(), 'xcart-config-invalid-test-'));
    try {
      mkdirSync(join(configHome, 'xcart'));
      writeFileSync(join(configHome, 'xcart', 'config.toml'), 'server = [\n');
      const result = await runCliWithEnv(['product', 'list'], {
        ...process.env,
        XDG_CONFIG_HOME: configHome,
      });
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('无法解析 xcart 配置');
      expect(result.reqs).toEqual([]);
    } finally {
      rmSync(configHome, { recursive: true, force: true });
    }
  });
});

describe('CLI skill installation', () => {
  it('defaults to ~/.agents/skills', async () => {
    const home = mkdtempSync(join(tmpdir(), 'xcart-skill-home-'));
    try {
      const result = await runCliWithEnv(['skill', 'install', '--format', 'json'], {
        ...process.env,
        HOME: home,
      });
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout) as { installed_to: string[]; skills: string[] };
      expect(output.installed_to).toEqual([join(home, '.agents', 'skills')]);
      expect(output.skills.length).toBeGreaterThan(0);
      expect(readFileSync(join(home, '.agents', 'skills', output.skills[0]!, 'SKILL.md'), 'utf8')).not.toBe('');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('CLI flag 接线：宣传的 flag 必须真的进请求体', () => {
  it('story update --activity 送 activityId（曾静默丢弃：body 为 {}）', async () => {
    const reqs = await runCli(['story', 'update', 'S1', '--activity', 'A2']);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.method).toBe('PATCH');
    expect(reqs[0]!.path).toBe('/api/stories/S1');
    expect(reqs[0]!.body).toEqual({ activityId: 'A2' });
  });

  it('story update --activity none 被明确拒绝（activity_id 必填，解挂会让数据消失）', async () => {
    // 不透传 null 换回不解释的 Zod 400——CLI 应给出可读原因且不发请求
    const reqs = await runCli(['story', 'update', 'S1', '--activity', 'none']);
    expect(reqs).toHaveLength(0);
  });

  it('story update --journey 仍可用（deprecated alias 不回归）', async () => {
    const reqs = await runCli(['story', 'update', 'S1', '--journey', 'A3']);
    expect(reqs[0]!.body).toEqual({ activityId: 'A3' });
  });

  it('story create --affected-modules 送 affectedModules（曾静默丢弃）', async () => {
    const reqs = await runCli([
      'story', 'create', '--activity', 'A1', '--title', 'T',
      '--affected-modules', 'm1,m2',
    ]);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.method).toBe('POST');
    expect(reqs[0]!.body?.affectedModules).toEqual(['m1', 'm2']);
  });

  it('story create --ac 与 --tags 分隔符解析（既有行为回归）', async () => {
    const reqs = await runCli([
      'story', 'create', '--activity', 'A1', '--title', 'T',
      '--ac', 'c1;c2', '--tags', 'x,y',
    ]);
    expect(reqs[0]!.body?.acceptanceCriteria).toEqual(['c1', 'c2']);
    expect(reqs[0]!.body?.tags).toEqual(['x', 'y']);
  });

  it('story create --user-task / --milestone 送 userTaskId / milestoneId（create 即可挂载）', async () => {
    const reqs = await runCli([
      'story', 'create', '--activity', 'A1', '--title', 'T',
      '--user-task', 'UT-1', '--milestone', 'MS-1',
    ]);
    expect(reqs[0]!.method).toBe('POST');
    expect(reqs[0]!.body?.userTaskId).toBe('UT-1');
    expect(reqs[0]!.body?.milestoneId).toBe('MS-1');
  });

  it('task update --priority 送 priority（曾仅存在于 help，未进请求体）', async () => {
    const reqs = await runCli(['task', 'update', 'T1', '--priority', 'P0']);
    expect(reqs[0]!.body).toEqual({ priority: 'P0' });
  });

  it('activity create --order 送 order', async () => {
    const reqs = await runCli(['activity', 'create', '--product', 'P1', '--name', '发现', '--order', '3']);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toMatchObject({
      method: 'POST',
      path: '/api/user-activities',
      body: { productId: 'P1', name: '发现', description: '', order: 3 },
    });
  });

  it('module update 使用局部 PATCH，且 --depends-on 空值清空依赖', async () => {
    const reqs = await runCli(['module', 'update', 'cli', '--product', 'P1', '--depends-on', '']);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toMatchObject({
      method: 'PATCH',
      path: '/api/system-modules/cli',
      body: { dependsOn: [] },
    });
  });

  it('task claim 将 reason 送入原子认领端点', async () => {
    const reqs = await runCli(['task', 'claim', 'T1', '--reason', '依赖已完成']);
    expect(reqs).toEqual([
      { method: 'POST', path: '/api/dev-tasks/T1/claim', body: { reason: '依赖已完成' }, workspace: 'WS-TEST' },
    ]);
  });

  it('story/task update 拒绝 --status，且不发非原子请求', async () => {
    for (const args of [
      ['story', 'update', 'S1', '--status', 'done'],
      ['task', 'update', 'T1', '--status', 'done'],
    ]) {
      const { reqs, exitCode, stderr } = await runCliResult(args);
      expect(reqs).toHaveLength(0);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain('不支持 --status');
      expect(stderr).toContain('status');
    }
  });

  it('裸未知 flag、未知 skill 与缺少 milestone 产品范围均非零退出且不请求', async () => {
    const cases: Array<[string[], string]> = [
      [['story', 'list', '--activity', 'A1', '--unexpected'], '不支持无值选项'],
      [['skill', 'unknown'], '未知子命令: skill unknown'],
      [['milestone', 'info', 'MS-1'], '缺少参数 --product'],
    ];
    for (const [args, expected] of cases) {
      const { reqs, exitCode, stderr } = await runCliResult(args);
      expect(reqs).toHaveLength(0);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain(expected);
    }
  });
});

describe('activity info existence lookup', () => {
  it('uses the direct activity lookup before fetching stories and preserves the info output contract', async () => {
    const { reqs, exitCode, stderr, stdout } = await runCliResult(['activity', 'info', 'ACT-1', '--format', 'json']);

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    expect(reqs).toEqual([
      { method: 'GET', path: '/api/user-activities/ACT-1', body: null, workspace: 'WS-TEST' },
      {
        method: 'GET',
        path: '/api/stories',
        query: { activityId: 'ACT-1' },
        body: null,
        workspace: 'WS-TEST',
      },
    ]);
    expect(JSON.parse(stdout)).toEqual({ activity_id: 'ACT-1', stories: [] });
  });

  it('reports an unknown activity and does not fetch its stories', async () => {
    const { reqs, exitCode, stderr } = await runCliResult(['activity', 'info', 'ACT-9999']);

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('活动不存在: ACT-9999');
    expect(reqs).toEqual([
      { method: 'GET', path: '/api/user-activities/ACT-9999', body: null, workspace: 'WS-TEST' },
    ]);
  });
});

describe('不存在的 id：给可读错误，不抛裸 JS 错误', () => {
  it('task info / story info / product info / task summary 都不崩溃且给出可读原因', async () => {
    const cases: Array<[string[], string]> = [
      [['task', 'info', 'TASK-9999'], '任务不存在'],
      [['story', 'info', 'US-9999'], '故事不存在'],
      [['project', 'info', '--id', 'PROD-999'], '产品不存在'],
      [['task', 'summary', '--project', 'PROD-999'], '项目不存在'],
    ];
    for (const [args, expected] of cases) {
      const { reqs, exitCode, stderr } = await runCliResult(args);
      // 可读原因（而非 "null is not an object"）
      expect(stderr).toContain(expected);
      // 不崩在裸 JS 错误上
      expect(stderr).not.toContain('is not an object');
      // 失败必须是非零退出码，否则脚本会把失败当成功
      expect(exitCode).not.toBe(0);
      // 且不再继续发后续请求（null 已判定为「不存在」）
      expect(reqs).toHaveLength(1);
    }
  });
});

describe("ADR review flags", () => {
  it("sends revision relationship on create", async () => {
    const reqs = await runCli([
      "adr",
      "create",
      "--product",
      "PROD-1",
      "--title",
      "Revision",
      "--context",
      "Context",
      "--decision",
      "Decision",
      "--revises",
      "ADR-1",
    ]);
    expect(reqs[0]?.body?.revises).toBe("ADR-1");
  });
  it("sends targeted blocking comment and linked replies/resolutions", async () => {
    const reqs = await runCli([
      "adr",
      "comment",
      "ADR-1",
      "--body",
      "Needs work",
      "--target",
      "tech_stack:db",
      "--blocking",
    ]);
    expect(reqs[0]).toMatchObject({
      path: "/api/adr-records/ADR-1/review",
      body: { kind: "comment", body: "Needs work", target: "tech_stack:db", blocking: true },
    });
    const reply = await runCli([
      "adr",
      "reply",
      "ADR-1",
      "--comment",
      "AR-1",
      "--body",
      "Evidence",
    ]);
    expect(reply[0]?.body).toMatchObject({ kind: "reply", commentId: "AR-1", body: "Evidence" });
    const resolve = await runCli([
      "adr",
      "resolve",
      "ADR-1",
      "--comment",
      "AR-1",
      "--reason",
      "Verified",
    ]);
    expect(resolve[0]?.body).toMatchObject({
      kind: "resolve",
      commentId: "AR-1",
      body: "Verified",
    });
  });
  it("reads preview and sends reviewed token for acceptance", async () => {
    const review = await runCli(["adr", "review", "ADR-1"]);
    expect(review[0]?.path).toBe("/api/adr-records/ADR-1/review");
    const missing = await runCliResult([
      "adr",
      "status",
      "ADR-1",
      "accepted",
      "--reason",
      "Reviewed",
    ]);
    expect(missing.exitCode).not.toBe(0);
    expect(missing.reqs).toHaveLength(0);
    const reqs = await runCli([
      "adr",
      "status",
      "ADR-1",
      "accepted",
      "--reason",
      "Reviewed",
      "--review-token",
      "fingerprint",
    ]);
    expect(reqs[0]?.body).toMatchObject({
      status: "accepted",
      reason: "Reviewed",
      reviewToken: "fingerprint",
    });
  });
});

describe("Agent claim identity wiring", () => {
  it("sends explicit identity and overrides environment defaults", async () => {
    const result = await runCliWithEnv(
      [
        "--server",
        baseUrl,
        "task",
        "claim",
        "TASK-1",
        "--reason",
        "start",
        "--agent-id",
        "explicit-agent",
        "--session-id",
        "explicit-session",
      ],
      { ...process.env, XCART_AGENT_ID: "env-agent", XCART_SESSION_ID: "env-session", XCART_WORKSPACE_ID: "WS-TEST" },
    );
    expect(result.exitCode).toBe(0);
    expect(result.reqs[0]?.body).toEqual({
      reason: "start",
      agentId: "explicit-agent",
      sessionId: "explicit-session",
    });
    expect(result.stderr).not.toContain("不会进入");
  });
  it("uses stable environment identity without flags", async () => {
    const result = await runCliWithEnv(
      ["--server", baseUrl, "task", "claim", "TASK-1", "--reason", "start"],
      { ...process.env, XCART_AGENT_ID: "codex", XCART_SESSION_ID: "stable-session", XCART_WORKSPACE_ID: "WS-TEST" },
    );
    expect(result.exitCode).toBe(0);
    expect(result.reqs[0]?.body).toMatchObject({ agentId: "codex", sessionId: "stable-session" });
  });
  it("keeps legacy claims usable but warns; rejects incomplete identity before sending", async () => {
    // 身份与 scope 是两件事：这里验证身份缺失的行为，scope 用 env 提供以免混淆失败原因
    const env = {
      ...process.env,
      XCART_AGENT_ID: undefined,
      XCART_SESSION_ID: undefined,
      XCART_WORKSPACE_ID: "WS-TEST",
    };
    const legacy = await runCliWithEnv(
      ["--server", baseUrl, "task", "claim", "TASK-1", "--reason", "start"],
      env,
    );
    expect(legacy.exitCode).toBe(0);
    expect(legacy.reqs[0]?.body).toEqual({ reason: "start" });
    expect(legacy.stderr).toContain("不会进入并行工作台");
    const partial = await runCliWithEnv(
      ["--server", baseUrl, "task", "claim", "TASK-1", "--reason", "start", "--agent-id", "codex"],
      env,
    );
    expect(partial.exitCode).not.toBe(0);
    expect(partial.reqs).toHaveLength(0);
    const blank = await runCliWithEnv(
      [
        "--server",
        baseUrl,
        "task",
        "claim",
        "TASK-1",
        "--reason",
        "start",
        "--agent-id",
        " ",
        "--session-id",
        "s",
      ],
      env,
    );
    expect(blank.exitCode).not.toBe(0);
    expect(blank.reqs).toHaveLength(0);
  });
});
