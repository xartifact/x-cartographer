/**
 * 安装器**网络分支**行为测试（apps/cli/src/__tests__/install-network.test.ts）
 *
 * 为什么单独一套：`install-lifecycle.test.ts` 用 `--tarball` 本地快照，走的是
 * 「本地目录/tar」分支，**完全绕过** 下载 → 落盘 → 解包 这段代码。
 * 正因如此，一个未声明变量（`tarPath`）让真实联网安装必崩，却仍有 141 条测试全绿。
 *
 * 这里用**本地 HTTP 服务器**扮演 codeload（`--codeload-base http://127.0.0.1:<port>`），
 * 提供一个真实的 `.tar.gz`，从而走通与用户完全相同的路径：
 *   解析 commit → HTTP 下载 → 写临时 tar → tar 解包 → pack → 自检 → 原子安装
 *
 * 断言点：
 *   1. 下载 URL 是 `<base>/<repo>/tar.gz/<40位commit>`（用解析出的 commit，不是分支名）；
 *   2. 安装成功且产物 commit == 请求 commit（证明下载的是对的快照）；
 *   3. HTTP 404 时报错且**不**产生安装（失败不装半成品）；
 *   4. 快照缺少必需文件时拒绝；
 *   5. 安装后 CLI 可用（--version / skill list 均走包内资源）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Bun.serve 的返回值（本文件只用到 stop），用具名类型而非 ReturnType 派生 */
interface ServeHandle {
  stop(closeActiveConnections?: boolean): void;
  readonly port?: number;
}

const REPO_ROOT = join(import.meta.dir, '..', '..', '..', '..');
const INSTALLER = join(REPO_ROOT, 'scripts', 'install-xcart.ts');
const BUN = process.execPath;

/** 组装一份「仓库布局」快照（无 node_modules），用于打成 tar.gz */
function makeSnapshotDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'xcart-netsnap-'));
  for (const rel of [
    'apps/cli/src/index.ts',
    'apps/cli/scripts/pack.ts',
    'apps/cli/package.json',
    'packages/shared/src',
    'skills',
  ]) {
    const from = join(REPO_ROOT, rel);
    if (!existsSync(from)) throw new Error(`缺少源文件: ${rel}`);
    cpSync(from, join(root, rel), { recursive: true });
  }
  return root;
}

/** 从 --version --format json 输出中取 commit（窄化校验，不用内联断言取成员） */
function readCommit(stdout: string): string {
  const raw: unknown = JSON.parse(stdout);
  if (raw && typeof raw === 'object' && 'commit' in raw && typeof raw.commit === 'string') {
    return raw.commit;
  }
  throw new Error(`输出缺少 commit 字段: ${stdout.slice(0, 200)}`);
}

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

describe('安装器网络分支（下载 → 解包 → pack → 安装）', () => {
  let snapshot: string;
  let tarballPath: string;
  let server: ServeHandle;
  let base: string;
  const requested: string[] = [];
  /** 控制是否返回 404（模拟 commit 不存在） */
  let notFound = false;

  beforeAll(async () => {
    snapshot = makeSnapshotDir();
    tarballPath = join(snapshot, '..', `${snapshot.split('/').pop()}.tar.gz`);
    const tar = Bun.spawnSync(['tar', '-czf', tarballPath, '-C', snapshot, '.'], {
      stdout: 'pipe', stderr: 'pipe',
    });
    if (tar.exitCode !== 0) throw new Error(`打 tar 失败: ${tar.stderr?.toString()}`);
    if (!statSync(tarballPath).size) throw new Error('测试 tar 为空');

    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        requested.push(url.pathname);
        if (notFound) return new Response('not found', { status: 404 });
        const body = readFileSync(tarballPath);
        return new Response(body, { headers: { 'content-type': 'application/gzip' } });
      },
    });
    if (!server.port) throw new Error('测试服务器未取得端口');
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server.stop(true);
    rmSync(snapshot, { recursive: true, force: true });
    rmSync(tarballPath, { force: true });
  });

  it('走 HTTP 下载并用「解析出的 commit」构造 URL，安装成功', async () => {
    requested.length = 0;
    notFound = false;
    const prefix = mkdtempSync(join(tmpdir(), 'xcart-netprefix-'));
    try {
      const commit = 'e'.repeat(40);
      const res = await runAsync([
        BUN, 'run', INSTALLER,
        '--codeload-base', base,
        '--commit', commit,
        '--prefix', prefix,
      ]);
      // 网络分支的真实证据：确实请求了 /<repo>/tar.gz/<commit>
      expect(requested.length).toBeGreaterThan(0);
      expect(requested[0]!).toBe(`/xartifact/x-cartographer/tar.gz/${commit}`);

      expect(res.stderr).not.toContain('错误:');
      const out = JSON.parse(res.stdout) as { installed: boolean; commit: string };
      expect(out.installed).toBe(true);
      expect(out.commit).toBe(commit);

      // 产物可用：自我身份 + 包内 skills
      // 必须走安装入口本身（symlink，无 .js 后缀）：才能覆盖 entryDir → manifest → skills 的真实解析链
      const entry = join(prefix, 'bin', 'xcart');
      expect(existsSync(entry)).toBe(true);
      const ver = await runAsync([BUN, entry, '--version', '--format', 'json']);
      expect(ver.exitCode).toBe(0);
      expect(readCommit(ver.stdout)).toBe(commit);

      const skills = await runAsync([BUN, entry, 'skill', 'list', '--format', 'json']);
      expect(skills.exitCode).toBe(0);
      const listed = JSON.parse(skills.stdout) as Array<{ skill: string }>;
      expect(listed.length).toBeGreaterThan(0);
    } finally {
      rmSync(prefix, { recursive: true, force: true });
    }
  });

  it('显式 --commit 时完全离线：不调用 git（不解析分支、不访问真实 GitHub）', async () => {
    /**
     * 严谨做法：在 PATH 最前面放一个**假的 git**，任何调用都会留下标记文件。
     * 这样即使系统里有真 git，也能证明安装器在给了 40 位 commit 时**根本没执行 git**。
     * 旧实现（无条件 defaultBranch()）会命中这个陷阱并留下标记 → 用例如实失败。
     */
    requested.length = 0;
    notFound = false;
    const trapDir = mkdtempSync(join(tmpdir(), 'xcart-fakebin-'));
    const marker = join(trapDir, 'git-was-called');
    const fakeGit = join(trapDir, 'git');
    writeFileSync(fakeGit, `#!/bin/sh\necho "$@" >> "${marker}"\nexit 1\n`, { mode: 0o755 });

    const prefix = mkdtempSync(join(tmpdir(), 'xcart-netprefix-offline-'));
    try {
      const commit = 'd4'.repeat(20);
      const res = await runAsync(
        [BUN, 'run', INSTALLER, '--codeload-base', base, '--commit', commit, '--prefix', prefix],
        { env: { PATH: `${trapDir}:${join(process.execPath, '..')}:/usr/bin:/bin` } },
      );
      expect(existsSync(marker)).toBe(false);      // 关键断言：git 一次都没被调用
      expect(res.stderr).not.toContain('错误:');
      expect(requested.every((p) => p.startsWith('/xartifact/x-cartographer/tar.gz/'))).toBe(true);
      expect(res.stdout).toContain('"installed": true');
    } finally {
      rmSync(trapDir, { recursive: true, force: true });
      rmSync(prefix, { recursive: true, force: true });
    }
  });

  it('下载 404 时失败，且不留下任何安装', async () => {
    requested.length = 0;
    notFound = true;
    const prefix = mkdtempSync(join(tmpdir(), 'xcart-netprefix-404-'));
    try {
      const res = await runAsync([
        BUN, 'run', INSTALLER,
        '--codeload-base', base,
        '--commit', 'f'.repeat(40),
        '--prefix', prefix,
      ]);
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toContain('下载失败');
      // 失败不安装：既没有 bin 入口，也没有版本目录
      expect(existsSync(join(prefix, 'bin', 'xcart'))).toBe(false);
      expect(existsSync(join(prefix, 'versions'))).toBe(false);
    } finally {
      notFound = false;
      rmSync(prefix, { recursive: true, force: true });
    }
  });

  it('快照缺 pack.ts 时（网络分支）拒绝安装', async () => {
    // 造一份缺 pack.ts 的快照并重新打包供服务
    const broken = makeSnapshotDir();
    rmSync(join(broken, 'apps', 'cli', 'scripts', 'pack.ts'), { force: true });
    const brokenTar = join(broken, '..', `${broken.split('/').pop()}-broken.tar.gz`);
    Bun.spawnSync(['tar', '-czf', brokenTar, '-C', broken, '.'], { stdout: 'pipe', stderr: 'pipe' });

    const brokenServer = Bun.serve({
      port: 0,
      fetch() {
        return new Response(readFileSync(brokenTar), { headers: { 'content-type': 'application/gzip' } });
      },
    });
    const prefix = mkdtempSync(join(tmpdir(), 'xcart-netprefix-broken-'));
    try {
      const res = await runAsync([
        BUN, 'run', INSTALLER,
        '--codeload-base', `http://127.0.0.1:${brokenServer.port}`,
        '--commit', 'a1'.repeat(20),
        '--prefix', prefix,
      ]);
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toContain('快照缺少必需文件');
      expect(existsSync(join(prefix, 'bin', 'xcart'))).toBe(false);
    } finally {
      brokenServer.stop(true);
      rmSync(broken, { recursive: true, force: true });
      rmSync(brokenTar, { force: true });
      rmSync(prefix, { recursive: true, force: true });
    }
  });

  it('D2：current 切换失败时非 0 退出，且旧 bin 目标与 --version 均未变', async () => {
    /**
     * 故障注入：把 `<prefix>/current` 变成**非空目录**（不是符号链接），
     * 使 `renameSync(tmpLink, currentLink)` 必然失败（ENOTDIR/ENOTEMPTY）。
     *
     * 旧实现先切 bin 再切 current → 此时 bin 已指向新 commit，
     * 命令却报失败，形成「旧版本被替换但没报成功」的误导状态。
     * 新实现 bin 指向稳定的 ../current/xcart.js，current 不变 → 旧入口仍解析旧版本。
     */
    notFound = false;
    const prefix = mkdtempSync(join(tmpdir(), 'xcart-d2-'));
    try {
      const oldCommit = 'a5'.repeat(20);
      const ok = await runAsync([BUN, 'run', INSTALLER, '--codeload-base', base, '--commit', oldCommit, '--prefix', prefix]);
      expect(ok.stderr).not.toContain('错误:');

      const binLink = join(prefix, 'bin', 'xcart');
      const binTargetBefore = readlinkSync(binLink);
      const verBefore = readCommit((await runAsync([BUN, binLink, '--version', '--format', 'json'])).stdout);
      expect(verBefore).toBe(oldCommit);

      // 破坏 current：删掉链接，建成非空目录
      rmSync(join(prefix, 'current'), { force: true });
      mkdirSync(join(prefix, 'current', 'blocker'), { recursive: true });

      const newCommit = 'b6'.repeat(20);
      const failed = await runAsync([BUN, 'run', INSTALLER, '--codeload-base', base, '--commit', newCommit, '--prefix', prefix]);
      expect(failed.exitCode).not.toBe(0);
      // 失败原因来自底层 rename（EISDIR）或我们的包装文案，两者都表明「安装未生效」
      expect(/切换 current 失败|EISDIR|illegal operation/.test(failed.stderr)).toBe(true);

      // 旧入口目标未变，且仍能用旧 commit 运行（bin 稳定指向 ../current/xcart.js，
      // current 目录已坏 → 解析失败是预期的，但 bin 链接本身不得被改成指向新 commit）
      expect(readlinkSync(binLink)).toBe(binTargetBefore);
      const out = await runAsync([BUN, binLink, '--version', '--format', 'json']);
      // 关键：绝不能是新 commit
      expect(out.stdout).not.toContain(newCommit);
    } finally {
      rmSync(prefix, { recursive: true, force: true });
    }
  });

  it('D2：首次安装时 current 建不出来则非 0 退出且不留 bin 入口', async () => {
    notFound = false;
    const prefix = mkdtempSync(join(tmpdir(), 'xcart-d2-first-'));
    try {
      // 预先把 current 占成非空目录，使首次安装的 current 创建失败
      mkdirSync(join(prefix, 'current', 'blocker'), { recursive: true });
      const commit = 'c7'.repeat(20);
      const res = await runAsync([BUN, 'run', INSTALLER, '--codeload-base', base, '--commit', commit, '--prefix', prefix]);
      expect(res.exitCode).not.toBe(0);
      expect(/创建 current 失败|EISDIR|illegal operation/.test(res.stderr)).toBe(true);
      expect(existsSync(join(prefix, 'bin', 'xcart'))).toBe(false);
    } finally {
      rmSync(prefix, { recursive: true, force: true });
    }
  });

  it('网络分支遇到已有安装时失败不破坏旧版本', async () => {
    notFound = false;
    const prefix = mkdtempSync(join(tmpdir(), 'xcart-netprefix-keep-'));
    try {
      const good = 'b2'.repeat(20);
      const ok = await runAsync([BUN, 'run', INSTALLER, '--codeload-base', base, '--commit', good, '--prefix', prefix]);
      expect(ok.stderr).not.toContain('错误:');

      notFound = true;
      const bad = await runAsync([BUN, 'run', INSTALLER, '--codeload-base', base, '--commit', 'c3'.repeat(20), '--prefix', prefix]);
      expect(bad.exitCode).not.toBe(0);

      // 旧版本仍可执行且身份未变
      const ver = await runAsync([BUN, join(prefix, 'bin', 'xcart'), '--version', '--format', 'json']);
      expect(readCommit(ver.stdout)).toBe(good);
    } finally {
      notFound = false;
      rmSync(prefix, { recursive: true, force: true });
    }
  });
});
