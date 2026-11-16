/**
 * CLI 行为测试的共享脚手架（apps/cli/src/__tests__/support/harness.ts）
 *
 * 为什么集中在这里：workspace 隔离要求**每条业务请求**都带 `X-Workspace-Id`。
 * 若各测试文件各自起 mock gateway 并各自拼 `--server`，那么「哪个路径忘了带 header」
 * 就会因为 mock 不校验 header 而一起漏过去——测试通过但功能越界。
 * 故所有 CLI 测试统一走本 harness：
 *   1. mock gateway 回放 `/api/workspaces`（能力探测的判据）；
 *   2. 每条请求都记录它带来的 `X-Workspace-Id`，供断言；
 *   3. 子进程默认带 `--workspace`，并**隔离 XDG_CONFIG_HOME**——测试绝不写真实配置。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const TEST_WORKSPACE = 'WS-TEST';

export interface SentRequest {
  method: string;
  path: string;
  query?: Record<string, string>;
  body: Record<string, unknown> | null;
  /** 该请求携带的 workspace scope（缺失即 null） */
  workspace: string | null;
}

export interface Harness {
  sent: SentRequest[];
  baseUrl: string;
  /**
   * 跑一次真 CLI 子进程。默认带 `--server <mock>` 与 `--workspace WS-TEST`。
   * `workspaceFlag: null` 时**不**传 --workspace（用于断言缺 scope 的失败路径）。
   */
  run(args: string[], options?: RunOptions): Promise<RunResult>;
  stop(): void;
}

export interface RunOptions {
  /** null = 不传 --workspace；undefined = 传 TEST_WORKSPACE */
  workspaceFlag?: string | null;
  /** 额外环境变量（会与进程环境及隔离配置合并） */
  env?: Record<string, string | undefined>;
  /** 预置的、按 server 分区的 workspace 选择（写入隔离的 config.toml） */
  useConfig?: boolean;
  /** 是否注入 --server（默认 true；false 时由调用方自行给 --server 或走配置） */
  withServer?: boolean;
}

export interface RunResult {
  reqs: SentRequest[];
  exitCode: number;
  stdout: string;
  stderr: string;
}

const MOCK_WORKSPACES = [
  { id: TEST_WORKSPACE, name: '测试空间', status: 'active' },
  { id: 'WS-OTHER', name: '另一个空间', status: 'active' },
];

/**
 * 起一个 mock gateway。`handle` 只处理业务端点；`/api/workspaces` 由 harness 统一回放，
 * 这样各测试不用重复实现能力探测端点（少写一次就少一次不一致）。
 */
export function createHarness(
  handle: (url: URL, req: Request) => Response | Promise<Response> | null,
  options: { workspacesAvailable?: boolean } = {},
): Harness {
  const sent: SentRequest[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      let body: Record<string, unknown> | null = null;
      if (req.method !== 'GET' && req.method !== 'DELETE') {
        body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      }
      const query = Object.fromEntries(url.searchParams.entries());
      /**
       * **能力探测也记录**：否则「命令有没有真的发出业务请求」无法区分
       * （探测被漏记时，一个什么都没发的命令看起来像发过一次）。
       * 断言业务请求时按 path 排除 `/api/workspaces` 即可。
       */
      sent.push({
        method: req.method,
        path: url.pathname,
        // 空 query 不记录：精确断言既有行为时 `{query:{}}` 只是噪声
        ...(Object.keys(query).length ? { query } : {}),
        body,
        workspace: req.headers.get('X-Workspace-Id'),
      });
      if (url.pathname === '/api/workspaces') {
        if (options.workspacesAvailable === false) {
          return Response.json({ error: 'Not found' }, { status: 404 });
        }
        // 形状即握手判据：WorkspaceJson[]（id/name/status）
        return Response.json(MOCK_WORKSPACES);
      }
      return (await handle(url, req)) ?? Response.json({ ok: true });
    },
  });
  const baseUrl = `http://localhost:${server.port}`;
  /** 配置目录每次 run 独立：前一个用例的 `workspace use` 不得影响下一个 */
  const configRoot = mkdtempSync(join(tmpdir(), 'xcart-cli-test-'));
  let runCount = 0;

  return {
    sent,
    baseUrl,
    async run(args, runOptions = {}) {
      sent.length = 0;
      runCount += 1;
      const configHome = join(configRoot, `run-${runCount}`);
      const withServer = runOptions.withServer ?? true;
      const workspaceFlag = runOptions.workspaceFlag === undefined
        ? TEST_WORKSPACE
        : runOptions.workspaceFlag;
      // 用当前运行时的绝对路径，不要裸 'bun'：在 mise 环境下裸名会命中 shim，
      // 而 shim 会按 HOME 解析工具链（用例把 HOME 指到临时目录时会触发下载，超时）
      const argv = [process.execPath, 'run', join(import.meta.dir, '..', '..', 'index.ts')];
      if (withServer) argv.push('--server', baseUrl);
      if (workspaceFlag !== null) argv.push('--workspace', workspaceFlag);
      argv.push(...args);
      const env: Record<string, string | undefined> = {
        ...process.env,
        // 隔离配置目录：测试绝不读写用户真实 ~/.config/xcart
        XDG_CONFIG_HOME: configHome,
        // 清掉外部注入的 scope，避免「本机环境变量」让缺 scope 的用例假通过
        XCART_WORKSPACE_ID: undefined,
        XCART_WORKSPACE: undefined,
        ...(runOptions.env ?? {}),
      };
      if (runOptions.useConfig) {
        // 配置里的选择按 server 分区
        mkdirSync(join(configHome, 'xcart'), { recursive: true });
        writeFileSync(
          join(configHome, 'xcart', 'config.toml'),
          `server = "${baseUrl}"\n\n[workspaces]\n"${baseUrl}" = "${TEST_WORKSPACE}"\n`,
        );
      }
      const proc = Bun.spawn(argv, { stdout: 'pipe', stderr: 'pipe', env });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { reqs: [...sent], exitCode, stdout, stderr };
    },
    stop() {
      server.stop(true);
      rmSync(configRoot, { recursive: true, force: true });
    },
  };
}
