#!/usr/bin/env bun
/**
 * @x-cartographer/cli — X-Cartographer 命令行接口 (xcart)
 *
 * 面向 coding agent / 脚本 / 终端用户。通过 HTTP 调用 gateway REST API 操作
 * 用户故事地图与任务管理数据。
 *
 * 用法（嵌套子命令 + GNU flag 风格）:
 *   xcart product list
  xcart product directory                        # 五列：英文名 | 中文名 | 命名思路 | 本质 | 技术栈（技术栈只读，来自 ADR）
  xcart product profile get <id>                 # 三项资料 + 本质 + 只读技术栈
  xcart product profile set <id> [--english-name] [--chinese-name] [--naming-rationale] [--description]
                                                 # 空串 = 清空该字段；未提交字段保留 | info | consumers | directory | profile | create | update | delete  (project 为 deprecated alias)
 *   xcart activity list | info | create | update | delete      (journey 为 deprecated alias)
 *   xcart story  list | info | create | update | status | delete | bulk-create
 *   xcart dev-task list | info | create | update | status | claim | delete | next | summary | bulk-create  (task 为 deprecated alias)
 *   xcart milestone list | create | update | delete
 *   xcart adr create | list | show | status | current | as-of-milestone
 *   xcart relation list | info | create | update | retire   (产品关系)
 *   xcart status history <entityId> | all | ratify <type> <id> --reason
 *   xcart context export <projectId>      (兼容别名: xcart export-context <id>)
 *   xcart overview --project <id>
 *   xcart trace <story|module|adr> <id>   (约束→模块→实现 追溯链)
 *   xcart ctx <taskId>                    (任务上下文切片)
 *   xcart skill install | list
 *
 * 全局选项（放在任意位置均可）:
 *   --server, -s <url>      gateway 地址（默认 config.toml、$XCART_API_URL 或 http://localhost:8787）
 *   --token, -t <token>    API Token（默认 config.toml、$XCART_API_TOKEN；gateway 启用认证时需要）
 *   --format, -f <fmt>      输出格式: table | json | markdown（默认 table；overview/context 恒为 markdown）
 *   --help, -h              帮助
 *   --version, -v           版本
 */

import { readFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join as joinPath, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 执行体所在目录（构建身份与 skills 定位共用）。
 *
 * 单文件产物里 `import.meta.url` 不可靠：bun build 折叠入口后，
 * `fileURLToPath(import.meta.url)` 指向产物**父目录**而非其所在目录
 * （实测解析出 `/private/tmp/skills`，而实际是 `/private/tmp/packtest/skills`）。
 * `process.argv[1]` 才是运行时真实执行体路径。
 */
function entryDir(): string {
  const argv1 = process.argv[1];
  if (argv1 && /\.(js|ts|mjs|cjs)$/.test(argv1)) {
    try {
      return dirname(resolve(argv1));
    } catch { /* 回落到 import.meta.url */ }
  }
  return dirname(fileURLToPath(import.meta.url));
}

/**
 * 构建身份（build provenance）。
 *
 * 为什么不再读 `../package.json`：那个路径是**仓库布局**的假设。一旦 CLI 以单文件
 * 产物分发（dist/xcart.js），`import.meta.url` 的上溯会指到安装目录之外，直接 ENOENT
 * 崩在启动第一个语句（实测：`ENOENT ... /tmp/package.json`）。
 *
 * 改为读**与产物同目录**的 `build-manifest.json`——安装器把 commit/version/构建时间
 * 写在那里，`--version` 与 `--version --format json` 因此可核对「这份二进制来自哪个
 * commit」，比恒定 0.1.0 可靠。缺失时（开发期 `bun run src/index.ts`）回落为源码包
 * version + 未知 commit，绝不抛错。
 */
interface BuildInfo {
  version: string;
  commit: string;
  builtAt: string | null;
  source: 'manifest' | 'package.json' | 'unknown';
}

function readBuildInfo(): BuildInfo {
  const here = entryDir();
  const manifestPath = joinPath(here, 'build-manifest.json');
  if (existsSync(manifestPath)) {
    try {
      const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (raw && typeof raw === 'object') {
        const m = raw as Record<string, unknown>;
        const version = typeof m.version === 'string' ? m.version : '0.0.0';
        const commit = typeof m.commit === 'string' ? m.commit : 'unknown';
        const builtAt = typeof m.builtAt === 'string' ? m.builtAt : null;
        return { version, commit, builtAt, source: 'manifest' };
      }
    } catch {
      // 清单损坏不应让 CLI 无法启动：落到下面的回落分支
    }
  }
  // 开发期：源码旁的 package.json（存在才用，缺失不抛）
  const pkgPath = joinPath(here, '..', 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const raw: unknown = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (raw && typeof raw === 'object') {
        const version = (raw as Record<string, unknown>).version;
        if (typeof version === 'string') {
          return { version, commit: 'unknown', builtAt: null, source: 'package.json' };
        }
      }
    } catch { /* 继续回落 */ }
  }
  return { version: '0.0.0', commit: 'unknown', builtAt: null, source: 'unknown' };
}

const BUILD = readBuildInfo();
const VERSION = BUILD.version;
const DEFAULT_SERVER = 'http://localhost:8787';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  aggregateAssignedMilestonePredictability,
  resolveEffectiveArchitectureContext,
  type EffectiveArchitectureContext,
  type MilestonePredictability,
  type ProductRelationshipView,
} from '@x-cartographer/shared';

// ─── 配置文件 ─────────────────────────────────────────────────
// 新格式：$XDG_CONFIG_HOME/xcart/config.toml 或 ~/.config/xcart/config.toml。
// 旧 key=value 文件仅在新文件缺失时读取，并自动写出 TOML；旧文件保留，避免破坏
// 回退到旧版本 CLI 的使用者。优先级：flag > TOML > 环境变量 > 默认值。
const CONFIG_DIR = join(
  process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'),
  'xcart',
);
const TOML_CONFIG_PATH = join(CONFIG_DIR, 'config.toml');
const LEGACY_CONFIG_PATH = join(CONFIG_DIR, 'config');

// 配置中的 workspace 选择按 **server** 分区：同一个 id 对不同 gateway 没有意义，
// 切 server 时若沿用旧选择就等于跨库误用（fail-closed 的反面）。键是归一化后的
// server URL，值是 workspace id。
type Config = { server?: string; token?: string; workspaces?: Record<string, string> };

function parseLegacyConfig(content: string): Config {
  const out: Config = {};
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === 'server') out.server = value;
    if (key === 'token') out.token = value;
  }
  return out;
}

function parseTomlConfig(content: string): Config {
  let raw: unknown;
  try {
    raw = Bun.TOML.parse(content);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`无法解析 xcart 配置 ${TOML_CONFIG_PATH}: ${detail}`);
  }
  if (raw === null || typeof raw !== 'object') {
    throw new Error(`xcart 配置 ${TOML_CONFIG_PATH} 必须是 TOML 表`);
  }
  const config: Config = {};
  if ('server' in raw) {
    if (typeof raw.server !== 'string') throw new Error(`xcart 配置 ${TOML_CONFIG_PATH} 的 server 必须是字符串`);
    config.server = raw.server;
  }
  if ('token' in raw) {
    if (typeof raw.token !== 'string') throw new Error(`xcart 配置 ${TOML_CONFIG_PATH} 的 token 必须是字符串`);
    config.token = raw.token;
  }
  if ('workspaces' in raw) {
    if (raw.workspaces === null || typeof raw.workspaces !== 'object' || Array.isArray(raw.workspaces)) {
      throw new Error(`xcart 配置 ${TOML_CONFIG_PATH} 的 workspaces 必须是表（server URL → workspace id）`);
    }
    const workspaces: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw.workspaces as Record<string, unknown>)) {
      if (typeof value !== 'string') {
        throw new Error(`xcart 配置 ${TOML_CONFIG_PATH} 的 workspaces.${key} 必须是字符串`);
      }
      workspaces[key] = value;
    }
    config.workspaces = workspaces;
  }
  return config;
}

function writeTomlConfig(config: Config): void {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const content = Bun.TOML.stringify(config);
  if (content === undefined) throw new Error('无法序列化 xcart TOML 配置');
  const temporaryPath = `${TOML_CONFIG_PATH}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(temporaryPath, TOML_CONFIG_PATH);
}

function loadConfig(): Config {
  if (existsSync(TOML_CONFIG_PATH)) return parseTomlConfig(readFileSync(TOML_CONFIG_PATH, 'utf8'));
  if (!existsSync(LEGACY_CONFIG_PATH)) return {};
  const config = parseLegacyConfig(readFileSync(LEGACY_CONFIG_PATH, 'utf8'));
  writeTomlConfig(config);
  return config;
}

const config = loadConfig();
// ─── 工作空间 scope ───────────────────────────────────────────
/**
 * 隔离边界（docs/design/workspaces-and-product-families.md §4/§6）。
 *
 * 解析顺序写死：flag > 环境变量 > 配置。**没有** workspace 就本地报错，
 * 绝不按 product id 反推归属、也绝不回退成「全空间」请求——服务端在缺 scope 时
 * 也会 400，但客户端先拒绝更直接（不会先发出一次可能被旧网关全量回应的请求）。
 *
 * 选择按 server 分区保存在配置里：同一个 id 在另一个 gateway 上没有意义。
 */
// 环境变量名由主协调统一钉死为 XCART_WORKSPACE_ID（契约文档 §1 曾写作 XCART_WORKSPACE）
const WORKSPACE_ENV = 'XCART_WORKSPACE_ID';
const WORKSPACE_HEADER = 'X-Workspace-Id';
/** --workspace 的值；在 main() 里从 flag 写入（配置/环境变量在下面按需读取） */
let scopeFlag: string | undefined;

type ScopeSource = 'flag' | 'env' | 'config';
function resolveScope(): { workspaceId: string; source: ScopeSource } | null {
  if (scopeFlag !== undefined && scopeFlag.trim()) return { workspaceId: scopeFlag.trim(), source: 'flag' };
  const env = process.env[WORKSPACE_ENV];
  if (env !== undefined && env.trim()) return { workspaceId: env.trim(), source: 'env' };
  // 选择按 server 分区：切到另一个 gateway 时旧选择不会被沿用（也不会静默套用）
  const stored = config.workspaces?.[server.trim().replace(/\/+$/, '')];
  if (stored && stored.trim()) return { workspaceId: stored.trim(), source: 'config' };
  return null;
}

/**
 * 业务命令取 scope 的唯一入口：缺失即本地失败（fail-closed）。
 * 返回 {workspaceId, source} 供需要区分来源的命令（workspace current）使用。
 */
function requireScope(command: string): { workspaceId: string; source: ScopeSource } {
  const resolved = resolveScope();
  if (!resolved) throw missingScopeError(command);
  return resolved;
}

/**
 * 缺 scope 时的本地错误。必须可操作：说清三种给法、当前 server、以及怎么发现候选。
 * 不回显任何空间内的数据（此时尚未发请求，也没有可泄露的内容）。
 */
function missingScopeError(command: string): Error {
  return new Error(
    `${command} 需要工作空间 scope：本次调用没有 --workspace、也没有 ${WORKSPACE_ENV}、`
    + `配置里也没有为 ${server} 选过 workspace。\n`
    + '  fail-closed：不会返回跨空间数据，也不会按 product id 反推归属。三选一：\n'
    + '    --workspace <workspaceId>            仅本次调用\n'
    + `    ${WORKSPACE_ENV}=<workspaceId>        本次 shell\n`
    + '    xcart workspace use <workspaceId>    为当前 server 持久选择\n'
    + '  查看可用空间：xcart workspace list',
  );
}


// ─── 参数解析 ─────────────────────────────────────────────────
interface ParsedArgs {
  flags: Map<string, string>;
  boolFlags: Set<string>;
  positional: string[];
}
function parseArgs(argv: string[]): ParsedArgs {
  const flags = new Map<string, string>();
  const boolFlags = new Set<string>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { positional.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        flags.set(a.slice(2, eq), a.slice(eq + 1));
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        flags.set(a.slice(2), argv[++i]);
      } else {
        boolFlags.add(a.slice(2));
      }
    } else if (a.startsWith('-') && a.length === 2) {
      const alias: Record<string, string> = { s: 'server', t: 'token', f: 'format', w: 'workspace' };
      const key = alias[a[1]];
      if (key) {
        if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) flags.set(key, argv[++i]);
        else boolFlags.add(key);
      } else {
        boolFlags.add(a.slice(1));
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, boolFlags, positional };
}
let server = config.server ?? process.env.XCART_API_URL ?? DEFAULT_SERVER;
let token = config.token ?? process.env.XCART_API_TOKEN ?? '';

const API_TIMEOUT_MS = 30_000;

class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
  ) {
    super(message);
  }
}

/**
 * 服务端错误体有两种形状（contract §1）：
 *   新端点 {error:{code,message,…}}；既有端点 {error:"…"} 或 {error:"code",detail}。
 * 两态都要容错——只认新形状会让旧端点的错误码丢失。
 */
function errorCodeOf(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const error = (payload as Record<string, unknown>).error;
  if (typeof error === 'object' && error !== null) {
    const code = (error as Record<string, unknown>).code;
    return typeof code === 'string' ? code : null;
  }
  // 旧形状：字符串要区分「码」与「人类可读消息」。只把 snake_case 当码——
  // 消息里几乎总有空格或标点，误判面很窄。
  return typeof error === 'string' && /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(error) ? error : null;
}

/**
 * 旧网关不支持的统一出口。code 与 contract 同名（客户端判定，服务端新版本不产生它），
 * 供 web/QA 按码分支——不要匹配中文文案。
 */
function unsupportedGatewayError(): ApiError {
  return new ApiError(
    `网关 ${server} 不支持工作空间（GET /api/workspaces → 404）。\n`
    + '  这是版本不支持：本 CLI 强制 workspace 隔离，不会用「无 scope」请求绕过边界。\n'
    + '  请升级该网关到包含 workspaces 的版本，或改用支持 workspace 的 --server。',
    404,
    'workspace_scope_unsupported',
  );
}

/**
 * 目标 gateway 是否支持工作空间。**每个进程只探测一次**。
 *
 * 为什么不直接带 header 发：旧网关**静默忽略**未知 header 并返回全量数据
 * （QA 实测：带不带 X-Workspace-Id 都是同样的 1.2MB / 27 产品）。所以「发了 header
 * 就当生效」是错的，必须先用发现端点确认能力；不支持就终止，**绝不降级**。
 */
let workspaceSupport: 'supported' | 'unsupported' | undefined;
async function assertWorkspaceSupport(): Promise<void> {
  if (workspaceSupport === 'supported') return;
  if (workspaceSupport === 'unsupported') throw unsupportedGatewayError();
  let res: Response;
  try {
    res = await fetch(`${server}/api/workspaces`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error(`无法连接 ${server}（工作空间能力探测超时）`);
    }
    throw new Error(`无法连接 ${server}：${error instanceof Error ? error.message : String(error)}`);
  }
  // 认证问题不能被误报成「版本不支持」——否则用户会去升级一个只是缺 token 的网关
  if (res.status === 401 || res.status === 403) {
    throw new ApiError(
      `API GET /api/workspaces → ${res.status}: 认证被拒绝，请检查 --token / XCART_API_TOKEN`,
      res.status,
      'unauthorized',
    );
  }
  if (res.status === 404) {
    workspaceSupport = 'unsupported';
    throw unsupportedGatewayError();
  }
  let payload: unknown = null;
  try { payload = await res.json(); } catch {
    // 200 + 非 JSON（HTML 兜底页等）不是本网关的 workspace 端点
    workspaceSupport = 'unsupported';
    throw unsupportedGatewayError();
  }
  /**
   * 判据是**握手形状**，不是「数组就算」。合法响应必须是 WorkspaceJson[]：
   * 每项含 id/name/status。200 + null、HTML、404、空对象一律视为不支持。
   * 绝不能反过来用「业务响应里有没有 workspace_id」判断——合法的
   * workspace list、task/story 响应、{success:true} 写回本来就没有那个键。
   */
  const isWorkspaceList = Array.isArray(payload)
    && payload.every((w) => isObj(w) && typeof w.id === 'string' && typeof w.name === 'string'
      && (w.status === 'active' || w.status === 'archived'));
  if (res.ok && isWorkspaceList) {
    workspaceSupport = 'supported';
    return;
  }
  if (res.ok) {
    // 200 但不是握手形状：说明这个路由被别的东西占着，按不支持处理（不降级）
    workspaceSupport = 'unsupported';
    throw unsupportedGatewayError();
  }
  // 500 等属于「网关故障」，不是「版本不支持」：如实报错，不让用户误以为升级能解决
  throw new ApiError(
    `API GET /api/workspaces → ${res.status}: 工作空间能力探测失败（网关异常，非版本问题）`,
    res.status,
    errorCodeOf(payload),
  );
}

interface ApiOptions {
  /**
   * 'require'（缺省）：业务读写，必须带 X-Workspace-Id，缺 scope 本地拒绝。
   * 'none'：仅工作空间/族的发现与管理入口可用——它们本身就是选择 scope 的地方。
   */
  scope?: 'require' | 'none';
  /** 报错文案中的命令名，便于用户知道哪条命令缺 scope */
  command?: string;
}

async function api(path: string, method = 'GET', body?: unknown, options: ApiOptions = {}): Promise<any> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if ((options.scope ?? 'require') === 'require') {
    // 先确认网关支持 workspace，再取 scope：顺序反了会先发一次可能被旧网关全量回应的请求
    await assertWorkspaceSupport();
    const scope = resolveScope();
    if (!scope) throw missingScopeError(options.command ?? `${method} ${path}`);
    headers[WORKSPACE_HEADER] = scope.workspaceId;
  }
  let res: Response;
  try {
    res = await fetch(`${server}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error(`API ${method} ${path} 超时（${API_TIMEOUT_MS / 1000} 秒）`);
    }
    throw error;
  }
  if (!res.ok) {
    let detail = '';
    let payload: unknown = null;
    try {
      detail = await res.text();
      payload = detail ? JSON.parse(detail) : null;
    } catch { /* 非 JSON 错误体，保留原文 */ }
    const code = errorCodeOf(payload);
    const suffix = code ? ` [${code}]` : '';
    throw new ApiError(`API ${method} ${path} → ${res.status}${suffix}: ${detail.slice(0, 300)}`, res.status, code);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

// ─── 输出 ─────────────────────────────────────────────────────
type Format = 'table' | 'json' | 'markdown';
function alignTable(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return '(empty)';
  const keys = Object.keys(rows[0]);
  const pad = (k: string, v: string) => v ?? '';
  const widths = keys.map((k) => Math.max(k.length, ...rows.map((r) => String(pad(k, String((r as any)[k] ?? ''))).length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  const sep = keys.map((_, i) => '-'.repeat(widths[i])).join('--');
  const out = [line(keys), sep];
  for (const r of rows) out.push(line(keys.map((k) => String((r as any)[k] ?? ''))));
  return out.join('\n');
}
function render(data: unknown, fmt: Format): string {
  if (fmt === 'json') return JSON.stringify(data, null, 2);
  if (fmt === 'markdown') {
    if (Array.isArray(data) && data.length && typeof data[0] === 'object') {
      const rows = data as Record<string, unknown>[];
      const keys = Object.keys(rows[0]);
      const head = `| ${keys.join(' | ')} |`;
      const sep = `| ${keys.map(() => '---').join(' | ')} |`;
      const body = rows.map((r) => `| ${keys.map((k) => String((r as any)[k] ?? '')).join(' | ')} |`);
      return [head, sep, ...body].join('\n');
    }
    return String(data);
  }
  if (Array.isArray(data) && data.length && typeof data[0] === 'object') {
    return alignTable(data as Record<string, unknown>[]);
  }
  if (data && typeof data === 'object') return JSON.stringify(data, null, 2);
  return String(data);
}

// ─── 辅助 ─────────────────────────────────────────────────────
function req(flags: ParsedArgs['flags'], ...names: string[]): string {
  for (const n of names) {
    const v = flags.get(n);
    if (v !== undefined) return v;
  }
  throw new Error(`缺少参数 --${names[0]}`);
}
function opt(flags: ParsedArgs['flags'], ...names: string[]): string | undefined {
  for (const n of names) {
    const v = flags.get(n);
    if (v !== undefined) return v;
  }
  return undefined;
}
function splitList(s: string | undefined): string[] | undefined {
  if (s === undefined) return undefined;
  return s.split(/[,;]/).map((x) => x.trim()).filter(Boolean);
}
function reqId(positional: string[], action: string): string {
  const id = positional[0];
  if (!id) throw new Error(`用法: xcart ${action} <id>`);
  return id;
}
function isObj(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null;
}

// ─── 有效架构上下文（technical-constitution.md §4/§6）────────────────
/** 由 activity 反查产品（story 详情只有 activity_id，宪法按产品取） */
async function productIdOfActivity(activityId: string): Promise<string | null> {
  const activity = await api(`/api/user-activities/${encodeURIComponent(activityId)}`).catch(() => null);
  return isObj(activity) && typeof activity.product_id === 'string' ? activity.product_id : null;
}

/**
 * 取宪法并做范围过滤（§4），供 story info / task info 展示。
 *
 * 历史态 vs 当前态（§3.3/§4）：**只有该里程碑被 ADR 锚定时**才用 as-of-milestone 历史态——
 * §4 伪代码写的是「story.milestone_id 有 adr_id」，方向是 ADR 引用里程碑（§5：
 * `xcart adr create --milestone` 手动关联，不自动快照）。故判据是「存在 milestone_id 指向
 * 该版本的 ADR」，而不是「故事挂了版本」——后者会把所有挂版本的故事都拽回历史态，
 * 结果永远看不到当前生效的宪法。
 *
 * 产品未知或宪法不可得时返回 null——不伪造空对象（"没有宪法"是事实，该显式缺席）。
 */
async function fetchArchitectureContext(
  productId: string | null,
  moduleScope: string[] | null | undefined,
  milestoneId?: string | null
): Promise<{ architecture_context: EffectiveArchitectureContext | null }> {
  if (!productId) return { architecture_context: null };

  let constitution: unknown = null;
  if (milestoneId) {
    const adrs = await api(`/api/adr-records?productId=${encodeURIComponent(productId)}`).catch(() => null);
    const anchored = Array.isArray(adrs) && adrs.some((a) => a?.milestone_id === milestoneId);
    if (anchored) {
      constitution = await api(
        `/api/adr-records/as-of-milestone?milestoneId=${encodeURIComponent(milestoneId)}`
      ).catch(() => null);
    }
  }
  if (!isObj(constitution)) {
    constitution = await api(
      `/api/adr-records/current?productId=${encodeURIComponent(productId)}`
    ).catch(() => null);
  }
  if (!isObj(constitution)) return { architecture_context: null };

  return { architecture_context: resolveEffectiveArchitectureContext(constitution, moduleScope) };
}

// ─── 命令实现 ─────────────────────────────────────────────────
type Ctx = { flags: Map<string, string>; format: Format; positional: string[] };

/**
 * 直接使用方复核查询的人类视图（table / markdown）。
 *
 * 与 JSON 不同，这里把「因哪条登记关系被列入」逐条铺开：复核者要判断的是依据是否
 * 仍然成立，只给计数无法复核。空结果必须写成「登记范围内无匹配」，不能写成
 * 「无影响」——服务端的 note 原文附在末尾，避免视图自我加码。
 */
function renderConsumers(data: Record<string, any>, productId: string): string {
  const groupsOf = (raw: unknown): Array<Record<string, any>> =>
    Array.isArray(raw) ? raw.filter((g) => isObj(g)) : [];
  const relationshipLine = (r: Record<string, any>) =>
    `  - ${r.kind}「${r.name}」依据: ${r.basis || '-'} | 来源: ${r.provenance} | ${r.id}`;
  const section = (title: string, groups: Array<Record<string, any>>) => {
    if (!groups.length) return `\n${title}：登记范围内无匹配使用方（不代表无影响）\n`;
    const relationCount = groups.reduce(
      (sum, g) => sum + (Array.isArray(g.relationships) ? g.relationships.length : 0),
      0,
    );
    const blocks = groups.map((g) => {
      const product = isObj(g.product) ? g.product : {};
      const relationships = Array.isArray(g.relationships) ? g.relationships : [];
      return [
        `- ${product.name || product.id}（${product.id}）— ${relationships.length} 条关系`,
        ...relationships.filter((r) => isObj(r)).map(relationshipLine),
      ].join('\n');
    });
    return `\n${title}：${groups.length} 个使用方 / ${relationCount} 条关系\n${blocks.join('\n')}\n`;
  };
  const note = typeof data.note === 'string' ? data.note : '';
  return [
    `# 直接使用方 — ${productId}\n`,
    section('当前使用（active）', groupsOf(data.consumers)),
    section('计划采用（planned，不属于当前使用方）', groupsOf(data.planned_consumers)),
    note ? `\n说明: ${note}\n` : '',
  ].join('');
}

// ---------- project ----------
async function cmdProduct(ctx: Ctx): Promise<void> {
  const sub = ctx.positional[0];
  const f = ctx.flags;
  switch (sub) {
    case 'list': {
      const data = await api('/api/products');
      const trim = (s: unknown, n: number) =>
        typeof s === 'string' && s.length > n ? s.slice(0, n) + '…' : (typeof s === 'string' ? s : '');
      const rows = (Array.isArray(data) ? data : []).map((p) => ({
        id: (p && typeof p === 'object' && 'id' in p && typeof p.id === 'string') ? p.id : '?',
        name: trim(p && typeof p === 'object' && 'name' in p ? p.name : '', 40),
        description: trim(p && typeof p === 'object' && 'description' in p ? p.description : '', 60),
        activities: p && typeof p === 'object' && 'user_activities' in p && Array.isArray(p.user_activities) ? p.user_activities.length : 0,
      }));
      console.log(render(rows, ctx.format));
      break;
    }
    case 'info': {
      const id = opt(f, 'id', 'project') ?? ctx.positional[1];
      if (!id) throw new Error('用法: xcart project info --id <id>');
      const data = await api(`/api/products/${id}`);
      // 不存在的 id 返回 null（200）：静默打印 "null" 会被误读为「产品存在但字段全空」
      if (!isObj(data)) throw new Error(`产品不存在: ${id}`);
      console.log(render(data, ctx.format === 'table' ? 'json' : ctx.format));
      break;
    }
    case 'directory': {
      /**
       * 产品目录五列（英文名 | 中文名 | 命名思路 | 本质 | 技术栈）。
       *
       * 一次请求拿全：技术栈是服务端按 ADR current 的生效折叠聚合的只读值，
       * 不逐产品再查（避免 N+1），也不读已弃用的 metadata.tech_stack。
       */
      const data = await api('/api/products/profile-directory');
      if (!Array.isArray(data)) throw new Error('产品目录读取失败：服务端返回非数组');
      const rows = data.map((row: Record<string, unknown>) => {
        const profile = isObj(row.profile) ? row.profile : {};
        const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v : '未填写');
        const stack = Array.isArray(row.tech_stack) ? row.tech_stack.filter((t) => typeof t === 'string') : [];
        return {
          english_name: text(profile.english_name),
          chinese_name: text(profile.chinese_name),
          naming_rationale: text(profile.naming_rationale),
          essence: text(row.description),
          tech_stack: stack.length ? stack.join(', ') : '未登记',
          // 识别辅助列：现有产品名与 ID（英文名缺失时用它对位，不冒充英文名）
          product: `${String(row.name ?? '')}（${String(row.id ?? '')}）`,
        };
      });
      if (ctx.format === 'json') {
        console.log(JSON.stringify(data, null, 2));
        break;
      }
      console.log(render(rows, ctx.format));
      break;
    }
    case 'profile': {
      const action = ctx.positional[1] ?? 'get';
      if (action === 'get') {
        const id = reqId(ctx.positional.slice(2), 'product profile get');
        const product = await api(`/api/products/${encodeURIComponent(id)}`);
        // 未知 id 服务端返回 200 + null：不裸解引用
        if (!isObj(product)) throw new Error(`产品不存在: ${id}`);
        const profile = isObj(product.metadata) && isObj(product.metadata.profile) ? product.metadata.profile : {};
        const tech = await api(`/api/adr-records/current?productId=${encodeURIComponent(id)}`);
        const stack = isObj(tech) && Array.isArray(tech.tech_stack)
          ? tech.tech_stack.map((t: Record<string, unknown>) => String(t.choice ?? '')).filter(Boolean)
          : [];
        const view = {
          id: product.id,
          name: product.name,
          english_name: profile.english_name ?? '',
          chinese_name: profile.chinese_name ?? '',
          naming_rationale: profile.naming_rationale ?? '',
          essence: typeof product.description === 'string' ? product.description : '',
          // 只读聚合：权威来源是 ADR current，本命令不写它
          tech_stack: stack,
          tech_stack_source: 'adr-current',
        };
        console.log(render(view, ctx.format === 'table' ? 'json' : ctx.format));
        break;
      }
      if (action === 'set') {
        const id = reqId(ctx.positional.slice(2), 'product profile set');
        /**
         * 只提交显式给出的字段：未提交的子键由服务端保留（嵌套合并）。
         * 传空串表示显式清空该字段。
         */
        const profile: Record<string, string> = {};
        const english = opt(f, 'english-name', 'englishName');
        if (english !== undefined) profile.english_name = english;
        const chinese = opt(f, 'chinese-name', 'chineseName');
        if (chinese !== undefined) profile.chinese_name = chinese;
        const rationale = opt(f, 'naming-rationale', 'namingRationale');
        if (rationale !== undefined) profile.naming_rationale = rationale;
        const body: Record<string, unknown> = {};
        if (Object.keys(profile).length) body.metadata = { profile };
        const description = opt(f, 'description');
        if (description !== undefined) body.description = description;
        if (!Object.keys(body).length) {
          throw new Error(
            '用法: xcart product profile set <id> [--english-name] [--chinese-name] [--naming-rationale] [--description]',
          );
        }
        const existing = await api(`/api/products/${encodeURIComponent(id)}`);
        if (!isObj(existing)) throw new Error(`产品不存在: ${id}`);
        await api(`/api/products/${encodeURIComponent(id)}`, 'PATCH', body);
        if (ctx.format === 'json') {
          /**
           * `--format json` 必须是可解析 JSON：先读回更新后的真实值再输出，
           * 不输出「✓ 已更新」这类文字，也不在客户端臆造字段。
           */
          const updated = await api(`/api/products/${encodeURIComponent(id)}`);
          if (!isObj(updated)) throw new Error(`读取失败: ${id}`);
          const updatedProfile = isObj(updated.metadata) && isObj(updated.metadata.profile)
            ? updated.metadata.profile
            : {};
          console.log(JSON.stringify({
            success: true,
            id: updated.id,
            name: updated.name,
            english_name: updatedProfile.english_name ?? '',
            chinese_name: updatedProfile.chinese_name ?? '',
            naming_rationale: updatedProfile.naming_rationale ?? '',
            essence: typeof updated.description === 'string' ? updated.description : '',
          }, null, 2));
          break;
        }
        console.log(`✓ 已更新 ${id} 的产品资料`);
        break;
      }
      throw new Error(`未知子命令: product profile ${action}\n\n用法: xcart product profile get|set`);
    }
    case 'create': {
      const body: Record<string, unknown> = { name: req(f, 'name') };
      const desc = opt(f, 'description'); if (desc !== undefined) body.description = desc;
      const tech = splitList(opt(f, 'tech-stack', 'techStack')); if (tech) body.tech_stack = tech;
      const wd = opt(f, 'workspace-dir', 'workspaceDir'); if (wd !== undefined) body.workspace_dir = wd;
      const prov = opt(f, 'provenance'); if (prov) body.provenance = prov;
      /**
       * workspace 归属（契约 §3）：body 的 workspaceId 必须与 header 一致。
       * 不一致要在本地拒绝——发出去只会换回 400，而且调用方会以为是 header 没生效。
       */
      const scope = requireScope('xcart product create');
      const explicitWs = opt(f, 'workspace-id', 'workspaceId');
      if (explicitWs !== undefined && explicitWs !== scope.workspaceId) {
        throw new Error(
          `--workspace-id ${explicitWs} 与本次 scope ${scope.workspaceId} 不一致：`
          + '创建的归属空间必须等于请求 scope（换空间只能通过迁移）',
        );
      }
      body.workspaceId = scope.workspaceId;
      const family = opt(f, 'family', 'familyId');
      if (family !== undefined) body.familyId = family === 'none' || family === '' ? null : family;
      const data = await api('/api/products', 'POST', body, { command: 'product create' });
      console.log(render(data, ctx.format));
      break;
    }
    case 'update': {
      const id = reqId(ctx.positional.slice(1), 'project update');
      const body: Record<string, unknown> = {};
      const name = opt(f, 'name'); if (name !== undefined) body.name = name;
      const desc = opt(f, 'description'); if (desc !== undefined) body.description = desc;
      /**
       * 归属只能改族（familyId），**不能**改 workspace（契约 §3：
       * PATCH 带 workspaceId → 400 workspace_immutable）。换空间走 transfer。
       * familyId 只在显式给出时发送：不发送 ≠ 置空，避免擦掉兄弟字段。
       */
      const family = opt(f, 'family', 'familyId');
      if (family !== undefined) body.familyId = family === 'none' || family === '' ? null : family;
      const explicitWs = opt(f, 'workspace-id', 'workspaceId');
      if (explicitWs !== undefined) {
        throw new Error(
          '产品不能用 update 改归属空间（会绕过迁移闭包）：请用 '
          + `xcart transfer preflight ${id} --target ${explicitWs} → xcart transfer commit`,
        );
      }
      if (!Object.keys(body).length) {
        throw new Error('用法: xcart product update <id> [--name] [--description] [--family <id>|none]');
      }
      const data = await api(`/api/products/${id}`, 'PATCH', body, { command: 'product update' });
      console.log(render(data, ctx.format));
      break;
    }
    case 'delete': {
      const id = reqId(ctx.positional.slice(1), 'project delete');
      const res = await api(`/api/products/${id}`, 'DELETE');
      console.log(render(res, ctx.format));
      break;
    }
    case 'consumers': {
      // 直接使用方复核查询（docs/design/product-portfolio.md §5.3/§6，US-435）
      const id = opt(f, 'id', 'product', 'project') ?? ctx.positional[1];
      if (!id) throw new Error('用法: xcart product consumers <productId>');
      const data = await api(`/api/products/${encodeURIComponent(id)}/consumers`);
      // 未知产品返回 null（200）：打印 "null" 会被误读为「登记范围内无使用方」
      if (!isObj(data)) throw new Error(`产品不存在: ${id}`);
      if (ctx.format === 'json') {
        // 原样保留服务端契约（product_id/depth/consumers/planned_consumers/note/queried_at）
        console.log(JSON.stringify(data, null, 2));
        break;
      }
      console.log(renderConsumers(data, id));
      break;
    }
    default: throw new Error(`未知子命令: project ${sub ?? ''}\n\n${helpText()}`);
  }
}

// ---------- activity（用户活动 / backbone）----------
async function cmdUserActivity(ctx: Ctx): Promise<void> {
  const sub = ctx.positional[0];
  const f = ctx.flags;
  switch (sub) {
    case 'list': {
      const productId = req(f, 'product', 'project');
      const data = await api(`/api/user-activities?productId=${encodeURIComponent(productId)}`);
      const rows = (Array.isArray(data) ? data : []).map((j) => ({
        id: j.id, name: j.name, description: j.description ?? '', stories: j.stories?.length ?? 0,
      }));
      console.log(render(rows, ctx.format));
      break;
    }
    case 'info': {
      const id = reqId(ctx.positional.slice(1), 'activity info');
      const activity = await api(`/api/user-activities/${encodeURIComponent(id)}`);
      if (!isObj(activity)) throw new Error(`活动不存在: ${id}`);
      const data = await api(`/api/stories?activityId=${encodeURIComponent(id)}`);
      console.log(render({ activity_id: id, stories: Array.isArray(data) ? data : [] }, ctx.format === 'table' ? 'json' : ctx.format));
      break;
    }
    case 'create': {
      const body: Record<string, unknown> = {
        productId: req(f, 'product', 'project'),
        name: req(f, 'name'),
        description: opt(f, 'description') ?? '',
      };
      const order = opt(f, 'order'); if (order !== undefined) body.order = Number(order);
      const prov = opt(f, 'provenance'); if (prov) body.provenance = prov;
      const data = await api('/api/user-activities', 'POST', body);
      console.log(render(data, ctx.format));
      break;
    }
    case 'update': {
      const id = reqId(ctx.positional.slice(1), 'activity update');
      const body: Record<string, unknown> = {};
      const name = opt(f, 'name'); if (name !== undefined) body.name = name;
      const desc = opt(f, 'description'); if (desc !== undefined) body.description = desc;
      const order = opt(f, 'order'); if (order !== undefined) body.order = Number(order);
      const data = await api(`/api/user-activities/${id}`, 'PATCH', body);
      console.log(render(data, ctx.format));
      break;
    }
    case 'delete': {
      const id = reqId(ctx.positional.slice(1), 'activity delete');
      const res = await api(`/api/user-activities/${id}`, 'DELETE');
      console.log(render(res, ctx.format));
      break;
    }
    default: throw new Error(`未知子命令: activity ${sub ?? ''}\n\n${helpText()}`);
  }
}

// ---------- user-task（用户任务：活动下的操作步骤，故事地图第二层）----------
async function cmdUserTask(ctx: Ctx): Promise<void> {
  const sub = ctx.positional[0];
  const f = ctx.flags;
  switch (sub) {
    case 'list': {
      const activityId = opt(f, 'activity');
      const productId = opt(f, 'product', 'project');
      if (!activityId && !productId) throw new Error('用法: xcart user-task list --activity <id> | --product <id>');
      const qs = activityId ? `activityId=${encodeURIComponent(activityId)}` : `productId=${encodeURIComponent(productId!)}`;
      const data = await api(`/api/user-tasks?${qs}`);
      const rows = (Array.isArray(data) ? data : []).map((t) => ({
        id: t.id, activity: t.activity_id, name: t.name, order: t.order,
      }));
      console.log(render(rows, ctx.format));
      break;
    }
    case 'create': {
      const body: Record<string, unknown> = {
        activityId: req(f, 'activity'),
        name: req(f, 'name'),
        description: opt(f, 'description') ?? '',
      };
      const order = opt(f, 'order'); if (order !== undefined) Object.assign(body, { order: Number(order) });
      const prov = opt(f, 'provenance'); if (prov) body.provenance = prov;
      const data = await api('/api/user-tasks', 'POST', body);
      console.log(render(data, ctx.format));
      break;
    }
    case 'update': {
      const id = reqId(ctx.positional.slice(1), 'user-task update');
      const body: Record<string, unknown> = {};
      const name = opt(f, 'name'); if (name !== undefined) body.name = name;
      const desc = opt(f, 'description'); if (desc !== undefined) body.description = desc;
      const order = opt(f, 'order'); if (order !== undefined) body.order = Number(order);
      const data = await api(`/api/user-tasks/${id}`, 'PATCH', body);
      console.log(render(data, ctx.format));
      break;
    }
    case 'delete': {
      const id = reqId(ctx.positional.slice(1), 'user-task delete');
      const res = await api(`/api/user-tasks/${id}`, 'DELETE');
      console.log(render(res, ctx.format));
      break;
    }
    default: throw new Error(`未知子命令: user-task ${sub ?? ''}\n\n${helpText()}`);
  }
}

// ---------- story ----------
async function cmdStory(ctx: Ctx): Promise<void> {
  const sub = ctx.positional[0];
  const f = ctx.flags;
  switch (sub) {
    case 'list': {
      const activityId = opt(f, 'activity', 'journey');
      if (!activityId) throw new Error('用法: xcart story list --activity <id>');
      const data = await api(`/api/stories?activityId=${encodeURIComponent(activityId)}`);
      const rows = (Array.isArray(data) ? data : []).map((s) => ({
        id: s.id, title: s.title, priority: s.priority, status: s.status ?? '', estimation: s.estimation, milestone: s.milestone_id ?? '',
      }));
      console.log(render(rows, ctx.format));
      break;
    }
    case 'info': {
      const id = reqId(ctx.positional.slice(1), 'story info');
      const data = await api(`/api/stories/${id}`);
      // 同 task info：不存在的 id 返回 null，此前取 data.activity_id 直接抛裸 JS 错误
      if (!isObj(data)) throw new Error(`故事不存在: ${id}`);
      const tasks = await api(`/api/dev-tasks?storyId=${encodeURIComponent(id)}`).catch(() => []);
      const architecture = await fetchArchitectureContext(
        data.activity_id ? await productIdOfActivity(data.activity_id) : null,
        data.affected_modules,
        data.milestone_id ?? null
      );
      const out = { ...data, tasks: Array.isArray(tasks) ? tasks : [], ...architecture };
      console.log(render(out, ctx.format === 'table' ? 'json' : ctx.format));
      break;
    }
    case 'create': {
      const body: Record<string, unknown> = {
        activityId: req(f, 'activity', 'journey'),
        title: req(f, 'title'),
      };
      const desc = opt(f, 'description'); if (desc !== undefined) body.description = desc;
      body.priority = opt(f, 'priority') ?? 'medium';
      const est = opt(f, 'estimation'); if (est !== undefined) body.estimation = Number(est);
      const ac = splitList(opt(f, 'ac', 'acceptance')); if (ac) body.acceptanceCriteria = ac;
      const tags = splitList(opt(f, 'tags')); if (tags) body.tags = tags;
      // 拆解纪律要求标注影响模块（skills/xcart-story-breakdown:44），但此前只有
      // update 分支解析它——等于把该纪律挂在一个不存在的开关上
      const affected = splitList(opt(f, 'affected-modules', 'modules')); if (affected) body.affectedModules = affected;
      const prov = opt(f, 'provenance'); if (prov) body.provenance = prov;
      // create 即可挂步骤/版本（正向推演：先声明步骤再放故事）。服务端 createStorySchema
      // 已支持，此前 CLI 未暴露 → Agent 只能 create 后再 PATCH，多一次往返且容易漏。
      const ut = opt(f, 'user-task'); if (ut !== undefined) body.userTaskId = ut === 'none' ? null : ut;
      const ms = opt(f, 'milestone'); if (ms !== undefined) body.milestoneId = ms === 'none' ? null : ms;
      const data = await api('/api/stories', 'POST', body);
      console.log(render(data, ctx.format));
      break;
    }
    case 'update': {
      const id = reqId(ctx.positional.slice(1), 'story update');
      const body: Record<string, unknown> = {};
      const title = opt(f, 'title'); if (title !== undefined) body.title = title;
      const desc = opt(f, 'description'); if (desc !== undefined) body.description = desc;
      const priority = opt(f, 'priority'); if (priority !== undefined) body.priority = priority;
      const est = opt(f, 'estimation'); if (est !== undefined) body.estimation = Number(est);
      const ac = splitList(opt(f, 'ac', 'acceptance')); if (ac) body.acceptanceCriteria = ac;
      const tags = splitList(opt(f, 'tags')); if (tags) body.tags = tags;
      const affected = splitList(opt(f, 'affected-modules', 'modules')); if (affected) body.affectedModules = affected;
      // --activity 是 help 与 skill 宣传的主名，journey 是 deprecated alias；
      // 此前只读 journey，导致 `story update --activity A2` 送空 body（静默不移动）
      const activity = opt(f, 'activity', 'journey');
      // activity_id 是故事的**地图列归属，必填**（story-map-redesign §3.2）。
      // 解挂会让故事及其研发任务从所有视图消失（domain-model §6.2 记录的正是这种
      // 「意图断裂」缺陷，不是可用特性）——故明确拒绝，而不是把 null 透传给服务端
      // 换回一个不解释原因的 Zod 400。
      if (activity === 'none') {
        throw new Error(
          '故事必须归属一个用户活动（activity_id 必填）：解挂会让它及其研发任务从所有视图消失。' +
          '如需换列请给出目标活动 id（xcart story update <id> --activity <activityId>）。'
        );
      }
      if (activity !== undefined) body.activityId = activity;
      const milestone = opt(f, 'milestone');
      if (milestone !== undefined) body.milestoneId = milestone === 'none' ? null : milestone;
      const userTask = opt(f, 'user-task');
      if (userTask !== undefined) body.userTaskId = userTask === 'none' ? null : userTask;
      if (opt(f, 'status') !== undefined) {
        throw new Error('story update 不支持 --status；请使用 xcart story status <id> <status> [--reason]。');
      }
      const data = await api(`/api/stories/${id}`, 'PATCH', body);
      console.log(render(data, ctx.format));
      break;
    }
    case 'status': {
      const id = reqId(ctx.positional.slice(1), 'story status <id> <status>');
      const status = ctx.positional[2];
      if (!status) throw new Error('用法: xcart story status <id> <status> [--reason]');
      if (status === 'cancelled' && !opt(f, 'reason')) {
        throw new Error('取消（cancelled）必须提供 --reason（记录放弃依据）');
      }
      const res = await api(`/api/stories/${id}/status`, 'POST', { status, reason: opt(f, 'reason') });
      console.log(render(res, ctx.format));
      break;
    }
    case 'move': {
      const id = reqId(ctx.positional.slice(1), 'story move');
      const activityId = ctx.positional[2];
      if (!activityId) throw new Error('用法: xcart story move <storyId> <activityId>');
      const res = await api(`/api/stories/${id}`, 'PATCH', { activityId });
      console.log(render(res, ctx.format));
      break;
    }
    case 'delete': {
      const id = reqId(ctx.positional.slice(1), 'story delete');
      const res = await api(`/api/stories/${id}`, 'DELETE');
      console.log(render(res, ctx.format));
      break;
    }
    case 'bulk-create': {
      const activityId = req(f, 'activity', 'journey');
      const file = req(f, 'file');
      const items: unknown[] = JSON.parse((await import('node:fs')).readFileSync(file, 'utf-8'));
      const created: unknown[] = [];
      for (const it of items) {
        if (!isObj(it) || typeof it.title !== 'string') throw new Error(`bulk-create 文件条目需含 title: ${JSON.stringify(it)}`);
        const res = await api('/api/stories', 'POST', {
          activityId,
          title: it.title,
          description: it.description ?? '',
          priority: it.priority ?? 'medium',
          estimation: it.estimation ?? 0,
          acceptanceCriteria: it.acceptance_criteria ?? it.acceptanceCriteria ?? [],
          tags: it.tags ?? [],
        });
        created.push(res);
      }
      console.log(render({ created: created.length, items: created }, ctx.format));
      break;
    }
    default: throw new Error(`未知子命令: story ${sub ?? ''}\n\n${helpText()}`);
  }
}

// ---------- task ----------
async function cmdDevTask(ctx: Ctx): Promise<void> {
  const sub = ctx.positional[0];
  const f = ctx.flags;
  switch (sub) {
    case 'list': {
      // 三种检索路径：--story（故事锚定）/ --module-id（模块锚定，§2.5）/ --product（全部）
      const storyId = opt(f, 'story', 'storyId');
      const productId = opt(f, 'product', 'project');
      const moduleId = opt(f, 'module-id', 'moduleId');
      if (!storyId && !productId && !moduleId) {
        throw new Error('用法: xcart dev-task list --story <id> | --product <id> | --module-id <slug>');
      }
      const params = new URLSearchParams();
      if (productId) params.set('productId', productId);
      if (moduleId) params.set('moduleId', moduleId);
      const data = productId || moduleId
        ? await api(`/api/dev-tasks/all?${params}`)
        : await api(`/api/dev-tasks?storyId=${encodeURIComponent(storyId!)}`);
      const rows = (Array.isArray(data) ? data : []).map((t) => ({
        id: t.id, title: t.title, priority: t.priority, status: t.status,
        estimation: t.estimation, assignee: t.assignee ?? '',
        anchor: t.story_id ? `story:${t.story_id}` : (t.module_id ? `module:${t.module_id}` : '-'),
      }));
      console.log(render(rows, ctx.format));
      break;
    }
    case 'info': {
      const id = reqId(ctx.positional.slice(1), 'task info');
      const data = await api(`/api/dev-tasks/${id}`);
      // 不存在的 id 时服务端返回 null（200），此前直接取 data.affected_modules →
      // 抛「null is not an object」这种裸 JS 错误，看不出是 id 写错还是系统故障。
      if (!isObj(data)) throw new Error(`任务不存在: ${id}`);
      // §4：scope 优先取任务自身 affected_modules，缺失时回落到所属故事（task 可只挂 module_id）
      let scope = Array.isArray(data.affected_modules) && data.affected_modules.length
        ? data.affected_modules
        : null;
      let milestoneId: string | null = null;
      let productId: string | null = data.product_id ?? null;
      if (data.story_id) {
        const story = await api(`/api/stories/${encodeURIComponent(data.story_id)}`).catch(() => null);
        if (isObj(story)) {
          if (!scope && Array.isArray(story.affected_modules) && story.affected_modules.length) {
            scope = story.affected_modules;
          }
          milestoneId = story.milestone_id ?? null;
          if (!productId && story.activity_id) productId = await productIdOfActivity(story.activity_id);
        }
      }
      if (!scope && data.module_id) scope = [data.module_id];
      const architecture = await fetchArchitectureContext(productId, scope, milestoneId);
      const out = { ...data, ...architecture };
      console.log(render(out, ctx.format === 'table' ? 'json' : ctx.format));
      break;
    }
    case 'create': {
      // 两种锚定（domain-model §2.5）：① --story（有用户价值的工作项）
      // ② --product + --module-id（工程治理类：重构/技术债，不编入故事地图）
      const story = opt(f, 'story', 'storyId');
      const product = opt(f, 'product', 'project');
      const moduleId = opt(f, 'module-id', 'moduleId');
      if (!story && !(product && moduleId)) {
        throw new Error(
          '用法: xcart task create --story <storyId> … ' +
          '| --product <productId> --module-id <slug> …（工程治理类任务，story_id 为空）'
        );
      }
      const body: Record<string, unknown> = {
        title: req(f, 'title'),
        description: opt(f, 'description') ?? '',
        priority: opt(f, 'priority') ?? 'P2',
        estimation: Number(opt(f, 'estimation') ?? '0'),
      };
      if (story) body.storyId = story;
      if (product) body.productId = product;
      if (moduleId) body.moduleId = moduleId;
      const deps = splitList(opt(f, 'deps', 'dependencies')); if (deps) body.dependencies = deps;
      const tags = splitList(opt(f, 'tags')); if (tags) body.tags = tags;
      const data = await api('/api/dev-tasks', 'POST', body);
      console.log(render(data, ctx.format));
      break;
    }
    case 'update': {
      const id = reqId(ctx.positional.slice(1), 'task update');
      const body: Record<string, unknown> = {};
      const title = opt(f, 'title'); if (title !== undefined) body.title = title;
      const desc = opt(f, 'description'); if (desc !== undefined) body.description = desc;
      const priority = opt(f, 'priority'); if (priority !== undefined) body.priority = priority;
      const est = opt(f, 'estimation'); if (est !== undefined) body.estimation = Number(est);
      const deps = opt(f, 'deps');
      if (deps !== undefined) body.dependencies = splitList(deps);
      const affected = splitList(opt(f, 'affected-modules', 'modules')); if (affected) body.affectedModules = affected;
      // 模块主锚（工程治理类）：与 affected_modules 不同——那是影响面标注，这是唯一主锚
      const moduleId = opt(f, 'module-id', 'moduleId'); if (moduleId !== undefined) body.moduleId = moduleId;
      const productId = opt(f, 'product', 'project'); if (productId !== undefined) body.productId = productId;
      const storyId = opt(f, 'story'); if (storyId !== undefined) body.storyId = storyId === 'none' ? null : storyId;
      // 解挂 story 后产品归属只剩 product_id：若它为空，任务会从**所有**产品视图
      // （next / summary / overview / /all?productId=）消失——静默变孤儿。
      // 与 create 的两种锚定要求对齐：要么挂 story，要么给出 product（工程治理类再带 module）。
      if (storyId === 'none' && productId === undefined) {
        const current = await api(`/api/dev-tasks/${id}`).catch(() => null);
        if (isObj(current) && !current.product_id) {
          throw new Error(
            `解挂 story 会让 ${id} 失去产品归属（product_id 为空），它将从所有产品视图中消失。` +
            `请同时给出 --product <productId>（工程治理类建议再带 --module-id <slug>）。`
          );
        }
      }
      const assignee = opt(f, 'assignee'); if (assignee !== undefined) body.assignee = assignee;
      if (opt(f, 'status') !== undefined) {
        throw new Error('task update 不支持 --status；初始认领请使用 xcart task claim <id> --reason "<开始依据>" [--agent-id <id> --session-id <id>]，其他流转使用 xcart task status <id> <status> [--expected-status <s>] [--reason]。');
      }
      const data = await api(`/api/dev-tasks/${id}`, 'PATCH', body);
      console.log(render(data, ctx.format));
      break;
    }
    case 'status': {
      const id = reqId(ctx.positional.slice(1), 'task status <id> <status>');
      const status = ctx.positional[2];
      if (!status) throw new Error('用法: xcart task status <id> <status> [--expected-status <s>] [--reason]');
      if (status === 'cancelled' && !opt(f, 'reason')) {
        throw new Error('取消（cancelled）必须提供 --reason（记录放弃依据）');
      }
      const body: Record<string, unknown> = { status, reason: opt(f, 'reason') };
      const expected = opt(f, 'expected-status');
      if (expected !== undefined) body.expected_status = expected;
      try {
        const res = await api(`/api/dev-tasks/${id}/status`, 'POST', body);
        console.log(render(res, ctx.format));
      } catch (e) {
        if (e instanceof Error && e.message.includes('409')) {
          throw new Error(
            `状态冲突（409）：任务已被并发修改，expected_status=${expected} 不匹配当前状态。` +
            `请重新 task info ${id} 读取当前状态后再试；Agent 勿盲目重试（会掩盖并发认领）。`
          );
        }
        throw e;
      }
      break;
    }
    case "claim": {
      const id = reqId(ctx.positional.slice(1), "task claim");
      const reason = req(f, "reason");
      try {
        const agentId = (opt(f, "agent-id") ?? process.env.XCART_AGENT_ID)?.trim();
        const sessionId = (opt(f, "session-id") ?? process.env.XCART_SESSION_ID)?.trim();
        if ((agentId !== undefined || sessionId !== undefined) && (!agentId || !sessionId)) {
          throw new Error(
            "Agent 认领必须同时提供非空 --agent-id 与 --session-id（或 XCART_AGENT_ID / XCART_SESSION_ID）",
          );
        }
        const res = await api(`/api/dev-tasks/${id}/claim`, "POST", {
          reason,
          ...(agentId && sessionId ? { agentId, sessionId } : {}),
        });
        if (!agentId) console.error("提示：未记录 Agent／会话身份，此任务不会进入并行工作台。");
        console.log(render(res, ctx.format));
      } catch (e) {
        if (e instanceof Error && e.message.includes("409")) {
          throw new Error(
            `认领冲突（409）：任务不是 todo，或仍有未完成依赖。` +
              `请重新 task info ${id} 确认状态和依赖；Agent 勿盲目重试。`,
          );
        }
        throw e;
      }
      break;
    }
    case 'delete': {
      const id = reqId(ctx.positional.slice(1), 'task delete');
      await api(`/api/dev-tasks/${id}`, 'DELETE');
      console.log(render({ success: true, id }, ctx.format));
      break;
    }
    case 'next': {
      const productId = req(f, 'product', 'project');
      const params = new URLSearchParams({ productId });
      const assignee = opt(f, 'assignee');
      if (assignee !== undefined) params.set('assignee', assignee);
      const data = await api(`/api/dev-tasks/next?${params}`);
      console.log(render(data, ctx.format === 'table' ? 'json' : ctx.format));
      break;
    }
    case 'summary': {
      const productId = req(f, 'product', 'project');
      // 任务计数以 `/all`（repo 全量）为权威：深树看不到模块锚定任务
      // （story_id=null，domain-model §2.5），曾致统计系统性偏低。
      // 故事计数仍走深树（故事必然挂在活动下，深树完备）。
      const proj = await api(`/api/products/${productId}`);
      // 与 context export / overview 对齐：不存在的产品此前直接进 summarizeTree，
      // 在 proj.user_activities 处抛裸 JS 错误（统计类命令应先给可读提示）
      if (!isObj(proj) || !proj.id) throw new Error(`项目不存在: ${productId}`);
      const all = await api(`/api/dev-tasks/all?productId=${encodeURIComponent(productId)}`);
      const tasks: Array<Record<string, unknown>> = Array.isArray(all) ? all : [];
      const { storyCount, doneStories, storyStatus, taskStatus } =
        summarizeTree(proj as Record<string, unknown>, tasks);
      // 其中不挂 story 的（工程治理类）单列——故事地图看不到它们，混在一起会让人以为漏了数据
      const moduleAnchored = tasks.filter((t) => t.story_id === null).length;
      const summary = {
        product_id: productId,
        stories: storyCount,
        done_stories: doneStories,
        story_status: storyStatus,
        total: tasks.length,
        by_status: {
          backlog: taskStatus.backlog ?? 0,
          todo: taskStatus.todo ?? 0,
          in_progress: taskStatus.in_progress ?? 0,
          in_review: taskStatus.in_review ?? 0,
          testing: taskStatus.testing ?? 0,
          done: taskStatus.done ?? 0,
          cancelled: taskStatus.cancelled ?? 0,
        },
        module_anchored: moduleAnchored,
        done_ratio: tasks.length
          ? Math.round(((taskStatus.done ?? 0) / tasks.length) * 100)
          : 0,
      };
      console.log(render(summary, ctx.format === 'table' ? 'json' : ctx.format));
      break;
    }
    case 'bulk-create': {
      // 与 create 一致支持两种锚定：--story 或 --product + --module-id
      const storyId = opt(f, 'story', 'storyId');
      const productId = opt(f, 'product', 'project');
      const moduleId = opt(f, 'module-id', 'moduleId');
      if (!storyId && !(productId && moduleId)) {
        throw new Error(
          '用法: xcart task bulk-create --story <storyId> --file tasks.json ' +
          '| --product <productId> --module-id <slug> --file tasks.json'
        );
      }
      const file = req(f, 'file');
      const items: unknown[] = JSON.parse((await import('node:fs')).readFileSync(file, 'utf-8'));
      const created: unknown[] = [];
      for (const it of items) {
        if (!isObj(it) || typeof it.title !== 'string') throw new Error(`bulk-create 文件条目需含 title: ${JSON.stringify(it)}`);
        const res = await api('/api/dev-tasks', 'POST', {
          ...(storyId ? { storyId } : {}),
          ...(productId ? { productId } : {}),
          ...(moduleId ? { moduleId } : {}),
          title: it.title,
          description: it.description ?? '',
          priority: it.priority ?? 'P2',
          estimation: Number(it.estimation ?? 0),
          dependencies: it.dependencies ?? [],
          tags: it.tags ?? [],
        });
        created.push(res);
      }
      console.log(render({ created: created.length, items: created }, ctx.format));
      break;
    }
    default: throw new Error(`未知子命令: task ${sub ?? ''}\n\n${helpText()}`);
  }
}

// ---------- milestone ----------
async function cmdMilestone(ctx: Ctx): Promise<void> {
  const sub = ctx.positional[0];
  const f = ctx.flags;
  switch (sub) {
    case 'list': {
      const productId = req(f, 'product', 'project');
      const data = await api(`/api/milestones?productId=${encodeURIComponent(productId)}`);
      const rows = (Array.isArray(data) ? data : []).map((m) => ({
        id: m.id, name: m.name, status: m.status, goal: m.goal ?? '', target_date: m.target_date ?? '',
      }));
      console.log(render(rows, ctx.format));
      break;
    }
    case 'info': {
      // 里程碑详情 + 锚定的 ADR + 该版本交付时刻的宪法摘要（§3.7/§5）。
      // 权威方向是 ADR → milestone（adr_records.milestone_id）：milestone.adr_id 已作为死列删除
      // （domain-model.md §6.5），故此处按「哪些 ADR 锚定在本版本」反查，不读里程碑上的字段。
      const id = reqId(ctx.positional.slice(1), 'milestone info');
      const productId = req(f, 'product', 'project');
      const milestones = await api(`/api/milestones?productId=${encodeURIComponent(productId)}`).catch(() => []);
      const milestone = (Array.isArray(milestones) ? milestones : []).find((m) => m.id === id);
      if (!milestone) {
        throw new Error(`未找到版本 ${id}（产品 ${productId}）`);
      }
      const adrs = await api(`/api/adr-records?productId=${encodeURIComponent(milestone.product_id)}`).catch(() => []);
      const anchored = (Array.isArray(adrs) ? adrs : []).filter((a) => a?.milestone_id === id);
      let constitution: unknown = null;
      if (anchored.length > 0) {
        constitution = await api(
          `/api/adr-records/as-of-milestone?milestoneId=${encodeURIComponent(id)}`
        ).catch(() => null);
      }
      const out = {
        ...milestone,
        anchored_adrs: anchored.map((a) => ({ id: a.id, title: a.title, status: a.status, seq: a.seq })),
        // 未锚定 ADR 时不展示宪法（明确的未关联状态，不是错误）——见 TASK-532
        constitution_as_of: isObj(constitution)
          ? {
              tech_stack_count: (constitution.tech_stack ?? []).length,
              principles_count: (constitution.architecture_principles ?? []).length,
              modules_count: (constitution.modules ?? []).length,
            }
          : null,
      };
      console.log(render(out, ctx.format === 'table' ? 'json' : ctx.format));
      break;
    }
    case 'create': {
      const body: Record<string, unknown> = {
        product_id: req(f, 'product', 'project'),
        name: req(f, 'name'),
      };
      const goal = opt(f, 'goal'); if (goal !== undefined) body.goal = goal;
      const date = opt(f, 'date', 'target-date'); if (date !== undefined) body.target_date = date;
      const status = opt(f, 'status'); if (status !== undefined) body.status = status;
      const prov = opt(f, 'provenance'); if (prov) body.provenance = prov;
      const data = await api('/api/milestones', 'POST', body);
      console.log(render(data, ctx.format));
      break;
    }
    case 'update': {
      const id = reqId(ctx.positional.slice(1), 'milestone update');
      const body: Record<string, unknown> = {};
      const name = opt(f, 'name'); if (name !== undefined) body.name = name;
      const goal = opt(f, 'goal'); if (goal !== undefined) body.goal = goal;
      const date = opt(f, 'date', 'target-date'); if (date !== undefined) body.target_date = date === 'none' ? null : date;
      const status = opt(f, 'status'); if (status !== undefined) body.status = status;
      const reason = opt(f, 'reason'); if (reason !== undefined) body.reason = reason;
      const data = await api(`/api/milestones/${id}`, 'PATCH', body);
      console.log(render(data, ctx.format));
      break;
    }
    case 'delete': {
      const id = reqId(ctx.positional.slice(1), 'milestone delete');
      const res = await api(`/api/milestones/${id}`, 'DELETE');
      console.log(render(res, ctx.format));
      break;
    }
    default: throw new Error(`未知子命令: milestone ${sub ?? ''}\n\n${helpText()}`);
  }
}

// ---------- module（系统模块目录）----------
/** 模块身份是 (产品, slug)：detail/update/delete 需 --product 定位（slug 仅产品内唯一） */
async function cmdModule(ctx: Ctx): Promise<void> {
  const sub = ctx.positional[0];
  const f = ctx.flags;
  switch (sub) {
    case 'list': {
      const productId = req(f, 'product', 'project');
      const data = await api(`/api/system-modules?productId=${encodeURIComponent(productId)}`);
      const rows = (Array.isArray(data) ? data : []).map((m) => ({
        id: m.id, name: m.name, path: m.path ?? '', depends_on: (m.depends_on ?? []).join(','),
      }));
      console.log(render(rows, ctx.format));
      break;
    }
    case 'info': {
      const productId = req(f, 'product', 'project');
      const id = reqId(ctx.positional.slice(1), 'module info');
      const data = await api(`/api/system-modules/${id}?productId=${encodeURIComponent(productId)}`);
      console.log(render(data, ctx.format));
      break;
    }
    case 'create': {
      const productId = req(f, 'product', 'project');
      const id = req(f, 'id');
      const body: Record<string, unknown> = {
        id,
        product_id: productId,
        name: req(f, 'name'),
      };
      const pathOpt = opt(f, 'path'); if (pathOpt !== undefined) body.path = pathOpt;
      const resp = opt(f, 'responsibility'); if (resp !== undefined) body.responsibility = resp;
      const deps = splitList(opt(f, 'depends-on')); if (deps !== undefined) body.depends_on = deps;
      const prov = opt(f, 'provenance'); if (prov) body.provenance = prov;
      const data = await api(`/api/system-modules/${id}`, 'PUT', body);
      console.log(render(data, ctx.format));
      break;
    }
    case 'update': {
      const productId = req(f, 'product', 'project');
      const id = reqId(ctx.positional.slice(1), 'module update');
      const body: Record<string, unknown> = {};
      const name = opt(f, 'name'); if (name !== undefined) body.name = name;
      const pathOpt = opt(f, 'path'); if (pathOpt !== undefined) body.path = pathOpt;
      const resp = opt(f, 'responsibility'); if (resp !== undefined) body.responsibility = resp;
      const deps = splitList(opt(f, 'depends-on')); if (deps !== undefined) body.dependsOn = deps;
      const prov = opt(f, 'provenance'); if (prov !== undefined) body.provenance = prov;
      const data = await api(`/api/system-modules/${id}?productId=${encodeURIComponent(productId)}`, 'PATCH', body);
      console.log(render(data, ctx.format));
      break;
    }
    case 'delete': {
      const productId = req(f, 'product', 'project');
      const id = reqId(ctx.positional.slice(1), 'module delete');
      const res = await api(`/api/system-modules/${id}?productId=${encodeURIComponent(productId)}`, 'DELETE');
      console.log(render(res, ctx.format));
      break;
    }
    default: throw new Error(`未知子命令: module ${sub ?? ''}\n\n${helpText()}`);
  }
}

// ---------- adr（技术宪法 / ADR）----------
/** 渲染折叠后的当前态（§3.3 投影）：tech_stack / architecture_principles / modules 三节 */
function renderConstitution(data: unknown, fmt: Format): void {
  if (fmt === 'json' || !isObj(data)) {
    console.log(render(data, 'json'));
    return;
  }
  const arr = (v: unknown): Record<string, any>[] => (Array.isArray(v) ? (v as Record<string, any>[]) : []);
  const sections: Array<[string, Record<string, unknown>[]]> = [
    ['技术栈 (tech_stack)', arr(data.tech_stack).map((t) => ({
      id: t.id, layer: t.layer, choice: t.choice, version: t.version ?? '', rationale: t.rationale ?? '',
    }))],
    ['架构原则 (architecture_principles)', arr(data.architecture_principles).map((p) => ({
      id: p.id, strength: p.strength, statement: p.statement, modules: (p.module_ids ?? []).join(','), rationale: p.rationale ?? '',
    }))],
    ['模块目录 (modules)', arr(data.modules).map((m) => ({
      id: m.id, name: m.name, path: m.path, responsibility: m.responsibility ?? '', depends_on: (m.depends_on ?? []).join(','),
    }))],
  ];
  for (const [title, rows] of sections) {
    console.log(fmt === 'markdown' ? `### ${title}` : title);
    console.log(render(rows, fmt));
    console.log('');
  }
}

async function cmdAdr(ctx: Ctx): Promise<void> {
  const sub = ctx.positional[0];
  const f = ctx.flags;
  switch (sub) {
    case "create": {
      const body: Record<string, unknown> = {
        product_id: req(f, "product", "project"),
        title: req(f, "title"),
        context: req(f, "context"),
        decision: req(f, "decision"),
      };
      const consequences = opt(f, "consequences");
      if (consequences !== undefined) body.consequences = consequences;
      const alternatives = opt(f, "alternatives");
      if (alternatives !== undefined) body.alternatives_considered = alternatives;
      const revises = opt(f, "revises");
      if (revises) body.revises = revises;
      const supersedes = opt(f, "supersedes");
      if (supersedes !== undefined) body.supersedes = supersedes;
      const milestone = opt(f, "milestone");
      if (milestone !== undefined) body.milestone_id = milestone;
      const modules = splitList(opt(f, "modules"));
      if (modules) body.module_ids = modules;
      const status = opt(f, "status");
      if (status !== undefined) body.status = status;
      const file = opt(f, "file");
      if (file !== undefined) body.changes = JSON.parse(readFileSync(file, "utf-8"));
      const prov = opt(f, "provenance");
      if (prov) body.provenance = prov;
      const data = await api("/api/adr-records", "POST", body);
      console.log(render(data, ctx.format));
      break;
    }
    case "list": {
      const productId = req(f, "product", "project");
      const data = await api(`/api/adr-records?productId=${encodeURIComponent(productId)}`);
      const rows = (Array.isArray(data) ? data : []).map((r) => ({
        id: r.id,
        seq: r.seq,
        status: r.status,
        title: r.title,
        revises: r.revises,
        revised_by: r.revised_by,
      }));
      console.log(render(rows, ctx.format));
      break;
    }
    case "show": {
      const id = reqId(ctx.positional.slice(1), "adr show");
      const data = await api(`/api/adr-records/${id}`);
      console.log(render(data, ctx.format === "table" ? "json" : ctx.format));
      break;
    }
    case "review": {
      const id = reqId(ctx.positional.slice(1), "adr review");
      const data = await api(`/api/adr-records/${id}/review`);
      if (!isObj(data)) throw new Error(`ADR 不存在: ${id}`);
      console.log(render(data, ctx.format === "table" ? "json" : ctx.format));
      break;
    }
    case "comment":
    case "reply":
    case "resolve": {
      const id = reqId(ctx.positional.slice(1), `adr ${sub}`);
      const body = {
        kind: sub === "comment" ? "comment" : sub,
        body: req(f, sub === "resolve" ? "reason" : "body"),
        ...(sub === "comment"
          ? { target: opt(f, "target"), blocking: opt(f, "blocking") === "true" }
          : { commentId: req(f, "comment") }),
      };
      console.log(render(await api(`/api/adr-records/${id}/review`, "POST", body), ctx.format));
      break;
    }
    case "status": {
      const id = reqId(ctx.positional.slice(1), "adr status <id> <status>");
      const status = ctx.positional[2];
      if (!status) throw new Error("用法: xcart adr status <id> <status> [--reason]");
      // §4.4：升格为 accepted 必须带理由（状态机即权限模型，无法静默自我许可）。
      // 与 task/story 的 cancelled 同类校验——服务端也拦，此处提前给可读提示。
      const reason = opt(f, "reason");
      if (!reason) {
        throw new Error(
          "升格（accepted）必须提供 --reason（记录升格依据）：" +
            `xcart adr status ${id} accepted --reason "<依据>"`,
        );
      }
      const reviewToken = status === "accepted" ? req(f, "review-token") : opt(f, "review-token");
      const res = await api(`/api/adr-records/${id}/status`, "POST", {
        status,
        reason,
        reviewToken,
      });
      console.log(render(res, ctx.format));
      break;
    }
    case "current": {
      const productId = req(f, "product", "project");
      const data = await api(`/api/adr-records/current?productId=${encodeURIComponent(productId)}`);
      renderConstitution(data, ctx.format);
      break;
    }
    case "as-of-milestone": {
      const milestoneId = ctx.positional[1];
      if (!milestoneId) throw new Error("用法: xcart adr as-of-milestone <milestoneId>");
      const data = await api(
        `/api/adr-records/as-of-milestone?milestoneId=${encodeURIComponent(milestoneId)}`,
      );
      renderConstitution(data, ctx.format);
      break;
    }
    default:
      throw new Error(`未知子命令: adr ${sub ?? ""}\n\n${helpText()}`);
  }
}

// ---------- status ----------
async function cmdCtx(ctx: Ctx): Promise<void> {
  const taskId = ctx.positional[0];
  if (!taskId) throw new Error('用法: xcart ctx <taskId>');
  const data = (await api(`/api/ctx/${encodeURIComponent(taskId)}`)) as unknown;
  if (!isObj(data)) throw new Error(`任务上下文不存在: ${taskId}`);
  if ('error' in data && typeof data.error === 'string') throw new Error(data.error);

  const out = data as {
    task: { id: string; title: string; description: string; status: string; priority: string; tags: string[]; story_id: string | null; module_id: string | null; product_id: string | null };
    story: { id: string; title: string; status: string; priority: string; acceptance_criteria: string[]; milestone_id: string | null } | null;
    modules: Array<{ id: string; name: string; responsibility: string; path: string; depends_on: string[]; depended_by: string[] }>;
    principles: Array<{ id: string; statement: string; strength: string; module_ids: string[] }>;
    dependencies: { upstream: Array<{ id: string; title: string; status: string; done: boolean }>; downstream: Array<{ id: string; title: string; status: string }> };
    siblings: Array<{ id: string; title: string; status: string }>;
    ledger: Array<{ entity_id: string; previous_status: string; new_status: string; reason: string | null; changed_by: string | null; changed_at: string }>;
  };

  const lines: string[] = [];
  lines.push(`# 任务上下文：${out.task.id}`);
  lines.push('');
  lines.push(`**${out.task.title}**`);
  lines.push('');
  lines.push(`- 状态: ${out.task.status} | 优先级: ${out.task.priority} | 锚定: ${out.task.module_id ?? (out.task.story_id ? `story:${out.task.story_id}` : '无')}`);
  if (out.task.tags.length) lines.push(`- 标签: ${out.task.tags.join(', ')}`);
  if (out.task.description) { lines.push(''); lines.push(out.task.description); }

  lines.push('');
  lines.push('## 意图（做到什么算对）');
  if (out.story) {
    lines.push(`- ${out.story.id} [${out.story.status}] ${out.story.title}`);
    if (out.story.acceptance_criteria.length) {
      lines.push('- 验收标准:');
      for (const ac of out.story.acceptance_criteria) lines.push(`  - ${typeof ac === 'string' ? ac : JSON.stringify(ac)}`);
    }
  } else {
    lines.push('-（无 story 锚定：工程治理类任务，对照下方模块职责）');
  }

  lines.push('');
  lines.push('## 结构与规矩（怎么做才合规）');
  for (const m of out.modules) {
    lines.push(`- **${m.id}** ${m.name}（${m.path}）`);
    if (m.responsibility) lines.push(`  职责: ${m.responsibility}`);
    if (m.depends_on.length) lines.push(`  依赖: ${m.depends_on.join(', ')}`);
    if (m.depended_by.length) lines.push(`  被依赖: ${m.depended_by.join(', ')}`);
  }
  if (out.principles.length) {
    lines.push('- 架构原则:');
    for (const p of out.principles) {
      lines.push(`  - [${p.strength}] ${p.statement}${p.module_ids.length ? `（生效范围: ${p.module_ids.join(', ')}）` : '（全局）'}`);
    }
  } else {
    lines.push('-（涉事模块暂无生效的架构原则）');
  }

  lines.push('');
  lines.push('## 实现（依赖与兄弟）');
  const blocked = out.dependencies.upstream.filter((d) => !d.done);
  if (out.dependencies.upstream.length) {
    lines.push(`- 上游依赖: ${out.dependencies.upstream.map((d) => `${d.id}[${d.status}]${d.done ? '' : ' ⚠未完成'}`).join(', ')}`);
    if (blocked.length) lines.push(`- ⚠ ${blocked.length} 条上游未完成，动工前先确认`);
  } else {
    lines.push('- 无上游依赖');
  }
  if (out.dependencies.downstream.length) {
    lines.push(`- 下游（依赖本任务）: ${out.dependencies.downstream.map((d) => `${d.id}[${d.status}]`).join(', ')}`);
  }
  if (out.siblings.length) {
    lines.push(`- 同模块兄弟: ${out.siblings.slice(0, 6).map((s) => `${s.id}[${s.status}]`).join(', ')}${out.siblings.length > 6 ? ` …共 ${out.siblings.length}` : ''}`);
  }

  lines.push('');
  lines.push('## 证据（账本近况）');
  if (out.ledger.length === 0) lines.push('-（无）');
  for (const l of out.ledger) {
    lines.push(`- ${l.changed_at.slice(0, 10)} ${l.entity_id}: ${l.previous_status} → ${l.new_status}${l.reason ? `（${l.reason.slice(0, 60)}）` : ''}`);
  }
  console.log(lines.join('\n'));
}

/**
 * 关系事件的前后快照差异（人类可读）。
 *
 * 只比较可能变化的字段（身份字段创建后固定）：状态、描述、依据、来源。
 * created 事件没有前态，直接展示当前值摘要。
 */
function diffSnapshot(previous: unknown, current: unknown): string {
  const cur = isObj(current) ? current : {};
  const prev = isObj(previous) ? previous : null;
  if (!prev) {
    return `新建 status=${String(cur.status ?? '')} kind=${String(cur.kind ?? '')} name=${String(cur.name ?? '')}`;
  }
  const fields = [
    ['status', '状态'],
    ['description', '描述'],
    ['basis', '依据'],
    ['provenance', '来源'],
  ] as const;
  const parts: string[] = [];
  for (const [key, label] of fields) {
    const before = String(prev[key] ?? '');
    const after = String(cur[key] ?? '');
    if (before !== after) parts.push(`${label}: ${before || '(空)'} → ${after || '(空)'}`);
  }
  return parts.length ? parts.join('; ') : '(无字段变化)';
}

async function cmdStatus(ctx: Ctx): Promise<void> {
  const sub = ctx.positional[0] ?? 'all';
  switch (sub) {
    case 'history': {
      const entityId = opt(ctx.flags, 'entity', 'entityId') ?? ctx.positional[1];
      if (!entityId) throw new Error('用法: xcart status history <entityId>');
      const data = await api(`/api/status-changes?entityId=${encodeURIComponent(entityId)}`);
      if (!Array.isArray(data)) throw new Error(`该实体没有历史记录或读取失败: ${entityId}`);
      /**
       * JSON 原样输出：既有消费者按 snake_case 读 id/entity_id/entity_type/
       * previous_status/new_status/changed_at/changed_by，关系事件还带 action /
       * revision（数字）/ previous / current。任何投影都只属于人类视图——
       * 把 JSON 也改成展示用的扁平列会静默破坏 Agent 解析（revision 还会变字符串）。
       */
      if (ctx.format === 'json') {
        console.log(JSON.stringify(data, null, 2));
        break;
      }
      // 人类视图（table / markdown）：列取自首行，故两条轴在所有行都固定输出，
      // 非关系事件留 '-'——否则非关系行在前时 revision/change 整列被吞掉。
      // JSON 分支已原样返回，此处不涉及数据契约。
      const rows = data.map((entry) => {
        if (!isObj(entry))
          return { at: String(entry), action: '-', status: '-', revision: '-', change: '-', reason: '' };
        const isRelationship = entry.entity_type === 'product_relationship';
        return {
          at: String(entry.changed_at ?? ''),
          action: isRelationship ? String(entry.action ?? '') : '-',
          status: `${String(entry.previous_status ?? '')} → ${String(entry.new_status ?? '')}`,
          revision: isRelationship ? String(entry.revision ?? '') : '-',
          change: isRelationship ? diffSnapshot(entry.previous, entry.current) : '-',
          reason: String(entry.reason ?? ''),
        };
      });
      console.log(render(rows, ctx.format));
      break;
    }
    case 'ratify': {
      // 约束写入的人事追认（§6.7 方案 B）：constraint_written → ratified
      const entityType = ctx.positional[1];
      const entityId = ctx.positional[2];
      const reason = opt(ctx.flags, 'reason');
      if (!entityType || !entityId || !reason) {
        throw new Error(
          '用法: xcart status ratify <story|system_module|user_activity|product|user_task|milestone> <entityId> --reason "理由（必填）"'
        );
      }
      const validTypes = ['story', 'system_module', 'user_activity', 'product', 'user_task', 'milestone'];
      if (!validTypes.includes(entityType)) {
        throw new Error(`非法实体类型: ${entityType}（可选: ${validTypes.join(' | ')}）`);
      }
      await api('/api/status-changes/ratify', 'POST', {
        entityType,
        entityId,
        reason,
        changedBy: opt(ctx.flags, 'by') ?? 'human:cli',
      });
      console.log(`✓ 已追认 ${entityType}/${entityId}`);
      break;
    }
    case 'all': {
      const data = await api('/api/status-changes');
      console.log(render(data, ctx.format));
      break;
    }
    default: throw new Error(`未知子命令: status ${sub ?? ''}\n\n${helpText()}`);
  }
}

/**
 * 约束追溯（§2.3 两分的读路径）：story/module/adr 三入口任选其一，
 * 输出「意图 → 结构 → 规矩 → 实现」链。纯读。
 */
async function cmdTrace(ctx: Ctx): Promise<void> {
  const [kind, id] = ctx.positional;
  if (!kind || !id || !['story', 'module', 'adr'].includes(kind)) {
    throw new Error('用法: xcart trace <story|module|adr> <entityId> [--product <productId>]');
  }
  const param = kind === 'story' ? 'storyId' : kind === 'module' ? 'moduleId' : 'adrId';
  /**
   * 模块身份是**复合键** `(product_id, slug)`：只给 slug 服务端无法解析归属，
   * 会回「entity not found in current workspace」——那看起来像模块不存在，
   * 实际是缺产品键。story/adr 可经父链解析，模块不行，故在此强制要求。
   */
  const productId = opt(ctx.flags, 'product', 'project');
  if (kind === 'module' && !productId) {
    throw new Error(
      'trace module 需要 --product <productId>：模块身份是复合键 (product_id, slug)，'
      + '仅凭 slug 无法确定归属（服务端会按「无法解析」处理）\n'
      + `  用法: xcart trace module ${id} --product <productId>`,
    );
  }
  const query = `${param}=${encodeURIComponent(id)}`
    + (productId ? `&productId=${encodeURIComponent(productId)}` : '');
  const data = (await api(`/api/trace?${query}`)) as unknown;
  if (!isObj(data)) throw new Error(`追溯对象不存在: ${kind} ${id}`);
  if ('error' in data && typeof data.error === 'string') throw new Error(data.error);

  const out = data as {
    entry: { kind: string; id: string };
    product_id: string;
    stories: Array<{ id: string; title: string; status: string; affected_modules: string[] }>;
    modules: Array<{ id: string; name: string }>;
    adrs: Array<{ id: string; title: string; status: string }>;
    tasks: Array<{ id: string; title: string; status: string; story_id: string | null; module_id: string | null }>;
  };

  const lines: string[] = [];
  lines.push(`## 追溯：${kind} ${id}（产品 ${out.product_id}）`);
  lines.push('');
  lines.push('### 用户故事（意图）');
  if (out.stories.length === 0) lines.push('-（无）');
  for (const s of out.stories) {
    const mods = s.affected_modules ?? [];
    lines.push(`- ${s.id} [${s.status}] ${s.title}${mods.length ? `（涉及: ${mods.join(', ')}）` : ''}`);
  }
  lines.push('');
  lines.push('### 系统模块（结构）');
  if (out.modules.length === 0) lines.push('-（无）');
  for (const m of out.modules) lines.push(`- ${m.id}${m.name ? ` ${m.name}` : ''}`);
  lines.push('');
  lines.push('### 架构决策（规矩）');
  if (out.adrs.length === 0) lines.push('-（无）');
  for (const a of out.adrs) lines.push(`- ${a.id} [${a.status}] ${a.title}`);
  lines.push('');
  lines.push('### 研发任务（实现）');
  if (out.tasks.length === 0) lines.push('-（无）');
  for (const t of out.tasks) {
    const anchor = t.story_id ? `story:${t.story_id}` : t.module_id ? `module:${t.module_id}` : '未锚定';
    lines.push(`- ${t.id} [${t.status}] ${t.title}（${anchor}）`);
  }
  console.log(lines.join('\n'));
}

// ---------- context / overview ----------
// 树直读：project API 返回的 user_activities[].stories[].tasks 已含全字段，
// 不再逐 story 发起 N+1 请求（原实现对 41 故事的项目 = 42 次 HTTP）。

type TreeJourney = {
  id?: string; name?: string;
  stories?: Array<{ id?: string; title?: string; description?: string; status?: string;
    priority?: string; estimation?: number;
    /** 故事所属版本（未排期为空/缺省） */
    milestone_id?: string;
    /** 深树字段名是 dev_tasks（product.repository 的映射），非 tasks */
    dev_tasks?: Array<{ status?: string }> }>;
};

/** Aggregate overview stories through the shared PI predictability domain calculation. */
function aggregateByMilestone(activities: TreeJourney[]): {
  byMilestone: Record<string, MilestonePredictability>;
  unassigned: { planned_stories: number; done_stories: number; planned_estimation: number; done_estimation: number };
} {
  return aggregateAssignedMilestonePredictability((function* () {
    for (const activity of activities) {
      yield* activity.stories ?? [];
    }
  })());
}

/**
 * 汇总统计（故事来自项目深树，任务来自 `/all` 全量）。
 *
 * **任务必须外部传入**：深树（user_activities[].stories[].dev_tasks[]）看不到
 * 模块锚定的工程治理任务（story_id=null，domain-model §2.5），只按深树统计会
 * 系统性漏掉它们。故事必然挂在活动下，深树对故事是完备的，故仍从树取。
 */
function summarizeTree(
  proj: Record<string, unknown>,
  tasks: Array<Record<string, unknown>>
): {
  activities: TreeJourney[];
  storyCount: number; doneStories: number;
  taskCount: number; doneTasks: number;
  taskStatus: Record<string, number>;
  storyStatus: Record<string, number>;
  byMilestone: Record<string, MilestonePredictability>;
  unassigned: { planned_stories: number; done_stories: number; planned_estimation: number; done_estimation: number };
} {
  const activities: TreeJourney[] = (Array.isArray(proj.user_activities) ? proj.user_activities : []) as TreeJourney[];
  let storyCount = 0, doneStories = 0;
  const storyStatus: Record<string, number> = {};
  for (const j of activities) {
    for (const s of Array.isArray(j.stories) ? j.stories : []) {
      storyCount++;
      const ss = s.status ?? 'backlog';
      storyStatus[ss] = (storyStatus[ss] ?? 0) + 1;
      if (ss === 'accepted') doneStories++;
    }
  }
  const taskStatus: Record<string, number> = {};
  let doneTasks = 0;
  for (const t of tasks) {
    const ts = String(t.status ?? 'backlog');
    taskStatus[ts] = (taskStatus[ts] ?? 0) + 1;
    if (ts === 'done') doneTasks++;
  }
  const { byMilestone, unassigned } = aggregateByMilestone(activities);
  return {
    activities, storyCount, doneStories,
    taskCount: tasks.length, doneTasks, taskStatus, storyStatus, byMilestone, unassigned,
  };
}

async function cmdContextExport(projectId: string, fmt: Format): Promise<void> {
  // 导出必须是单空间：先在本地确定 scope，缺了就失败（绝不导出全部）
  const scope = requireScope('xcart context export');
  const proj = await api(`/api/products/${projectId}`, 'GET', undefined, { command: 'context export' });
  if (!isObj(proj) || !proj.id) throw new Error(`项目不存在: ${projectId}`);
  /**
   * 纵深防御：服务端已按 header 过滤（跨空间 GET 返回 200 + null），
   * 但如果它返回了别的空间的产品，导出就会串空间。这里再拒绝一次，
   * 错误信息只说「不属于当前工作空间」，不回显对端的空间名或统计。
   */
  if (typeof proj.workspace_id === 'string' && proj.workspace_id !== scope.workspaceId) {
    throw new Error(`产品 ${projectId} 不属于当前工作空间（${scope.workspaceId}）：拒绝导出跨空间上下文`);
  }
  const milestones = await api(`/api/milestones?productId=${encodeURIComponent(projectId)}`).catch(() => []);
  // 技术宪法摘要（容错：无 ADR 时降级空宪法，不得让 context export 整体失败）
  const constitution = await api(`/api/adr-records/current?productId=${encodeURIComponent(projectId)}`).catch(() => ({
    tech_stack: [], architecture_principles: [], modules: [],
  }));
  const constObj = isObj(constitution) ? constitution : { tech_stack: [], architecture_principles: [], modules: [] };
  const all = await api(`/api/dev-tasks/all?productId=${encodeURIComponent(projectId)}`).catch(() => []);
  const allTasks: Array<Record<string, unknown>> = Array.isArray(all) ? all : [];
  const { activities: treeActivities, storyCount, taskCount, doneTasks } = summarizeTree(proj, allTasks);
  const activityBlocks: string[] = [];
  for (const j of treeActivities) {
    const stories = Array.isArray(j.stories) ? j.stories : [];
    const storyBlocks = stories.map((s: Record<string, unknown>) => {
      const devTasks = Array.isArray(s.dev_tasks) ? s.dev_tasks : [];
      return `- [${s.status ?? 'backlog'}] **${s.title}** (${s.id}, priority=${s.priority}, ${s.estimation}h)`
      + (devTasks.length ? ` — ${devTasks.length} 研发任务` : '')
      + `\n  ${(String(s.description ?? '')).split('\n')[0] || ''}`;
    });
    activityBlocks.push(`### ${j.name} (${j.id})\n${storyBlocks.join('\n\n')}`);
  }
  const principleLines = (Array.isArray(constObj.architecture_principles) ? constObj.architecture_principles : [])
    .map((p: Record<string, unknown>) => `- [${p.strength}] ${p.statement} (${p.id})`);
  const moduleLines = (Array.isArray(constObj.modules) ? constObj.modules : [])
    .map((m: Record<string, unknown>) => `- **${m.name}** (${m.id}) — ${m.path}`);
  const techLines = (Array.isArray(constObj.tech_stack) ? constObj.tech_stack : [])
    .map((t: Record<string, unknown>) => `- ${t.choice}（${t.layer}）`);
  const constitutionSection = `## 技术宪法\n
### 技术栈\n${techLines.join('\n') || '-（暂无）'}\n
### 架构原则\n${principleLines.join('\n') || '-（暂无）'}\n
### 模块目录\n${moduleLines.join('\n') || '-（暂无）'}\n`;
  // 模块锚定的工程治理任务不在故事地图里（story_id=null，§2.5）——必须单列，
  // 否则它们只出现在总数里，读者无法定位（「总数 39 但地图上找不到」）
  const governance = allTasks.filter((t) => t.story_id === null);
  const governanceSection = governance.length
    ? `## 工程治理任务（模块锚定，不在故事地图内）\n${
        governance
          .map((t) => `- [${t.status}] **${t.title}** (${t.id}, 模块=${t.module_id ?? '-'}, ${t.estimation ?? 0}h)`)
          .join('\n')
      }\n`
    : '';
  /**
   * 直接产品协作关系（一跳，只含 active 与 planned）。
   *
   * 读取失败必须显式报错：把失败降级为空数组会让 Agent 把「查不到」当成
   * 「没有协作方」，与设计 §6「关系获取失败必须显式报错，不能伪装为空」冲突。
   * retired 不进入导出（通过 `xcart relation list --status retired` / 关系历史查）。
   */
  const relationshipGroups: { active: ProductRelationshipView[]; planned: ProductRelationshipView[] } = {
    active: [],
    planned: [],
  };
  for (const status of ['active', 'planned'] as const) {
    const raw = await api(
      `/api/product-relationships?productId=${encodeURIComponent(projectId)}&status=${status}`,
    );
    if (!Array.isArray(raw))
      throw new Error(`产品关系读取失败（status=${status}）：服务端返回非数组，不能当作「无协作方」`);
    relationshipGroups[status] = raw as ProductRelationshipView[];
  }
  const relationshipLine = (r: ProductRelationshipView) => {
    const outgoing = r.consumer_product_id === projectId;
    const other = outgoing ? r.provider : r.consumer;
    const arrow = outgoing ? `我们 → ${other.name}` : `${other.name} → 我们`;
    return `- [${r.kind}] ${arrow}（${r.name}）依据: ${r.basis || '-'} | 来源: ${r.provenance} | 修订: ${r.revision} | ${r.id}`;
  };
  /**
   * 产品目录五项资料（供外部 LLM 理解这个产品是谁）。
   *
   * 只导出被查询产品自身的一行；技术栈标注来源为 ADR current，空值写「未登记」，
   * 不把未填写当成「没有」。读取失败必须显式报错（与关系节同一口径），
   * 不能静默降级成空资料。
   */
  // 端点返回整目录（一次查询 + ADR 聚合，查询次数固定）；本产品那一行在此本地挑出
  const directory = await api('/api/products/profile-directory');
  const directoryRows = Array.isArray(directory) ? directory : null;
  if (!directoryRows)
    throw new Error('产品目录读取失败：服务端返回非数组，不能当作「未填写」');
  const selfProfile = directoryRows.find((r: Record<string, unknown>) => r.id === projectId) ?? null;
  const profileSection = selfProfile
    ? (() => {
        const profile = isObj(selfProfile.profile) ? selfProfile.profile : {};
        const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v : '未填写');
        const stack = Array.isArray(selfProfile.tech_stack)
          ? selfProfile.tech_stack.filter((t: unknown) => typeof t === 'string')
          : [];
        return `## 产品资料\n
- 英文名: ${text(profile.english_name)}
- 中文名: ${text(profile.chinese_name)}
- 命名思路: ${text(profile.naming_rationale)}
- 本质: ${text(selfProfile.description)}
- 技术栈: ${stack.length ? stack.join(', ') : '未登记'}（只读，来源：ADR current）\n`;
      })()
    : '';

  const relationshipsSection = `## 直接协作关系（仅已登记，一跳，不含已撤销）\n
> 范围：本产品作为使用方或提供方的 active/planned 关系；对端只给摘要，不递归其故事与任务。
> 未登记不代表无依赖——空白表示「在当前登记范围内未知」。\n
### 当前使用（active）\n${relationshipGroups.active.map(relationshipLine).join('\n') || '-（未登记）'}\n
### 计划采用（planned）\n${relationshipGroups.planned.map(relationshipLine).join('\n') || '-（未登记）'}\n`;
  const md = `# ${proj.name} — 全景上下文\n
> 产品: ${proj.id} | 描述: ${proj.description ?? '-'}\n
## 统计\n
- 用户活动: ${treeActivities.length} | 故事: ${storyCount} | 研发任务: ${taskCount}（完成 ${doneTasks}，其中模块锚定 ${governance.length}）\n
- 发布: ${(Array.isArray(milestones) ? milestones : []).map((m) => `${m.name}(${m.status})`).join(', ') || '-'}\n
${profileSection}
${constitutionSection}
${governanceSection}
${relationshipsSection}
## 故事地图（用户活动 × 用户故事）\n
${activityBlocks.join('\n\n')}\n`;
  if (fmt === 'markdown') console.log(md);
  else if (fmt === 'json') console.log(JSON.stringify({
    product: { id: proj.id, name: proj.name, description: proj.description },
    milestones,
    constitution: constObj,
    activities: treeActivities,
    // 与 activities 并列（而非嵌进某个活动）——它们不属任何活动列
    module_anchored_tasks: governance,
    // 产品资料五项（US-456）：技术栈为 ADR current 只读聚合
    product_profiles: selfProfile
      ? [
          {
            id: selfProfile.id,
            name: selfProfile.name,
            english_name: isObj(selfProfile.profile) ? (selfProfile.profile.english_name ?? '') : '',
            chinese_name: isObj(selfProfile.profile) ? (selfProfile.profile.chinese_name ?? '') : '',
            naming_rationale: isObj(selfProfile.profile) ? (selfProfile.profile.naming_rationale ?? '') : '',
            essence: typeof selfProfile.description === 'string' ? selfProfile.description : '',
            tech_stack: Array.isArray(selfProfile.tech_stack) ? selfProfile.tech_stack : [],
            tech_stack_source: 'adr-current',
          },
        ]
      : [],
    // 关系节（TASK-1220）：保留原有字段不动，只新增；对端是摘要，不递归
    product_relationships: [...relationshipGroups.active, ...relationshipGroups.planned],
    product_relationship_scope: {
      statuses: ['active', 'planned'],
      depth: 1,
      // 缺少接口/版本/环境信息会限制结论——导出必须自我限定，避免被读成「无依赖」
      note: '仅覆盖已登记关系；未登记不等于无依赖。对端只给摘要，不递归。',
      queried_at: new Date().toISOString(),
    },
  }, null, 2));
  else console.log(JSON.stringify(md, null, 2));
}


async function cmdOverview(ctx: Ctx): Promise<void> {
  const projectId = req(ctx.flags, 'project', 'projectId');
  const proj = await api(`/api/products/${projectId}`);
  if (!isObj(proj) || !proj.id) throw new Error(`项目不存在: ${projectId}`);
  const constitution = await api(`/api/adr-records/current?productId=${encodeURIComponent(projectId)}`).catch(() => ({
    tech_stack: [], architecture_principles: [], modules: [],
  }));
  const constObj = isObj(constitution) ? constitution : { tech_stack: [], architecture_principles: [], modules: [] };
  const principles = Array.isArray(constObj.architecture_principles) ? constObj.architecture_principles : [];
  const mustPrinciples = principles.filter((p: Record<string, unknown>) => p.strength === 'MUST').length;
  // 任务计数走 /all（repo 全量）：深树看不到模块锚定任务（§2.5）
  const all = await api(`/api/dev-tasks/all?productId=${encodeURIComponent(projectId)}`).catch(() => []);
  const allTasks: Array<Record<string, unknown>> = Array.isArray(all) ? all : [];
  const { activities, storyCount, doneStories, taskCount, doneTasks, taskStatus, storyStatus, byMilestone, unassigned } = summarizeTree(proj, allTasks);
  const moduleAnchored = allTasks.filter((t) => t.story_id === null).length;
  if (ctx.format === 'json') {
    console.log(JSON.stringify({
      project_id: proj.id, name: proj.name,
      activities: activities.length, stories: storyCount, done_stories: doneStories,
      tasks: taskCount, done_tasks: doneTasks, module_anchored_tasks: moduleAnchored,
      task_status: taskStatus, story_status: storyStatus,
      // 按版本的 planned vs done（US-112 PI 可预测性；cancelled 已剔除，未排期单列）
      milestone_predictability: byMilestone,
      unassigned_stories: unassigned,
      constitution: {
        tech_stack_count: Array.isArray(constObj.tech_stack) ? constObj.tech_stack.length : 0,
        principles_count: principles.length,
        must_principles_count: mustPrinciples,
        modules_count: Array.isArray(constObj.modules) ? constObj.modules.length : 0,
      },
    }, null, 2));
    return;
  }
  const predictabilityLines = Object.values(byMilestone)
    .map((m) => `  - ${m.milestone_id}: ${m.done_stories}/${m.planned_stories} 故事（${m.done_estimation}/${m.planned_estimation}h）可预测性 ${m.predictability ?? '-'}`)
    .join('\n');
  const md = `# ${proj.name} — 产品总览\n
- 用户活动: ${activities.length}\n- 故事: ${storyCount}（完成 ${doneStories}）\n- 研发任务: ${taskCount}（完成 ${doneTasks}，其中模块锚定 ${moduleAnchored}）\n- 任务状态: ${JSON.stringify(taskStatus)}\n- 故事状态: ${JSON.stringify(storyStatus)}\n- 技术宪法: ${principles.length} 原则（MUST ${mustPrinciples}）/ ${Array.isArray(constObj.tech_stack) ? constObj.tech_stack.length : 0} 技术栈 / ${Array.isArray(constObj.modules) ? constObj.modules.length : 0} 模块\n- 版本可预测性（done/planned，故事数）:\n${predictabilityLines || '  -（无已排期故事）'}\n`;
  console.log(md);
}

// ---------- relation（产品关系；docs/design/product-portfolio.md）----------
/**
 * 关系写入的幂等键解析。
 *
 * 语义要求：**同一次未知结果的重试必须复用同一个键**。显式 `--idempotency-key`
 * 优先级最高；未提供时只生成一次，并在发送请求**之前**把键写到 stderr。
 * 绝不在每次重试随机换键——那会绕过服务端的幂等门禁。
 */
function resolveIdempotencyKey(f: ParsedArgs['flags']): { key: string; generated: boolean } {
  const explicit = opt(f, 'idempotency-key', 'idempotencyKey');
  if (explicit) return { key: explicit, generated: false };
  return { key: `cli-${crypto.randomUUID()}`, generated: true };
}

/**
 * 发送写请求前的幂等键公告（stderr）。
 *
 * 为什么必须在发送前：响应丢失、连接中断、调用方取消时，成功回执根本没有机会
 * 输出——若键只在成功后打印，调用方就永远拿不到它，只能新生成一个键重试，
 * 于是服务端的幂等门禁被绕过（可能多落一条关系与事件）。stderr 与 stdout 分离：
 * stdout 仍只承载合法 JSON 回执，脚本管道不受污染。
 *
 * 格式稳定可提取：`xcart idempotency_key=<key>`。
 */
function announceIdempotencyKey(key: string, generated: boolean): void {
  console.error(
    `xcart idempotency_key=${key} (${generated ? 'generated' : 'explicit'}; reuse it when retrying)`,
  );
}

/** 关系写入回执：JSON 回执内带幂等键；stdout 不夹杂任何提示行 */
function renderWriteReceipt(data: unknown, fmt: Format, key: string): void {
  if (fmt === 'json') {
    console.log(JSON.stringify({ ...(isObj(data) ? data : { data }), idempotency_key: key }, null, 2));
    return;
  }
  console.log(render(data, fmt));
}

async function cmdRelation(ctx: Ctx): Promise<void> {
  const sub = ctx.positional[0];
  const f = ctx.flags;
  switch (sub) {
    case 'list': {
      // 缺省 active（与设计一致）；--status all 显式放开
      const qs = new URLSearchParams();
      const productId = opt(f, 'product', 'productId');
      if (productId) qs.set('productId', productId);
      const direction = opt(f, 'direction');
      if (direction) qs.set('direction', direction);
      const kind = opt(f, 'kind');
      if (kind) qs.set('kind', kind);
      const status = opt(f, 'status');
      if (status) qs.set('status', status);
      const data = await api(`/api/product-relationships?${qs.toString()}`);
      if (!Array.isArray(data)) throw new Error('关系列表读取失败：服务端返回非数组');
      const rows = data.map((r: Record<string, unknown>) => ({
        id: r.id,
        consumer: isObj(r.consumer) ? r.consumer.name : r.consumer_product_id,
        provider: isObj(r.provider) ? r.provider.name : r.provider_product_id,
        kind: r.kind,
        name: r.name,
        status: r.status,
        provenance: r.provenance,
        revision: r.revision,
      }));
      console.log(render(rows, ctx.format));
      break;
    }
    case 'info': {
      const id = reqId(ctx.positional.slice(1), 'relation info');
      const data = await api(`/api/product-relationships/${encodeURIComponent(id)}`);
      // 服务端对未知 id 返回 200 + null：直接打印 null 会被误读为「存在但字段为空」
      if (!isObj(data)) throw new Error(`关系不存在: ${id}`);
      console.log(render(data, ctx.format === 'table' ? 'json' : ctx.format));
      break;
    }
    case 'create': {
      const { key, generated } = resolveIdempotencyKey(f);
      const body: Record<string, unknown> = {
        consumerProductId: req(f, 'consumer'),
        providerProductId: req(f, 'provider'),
        kind: req(f, 'kind'),
        name: req(f, 'name'),
        // 依据必填（服务端同样强制）：active 时它就是「当前使用依据」
        basis: req(f, 'basis'),
        reason: req(f, 'reason'),
        idempotencyKey: key,
      };
      const description = opt(f, 'description'); if (description !== undefined) body.description = description;
      // 状态与来源是两个独立轴：不因描述/依据存在而推断 active
      const status = opt(f, 'status'); if (status !== undefined) body.status = status;
      const provenance = opt(f, 'provenance'); if (provenance !== undefined) body.provenance = provenance;
      const changedBy = opt(f, 'by'); if (changedBy !== undefined) body.changedBy = changedBy;
      // 必填校验已全部通过、真正发送前公告键（覆盖响应丢失/取消）
      announceIdempotencyKey(key, generated);
      const data = await api('/api/product-relationships', 'POST', body);
      renderWriteReceipt(data, ctx.format, key);
      break;
    }
    case 'update': {
      const id = reqId(ctx.positional.slice(1), 'relation update');
      const { key, generated } = resolveIdempotencyKey(f);
      const body: Record<string, unknown> = {
        expectedRevision: Number(req(f, 'expected-revision', 'expectedRevision')),
        reason: req(f, 'reason'),
        idempotencyKey: key,
      };
      const description = opt(f, 'description'); if (description !== undefined) body.description = description;
      const basis = opt(f, 'basis'); if (basis !== undefined) body.basis = basis;
      const status = opt(f, 'status'); if (status !== undefined) body.status = status;
      const provenance = opt(f, 'provenance'); if (provenance !== undefined) body.provenance = provenance;
      const changedBy = opt(f, 'by'); if (changedBy !== undefined) body.changedBy = changedBy;
      announceIdempotencyKey(key, generated);
      const data = await api(`/api/product-relationships/${encodeURIComponent(id)}`, 'PATCH', body);
      renderWriteReceipt(data, ctx.format, key);
      break;
    }
    case 'retire': {
      const id = reqId(ctx.positional.slice(1), 'relation retire');
      const { key, generated } = resolveIdempotencyKey(f);
      // 必填校验先完成，再公告键、再发送：校验失败时不得发请求，也不出现键
      const expectedRevision = Number(req(f, 'expected-revision', 'expectedRevision'));
      const reason = req(f, 'reason');
      announceIdempotencyKey(key, generated);
      const data = await api(`/api/product-relationships/${encodeURIComponent(id)}/retire`, 'POST', {
        expectedRevision,
        reason,
        idempotencyKey: key,
        ...(opt(f, 'by') !== undefined ? { changedBy: opt(f, 'by') } : {}),
      });
      renderWriteReceipt(data, ctx.format, key);
      break;
    }
    default:
      throw new Error(
        `未知子命令: relation ${sub ?? ''}\n\n`
        + '用法: xcart relation list|info|create|update|retire（见 xcart --help）',
      );
  }
}

/**
 * skills 资源定位（包形态安全）。
 *
 * 发布形态：`skills/` 与 `xcart.js` **同级**（pack.ts 就这么铺），
 *           故首个候选是 `here/skills`；兼容 `<pkg>/dist/xcart.js` + `<pkg>/skills`。
 * 开发形态：`apps/cli/src` 上溯三级到 `<repo>/skills`。
 *
 * 按顺序探测、先存在者胜出；都不存在时返回首个候选，由调用方给出可读错误。
 */
function resolveSkillsDir(): string {
  const here = entryDir();
  const candidates = [
    joinPath(here, 'skills'),                       // 发布：xcart.js 与 skills/ 同级
    joinPath(here, '..', 'skills'),                 // 发布备选：<pkg>/dist/xcart.js
    joinPath(here, '..', '..', '..', 'skills'),     // 开发：apps/cli/src → repo/skills
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  return candidates[0];
}

// ---------- skill ----------
async function cmdSkill(ctx: Ctx): Promise<void> {
  const sub = ctx.positional[0] ?? 'list';
  // 包形态下不靠「上溯三级找仓库根」：安装后 <pkg>/skills 才是唯一可靠位置
  const skillsDir = resolveSkillsDir();
  const f = ctx.flags;
  switch (sub) {
    case 'list': {
      const { readdirSync, existsSync } = await import('node:fs');
      if (!existsSync(skillsDir)) { console.log('skills 目录不存在（尚未创建）: ' + skillsDir); break; }
      const dirs = readdirSync(skillsDir).filter((d) => !d.startsWith('.'));
      const rows = dirs.map((d) => ({ skill: d, path: `${skillsDir}/${d}/SKILL.md` }));
      console.log(render(rows, ctx.format));
      break;
    }
    case 'install': {
      const { cpSync, existsSync, lstatSync, mkdirSync, realpathSync, readdirSync } = await import('node:fs');
      const { resolve, isAbsolute } = await import('node:path');
      // --dir 的相对路径按**包根**解析（skills 的父目录），不按 process.cwd()：
      // fs 相对 cwd 解析会让 `--cwd apps/cli` 调用装到 apps/cli/.agents/skills。
      const explicit = opt(f, 'dir');
      const targets = explicit
        ? [isAbsolute(explicit) ? explicit : resolve(dirname(skillsDir), explicit)]
        : [join(homedir(), '.agents', 'skills')];
      if (!existsSync(skillsDir)) throw new Error(`skills 目录不存在: ${skillsDir}`);
      const dirs = readdirSync(skillsDir).filter((d) => !d.startsWith('.'));
      const installed: string[] = [];
      // 陈旧检测：目标里已有同名 skill 且内容与源不同 → 该副本过期，本次是"更新"。
      // 用户级目录不在仓库管辖内，会静默陈旧数月；回执必须说出来。
      const updated: string[] = [];
      const linked: string[] = [];
      /** 覆盖前备份过的用户本地修改（绝对路径），回执里必须列出 */
      const backups: string[] = [];
      /** 本次被覆盖（含用户改动）的 skill，便于人读回执 */
      const touched: string[] = [];
      for (const t of targets) {
        for (const d of dirs) {
          const dest = `${t}/${d}`;
          const source = `${skillsDir}/${d}`;
          let destStat: ReturnType<typeof lstatSync> | undefined;
          try {
            destStat = lstatSync(dest);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
          if (destStat) {
            // Repo-local skill links already expose the canonical source. Treat them as
            // installed, and refuse unrelated links so cpSync cannot write through them.
            let resolvedDest: string;
            try {
              resolvedDest = realpathSync(dest);
            } catch {
              throw new Error(`目标技能目录是失效的符号链接或无法访问，拒绝覆盖: ${dest}`);
            }
            if (resolvedDest === realpathSync(source)) {
              linked.push(`${d}（${dest}）`);
              continue;
            }
            if (destStat.isSymbolicLink()) {
              throw new Error(`目标技能目录是指向其他位置的符号链接，拒绝覆盖: ${dest}`);
            }
          }
          const destFile = `${dest}/SKILL.md`;
          let localEdits = false;
          if (existsSync(destFile)) {
            const same = readFileSync(destFile, 'utf-8') === readFileSync(`${source}/SKILL.md`, 'utf-8');
            if (!same) {
              updated.push(`${d}（${t}）`);
              /**
               * 用户可能手改过已安装的 skill（调本地命令、加私有约定）。
               * 覆盖前**先备份**，否则升级会静默销毁用户改动——这是不可逆的数据损失。
               * 备份目录带时间戳，且不参与后续覆盖。
               */
              const stamp = new Date().toISOString().replace(/[:.]/g, '-');
              const backupRoot = join(t, '.xcart-backup', stamp);
              mkdirSync(backupRoot, { recursive: true });
              cpSync(dest, join(backupRoot, d), { recursive: true });
              backups.push(`${join(backupRoot, d)}`);
              localEdits = true;
            }
          }
          mkdirSync(dest, { recursive: true });
          cpSync(source, dest, { recursive: true });
          if (localEdits) touched.push(`${d}（${t}）`);
        }
        installed.push(t);
      }
      // 回执给绝对路径：调用方才能确认装到了哪里（此前只回显输入原样）
      console.log(render({
        installed_to: installed,
        skills: dirs,
        ...(linked.length ? { linked } : {}),
        ...(updated.length ? { updated_stale: updated } : {}),
        ...(backups.length ? { backups } : {}),
      }, ctx.format));
      if (updated.length && ctx.format !== 'json') {
        console.log(`\n注意：${updated.length} 份副本此前与源不同，已更新为当前源。`);
        if (backups.length) {
          console.log(`用户本地修改已备份到（覆盖前）：`);
          for (const b of backups) console.log(`  ${b}`);
        }
      }
      break;
    }
    default: throw new Error(`未知子命令: skill ${sub}`);
  }
}

// ─── 旧命令别名（向后兼容）──────────────────────────────────
async function cmdLegacy(ctx: Ctx, where: string): Promise<void> {
  switch (where) {
    case 'products': return cmdProduct({ ...ctx, positional: ['list'] });
    case 'milestones': {
      const id = ctx.positional[0];
      if (!id) throw new Error('用法: xcart milestones <projectId>');
      return cmdMilestone({ ...ctx, positional: ['list'], flags: new Map([...ctx.flags, ['project', id]]) });
    }
  }
}

// ---------- workspace（发现与管理入口：本身**不需要** scope）----------
/**
 * workspace 是选择 scope 的地方，所以它的全部子命令都走 `scope: 'none'`。
 * 这是契约里唯一豁免 scope 的业务组——family 不在其中（见 cmdFamily）。
 */
async function cmdWorkspace(ctx: Ctx): Promise<void> {
  const sub = ctx.positional[0] ?? 'list';
  const f = ctx.flags;

  switch (sub) {
    case 'list': {
      const rows = await api('/api/workspaces', 'GET', undefined, { scope: 'none' });
      if (!Array.isArray(rows)) throw new Error('工作空间列表读取失败：服务端返回非数组');
      const active = resolveScope();
      // 标出「当前生效的选择」：用户需要知道命令实际会打到哪个空间
      const annotated = rows.map((w: Record<string, unknown>) => ({
        ...w,
        selected: active?.workspaceId === w.id,
      }));
      if (ctx.format === 'json') {
        console.log(JSON.stringify(annotated, null, 2));
        break;
      }
      console.log(render(annotated.map((w: Record<string, unknown>) => ({
        id: w.id,
        name: w.name,
        status: w.status,
        products: w.product_count ?? 0,
        families: w.family_count ?? 0,
        selected: w.selected ? '*' : '',
      })), ctx.format));
      if (!active) {
        // 没有选择不是错误（发现入口必须能用），但必须明确说出来
        console.error('尚未选择工作空间：业务命令需要 --workspace、XCART_WORKSPACE_ID 或 `xcart workspace use <id>`。');
      }
      break;
    }
    case 'info': {
      const id = reqId(ctx.positional.slice(1), 'workspace info');
      const data = await api(`/api/workspaces/${encodeURIComponent(id)}`, 'GET', undefined, { scope: 'none' });
      if (!isObj(data)) throw new Error(`工作空间不存在: ${id}`);
      console.log(render(data, ctx.format === 'table' ? 'json' : ctx.format));
      break;
    }
    case 'create': {
      const body: Record<string, unknown> = { name: req(f, 'name') };
      const note = opt(f, 'note'); if (note !== undefined) body.note = note;
      const provenance = opt(f, 'provenance'); if (provenance !== undefined) body.provenance = provenance;
      const data = await api('/api/workspaces', 'POST', body, { scope: 'none' });
      console.log(render(data, ctx.format));
      break;
    }
    case 'rename':
    case 'update': {
      const id = reqId(ctx.positional.slice(1), `workspace ${sub}`);
      const body: Record<string, unknown> = {};
      const name = opt(f, 'name'); if (name !== undefined) body.name = name;
      const note = opt(f, 'note'); if (note !== undefined) body.note = note;
      const provenance = opt(f, 'provenance'); if (provenance !== undefined) body.provenance = provenance;
      if (!Object.keys(body).length) {
        throw new Error(`用法: xcart workspace ${sub} <id> [--name] [--note] [--provenance]`);
      }
      const data = await api(`/api/workspaces/${encodeURIComponent(id)}`, 'PATCH', body, { scope: 'none' });
      console.log(render(data, ctx.format));
      break;
    }
    case 'archive':
    case 'restore': {
      const id = reqId(ctx.positional.slice(1), `workspace ${sub}`);
      const data = await api(`/api/workspaces/${encodeURIComponent(id)}/${sub}`, 'POST', {}, { scope: 'none' });
      console.log(render(data, ctx.format));
      break;
    }
    case 'delete': {
      const id = reqId(ctx.positional.slice(1), 'workspace delete');
      const data = await api(`/api/workspaces/${encodeURIComponent(id)}`, 'DELETE', undefined, { scope: 'none' });
      // 删除后清掉指向它的本地选择，避免后续命令拿已删 id 反复失败
      const current = loadConfig();
      const key = server.trim().replace(/\/+$/, '');
      if (current.workspaces?.[key] === id) {
        writeTomlConfig({
          ...current,
          workspaces: Object.fromEntries(
            Object.entries(current.workspaces ?? {}).filter(([entry]) => entry !== key),
          ),
        });
        console.error(`已清除当前 server 对该工作空间的选择（${id} 已删除）。`);
      }
      console.log(render(data, ctx.format));
      break;
    }
    case 'use': {
      const id = reqId(ctx.positional.slice(1), 'workspace use');
      // 选择前先确认存在：把错 id 写进配置会让之后每条命令都失败
      const target = await api(`/api/workspaces/${encodeURIComponent(id)}`, 'GET', undefined, { scope: 'none' });
      if (!isObj(target)) throw new Error(`工作空间不存在: ${id}`);
      if (target.status === 'archived') {
        throw new Error(`工作空间 ${id} 已归档（只读）：拒绝设为当前选择，请先 restore`);
      }
      const current = loadConfig();
      const key = server.trim().replace(/\/+$/, '');
      writeTomlConfig({ ...current, workspaces: { ...current.workspaces, [key]: id } });
      console.log(render({ success: true, server: key, workspace_id: id, name: target.name }, ctx.format));
      break;
    }
    case 'current': {
      const active = resolveScope();
      console.log(render({
        server: server.trim().replace(/\/+$/, ''),
        workspace_id: active?.workspaceId ?? null,
        source: active?.source ?? null,
      }, ctx.format));
      break;
    }
    default:
      throw new Error(
        `未知子命令: workspace ${sub}\n\n`
        + '用法: xcart workspace list|info|create|use|current|rename|archive|restore|delete',
      );
  }
}

// ---------- family（产品族；**始终需要 scope**）----------
async function cmdFamily(ctx: Ctx): Promise<void> {
  const sub = ctx.positional[0] ?? 'list';
  const f = ctx.flags;
  // family 不豁免：读写的是某一空间内的分类数据
  const scope = requireScope(`xcart family ${sub}`);

  switch (sub) {
    case 'list': {
      const qs = new URLSearchParams();
      if (f.has('include-archived') || f.has('includeArchived')) qs.set('includeArchived', 'true');
      const suffix = qs.toString() ? `?${qs}` : '';
      const rows = await api(`/api/product-families${suffix}`, 'GET', undefined, { command: `family ${sub}` });
      if (!Array.isArray(rows)) throw new Error('产品族列表读取失败：服务端返回非数组');
      console.log(render(rows.map((r: Record<string, unknown>) => ({
        id: r.id,
        name: r.name,
        status: r.status,
        products: r.product_count ?? 0,
        note: r.note ?? '',
      })), ctx.format));
      break;
    }
    case 'info': {
      const id = reqId(ctx.positional.slice(1), 'family info');
      const data = await api(`/api/product-families/${encodeURIComponent(id)}`, 'GET', undefined, { command: `family ${sub}` });
      // 跨空间 = 对当前空间「不存在」：与未知 id 同一可读错误，不泄露它属于别处
      if (!isObj(data)) throw new Error(`产品族不存在: ${id}`);
      console.log(render(data, ctx.format === 'table' ? 'json' : ctx.format));
      break;
    }
    case 'create': {
      const body: Record<string, unknown> = { name: req(f, 'name') };
      const note = opt(f, 'note'); if (note !== undefined) body.note = note;
      const provenance = opt(f, 'provenance'); if (provenance !== undefined) body.provenance = provenance;
      const explicit = opt(f, 'workspace');
      if (explicit !== undefined && explicit !== scope.workspaceId) {
        throw new Error(`--workspace ${explicit} 与本次 scope ${scope.workspaceId} 不一致：族的归属空间取自 scope`);
      }
      const data = await api('/api/product-families', 'POST', body, { command: `family ${sub}` });
      console.log(render(data, ctx.format));
      break;
    }
    case 'update':
    case 'rename': {
      const id = reqId(ctx.positional.slice(1), `family ${sub}`);
      const body: Record<string, unknown> = {};
      const name = opt(f, 'name'); if (name !== undefined) body.name = name;
      const note = opt(f, 'note'); if (note !== undefined) body.note = note;
      if (!Object.keys(body).length) throw new Error(`用法: xcart family ${sub} <id> [--name] [--note]`);
      const data = await api(`/api/product-families/${encodeURIComponent(id)}`, 'PATCH', body, { command: `family ${sub}` });
      console.log(render(data, ctx.format));
      break;
    }
    case 'archive':
    case 'restore': {
      const id = reqId(ctx.positional.slice(1), `family ${sub}`);
      const data = await api(
        `/api/product-families/${encodeURIComponent(id)}/${sub}`,
        'POST',
        {},
        { command: `family ${sub}` },
      );
      console.log(render(data, ctx.format));
      break;
    }
    case 'delete': {
      const id = reqId(ctx.positional.slice(1), 'family delete');
      const data = await api(`/api/product-families/${encodeURIComponent(id)}`, 'DELETE', undefined, { command: `family ${sub}` });
      console.log(render(data, ctx.format));
      break;
    }
    case 'add':
    case 'remove': {
      // 成员变更就是 product 的 familyId 写入（契约 §3）：没有专用成员端点
      const familyId = ctx.positional[1];
      const productId = opt(f, 'product', 'id') ?? ctx.positional[2];
      if (sub === 'add' && !familyId) {
        throw new Error('用法: xcart family add <familyId> --product <productId>');
      }
      if (!productId) {
        throw new Error(`用法: xcart family ${sub}${sub === 'add' ? ' <familyId>' : ''} --product <productId>`);
      }
      const data = await api(
        `/api/products/${encodeURIComponent(productId)}`,
        'PATCH',
        // remove 写 null（移出族），永远允许——归档族也能移出成员
        { familyId: sub === 'add' ? familyId! : null },
        { command: `family ${sub}` },
      );
      console.log(render(data, ctx.format));
      break;
    }
    default:
      throw new Error(
        `未知子命令: family ${sub}\n\n`
        + '用法: xcart family list|info|create|update|archive|restore|delete|add|remove',
      );
  }
}

// ---------- transfer（跨空间迁移：预检 + 原子提交）----------
async function cmdTransfer(ctx: Ctx): Promise<void> {
  const sub = ctx.positional[0];
  const f = ctx.flags;
  requireScope(`xcart transfer ${sub ?? ''}`);

  if (sub === 'preflight') {
    const productId = reqId(ctx.positional.slice(1), 'transfer preflight');
    const target = req(f, 'target', 'target-workspace', 'targetWorkspaceId');
    // 预检是**只读**的源空间视角：scope 仍是源空间，目标只作为查询参数；
    // 绝不为了读目标而临时切换全局选择（那会污染并发请求的 scope）。
    const data = await api(
      `/api/products/${encodeURIComponent(productId)}/transfer-preflight?targetWorkspaceId=${encodeURIComponent(target)}`,
      'GET',
      undefined,
      { command: 'transfer preflight' },
    );
    if (!isObj(data)) throw new Error(`产品不存在: ${productId}`);
    if (ctx.format === 'json') {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const blockers = Array.isArray(data.blockers) ? data.blockers : [];
    const closure = isObj(data.closure) ? data.closure : {};
    const ids = Array.isArray(closure.product_ids) ? closure.product_ids as string[] : [];
    const lines = [
      `# 迁移预检 — ${productId} → ${data.target_workspace_id ?? target}`,
      '',
      `判定: ${data.allowed ? '允许迁移' : '被阻断（提交会失败）'}`,
      `源空间: ${data.source_workspace_id ?? '-'}`,
      `闭包完整: ${closure.complete ? '是' : '否'}（需一并迁移 ${ids.length} 个：${ids.join(', ') || '-'}）`,
      '',
    ];
    if (blockers.length) {
      lines.push('阻断项:');
      for (const b of blockers) {
        lines.push(`  - [${b.code}] ${b.message}（${b.entity_type} ${b.entity_id}）`);
      }
      lines.push('');
    }
    console.log(lines.join('\n'));
    return;
  }

  if (sub === 'commit') {
    const requested = splitList(opt(f, 'products', 'product-ids', 'productIds'));
    if (!requested?.length) {
      throw new Error(
        '用法: xcart transfer commit --products id1,id2 --target <workspaceId> [--family <familyId>]\n'
        + '  必须显式列出完整闭包：服务端不会替你补全（缺项会 409 incomplete_closure）',
      );
    }
    const target = req(f, 'target', 'target-workspace', 'targetWorkspaceId');
    const familyRaw = opt(f, 'family', 'familyId');
    const body: Record<string, unknown> = {
      productIds: requested,
      targetWorkspaceId: target,
      // 省略 --family 与显式 null 都是「目标空间未归族」；原族留在源空间
      familyId: familyRaw === undefined || familyRaw === '' || familyRaw === 'none' ? null : familyRaw,
    };
    const data = await api('/api/product-transfers', 'POST', body, { command: 'transfer commit' });
    console.log(render(data, ctx.format));
    return;
  }

  throw new Error(
    `未知子命令: transfer ${sub ?? ''}\n\n用法: xcart transfer preflight <productId> --target <workspaceId>\n`
    + '        xcart transfer commit --products id1,id2 --target <workspaceId> [--family <familyId>]',
  );
}

// ─── 入口 ─────────────────────────────────────────────────────
function helpText(): string {
  return `xcart — X-Cartographer CLI (v${VERSION})

用法: xcart <command> [subcommand] [options]

工作空间（隔离边界；docs/design/workspaces-implementation-contract.md）
  xcart workspace list                            # 全部空间 + 计数；* 标出当前选择（免 scope）
  xcart workspace info <id>                       # 单空间详情（免 scope）
  xcart workspace create --name <n> [--note] [--provenance]        （免 scope）
  xcart workspace use <id>                        # 为当前 server 持久选择（免 scope；仅此命令写配置）
  xcart workspace current                          # 当前生效 scope 及来源（flag/env/config）
  xcart workspace rename <id> --name <n> | --note <n>              （免 scope）
  xcart workspace archive <id> | restore <id>      # 归档=整空间只读；非空不可删（免 scope）
  xcart workspace delete <id>                      # 仅空空间，且至少留一个 active（免 scope）

  scope 解析（业务命令全部必需）：--workspace > XCART_WORKSPACE_ID > 按 server 的配置
  缺失即本地失败，不按 product id 反推、不回退全量；旧网关（GET /api/workspaces 404）报
  workspace_scope_unsupported，绝不降级为无 scope 请求。

产品族（**始终需要 scope**；族归档保留成员、禁新增、可移出）
  xcart family list [--include-archived]           # 当前空间的族
  xcart family info <id>                          # 跨空间与未知 id 同为「不存在」
  xcart family create --name <n> [--note]
  xcart family update <id> [--name] [--note] | archive <id> | restore <id> | delete <id>
  xcart family add <familyId> --product <productId>    # = product PATCH familyId
  xcart family remove --product <productId>            # familyId=null（移出族，永远允许）

跨空间迁移（预检只读；提交必须显式完整闭包，单事务、失败回滚）
  xcart transfer preflight <productId> --target <workspaceId>
                                                  # 阻断项/闭包/关系(全状态)/依赖(正反向)/证据计数/资料
  xcart transfer commit --products id1,id2 --target <workspaceId> [--family <familyId>]
                                                  # 服务端不补全闭包；缺项 → 409 incomplete_closure

产品 / 项目
  xcart product list
  xcart product directory                        # 五列：英文名 | 中文名 | 命名思路 | 本质 | 技术栈（技术栈只读，来自 ADR）
  xcart product profile get <id>                 # 三项资料 + 本质 + 只读技术栈
  xcart product profile set <id> [--english-name] [--chinese-name] [--naming-rationale] [--description]
                                                 # 空串 = 清空该字段；未提交字段保留
  xcart project info --id <id>
  xcart product create --name <n> [--description] [--tech-stack a,b] [--family <id>|none]
                                                # workspace 取自 scope（--workspace-id 若给必须一致）
  xcart product update <id> [--name] [--description] [--family <id>|none]
                                                # 不能改 workspace（换空间走 transfer）
  xcart project delete <id>

用户活动（故事地图骨干列；journey 为 deprecated alias）
  xcart activity list --product <id>
  xcart activity info <id>                       # 该活动下的故事
  xcart activity create --product <id> --name <n> [--description] [--order]
  xcart activity update <id> [--name] [--description] [--order]
  xcart activity delete <id>

用户故事
  xcart story list --activity <id>
  xcart story update <id> [--title] [--priority] [--activity <id>] [--user-task <id>|none] [--milestone <id>|none] [--estimation]
  xcart story move <id> <activityId>            # 跨活动移动故事（= update --activity）
  xcart story create --activity <id> --title <t> [--priority] [--estimation] [--ac "a;b"] [--tags a,b] [--affected-modules m1,m2] [--user-task <id>] [--milestone <id>]
  xcart story status <id> <status> [--reason]
  xcart story delete <id>
  xcart story bulk-create --activity <id> --file stories.json

用户任务（活动下的操作步骤，故事地图第二层；与研发任务 DevTask 不同空间）
  xcart user-task list --activity <id> | --product <id>
  xcart user-task create --activity <id> --name <n> [--description] [--order]
  xcart user-task update <id> [--name] [--description] [--order]
  xcart user-task delete <id>

研发任务（DevTask；task 为 deprecated alias）
  两种锚定（domain-model §2.5）：① --story（有用户价值的工作项）
                           ② --product + --module-id（工程治理类：重构/技术债，不进故事地图）
  xcart dev-task list --story <id> | --product <id> | --module-id <slug>
  xcart task info <id>
  xcart task create --story <id> --title <t> [--priority] [--estimation] [--deps a,b] [--tags a,b]
  xcart task create --product <id> --module-id <slug> --title <t> [--priority] [--estimation]
  xcart task update <id> [--title] [--assignee] [--priority] [--estimation] [--module-id <slug>] [--story <id>|none] [--product <id>]
  xcart task status <id> <status> [--expected-status <s>] [--reason]
                                                # --expected-status 启用 CAS 乐观锁：与当前状态不符时返回 409（防并发认领冲突，Agent 收到 409 应重读状态而非重试）
  xcart task claim <id> --reason "<开始依据>" [--agent-id <id> --session-id <id>]  # 原子认领：仅 todo 且全部依赖 done/cancelled 时转为 in_progress
  xcart task delete <id>
  xcart task next --project <id> [--assignee]   # 下一个可执行任务（拓扑规则；两种锚定都参与）
  xcart task summary --project <id>             # 任务统计（含 module_anchored 计数）
  xcart task bulk-create --story <id> --file tasks.json | --product <id> --module-id <slug> --file tasks.json

注：任务无 --type 参数（type 字段已废除，交付性质由 --tags 承载，如 architecture-enabler/implementation/refactor/bug）。

版本 / 里程碑
  xcart milestone list --project <id>
  xcart milestone info <id> --product <pid>       # 版本详情 + 锚定到本版本的 ADR + 交付时刻宪法摘要（未锚定则不展示）
  xcart milestone create --project <id> --name <n> [--goal] [--date] [--status]
  xcart milestone update <id> [--name] [--goal] [--date] [--status] [--reason]
  xcart milestone delete <id>

系统模块（SystemModule 目录；ADR 的 module_ids / Story 的 affected_modules 引用此处的 slug）
  xcart module list --project <id>
  xcart module info <slug> --project <id>
  xcart module create --project <id> --id <slug> --name <n> [--path <p>] [--responsibility <r>] [--depends-on a,b] [--provenance]
  xcart module update <slug> --project <id> [--name] [--path] [--responsibility] [--depends-on a,b]
  xcart module delete <slug> --project <id>

技术宪法 (ADR)
  xcart adr create --project <id> --title <t> --context <c> --decision <d> [--consequences] [--alternatives] [--supersedes <adrId>] [--revises <adrId>] [--milestone <id>] [--modules a,b] [--status proposed|accepted] [--file changes.json]
  xcart adr list --project <id>                 # 决策记录账本（仅追加）
  xcart adr show <adrId>
  xcart adr review <adrId>                       # 规则预览、评审记录、review_token
  xcart adr comment <adrId> --body <text> [--target category:id] [--blocking]
  xcart adr reply <adrId> --comment <commentId> --body <text>
  xcart adr resolve <adrId> --comment <commentId> --reason <text>
  xcart adr status <adrId> <status> --reason <r> [--review-token <token>] # accepted 必填预览 token
  xcart adr current --project <id>              # 当前态（按 seq 折叠 accepted ADR 的 changes）
  xcart adr as-of-milestone <milestoneId>       # 截至里程碑锚点的架构态

产品关系（能力供需；docs/design/product-portfolio.md）
  xcart relation list [--product <id>] [--direction outgoing|incoming|both] [--kind <k>] [--status active|planned|retired|all]
                                                # 缺省 active；incoming=该产品为提供方
  xcart relation info <id>                      # 未知 id 报可读错误（服务端返回 null）
  xcart relation create --consumer <id> --provider <id> --kind uses_library|calls_service|consumes_data \
      --name <n> --basis <依据> --reason <r> [--description] [--status planned|active] [--provenance] [--idempotency-key <k>]
                                                # 新建缺省 planned；--status active 必须有 --basis
  xcart relation update <id> --expected-revision <n> --reason <r> [--description] [--basis] [--status active] [--provenance] [--idempotency-key <k>]
  xcart relation retire <id> --expected-revision <n> --reason <r> [--idempotency-key <k>]
                                                # 写请求回执含 idempotency_key：未知结果重试请复用它（勿换新键）
                                                # 关系无物理删除；--expected-revision 不符返回 409

变更前复核（直接使用方）
  xcart product consumers <productId>           # 该产品作为提供方的 active 使用方（planned 单列，retired 不出现）
                                                # 一跳；同使用方多条关系归并但保留每条 ID/依据；未知 id 报可读错误
                                                # 空结果 = 登记范围内无匹配，不代表无影响；命令不写任何实体

状态历史
  xcart status history <entityId>                # 关系事件含修订号与前后变化（table/JSON 均可读）
  xcart status all
  xcart status ratify <story|system_module|user_activity|product|user_task|milestone> <id> --reason "…"
                                                # 约束写入的人事追认（§6.7 方案 B；理由必填）

上下文 / 总览
  xcart context export <projectId>              # 项目全景 Markdown（供 LLM；含直接协作关系节）
  xcart overview --project <id>                 # 项目总览统计
  xcart trace <story|module|adr> <id>           # 约束追溯链（意图→结构→规矩→实现）
  xcart ctx <taskId>                            # 任务上下文切片（Agent 动工前必读）

Skills
  xcart skill list
  xcart skill install [--dir <target>]          # 默认安装到 ~/.agents/skills；--dir 覆盖目标目录

  --server, -s <url>   gateway 地址（优先级: flag > config.toml > $XCART_API_URL > http://localhost:8787）
  --token, -t <token> API Token（优先级: flag > config.toml > $XCART_API_TOKEN）
  --workspace, -w <id> 本次请求的内容 scope（业务命令必需；优先级高于 env 与配置）
  --format, -f <fmt>   table | json | markdown（默认 table）
  --help, -h / --version, -v

配置文件
  路径: ~/.config/xcart/config.toml（或 $XDG_CONFIG_HOME/xcart/config.toml）
  格式: TOML，例如 server = "http://gateway:8787"；token = "<token>"
  迁移: 首次运行时，旧 ~/.config/xcart/config（key=value）自动转换为 config.toml；旧文件保留

Agent 使用提示
  - 数据统计用单命令聚合：'overview --format json'（一次 API 完成，勿逐 story 拉 task list）
  - 'context export' 默认 Markdown；'--format json' 得结构化数据（树内含任务明细）
  - estimation 单位=AI-Native 研发工时（小时）：按 coding agent 执行评估，非人工人天；任务约 2-4h/个
  - 可用参照: 简单 2-3h、中等 5-8h、复杂 13h+、完整模块 1-2 小时
  - skills 含排期语义：xcart skill install 后见 skills/xcart-*/SKILL.md「排期评估」节
  - 输出已瘦身（project list description 截断）；需要全量用 'project info --id'
  - 解析 CLI 输出 JSON 优先用 jq（1 行指令、失败面窄），非 python/node 内联脚本
`;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--version') || args.includes('-v')) {
    /**
     * 纯文本保持 `xcart <version>`（既有脚本按此解析，不改契约）；
     * 需要可核对的构建身份时用 `--version --format json`：commit/builtAt/source 齐全。
     * 单文件分发下这是唯一能回答「这份二进制来自哪个 commit」的途径。
     */
    if (args.includes('--format') || args.some((a) => a.startsWith('--format='))) {
      const fmtIdx = args.findIndex((a) => a === '--format');
      const fmt = args.find((a) => a.startsWith('--format='))?.slice('--format='.length)
        ?? (fmtIdx >= 0 ? args[fmtIdx + 1] : undefined);
      if (fmt === 'json') {
        console.log(JSON.stringify({
          name: 'xcart',
          version: BUILD.version,
          commit: BUILD.commit,
          built_at: BUILD.builtAt,
          build_source: BUILD.source,
        }, null, 2));
        return;
      }
    }
    console.log(`xcart ${VERSION}`);
    return;
  }
  const { flags, boolFlags, positional } = parseArgs(args);
  if (flags.has('server')) server = flags.get('server')!;
  if (flags.has('token')) token = flags.get('token')!;
  // scope 在 server 之后解析：配置里的选择按 server 分区，先定 server 才知道读哪一格
  if (flags.has('workspace')) scopeFlag = flags.get('workspace')!;
  const requestedFormat = flags.get('format') ?? flags.get('f');
  const format: Format = requestedFormat === 'json' || requestedFormat === 'markdown'
    ? requestedFormat
    : 'table';

  const cmd = positional[0];
  const rest = positional.slice(1);
  const ctx: Ctx = { flags, format, positional: rest };

  try {
    if (cmd === 'adr' && rest[0] === 'comment' && boolFlags.has('blocking')) { flags.set('blocking', 'true'); boolFlags.delete('blocking'); }
    const unknownBoolean = [...boolFlags].find((flag) => flag !== 'help' && flag !== 'h');
    if (unknownBoolean) throw new Error(`不支持无值选项 --${unknownBoolean}`);
    if (requestedFormat !== undefined && !['table', 'json', 'markdown'].includes(requestedFormat)) {
      throw new Error(`不支持的 --format: ${requestedFormat}（可选: table | json | markdown）`);
    }
    if (boolFlags.has('help') || args.includes('--help') || args.includes('-h')) {
      console.log(helpText());
      return;
    }
    switch (cmd) {
      case 'product':
      case 'project': // deprecated alias
        await cmdProduct(ctx); break;
      case 'activity':
      case 'journey': // deprecated alias
        await cmdUserActivity(ctx); break;
      case 'user-task': await cmdUserTask(ctx); break;
      case 'story': await cmdStory(ctx); break;
      case 'dev-task':
      case 'task': // deprecated alias
        await cmdDevTask(ctx); break;
      case 'milestone': await cmdMilestone(ctx); break;
      case 'module': await cmdModule(ctx); break;
      case 'adr': await cmdAdr(ctx); break;
      case 'relation': await cmdRelation(ctx); break;
      case 'status': await cmdStatus(ctx); break;
      case 'overview': await cmdOverview(ctx); break;
      case 'trace': await cmdTrace(ctx); break;
      case 'ctx': await cmdCtx(ctx); break;
      case 'workspace': await cmdWorkspace(ctx); break;
      case 'family': await cmdFamily(ctx); break;
      case 'transfer': await cmdTransfer(ctx); break;
      case 'context': {
        const sub = rest[0];
        if (sub === 'export') {
          const id = rest[1] ?? flags.get('project') ?? flags.get('projectId');
          if (!id) throw new Error('用法: xcart context export <projectId>');
          await cmdContextExport(id, flags.has('format') ? format : 'markdown');
        } else throw new Error(`未知子命令: context ${sub ?? ''}`);
        break;
      }
      case 'export-context': { // 兼容旧命名
        const id = rest[0] ?? flags.get('project');
        if (!id) throw new Error('用法: xcart export-context <projectId>');
        await cmdContextExport(id, 'markdown');
        break;
      }
      case 'skill': await cmdSkill(ctx); break;
      // 旧扁平命令兼容
      case 'projects': await cmdLegacy(ctx, 'projects'); break;
      case 'milestones': await cmdLegacy(ctx, 'milestones'); break;
      case 'create-milestone': {
        const projectId = rest[0], name = rest[1];
        if (!projectId || !name) throw new Error('用法: xcart create-milestone <projectId> <name> [--goal] [--date]');
        await cmdMilestone({ ...ctx, positional: ['create'], flags: new Map([...ctx.flags, ['project', projectId], ['name', name]]) });
        break;
      }
      case 'story-status': {
        const [id, status] = rest;
        if (!id || !status) throw new Error('用法: xcart story-status <storyId> <status> [--reason]');
        await cmdStory({ ...ctx, positional: ['status', id, status] });
        break;
      }
      case 'task-status': {
        const [id, status] = rest;
        if (!id || !status) throw new Error('用法: xcart task-status <taskId> <status> [--reason]');
        await cmdDevTask({ ...ctx, positional: ['status', id, status] });
        break;
      }
      case undefined:
      case 'help': console.log(helpText()); break;
      default: throw new Error(`未知命令: ${cmd}\n\n${helpText()}`);
    }
  } catch (err) {
    console.error(`错误: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

main();
