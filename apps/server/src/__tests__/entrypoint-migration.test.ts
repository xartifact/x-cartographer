import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * 容器入口的迁移链契约（B1）。
 *
 * 防的是最难发现的失败形态：**表列都在、API 返回 200、数据却全空**。
 * 0013 之后 `products.workspace_id` 列存在，但从旧版本升上来的行全是 NULL；
 * 所有 scope 查询都按 `workspace_id = <scope>` 过滤 → 产品"消失"。
 *
 * 因此 entrypoint 必须 DDL → workspace 编排 → 才启动服务，且 readiness 要把
 * 「零 active 空间 / 有未归属产品」判为未就绪。
 *
 * ## PGlite 多进程纪律（本文件的核心约束）
 *
 * PGlite 是单实例嵌入式库，同一目录同时只能被一个进程打开。锁文件
 * `.xpr-db.pid` 由 `acquirePgliteLock()` 写入，**只在进程退出时清理**；
 * `closeDb()` 只关句柄、不删锁。因此：
 *
 * 本文件**从不在测试进程内打开数据库目录**。所有建库、写种子、查询、编排
 * 都在独立子进程完成，子进程退出即释放锁——这也正是 entrypoint 的真实形态。
 * 观察结果通过子进程 stdout 的 JSON 回传。
 */

// __tests__ 位于 apps/server/src/__tests__：仓库根要上溯四级。
const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..", "..");
const SERVER_DIR = join(REPO_ROOT, "apps/server");

interface Run {
  code: number;
  output: string;
}

/** 以独立进程跑 apps/server 下的脚本（路径相对 apps/server）。 */
async function runScript(script: string, dbDir: string, args: string[] = []): Promise<Run> {
  const proc = Bun.spawn(["bun", "run", script, ...args], {
    cwd: SERVER_DIR,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, DATABASE_URL: "", XPR_DB_DIR: dbDir },
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, output: `${out}${err}` };
}

/** 子进程里可以执行的固定探针（不接收外部输入，故无拼接面）。 */
const PROBES = {
  unassignedProducts: `SELECT count(*)::int AS n FROM products WHERE workspace_id IS NULL`,
  workspaces: `SELECT count(*)::int AS n FROM workspaces`,
  indexRows: `SELECT count(*)::int AS n FROM evidence_scope_index`,
  productScopes: `
    SELECT p.id AS id, p.workspace_id AS workspace_id, w.status AS status
    FROM products p LEFT JOIN workspaces w ON w.id = p.workspace_id
    WHERE p.id LIKE 'PROD-LEGACY-%' ORDER BY p.id`,
  evidenceScope: `
    SELECT workspace_id FROM evidence_scope_index
    WHERE ledger_kind = 'status_change' AND evidence_id = 'SC-LEGACY-1'`,
  // 一次一条：`sql.raw()` 走简单查询协议，不支持多语句。
  seedProducts: `
    INSERT INTO products (id, name, description, settings, provenance)
    VALUES ('PROD-LEGACY-1','legacy-one','old','{}'::jsonb,'imported'),
           ('PROD-LEGACY-2','legacy-two','old','{}'::jsonb,'imported')
    ON CONFLICT (id) DO NOTHING`,
  seedEvidence: `
    INSERT INTO status_changes (id, entity_id, entity_type, previous_status, new_status, reason)
    VALUES ('SC-LEGACY-1','PROD-LEGACY-1','product','(none)','constraint_written','legacy evidence')
    ON CONFLICT (id) DO NOTHING`,
} as const;

type ProbeName = keyof typeof PROBES;

/** 在子进程里跑一条固定探针，返回行数组（进程退出即释放 PGlite 锁）。 */
async function probe<T = Array<Record<string, unknown>>>(
  dbDir: string,
  name: ProbeName,
): Promise<T> {
  const program = [
    'const { ensureDb, rowsOf } = await import("@x-cartographer/db");',
    'const { sql } = await import("drizzle-orm");',
    'const db = await ensureDb();',
    'const rows = rowsOf(await db.execute(sql.raw(process.argv[1])));',
    // 日志（db.ready 等）会写 stdout，直接 JSON.parse 会失败：
    // 用标记行把结果与日志分开，调用方只取最后一个标记之后的内容。
    'process.stdout.write("\\n__PROBE__" + JSON.stringify(rows ?? []) + "\\n");',
    'process.exit(0);',
  ].join("\n");
  const proc = Bun.spawn(["bun", "-e", program, PROBES[name]], {
    cwd: SERVER_DIR,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, DATABASE_URL: "", XPR_DB_DIR: dbDir },
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  if (code !== 0) throw new Error(`probe ${name} failed: ${err.slice(-1200)}`);
  const marker = out.lastIndexOf("__PROBE__");
  if (marker === -1) throw new Error(`probe ${name}: no result marker in stdout: ${out.slice(-800)}`);
  return JSON.parse(out.slice(marker + "__PROBE__".length).trim()) as T;
}

/** 子进程里读 readiness（在同一进程内 open→query→exit，符合单实例纪律）。 */
async function readiness(
  dbDir: string,
): Promise<{ ok: boolean; dataIssues: string[]; activeWorkspaces: number; unassigned: number }> {
  // 用模板字面量拼子进程程序：比数组 join 更易读，也避免多层转义出错。
  const program = `
const m = await import("./src/lib/schema-health.ts");
const h = await m.checkSchemaHealth();
process.stdout.write(
  "\\n__PROBE__" +
    JSON.stringify({
      ok: h.ok,
      dataIssues: h.dataIssues,
      activeWorkspaces: h.data.activeWorkspaces,
      unassigned: h.data.unassignedProducts,
    }) +
    "\\n",
);
process.exit(0);
`;
  const proc = Bun.spawn(["bun", "-e", program], {
    cwd: SERVER_DIR,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, DATABASE_URL: "", XPR_DB_DIR: dbDir },
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  if (code !== 0) throw new Error(`readiness probe failed: ${err.slice(-1200)}`);
  const marker = out.lastIndexOf("__PROBE__");
  if (marker === -1)
    throw new Error(`readiness probe: no result marker in stdout: ${out.slice(-800)}`);
  return JSON.parse(out.slice(marker + "__PROBE__".length).trim()) as {
    ok: boolean;
    dataIssues: string[];
    activeWorkspaces: number;
    unassigned: number;
  };
}

/** 造"旧库"：DDL 建表 + 写入归属为空的产品与证据（均在子进程）。 */
async function seedLegacyDb(dbDir: string): Promise<void> {
  const ddl = await runScript("scripts/migrate-schema.ts", dbDir);
  if (ddl.code !== 0) throw new Error(`migrate-schema failed: ${ddl.output.slice(-1500)}`);
  await probe(dbDir, "seedProducts");
  await probe(dbDir, "seedEvidence");
}

let tmpRoot: string;

beforeAll(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), "xcart-entrypoint-"));
});

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

describe("entrypoint migration chain (B1)", () => {
  test("legacy DB: orchestration makes products visible to scope queries", async () => {
    const dbDir = join(tmpRoot, "legacy");
    await seedLegacyDb(dbDir);

    // 编排前：产品已存在但未归属
    const before = await probe<Array<{ n: number }>>(dbDir, "unassignedProducts");
    expect(Number(before[0]!.n)).toBe(2);

    // entrypoint 的第 2 步
    const orchestrate = await runScript("scripts/migrate-workspaces.ts", dbDir);
    if (orchestrate.code !== 0) throw new Error(`ORCH_FAIL: ${orchestrate.output.slice(-2000)}`);
    expect(orchestrate.output).toContain("WORKSPACE MIGRATION PASS");

    // 回填后：全部归属 WS-000（active）
    const rows = await probe<
      Array<{ id: string; workspace_id: string; status: string }>
    >(dbDir, "productScopes");
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.workspace_id).toBe("WS-000");
      expect(row.status).toBe("active");
    }

    // 证据投影就位（可见性靠它，不靠 entity_id 反查）
    const ev = await probe<Array<{ workspace_id: string }>>(dbDir, "evidenceScope");
    expect(ev).toHaveLength(1);
    expect(ev[0]!.workspace_id).toBe("WS-000");
  }, 120_000);

  test("running the chain twice is idempotent and does not duplicate index rows", async () => {
    const dbDir = join(tmpRoot, "twice");
    await seedLegacyDb(dbDir);

    const first = await runScript("scripts/migrate-workspaces.ts", dbDir);
    if (first.code !== 0) throw new Error(`ORCH1_FAIL: ${first.output.slice(-2000)}`);

    const indexAfterFirst = Number(
      (await probe<Array<{ n: number }>>(dbDir, "indexRows"))[0]!.n,
    );
    const wsAfterFirst = Number((await probe<Array<{ n: number }>>(dbDir, "workspaces"))[0]!.n);
    expect(wsAfterFirst).toBe(1); // 只有 WS-000

    const second = await runScript("scripts/migrate-workspaces.ts", dbDir);
    if (second.code !== 0) throw new Error(`ORCH2_FAIL: ${second.output.slice(-2000)}`);
    expect(second.output).toContain("WORKSPACE MIGRATION PASS");

    // 第二次：不新增空间、不重复插索引行
    expect(Number((await probe<Array<{ n: number }>>(dbDir, "workspaces"))[0]!.n)).toBe(
      wsAfterFirst,
    );
    expect(Number((await probe<Array<{ n: number }>>(dbDir, "indexRows"))[0]!.n)).toBe(
      indexAfterFirst,
    );
  }, 120_000);

  test("readiness reports not-ready on an un-orchestrated DB (products unassigned)", async () => {
    // 只跑 DDL、不跑编排：正是「新镜像启动、入口漏了第 2 步」的形状。
    const dbDir = join(tmpRoot, "ddl-only");
    await seedLegacyDb(dbDir);

    const health = await readiness(dbDir);
    // 表列都在；但数据未就绪必须被单独报出。
    expect(health.unassigned).toBeGreaterThan(0);
    expect(health.activeWorkspaces).toBe(0);
    expect(health.dataIssues.length).toBeGreaterThan(0);
    expect(health.ok).toBe(false); // 关键：不能让 200 掩盖「产品全消失」
    expect(health.dataIssues.join(" ")).toContain("migrate-workspaces.ts");
  }, 120_000);

  test("readiness is ready after orchestration completes", async () => {
    const dbDir = join(tmpRoot, "ready");
    await seedLegacyDb(dbDir);

    const orchestrate = await runScript("scripts/migrate-workspaces.ts", dbDir);
    if (orchestrate.code !== 0) throw new Error(`ORCH_FAIL: ${orchestrate.output.slice(-2000)}`);

    const health = await readiness(dbDir);
    expect(health.dataIssues).toEqual([]);
    expect(health.activeWorkspaces).toBeGreaterThanOrEqual(1);
    expect(health.unassigned).toBe(0);
    expect(health.ok).toBe(true);
  }, 120_000);

  test("entrypoint runs DDL → orchestration → serve, and exits on failure", async () => {
    // 结构契约：顺序不可回退，失败必须退出而不是带病启动。
    // 真正 spawn 入口会启动长驻服务进程，故对源码做顺序断言。
    const entrypoint = await Bun.file(join(SERVER_DIR, "src/entrypoint.ts")).text();

    const ddlAt = entrypoint.indexOf("migrate-schema.ts");
    const orchestrateAt = entrypoint.indexOf("migrate-workspaces.ts");
    const serveAt = entrypoint.indexOf("apps/server/src/index.ts");
    expect(ddlAt).toBeGreaterThan(-1);
    expect(orchestrateAt).toBeGreaterThan(ddlAt);
    expect(serveAt).toBeGreaterThan(orchestrateAt);

    expect(entrypoint).toContain("process.exit(code)");
    expect(entrypoint).toContain("不启动服务");
  });
});
