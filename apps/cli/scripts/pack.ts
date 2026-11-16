#!/usr/bin/env bun
/**
 * CLI 单文件打包（apps/cli/scripts/pack.ts）
 *
 * 目标：产出可分发产物，且**不依赖仓库布局**。
 *
 *   dist/xcart.js             ← bun build 单文件（bun 运行时）
 *   dist/build-manifest.json  ← 构建身份（commit/version/builtAt/skills 摘要）
 *   dist/skills/              ← 随包分发的 skills 资源（skill install 的数据源）
 *
 * 为什么单文件：终端用户不该需要 clone 仓库 + bun link（那是开发者工作树直连，
 * 会让「全局命令 == 某人的未提交编辑」）。单文件 + manifest 才能回答
 * 「我装的这份来自哪个 commit」。
 *
 * 为什么内嵌 skills：CLI 的 `skill install` 需要 skills 文本；发布包里若没有
 * `<pkg>/skills`，该命令必然失败（旧实现靠上溯 repo 根，安装后不存在）。
 *
 * 用法：
 *   bun run apps/cli/scripts/pack.ts                 # 用 git HEAD 作 commit
 *   bun run apps/cli/scripts/pack.ts --commit <sha>  # 显式指定（CI / 干净 checkout）
 *   bun run apps/cli/scripts/pack.ts --out <dir>     # 自定义输出目录（默认 apps/cli/dist）
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const cliDir = resolve(import.meta.dir, '..');          // apps/cli
const repoRoot = resolve(cliDir, '..', '..');            // repo 根
const skillsSrc = join(repoRoot, 'skills');

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const outDir = resolve(arg('out') ?? join(cliDir, 'dist'));

/** commit：显式 --commit 优先，回退 git HEAD，再回退 unknown（不为打包强依赖 git 存在） */
function resolveCommit(): string {
  const explicit = arg('commit');
  if (explicit) return explicit;
  try {
    const proc = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: repoRoot });
    const sha = proc.stdout?.toString().trim();
    if (proc.exitCode === 0 && sha) return sha;
  } catch { /* 无 git（如从 tarball 构建） */ }
  return 'unknown';
}

function dirDigest(dir: string): { files: number; sha256: string } {
  const hash = createHash('sha256');
  let files = 0;
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, entry.name);
      if (entry.isDirectory()) { walk(p); continue; }
      files += 1;
      hash.update(join(d, entry.name).slice(dir.length));
      hash.update(readFileSync(p));
    }
  };
  walk(dir);
  return { files, sha256: hash.digest('hex') };
}

const version = (() => {
  const pkg: unknown = JSON.parse(readFileSync(join(cliDir, 'package.json'), 'utf8'));
  const v = (pkg as Record<string, unknown>)?.version;
  return typeof v === 'string' ? v : '0.0.0';
})();

if (!existsSync(skillsSrc)) {
  console.error(`错误: skills 源目录不存在: ${skillsSrc}`);
  process.exit(1);
}

// 1) 打包单文件
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
/**
 * 干净 checkout（无 node_modules）下 `@x-cartographer/shared` 必须仍可解析。
 *
 * CLI 以 `workspace:*` 依赖本仓 shared：开发环境靠 pnpm 链接的 node_modules，
 * 而**发布快照（git 归档 / GitHub tarball）没有 node_modules**，
 * `bun build` 会直接 `Could not resolve: "@x-cartographer/shared"`（已在真实
 * clean tarball 上复现）。故构建时用 `--tsconfig-override` 把该别名**只**指向
 * 本仓 shared 源码：无依赖安装、无 postinstall 副作用、映射面只有一个包。
 */
const sharedSrc = join(repoRoot, 'packages', 'shared', 'src', 'index.ts');
const buildArgs = [process.execPath, 'build', join(cliDir, 'src', 'index.ts'), '--target', 'bun', '--outfile', join(outDir, 'xcart.js')];
let aliasOverride: string | null = null;
if (existsSync(sharedSrc)) {
  aliasOverride = join(outDir, '.build-tsconfig.json');
  writeFileSync(aliasOverride, JSON.stringify({
    compilerOptions: {
      baseUrl: repoRoot,
      paths: { '@x-cartographer/shared': [join('packages', 'shared', 'src', 'index.ts')] },
    },
  }, null, 2));
  buildArgs.push('--tsconfig-override', aliasOverride);
}
const build = Bun.spawnSync(buildArgs, { cwd: repoRoot, stdout: 'pipe', stderr: 'pipe' });
if (build.exitCode !== 0) {
  console.error('错误: bun build 失败');
  console.error(build.stderr?.toString() ?? '');
  process.exit(1);
}

if (aliasOverride) rmSync(aliasOverride, { force: true });

// 2) 随包分发 skills
cpSync(skillsSrc, join(outDir, 'skills'), { recursive: true });

// 3) 构建身份清单（CLI 运行时从同目录读取）
const commit = resolveCommit();
const skills = dirDigest(join(outDir, 'skills'));
const manifest = {
  name: 'xcart',
  version,
  commit,
  builtAt: new Date().toISOString(),
  runtime: `bun ${Bun.version}`,
  entry: 'xcart.js',
  shared_source: existsSync(sharedSrc) ? 'packages/shared/src/index.ts (bundled)' : 'node_modules',
  skills: {
    count: readdirSync(join(outDir, 'skills')).filter((d) => !d.startsWith('.')).length,
    files: skills.files,
    sha256: skills.sha256,
  },
};
writeFileSync(join(outDir, 'build-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

const sizeKb = Math.round(readFileSync(join(outDir, 'xcart.js')).byteLength / 1024);
console.log(JSON.stringify({
  out: outDir,
  entry: 'xcart.js',
  size_kb: sizeKb,
  commit,
  version,
  skills: manifest.skills,
}, null, 2));
