#!/usr/bin/env bun
/**
 * 容器入口：先迁移（DDL + workspace 编排），成功才启动服务。
 *
 * 背景：两次生产事故同根因——新镜像已启动、库未迁移 → API 全 500。
 * 就绪探针能把这类状态**显式暴露**（503 而非静默 500），但迁移仍依赖人手动执行。
 * 本脚本把它变成容器的固有行为：**任何方式启动容器，都先迁移**。
 *
 * 为什么是**两步**，不能只跑 DDL：
 *   `migrate-schema.ts` 只建表建列（0013 之后 products.workspace_id 存在但为 NULL）。
 *   而所有 scope 查询都要求 `workspace_id = <scope>`——NULL 行**不属于任何空间**，
 *   表现为「产品全消失」。所以 DDL 之后必须再跑 `migrate-workspaces.ts`
 *   完成三件事：WS-000 兜底空间、产品归属回填、证据 scope 投影。
 *
 * 两步都是幂等的：已归属的产品不会被改，已存在的索引行不会重复插入。
 * 因此容器重启、迁移重试都安全。
 *
 * 失败语义：任一步失败 → 非零退出 → compose 的 restart: always 重试。
 * **绝不在数据未就绪时启动服务**——否则用户看到的是一个「能连上但没有数据」的实例，
 * 比直接 503 更难诊断。
 */
import { spawn } from 'node:child_process';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('[entrypoint] ✗ DATABASE_URL 未设置 —— 拒绝在无库配置时启动');
  process.exit(1);
}

/** 顺序执行一步迁移；失败即退出（不启动服务）。 */
async function runStep(label: string, script: string): Promise<void> {
  console.log(`[entrypoint] ${label}`);
  const child = spawn('bun', ['run', script], { stdio: 'inherit', env: process.env });
  const { promise, resolve } = Promise.withResolvers<number>();
  child.on('exit', (code) => resolve(code ?? 1));
  const code = await promise;
  if (code !== 0) {
    console.error(
      `[entrypoint] ✗ ${label} 失败（exit ${code}）—— 不启动服务，退出以触发容器重试`,
    );
    process.exit(code);
  }
}

// 1) 幂等 DDL：建表/建列（0013 的 workspaces / product_families / evidence_scope_index
//    以及 products.workspace_id / family_id）。
await runStep('1/3 schema DDL（幂等）...', 'apps/server/scripts/migrate-schema.ts');

// 2) 幂等数据编排：这是「表已就位」与「数据可用」之间的差。
//    从旧版本升上来的库里 products.workspace_id 全为 NULL，必须先归入 WS-000；
//    否则 /api/products 按 scope 过滤后返回空数组，且 readiness 会判为未就绪。
await runStep(
  '2/3 workspace 编排（幂等：待归类兜底 + 归属回填 + 证据投影）...',
  'apps/server/scripts/migrate-workspaces.ts',
);

// 3) 启动服务。此时 schema 与数据都已就绪，readiness 的
//    「至少一个 active 空间 / 零未归属产品」断言必然成立。
console.log('[entrypoint] 3/3 启动网关...');
const server = spawn('bun', ['run', 'apps/server/src/index.ts'], {
  stdio: 'inherit',
  env: process.env,
});
server.on('exit', (code) => process.exit(code ?? 0));

// 任一信号转发给服务进程，保证 docker stop 的优雅关闭
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => server.kill(sig));
}
