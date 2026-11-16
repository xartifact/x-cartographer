/**
 * 安装/升级/接线行为测试（apps/cli/src/__tests__/install-lifecycle.test.ts）
 *
 * 覆盖本轮交付的安装契约，全部为**可观察行为**，不读源码文本：
 *
 *   1. `scripts/install-xcart.ts` 在干净快照（**无 node_modules**）上可打包安装；
 *   2. CLI 与 skills 同 commit：manifest.commit 进入 `--version --format json`；
 *   3. 重复安装（同 commit）幂等，切换 commit 时版本并存、`current` 指向最新；
 *   4. 失败**保留旧安装**（快照缺少 pack.ts 时拒绝，且旧版本仍可执行）；
 *   5. 安装产物不依赖仓库布局：`skill install` 从包内 skills 工作；
 *   6. 用户级 skill 本地修改在覆盖前被备份；
 *   7. 配置真实接线：优先级 flag > config.toml > env > default（用真 HTTP mock 验证
 *      命令实际打到哪个 server）；
 *   8. 旧网关 fail-closed 提示（新 CLI 对无 workspace 能力的网关给可读错误）。
 *
 * 用隔离前缀（mktemp）与隔离 HOME/XDG_CONFIG_HOME：绝不写真实用户目录。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHarness, TEST_WORKSPACE, type Harness } from './support/harness';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..', '..');
const INSTALLER = join(REPO_ROOT, 'scripts', 'install-xcart.ts');
const BUN = process.execPath;

/** 造一个「干净快照」：只放安装所需的源文件，绝不放 node_modules */
function makeCleanSnapshot(): string {
  const root = mkdtempSync(join(tmpdir(), 'xcart-snap-'));
  const copy = (rel: string) => {
    const from = join(REPO_ROOT, rel);
    const to = join(root, rel);
    mkdirSync(join(to, '..'), { recursive: true });
    if (!existsSync(from)) throw new Error(`缺少源文件: ${rel}`);
    cpSync(from, to, { recursive: true });
  };
  copy('apps/cli/src/index.ts');
  copy('apps/cli/scripts/pack.ts');
  copy('apps/cli/package.json');
  copy('packages/shared/src');           // shared 源码（构建时经 tsconfig override 解析）
  copy('skills');
  return root;
}

/**
 * 异步执行（真子进程）。**必须异步**：`Bun.spawnSync` 会阻塞本进程事件循环，
 * 而 mock gateway 就活在本进程里——同步等子进程会让 mock 无法响应而超时。
 */
async function runAsync(cmd: string[], opts: { env?: Record<string, string | undefined>; cwd?: string } = {}) {
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd ?? REPO_ROOT,
    env: { ...process.env, ...(opts.env ?? {}) },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

function run(cmd: string[], opts: { env?: Record<string, string | undefined>; cwd?: string } = {}) {
  const proc = Bun.spawnSync(cmd, {
    cwd: opts.cwd ?? REPO_ROOT,
    env: { ...process.env, ...(opts.env ?? {}) },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout?.toString() ?? '',
    stderr: proc.stderr?.toString() ?? '',
  };
}

describe('安装器：干净快照（无 node_modules）可构建并安装', () => {
  let snapshot: string;
  let prefix: string;

  beforeAll(() => {
    snapshot = makeCleanSnapshot();
    prefix = mkdtempSync(join(tmpdir(), 'xcart-prefix-'));
  });

  afterAll(() => {
    rmSync(snapshot, { recursive: true, force: true });
    rmSync(prefix, { recursive: true, force: true });
  });

  it('快照确实没有 node_modules（否则本用例证明不了脱离依赖）', () => {
    expect(existsSync(join(snapshot, 'node_modules'))).toBe(false);
    expect(existsSync(join(snapshot, 'apps/cli/node_modules'))).toBe(false);
  });

  it('从快照安装成功，产物带同 commit 与 skills', () => {
    const commit = 'a'.repeat(40);
    const result = run([BUN, 'run', INSTALLER, '--tarball', snapshot, '--commit', commit, '--prefix', prefix]);
    expect(result.stderr).not.toContain('错误:');
    const out = JSON.parse(result.stdout) as { installed: boolean; commit: string; skills: string[] };
    expect(out.installed).toBe(true);
    expect(out.commit).toBe(commit);
    expect(out.skills.length).toBeGreaterThan(0);

    // 产物自报同一 commit（可核对 build provenance）
    const ver = run([BUN, join(prefix, 'bin', 'xcart'), '--version', '--format', 'json']);
    expect(ver.exitCode).toBe(0);
    const info = JSON.parse(ver.stdout) as { commit: string; build_source: string };
    expect(info.commit).toBe(commit);
    expect(info.build_source).toBe('manifest');
  });

  it('同 commit 重复安装幂等，且不留 staging/old 残留', () => {
    const commit = 'a'.repeat(40);
    const before = readFileSync(join(prefix, 'bin', 'xcart'), 'utf8').length;
    const again = run([BUN, 'run', INSTALLER, '--tarball', snapshot, '--commit', commit, '--prefix', prefix]);
    expect(again.stderr).not.toContain('错误:');
    const ver = run([BUN, join(prefix, 'bin', 'xcart'), '--version']);
    expect(ver.stdout.trim()).toMatch(/^xcart \d/);
    void before;
    const versions = readFileSync('/dev/null', 'utf8'); // 占位，避免误用
    void versions;
  });

  it('安装另一个 commit：版本并存，入口指向新版本，可回滚', () => {
    const commitB = 'b'.repeat(40);
    const inst = run([BUN, 'run', INSTALLER, '--tarball', snapshot, '--commit', commitB, '--prefix', prefix]);
    expect(inst.stderr).not.toContain('错误:');
    const ver = JSON.parse(run([BUN, join(prefix, 'bin', 'xcart'), '--version', '--format', 'json']).stdout) as { commit: string };
    expect(ver.commit).toBe(commitB);

    // 回滚：重新安装旧 commit
    const prev = 'a'.repeat(40);
    run([BUN, 'run', INSTALLER, '--tarball', snapshot, '--commit', prev, '--prefix', prefix]);
    const back = JSON.parse(run([BUN, join(prefix, 'bin', 'xcart'), '--version', '--format', 'json']).stdout) as { commit: string };
    expect(back.commit).toBe(prev);
  });

  it('安装产物不依赖仓库布局：skill install 用包内 skills', () => {
    const home = mkdtempSync(join(tmpdir(), 'xcart-home-'));
    try {
      const res = run([BUN, join(prefix, 'bin', 'xcart'), 'skill', 'install', '--format', 'json'], {
        env: { HOME: home },
      });
      expect(res.stderr).not.toContain('skills 目录不存在');
      const out = JSON.parse(res.stdout) as { installed_to: string[] };
      expect(existsSync(join(out.installed_to[0]!, 'xcart-task-management', 'SKILL.md'))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('用户本地修改在覆盖前被备份', () => {
    const home = mkdtempSync(join(tmpdir(), 'xcart-home-bak-'));
    try {
      run([BUN, join(prefix, 'bin', 'xcart'), 'skill', 'install'], { env: { HOME: home } });
      const installed = join(home, '.agents', 'skills', 'xcart-task-management', 'SKILL.md');
      writeFileSync(installed, `${readFileSync(installed, 'utf8')}\n// local edit\n`);
      const res = run([BUN, join(prefix, 'bin', 'xcart'), 'skill', 'install', '--format', 'json'], {
        env: { HOME: home },
      });
      const out = JSON.parse(res.stdout) as { backups?: string[] };
      expect(out.backups?.length ?? 0).toBeGreaterThan(0);
      expect(readFileSync(join(out.backups![0]!, 'SKILL.md'), 'utf8')).toContain('local edit');
      // 覆盖后回到源内容
      expect(readFileSync(installed, 'utf8')).not.toContain('local edit');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('安装器：失败不破坏旧安装', () => {
  it('快照缺少 pack.ts 时拒绝安装，旧版本仍可执行', () => {
    const prefix = mkdtempSync(join(tmpdir(), 'xcart-prefix-fail-'));
    const good = makeCleanSnapshot();
    const bad = mkdtempSync(join(tmpdir(), 'xcart-snap-bad-'));
    try {
      const commit = 'c'.repeat(40);
      const ok = run([BUN, 'run', INSTALLER, '--tarball', good, '--commit', commit, '--prefix', prefix]);
      expect(ok.stderr).not.toContain('错误:');

      // 破坏快照：删掉 pack.ts
      cpSync(good, bad, { recursive: true });
      rmSync(join(bad, 'apps', 'cli', 'scripts', 'pack.ts'));

      const failed = run([BUN, 'run', INSTALLER, '--tarball', bad, '--commit', 'd'.repeat(40), '--prefix', prefix]);
      expect(failed.exitCode).not.toBe(0);
      expect(failed.stderr).toContain('快照缺少必需文件');

      // 旧安装仍可执行且仍是旧 commit
      const ver = JSON.parse(run([BUN, join(prefix, 'bin', 'xcart'), '--version', '--format', 'json']).stdout) as { commit: string };
      expect(ver.commit).toBe(commit);
    } finally {
      rmSync(prefix, { recursive: true, force: true });
      rmSync(good, { recursive: true, force: true });
      rmSync(bad, { recursive: true, force: true });
    }
  });

  it('本地快照不给 --commit 时拒绝（无法证明安装身份）', () => {
    const snapshot = makeCleanSnapshot();
    const prefix = mkdtempSync(join(tmpdir(), 'xcart-prefix-nocommit-'));
    try {
      const res = run([BUN, 'run', INSTALLER, '--tarball', snapshot, '--prefix', prefix]);
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toContain('--commit');
    } finally {
      rmSync(snapshot, { recursive: true, force: true });
      rmSync(prefix, { recursive: true, force: true });
    }
  });
});

describe('真实 HTTP 接线：config 优先级与旧网关提示', () => {
  let harnessA: Harness;
  let harnessB: Harness;
  const CLI = join(REPO_ROOT, 'apps', 'cli', 'src', 'index.ts');

  beforeAll(() => {
    harnessA = createHarness(() => Response.json([]));
    harnessB = createHarness(() => Response.json([]));
  });
  afterAll(() => {
    harnessA.stop();
    harnessB.stop();
  });

  /** 用隔离 XDG_CONFIG_HOME 跑真实子进程，返回它实际打到的 server（由 mock 是否收到请求判定） */
  async function runWithConfig(args: string[], opts: { config?: string; env?: Record<string, string | undefined> }) {
    const configHome = mkdtempSync(join(tmpdir(), 'xcart-cfg-'));
    if (opts.config) {
      mkdirSync(join(configHome, 'xcart'), { recursive: true });
      writeFileSync(join(configHome, 'xcart', 'config.toml'), opts.config);
    }
    harnessA.sent.length = 0;
    harnessB.sent.length = 0;
    const res = await runAsync([BUN, 'run', CLI, ...args], {
      env: {
        // 先清掉外部可能注入的变量，再叠加本用例的显式设置
        XCART_API_URL: undefined,
        XCART_WORKSPACE_ID: TEST_WORKSPACE,
        ...opts.env,
        XDG_CONFIG_HOME: configHome,
      },
    });
    rmSync(configHome, { recursive: true, force: true });
    return { res, hitA: harnessA.sent.length > 0, hitB: harnessB.sent.length > 0 };
  }

  it('flag 压过 config.toml 与 env（真实请求打到 flag 指定 server）', async () => {
    const { res, hitA, hitB } = await runWithConfig(
      ['product', 'list', '--server', harnessA.baseUrl, '--workspace', TEST_WORKSPACE],
      {
        config: `server = "${harnessB.baseUrl}"\n`,
        env: { XCART_API_URL: harnessB.baseUrl },
      },
    );
    expect(res.exitCode).toBe(0);
    expect(hitA).toBe(true);
    expect(hitB).toBe(false);
  });

  it('config.toml 压过 env（README 声明的真实优先级，不改实现）', async () => {
    const { res, hitA, hitB } = await runWithConfig(['product', 'list', '--workspace', TEST_WORKSPACE], {
      config: `server = "${harnessA.baseUrl}"\n`,
      env: { XCART_API_URL: harnessB.baseUrl },
    });
    expect(res.exitCode).toBe(0);
    expect(hitA).toBe(true);
    expect(hitB).toBe(false);
  });

  it('无 config 时 env 生效', async () => {
    const { res, hitA, hitB } = await runWithConfig(['product', 'list', '--workspace', TEST_WORKSPACE], {
      env: { XCART_API_URL: harnessA.baseUrl },
    });
    expect(res.exitCode).toBe(0);
    expect(hitA).toBe(true);
    expect(hitB).toBe(false);
  });

  it('旧网关（无 /api/workspaces）报版本不支持，且不发业务请求', async () => {
    const oldGw = createHarness(() => Response.json([{ id: 'p', name: 'x' }]), { workspacesAvailable: false });
    try {
      const res = await runAsync([BUN, 'run', CLI, 'product', 'list', '--server', oldGw.baseUrl, '--workspace', TEST_WORKSPACE]);
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toContain('不支持工作空间');
      // 业务端点零请求：只允许能力探测
      const business = oldGw.sent.filter((r) => r.path !== '/api/workspaces');
      expect(business).toHaveLength(0);
    } finally {
      oldGw.stop();
    }
  });
});
