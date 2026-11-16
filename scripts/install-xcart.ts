#!/usr/bin/env bun
/**
 * xcart GitHub 快照安装器（scripts/install-xcart.ts）
 *
 * 设计要点（按需求钉死，勿随手改）：
 *
 * 1. **来源是 GitHub 快照，不是工作树**：下载指定 ref 的仓库 tarball（默认远端默认分支），
 *    在临时目录里 `pack.ts` 打包，再把 `xcart.js` + `build-manifest.json` + `skills/`
 *    安装到目标前缀。绝不 `bun link` 某个开发者的工作树——那会让全局命令等于别人的未提交编辑。
 * 2. **CLI 与 Skills 必须同一 commit**：skills 直接从同一份 tarball 复制，manifest 里记录
 *    该 commit 与 skills 目录摘要；`--ref` 可固定版本，重复运行即升级/降级（幂等）。
 * 3. **失败保留旧版本**：先解包、打包、自检全部在临时目录完成，**最后**才原子替换
 *    `current` 符号链接；任一步失败即退出，旧安装原样可用。
 * 4. **不碰用户配置**：不读不写 `~/.config/xcart/*`，绝不打印或覆盖 token。
 * 5. **不依赖 npm 账号**：只用 GitHub tarball + bun。
 *
 * 用法：
 *   bun run scripts/install-xcart.ts                        # 装默认分支最新提交
 *   bun run scripts/install-xcart.ts --ref <sha|tag|branch>  # 固定版本
 *   bun run scripts/install-xcart.ts --prefix ~/.local/share/xcart/cli
 *   bun run scripts/install-xcart.ts --repo owner/name        # 默认 xartifact/x-cartographer
 *   bun run scripts/install-xcart.ts --dry-run                # 只解析与打包，不安装
 *
 * 安装布局（前缀内，版本并存、可回滚）：
 *   <prefix>/versions/<commit>/xcart.js
 *   <prefix>/versions/<commit>/build-manifest.json
 *   <prefix>/versions/<commit>/skills/
 *   <prefix>/bin/xcart            → ../versions/<commit>/xcart.js    （原子替换）
 *   <prefix>/current              → versions/<commit>               （便于人读/排查）
 */
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const hasFlag = (name: string) => process.argv.includes(`--${name}`);

const repo = arg('repo') ?? 'xartifact/x-cartographer';
const ref = arg('ref');                       // 缺省 = 远端默认分支
const prefix = resolve(arg('prefix') ?? join(homedir(), '.local', 'share', 'xcart', 'cli'));
const dryRun = hasFlag('dry-run');
const keepTmp = hasFlag('keep-tmp');

function log(msg: string) { console.error(`[install-xcart] ${msg}`); }
function fail(msg: string): never { console.error(`[install-xcart] 错误: ${msg}`); process.exit(1); }

/** 远端默认分支：不写死 main（本仓默认是 feat/core） */
function defaultBranch(): string {
  const proc = Bun.spawnSync(['git', 'ls-remote', '--symref', `https://github.com/${repo}.git`, 'HEAD'], {
    stdout: 'pipe', stderr: 'pipe',
  });
  const out = proc.stdout?.toString() ?? '';
  const m = out.match(/ref:\s+refs\/heads\/(\S+)\s+HEAD/);
  return m ? m[1] : fail(`无法解析 ${repo} 的默认分支（git ls-remote 失败）`);
}

function resolveRemoteCommit(refName: string): string {
  const proc = Bun.spawnSync(['git', 'ls-remote', `https://github.com/${repo}.git`, refName], {
    stdout: 'pipe', stderr: 'pipe',
  });
  if (proc.exitCode !== 0) fail(`git ls-remote 失败（网络或仓库不可达）: ${proc.stderr?.toString().slice(0, 300)}`);
  const lines = (proc.stdout?.toString() ?? '').trim().split('\n').filter(Boolean);
  // 优先精确匹配 refs/heads|tags/<ref>；也接受直接给 SHA（ls-remote 会回空，故再判输入本身）
  for (const line of lines) {
    const [sha, name] = line.split('\t');
    if (!sha) continue;
    if (name === `refs/heads/${refName}` || name === `refs/tags/${refName}` || name === `refs/tags/${refName}^{}`) {
      return sha;
    }
  }
  if (/^[0-9a-f]{40}$/i.test(refName)) return refName;
  if (lines[0]?.split('\t')[0]) return lines[0].split('\t')[0]!;
  return fail(`无法把 "${refName}" 解析为 commit（分支/tag 不存在？）`);
}

const tmp = mkdtempSync(join(tmpdir(), 'xcart-install-'));
/** 网络分支的 tarball 落盘路径（本地 --tarball 分支不用它） */
const tarPath = join(tmp, 'snapshot.tar.gz');
const cleanup = () => { if (!keepTmp) rmSync(tmp, { recursive: true, force: true }); else log(`保留临时目录: ${tmp}`); };
process.on('exit', cleanup);

async function main() {
  const tarballArg = arg('tarball');
  const localSnapshot = tarballArg && existsSync(resolve(tarballArg));
  const explicitCommit = arg('commit');
  /**
   * 显式给了 40 位 commit 时**完全不联网解析分支**：
   * 既避免多打一次 GitHub，也让安装可在离线/内网镜像下工作
   * （测试用本地 HTTP 伪装 codeload，绝不能依赖真实 GitHub）。
   * 只在需要「分支/tag → commit」时才调 defaultBranch()/ls-remote。
   */
  const hasExplicitCommit = typeof explicitCommit === 'string' && /^[0-9a-f]{7,40}$/i.test(explicitCommit);
  const refToUse = hasExplicitCommit
    ? explicitCommit!
    : (ref ?? (localSnapshot ? '<local>' : defaultBranch()));
  log(`来源: ${localSnapshot ? resolve(tarballArg!) : `https://github.com/${repo} @ ${refToUse}`}`);
  log(`目标前缀: ${prefix}`);

  // ── 1) 先解析 commit（tarball 不含 .git，事后无法补身份）────────
  let commit: string;
  if (localSnapshot) {
    commit = explicitCommit ?? '';
    if (!commit) fail('本地 --tarball 快照必须显式给 --commit <sha>：无法从快照本身证明身份');
  } else {
    commit = explicitCommit ?? resolveRemoteCommit(refToUse);
    if (!/^[0-9a-f]{7,40}$/i.test(commit)) fail(`解析出的 commit 不是 16 进制 SHA: ${commit}`);
  }
  log(`commit: ${commit}`);

  // ── 2) 下载/解包快照（用解析出的 commit，而非分支名）───────────
  /**
   * 下载基址可覆盖：默认官方 codeload；`--codeload-base` 指向本地 mock 或企业镜像。
   * 存在这个开关是为了**让网络分支可被测**——本地 `--tarball` 分支不会执行下载/解包代码，
   * 只测它曾经掩盖过真实缺陷（tarPath 未声明导致联网安装必崩）。
   */
  const codeloadBase = (arg('codeload-base') ?? 'https://codeload.github.com').replace(/\/+$/, '');
  const url = localSnapshot
    ? resolve(tarballArg!)
    : `${codeloadBase}/${repo}/tar.gz/${encodeURIComponent(commit)}`;
  const srcDir = join(tmp, 'src');
  mkdirSync(srcDir, { recursive: true });
  if (localSnapshot) {
    if (lstatSync(url).isDirectory()) {
      cpSync(url, srcDir, { recursive: true });
      log(`使用本地目录快照: ${url}`);
    } else {
      log(`使用本地 tar 快照: ${url}`);
      const untar = Bun.spawnSync(['tar', '-xzf', url, '-C', srcDir, '--strip-components=1'], { stdout: 'pipe', stderr: 'pipe' });
      if (untar.exitCode !== 0) fail(`解包失败: ${untar.stderr?.toString().slice(0, 400)}`);
    }
  } else {
    log(`下载: ${url}`);
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) fail(`下载失败 HTTP ${res.status}（commit 不存在或无权限？）`);
    writeFileSync(tarPath, Buffer.from(await res.arrayBuffer()));
    const untar = Bun.spawnSync(['tar', '-xzf', tarPath, '-C', srcDir, '--strip-components=1'], { stdout: 'pipe', stderr: 'pipe' });
    if (untar.exitCode !== 0) fail(`解包失败: ${untar.stderr?.toString().slice(0, 400)}`);
  }

  // 快照必须自带 CLI 源码 + skills + 打包脚本（避免「装了一半的仓库」）
  for (const required of ['apps/cli/src/index.ts', 'apps/cli/scripts/pack.ts', 'skills']) {
    if (!existsSync(join(srcDir, required))) fail(`快照缺少必需文件: ${required}（该 commit 尚未包含安装契约？）`);
  }

  // ── 3) 打包（在临时目录，失败即退出，旧安装不受影响）─────
  const buildOut = join(tmp, 'dist');
  const pack = Bun.spawnSync(
    [process.execPath, 'run', join(srcDir, 'apps/cli/scripts/pack.ts'), '--out', buildOut, '--commit', commit],
    { cwd: srcDir, stdout: 'pipe', stderr: 'pipe' },
  );
  if (pack.exitCode !== 0) fail(`打包失败:\n${pack.stderr?.toString().slice(0, 800)}`);
  const manifestRaw = JSON.parse(readFileSync(join(buildOut, 'build-manifest.json'), 'utf8')) as Record<string, unknown>;
  log(`打包完成: ${String(manifestRaw.size_kb ?? '?')}KB, version=${String(manifestRaw.version)}`);

  // ── 4) 自检：产物必须能报出版本与 commit，且 skills 可解析 ─
  const smokeVersion = Bun.spawnSync([process.execPath, join(buildOut, 'xcart.js'), '--version', '--format', 'json'], {
    stdout: 'pipe', stderr: 'pipe',
  });
  if (smokeVersion.exitCode !== 0) fail(`产物自检失败（--version）: ${smokeVersion.stderr?.toString().slice(0, 400)}`);
  const reported = JSON.parse(smokeVersion.stdout.toString()) as Record<string, unknown>;
  if (reported.commit !== commit) fail(`产物 commit 与预期不符: ${String(reported.commit)} != ${commit}`);

  const smokeSkills = Bun.spawnSync([process.execPath, join(buildOut, 'xcart.js'), 'skill', 'list', '--format', 'json'], {
    stdout: 'pipe', stderr: 'pipe',
  });
  if (smokeSkills.exitCode !== 0) fail(`产物自检失败（skill list）: ${smokeSkills.stderr?.toString().slice(0, 400)}`);
  const listed = JSON.parse(smokeSkills.stdout.toString()) as Array<{ skill: string }>;
  if (!Array.isArray(listed) || listed.length === 0) fail('产物 skill list 为空：skills 未随包分发');

  if (dryRun) {
    log(`dry-run 完成：将安装 ${commit}（version ${String(reported.version)}，${listed.length} 个 skills）`);
    console.log(JSON.stringify({ dry_run: true, commit, version: reported.version, skills: listed.map((s) => s.skill), prefix }, null, 2));
    return;
  }

  // ── 5) 安装（版本目录先落盘，最后原子切换符号链接）────────
  const versionsRoot = join(prefix, 'versions');
  const binRoot = join(prefix, 'bin');
  mkdirSync(versionsRoot, { recursive: true });
  mkdirSync(binRoot, { recursive: true });

  const versionDir = join(versionsRoot, commit);
  const stagingDir = `${versionDir}.staging-${process.pid}`;
  rmSync(stagingDir, { recursive: true, force: true });
  mkdirSync(stagingDir, { recursive: true });
  cpSync(buildOut, stagingDir, { recursive: true });
  /**
   * 同 commit 重装必须**非破坏性**：绝不能先删 versionDir 再落盘——那样一旦中途失败，
   * 原本可用的安装就没了。做法：先把新内容放进 staging，再用 rename 换名；
   * 若目标已存在，先把它挪到 .old-<pid>，成功后再删；失败则把 .old 挪回来。
   */
  const previousDir = `${versionDir}.old-${process.pid}`;
  rmSync(previousDir, { recursive: true, force: true });
  const hadPrevious = existsSync(versionDir);
  if (hadPrevious) renameSync(versionDir, previousDir);
  try {
    renameSync(stagingDir, versionDir);
  } catch (error) {
    // 落盘失败：恢复旧版本，保持安装可用
    if (hadPrevious) {
      rmSync(versionDir, { recursive: true, force: true });
      renameSync(previousDir, versionDir);
    }
    fail(`安装替换失败（已回滚到旧版本）: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (hadPrevious) rmSync(previousDir, { recursive: true, force: true });

  /**
   * 入口切换（D2 修复）：bin **稳定**指向 `../current/xcart.js`，
   * 版本切换只由最后一步「原子替换 current」完成。
   *
   * 旧实现先切 bin 指向 `versions/<commit>/xcart.js`、再切 current：
   * 若 current 那步失败（被目录占用/权限不足），bin 已指向新版本，
   * 于是「命令报失败、入口却已换」——不可回滚的误导状态。
   *
   * 现在：
   *   - 升级（已有 current）：先确保 bin 稳定（失败则两者都不动），再原子换 current；
   *     current 失败时 bin 仍解析旧 current → 旧入口可用。
   *   - 首次安装：先建 current，成功后再建 bin；current 失败则不建入口。
   */
  const currentLink = join(prefix, 'current');
  const binLink = join(binRoot, 'xcart');
  /** 相对目标：bin/xcart → ../current/xcart.js（不绑定具体 commit） */
  const stableBinTarget = join('..', 'current', 'xcart.js');
  const currentTarget = join('versions', commit);
  const currentExisted = existsSync(currentLink);

  /** 把 bin 迁到稳定目标；已是稳定目标则跳过（无需写权限） */
  const ensureStableBin = () => {
    let existing: string | null = null;
    try {
      existing = lstatSync(binLink).isSymbolicLink() ? readlinkSync(binLink) : null;
    } catch { /* 不存在 */ }
    if (existing === stableBinTarget) return;
    atomicSymlink(stableBinTarget, binLink);
  };

  if (currentExisted) {
    try {
      ensureStableBin();
    } catch (error) {
      fail(`无法把入口 ${binLink} 迁移到稳定目标（current 与旧入口均未改动）: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      atomicSymlink(currentTarget, currentLink);
    } catch (error) {
      fail(`切换 current 失败（入口仍指向旧版本，本次安装未生效）: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    try {
      atomicSymlink(currentTarget, currentLink);
    } catch (error) {
      fail(`创建 current 失败（未建立入口）: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      ensureStableBin();
    } catch (error) {
      fail(`创建入口失败（current 已指向 ${commit}，入口未建立）: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 若 PATH 上已有**开发用的源码 symlink**（如 ~/.bun/bin/xcart → 工作树），
  // 明确提示而非静默覆盖：那是开发者环境，替换会改变他人工作树行为。
  warnIfDevLinkShadows(binRoot);

  log(`已安装: ${join(binRoot, 'xcart')}`);
  console.log(JSON.stringify({
    installed: true,
    prefix,
    bin: join(binRoot, 'xcart'),
    version: reported.version,
    commit,
    skills: listed.map((s) => s.skill),
    next: `确保 ${binRoot} 在 PATH 中；用 xcart skill install 同步用户级 skills`,
  }, null, 2));
}

/** 原子替换符号链接：先建临时链接再 rename（同目录 rename 是原子的） */
function atomicSymlink(target: string, linkPath: string) {
  const tmpLink = `${linkPath}.tmp-${process.pid}`;
  try { if (lstatSync(tmpLink)) unlinkSync(tmpLink); } catch { /* 不存在即可 */ }
  symlinkSync(target, tmpLink);
  renameSync(tmpLink, linkPath);
}


/**
 * 提示「PATH 上已有的 xcart 是否指向开发工作树」。
 *
 * 绝不静默覆盖：`~/.bun/bin/xcart` 这类 `bun link` 指向某人工作树源码，
 * 覆盖它（或 write-through 写穿 symlink）会改动别人正在编辑的仓库。
 * 这里只报告事实，由用户决定是否调整 PATH 顺序。
 */
function warnIfDevLinkShadows(binRoot: string) {
  /**
   * 判据是「**解析后的真实路径是否同一个文件**」，不能比较目录前缀：
   * 自家入口 `bin/xcart → ../current/xcart.js → versions/<commit>/xcart.js`，
   * 真实路径落在 `versions/` 下，永远不会以 `binRoot` 开头——
   * 用 startsWith(binRoot) 会把自家安装误报成「不是本次产物」。
   */
  const own = realpathSync(join(binRoot, 'xcart'));
  for (const dir of (process.env.PATH ?? '').split(':').filter(Boolean)) {
    const candidate = join(dir, 'xcart');
    if (!existsSync(candidate)) continue;
    let target = '';
    try {
      target = realpathSync(candidate);
    } catch { /* 失效链接：跳过，交给真实运行时报错 */ }
    if (!target) continue;
    if (target === own) break; // 命中自家安装入口，无需告警
    log(`提示: PATH 中的 ${candidate} → ${target}`);
    log(`      它不是本次安装的产物。要让新版本生效，请把 ${binRoot} 放在 PATH 更前面，`);
    log('      或自行移除该开发用链接（本安装器不会替你改动或写穿它）。');
    break;
  }
}

await main();
