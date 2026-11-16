// 工作空间与产品族 —— 行为测试（bun:test，app.request 免启动服务）
//
// 覆盖契约 docs/design/workspaces-implementation-contract.md 的可观察条款：
//   1. scope 必填与 fail-closed（缺 header 400，不返回任何业务数据）
//   2. 新字段写入读回（workspace_id / family_id / family_name / 空间与族自身字段）
//   3. 跨空间读写（GET 200+null、写 403、不回显外域字段）
//   4. 归档语义（空间整域只读、族保成员禁新增）
//   5. 迁移预检与原子闭包（拆分阻断、多传拒绝、事务回滚、ID 守恒）
//   6. 证据归属（墓碑可见性、NULL 不可见、正文不可变）
//
// 隔离：独立临时目录 PGlite（不碰仓库 data/pglite，也不碰预览库）。
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { sql } from "drizzle-orm";
import { ensureDb, closeDb, rowsOf } from "@x-cartographer/db";
import { createApp } from "../app";

process.env.DATABASE_URL = "";
delete process.env.XPR_DB_DIR;

const app = createApp();
let tmpDir: string;
let originalCwd: string;

/** 显式 scope 请求器：每个 helper 都要求 workspaceId，杜绝隐式全量 */
function call(
  workspaceId: string | null,
  method: string,
  url: string,
  body?: unknown,
): Promise<Response> {
  const init: RequestInit = { method };
  const headers: Record<string, string> = {};
  if (workspaceId) headers["X-Workspace-Id"] = workspaceId;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  if (Object.keys(headers).length) init.headers = headers;
  return app.request(url, init) as Promise<Response>;
}

async function createWorkspace(name: string): Promise<string> {
  const res = await call(null, "POST", "/api/workspaces", { name });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function createFamily(workspaceId: string, name: string): Promise<string> {
  const res = await call(workspaceId, "POST", "/api/product-families", { name });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function createProduct(
  workspaceId: string,
  name: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const res = await call(workspaceId, "POST", "/api/products", { name, description: `${name} d`, ...extra });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function createActivity(workspaceId: string, productId: string, name: string): Promise<string> {
  const res = await call(workspaceId, "POST", "/api/user-activities", { productId, name });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function createStory(
  workspaceId: string,
  activityId: string,
  title: string,
): Promise<string> {
  const res = await call(workspaceId, "POST", "/api/stories", {
    activityId,
    title,
    description: "",
    priority: "high",
    estimation: 1,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function createTask(
  workspaceId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; id?: string }> {
  const res = await call(workspaceId, "POST", "/api/dev-tasks", {
    description: "",
    priority: "P2",
    estimation: 1,
    ...body,
  });
  const json = (await res.json()) as { id?: string };
  return { status: res.status, id: json.id };
}

beforeAll(async () => {
  originalCwd = process.cwd();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xcart-workspace-test-"));
  process.chdir(tmpDir);
  await ensureDb();
});

afterAll(async () => {
  await closeDb();
  process.chdir(originalCwd);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(async () => {
  const db = await ensureDb();
  await db.execute(sql`
    TRUNCATE TABLE
      evidence_scope_index,
      product_relationship_events,
      product_relationship_requests,
      status_changes,
      products,
      product_families,
      workspaces,
      app_settings
    CASCADE`);
});

describe("1. scope 必填：缺 header 一律 fail-closed", () => {
  it("全部业务端点在无 scope 时 400 workspace_required，且体内不含业务数据", async () => {
    const ws = await createWorkspace("A");
    const productId = await createProduct(ws, "P");

    const probes: Array<[string, string]> = [
      ["GET", "/api/products"],
      ["GET", "/api/products/search?q=x"],
      ["GET", "/api/products/profile-directory"],
      ["GET", `/api/products/${productId}`],
      ["GET", "/api/user-activities?productId=" + productId],
      ["GET", "/api/dev-tasks/all"],
      ["GET", "/api/dev-tasks/active"],
      ["GET", "/api/status-changes"],
      ["GET", `/api/status-changes?entityId=${productId}`],
      ["GET", "/api/milestones?productId=" + productId],
      ["GET", "/api/adr-records?productId=" + productId],
      ["GET", "/api/system-modules?productId=" + productId],
      ["GET", "/api/product-relationships"],
      ["GET", "/api/product-families"],
    ];
    for (const [method, url] of probes) {
      const res = await call(null, method, url);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe("workspace_required");
    }
  });

  it("工作空间发现/管理是豁免入口（GET /api/workspaces 无 scope 可用）", async () => {
    await createWorkspace("A");
    const res = await call(null, "GET", "/api/workspaces");
    expect(res.status).toBe(200);
    const list = (await res.json()) as Array<{ id: string; product_count: number }>;
    expect(Array.isArray(list)).toBe(true);
    expect(list[0]).toHaveProperty("product_count");
  });

  it("未知 workspace header → 404 workspace_not_found", async () => {
    const res = await call("WS-NOPE", "GET", "/api/products");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("workspace_not_found");
  });
});

describe("2. 新字段写入读回", () => {
  it("workspace / family 自身字段逐项读回", async () => {
    const res = await call(null, "POST", "/api/workspaces", {
      name: "带回读",
      note: "备注内容",
      provenance: "human_asserted",
    });
    const { id } = (await res.json()) as { id: string };
    const read = (await (await call(null, "GET", `/api/workspaces/${id}`)).json()) as Record<
      string,
      unknown
    >;
    expect(read.name).toBe("带回读");
    expect(read.note).toBe("备注内容");
    expect(read.status).toBe("active");
    expect(read.provenance).toBe("human_asserted");
    expect(read.archived_at).toBeNull();
    expect(read.product_count).toBe(0);
    expect(read.family_count).toBe(0);

    const fam = await createFamily(id, "族一");
    const famRead = (await (await call(id, "GET", `/api/product-families/${fam}`)).json()) as Record<
      string,
      unknown
    >;
    expect(famRead.workspace_id).toBe(id);
    expect(famRead.name).toBe("族一");
    expect(famRead.status).toBe("active");
    expect(famRead.product_count).toBe(0);
  });

  it("product 的 workspace_id / family_id / family_name 写入后逐项读回", async () => {
    const ws = await createWorkspace("W");
    const fam = await createFamily(ws, "生态族");
    const pid = await createProduct(ws, "带族产品", { familyId: fam });

    const read = (await (await call(ws, "GET", `/api/products/${pid}`)).json()) as Record<
      string,
      unknown
    >;
    expect(read.workspace_id).toBe(ws);
    expect(read.family_id).toBe(fam);
    expect(read.family_name).toBe("生态族");

    // 移出族：null 必须真的落库并读回 null
    const patch = await call(ws, "PATCH", `/api/products/${pid}`, { familyId: null });
    expect(patch.status).toBe(200);
    const after = (await (await call(ws, "GET", `/api/products/${pid}`)).json()) as Record<
      string,
      unknown
    >;
    expect(after.family_id).toBeNull();
    expect(after.family_name).toBeNull();
  });

  it("product PATCH 不能改 workspace 归属（400 workspace_immutable）", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pid = await createProduct(a, "不搬家");
    const res = await call(a, "PATCH", `/api/products/${pid}`, { workspaceId: b });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("workspace_immutable");
  });

  it("create 的 body workspaceId 与 header 冲突 → 400（请求自相矛盾）", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const res = await call(a, "POST", "/api/products", { name: "X", workspaceId: b });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("workspace_mismatch");
  });

  it("族必须属同一空间（family_workspace_mismatch）", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const famB = await createFamily(b, "B族");
    const res = await call(a, "POST", "/api/products", { name: "Y", familyId: famB });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "family_workspace_mismatch",
    );
  });
});

describe("3. 跨空间读写隔离", () => {
  it("列表 / 搜索 / 目录只返回本空间", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    await createProduct(a, "A产品");
    await createProduct(b, "B产品");

    for (const url of ["/api/products", "/api/products/search?q=产品", "/api/products/profile-directory"]) {
      const rows = (await (await call(a, "GET", url)).json()) as Array<{ name: string }>;
      expect(rows.map((r) => r.name)).toEqual(["A产品"]);
    }
  });

  it("跨空间 GET /:id 与 /consumers 返回 200 + null", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pid = await createProduct(a, "A的");
    const detail = await call(b, "GET", `/api/products/${pid}`);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toBeNull();
    const consumers = await call(b, "GET", `/api/products/${pid}/consumers`);
    expect(consumers.status).toBe(200);
    expect(await consumers.json()).toBeNull();
  });

  it("跨空间 PATCH / DELETE 拒绝且不回显外域字段", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pid = await createProduct(a, "秘密产品");

    const patch = await call(b, "PATCH", `/api/products/${pid}`, { name: "改名" });
    expect(patch.status).toBe(403);
    const patchText = await patch.text();
    expect(patchText).not.toContain("秘密产品");
    expect((JSON.parse(patchText) as { error: { code: string } }).error.code).toBe("workspace_mismatch");

    const del = await call(b, "DELETE", `/api/products/${pid}`);
    expect(del.status).toBe(403);
    // 数据必须仍在
    const still = (await (await call(a, "GET", `/api/products/${pid}`)).json()) as { name: string };
    expect(still.name).toBe("秘密产品");
  });

  it("不存在的 id 保持幂等 200（不误报越界）", async () => {
    const a = await createWorkspace("A");
    expect((await call(a, "DELETE", "/api/products/PROD-999")).status).toBe(200);
    expect((await call(a, "PATCH", "/api/products/PROD-999", { name: "x" })).status).toBe(200);
  });

  it("跨空间写子实体被拒（活动/故事/任务/版本/模块/ADR）", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pidA = await createProduct(a, "A产品");

    expect((await call(b, "POST", "/api/user-activities", { productId: pidA, name: "x" })).status).toBe(403);
    expect(
      (await call(b, "POST", "/api/milestones", { product_id: pidA, name: "x" })).status,
    ).toBe(403);
    expect(
      (await call(b, "POST", "/api/adr-records", {
        product_id: pidA,
        title: "x",
        context: "c",
        decision: "d",
      })).status,
    ).toBe(403);
    expect(
      (await call(b, "PUT", "/api/system-modules/m", { id: "m", product_id: pidA, name: "M" })).status,
    ).toBe(403);
  });

  it("跨空间任务依赖被拒（workspace_mismatch），同空间允许", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pidA = await createProduct(a, "A产品");
    const actA = await createActivity(a, pidA, "活动");
    const storyA = await createStory(a, actA, "故事");
    const t1 = await createTask(a, { storyId: storyA, title: "A任务" });
    expect(t1.status).toBe(201);

    const pidB = await createProduct(b, "B产品");
    const actB = await createActivity(b, pidB, "活动");
    const storyB = await createStory(b, actB, "故事");
    const crossTask = await createTask(b, { storyId: storyB, title: "B任务", dependencies: [t1.id!] });
    expect(crossTask.status).toBe(403);

    const t2 = await createTask(a, { storyId: storyA, title: "A任务2" });
    const sameScope = await createTask(a, { storyId: storyA, title: "A任务3", dependencies: [t2.id!] });
    expect(sameScope.status).toBe(201);
  });

  it("跨空间产品关系被拒；同空间跨族允许", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pa1 = await createProduct(a, "A1");
    const pa2 = await createProduct(a, "A2");
    const pb = await createProduct(b, "B1");

    const cross = await call(a, "POST", "/api/product-relationships", {
      consumerProductId: pa1,
      providerProductId: pb,
      kind: "uses_library",
      name: "x",
      basis: "b",
      reason: "r",
      idempotencyKey: "k-cross",
    });
    expect(cross.status).toBe(403);

    const fam = await createFamily(a, "另一族");
    await call(a, "PATCH", `/api/products/${pa2}`, { familyId: fam });
    const ok = await call(a, "POST", "/api/product-relationships", {
      consumerProductId: pa1,
      providerProductId: pa2,
      kind: "uses_library",
      name: "x",
      basis: "b",
      reason: "r",
      idempotencyKey: "k-ok",
    });
    expect(ok.status).toBe(201);
  });
});

describe("4. 归档语义", () => {
  it("空间归档后整域只读，但读仍可用；可解归档", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pid = await createProduct(a, "P");

    expect((await call(null, "POST", `/api/workspaces/${a}/archive`, {})).status).toBe(200);

    // 读可用
    const list = await call(a, "GET", "/api/products");
    expect(list.status).toBe(200);
    expect(((await list.json()) as unknown[]).length).toBe(1);

    // 写全拒
    const writes: Array<[string, string, unknown?]> = [
      ["POST", "/api/products", { name: "新" }],
      ["PATCH", `/api/products/${pid}`, { name: "改" }],
      ["DELETE", `/api/products/${pid}`],
      ["POST", "/api/product-families", { name: "族" }],
      ["POST", `/api/status-changes`, {
        entityId: pid,
        entityType: "product",
        previousStatus: "a",
        newStatus: "b",
      }],
    ];
    for (const [method, url, body] of writes) {
      const res = await call(a, method, url, body);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("workspace_archived");
    }

    // 解归档后恢复可写
    expect((await call(null, "POST", `/api/workspaces/${a}/restore`, {})).status).toBe(200);
    expect((await call(a, "PATCH", `/api/products/${pid}`, { name: "可以改了" })).status).toBe(200);
  });

  it("族归档：保成员、禁新增、允许移出、成员仍可编辑、同族重复提交幂等", async () => {
    const ws = await createWorkspace("W");
    const fam = await createFamily(ws, "归档族");
    const member = await createProduct(ws, "成员", { familyId: fam });
    const outsider = await createProduct(ws, "外部");

    expect((await call(ws, "POST", `/api/product-families/${fam}/archive`, {})).status).toBe(200);

    // 成员保留
    const read = (await (await call(ws, "GET", `/api/products/${member}`)).json()) as {
      family_id: string;
    };
    expect(read.family_id).toBe(fam);

    // 新增成员被拒
    const join = await call(ws, "PATCH", `/api/products/${outsider}`, { familyId: fam });
    expect(join.status).toBe(409);
    expect(((await join.json()) as { error: { code: string } }).error.code).toBe("family_archived");

    // 同族重复提交幂等放行（不算新增成员）
    const same = await call(ws, "PATCH", `/api/products/${member}`, { familyId: fam });
    expect(same.status).toBe(200);

    // 成员产品其他字段仍可编辑
    expect((await call(ws, "PATCH", `/api/products/${member}`, { name: "改名" })).status).toBe(200);

    // 允许移出
    expect((await call(ws, "PATCH", `/api/products/${member}`, { familyId: null })).status).toBe(200);
  });

  it("非空空间不可删；至少保留一个 active 空间", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    await createProduct(a, "P");

    const nonEmpty = await call(null, "DELETE", `/api/workspaces/${a}`);
    expect(nonEmpty.status).toBe(409);
    expect(((await nonEmpty.json()) as { error: { code: string } }).error.code).toBe("workspace_not_empty");

    // 删掉空的 b 之后，a 是最后的空间 → 归档 a 必须被拒
    expect((await call(null, "DELETE", `/api/workspaces/${b}`)).status).toBe(200);
    const lastActive = await call(null, "POST", `/api/workspaces/${a}/archive`, {});
    expect(lastActive.status).toBe(409);
    expect(((await lastActive.json()) as { error: { code: string } }).error.code).toBe(
      "workspace_last_active",
    );
  });

  it("族有成员时不可删（family_not_empty）", async () => {
    const ws = await createWorkspace("W");
    const fam = await createFamily(ws, "族");
    await createProduct(ws, "成员", { familyId: fam });
    const res = await call(ws, "DELETE", `/api/product-families/${fam}`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("family_not_empty");
  });
});

describe("5. 迁移预检与原子闭包", () => {
  async function setupPair() {
    const a = await createWorkspace("源");
    const b = await createWorkspace("目标");
    const p1 = await createProduct(a, "P1");
    const p2 = await createProduct(a, "P2");
    const rel = await call(a, "POST", "/api/product-relationships", {
      consumerProductId: p1,
      providerProductId: p2,
      kind: "uses_library",
      name: "x",
      basis: "b",
      reason: "r",
      idempotencyKey: "k1",
    });
    expect(rel.status).toBe(201);
    return { a, b, p1, p2 };
  }

  it("预检列出闭包与全状态关系，且只读", async () => {
    const { a, b, p1, p2 } = await setupPair();
    const res = await call(a, "GET", `/api/products/${p1}/transfer-preflight?targetWorkspaceId=${b}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      allowed: boolean;
      closure: { product_ids: string[]; complete: boolean };
      relationships: { total: number; by_status: Record<string, number> };
    };
    expect(body.closure.product_ids.sort()).toEqual([p1, p2].sort());
    expect(body.closure.complete).toBe(true);
    expect(body.relationships.total).toBe(1);
    // 关系新建缺省 planned（既有契约），预检必须把它算进「全状态」
    expect(body.relationships.by_status.planned).toBe(1);
    expect(body.relationships.by_status.retired).toBe(0);
    // 只读：产品仍在源空间
    expect(((await (await call(a, "GET", `/api/products/${p1}`)).json()) as { workspace_id: string }).workspace_id).toBe(a);
  });

  it("拆分迁移被阻断（incomplete_closure），零变更", async () => {
    const { a, b, p1, p2 } = await setupPair();
    const res = await call(a, "POST", "/api/product-transfers", {
      productIds: [p1],
      targetWorkspaceId: b,
      familyId: null,
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string; blockers: Array<{ code: string }> } };
    expect(body.error.code).toBe("workspace_migration_blocked");
    expect(body.error.blockers.some((x) => x.code === "incomplete_closure")).toBe(true);
    // 零变更
    for (const pid of [p1, p2]) {
      expect(((await (await call(a, "GET", `/api/products/${pid}`)).json()) as { workspace_id: string }).workspace_id).toBe(a);
    }
  });

  it("多传闭包外产品被拒（workspace_migration_scope_error）", async () => {
    const { a, b, p1, p2 } = await setupPair();
    const p3 = await createProduct(a, "P3-无关");
    const res = await call(a, "POST", "/api/product-transfers", {
      productIds: [p1, p2, p3],
      targetWorkspaceId: b,
      familyId: null,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "workspace_migration_scope_error",
    );
    expect(((await (await call(a, "GET", `/api/products/${p3}`)).json()) as { workspace_id: string }).workspace_id).toBe(a);
  });

  it("整闭包迁移成功：ID/故事/任务/证据全部守恒，仅 workspace 变更", async () => {
    const { a, b, p1, p2 } = await setupPair();
    const act = await createActivity(a, p1, "活动");
    const story = await createStory(a, act, "故事");
    const task = await createTask(a, { storyId: story, title: "任务" });
    expect(task.status).toBe(201);

    const db0 = await ensureDb();
    const before = {
      products: rowsOf(await db0.execute(sql`SELECT count(*)::int AS n FROM products`))[0]!.n,
      stories: rowsOf(await db0.execute(sql`SELECT count(*)::int AS n FROM user_stories`))[0]!.n,
      tasks: rowsOf(await db0.execute(sql`SELECT count(*)::int AS n FROM dev_tasks`))[0]!.n,
    };
    // 迁移会为每个迁移产品**追加**一条账本证据（约束写入留痕），
    // 所以证据只能是「不减少 + 原有行不变」，不能断言总数相等。
    const beforeEvidence = new Set(
      rowsOf(await db0.execute(sql`SELECT id FROM status_changes`)).map((r) => String(r.id)),
    );

    const res = await call(a, "POST", "/api/product-transfers", {
      productIds: [p1, p2],
      targetWorkspaceId: b,
      familyId: null,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { moved_product_ids: string[]; updated: { products: number } };
    expect(body.moved_product_ids.sort()).toEqual([p1, p2].sort());
    expect(body.updated.products).toBe(2);

    // 产品已在新空间，ID 与深树不变
    const moved = (await (await call(b, "GET", `/api/products/${p1}`)).json()) as {
      workspace_id: string;
      user_activities: Array<{ id: string; stories: Array<{ id: string; dev_tasks: Array<{ id: string }> }> }>;
    };
    expect(moved.workspace_id).toBe(b);
    expect(moved.user_activities[0]!.id).toBe(act);
    expect(moved.user_activities[0]!.stories[0]!.id).toBe(story);
    expect(moved.user_activities[0]!.stories[0]!.dev_tasks[0]!.id).toBe(task.id!);

    // 源空间不再可见
    expect(await (await call(a, "GET", `/api/products/${p1}`)).json()).toBeNull();

    // 结构化实体行数守恒；既有证据一条不少
    const db1 = await ensureDb();
    const after = {
      products: rowsOf(await db1.execute(sql`SELECT count(*)::int AS n FROM products`))[0]!.n,
      stories: rowsOf(await db1.execute(sql`SELECT count(*)::int AS n FROM user_stories`))[0]!.n,
      tasks: rowsOf(await db1.execute(sql`SELECT count(*)::int AS n FROM dev_tasks`))[0]!.n,
    };
    expect(after).toEqual(before);
    const afterEvidence = new Set(
      rowsOf(await db1.execute(sql`SELECT id FROM status_changes`)).map((r) => String(r.id)),
    );
    for (const id of beforeEvidence) expect(afterEvidence.has(id)).toBe(true);
  });

  it("预检后新增跨空间引用 → 提交 409 且全量回滚", async () => {
    const a = await createWorkspace("源");
    const b = await createWorkspace("目标");
    const c = await createWorkspace("第三方");
    const p1 = await createProduct(a, "P1");
    const pC = await createProduct(c, "C产品");

    // 预检时没有引用
    const pre = (await (await call(a, "GET", `/api/products/${p1}/transfer-preflight?targetWorkspaceId=${b}`)).json()) as {
      allowed: boolean;
      closure: { product_ids: string[] };
    };
    expect(pre.allowed).toBe(true);
    expect(pre.closure.product_ids).toEqual([p1]);

    // 预检之后：C 空间的产品与 p1 建立关系（需要先让两端同空间才允许…
    // 因此构造「脏数据」：直连 SQL 写一条跨空间关系，模拟并发窗口里的历史脏行）
    const db = await ensureDb();
    await db.execute(sql`
      INSERT INTO product_relationships
        (id, consumer_product_id, provider_product_id, kind, name, description, status, provenance, basis, revision)
      VALUES ('REL-CROSS', ${p1}, ${pC}, 'uses_library', 'x', '', 'active', 'agent_inferred', 'b', 1)`);

    const res = await call(a, "POST", "/api/product-transfers", {
      productIds: [p1],
      targetWorkspaceId: b,
      familyId: null,
    });
    expect(res.status).toBe(409);
    // 回滚：p1 仍在源空间
    expect(((await (await call(a, "GET", `/api/products/${p1}`)).json()) as { workspace_id: string }).workspace_id).toBe(a);
  });

  it("目标空间不存在 → 409 且 blockers 含 target_workspace_not_found", async () => {
    const a = await createWorkspace("源");
    const p = await createProduct(a, "P");
    const res = await call(a, "POST", "/api/product-transfers", {
      productIds: [p],
      targetWorkspaceId: "WS-NOPE",
      familyId: null,
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string; blockers: Array<{ code: string }> } };
    expect(body.error.code).toBe("workspace_migration_blocked");
    expect(body.error.blockers.some((x) => x.code === "target_workspace_not_found")).toBe(true);
  });
});

describe("5b. 迁移越权与非法请求（QA T1/T2/T3 回归）", () => {
  it("T1 用 A 空间的 header 迁 B 空间的产品 → 拒绝且零变更", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const c = await createWorkspace("C");
    const pB = await createProduct(b, "B的产品");

    const res = await call(a, "POST", "/api/product-transfers", {
      productIds: [pB],
      targetWorkspaceId: c,
      familyId: null,
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string; blockers: Array<{ code: string }> } };
    expect(body.error.code).toBe("workspace_migration_blocked");
    expect(body.error.blockers.some((x) => x.code === "same_workspace")).toBe(true);
    // 归属完全没变
    expect(
      ((await (await call(b, "GET", `/api/products/${pB}`)).json()) as { workspace_id: string })
        .workspace_id,
    ).toBe(b);
  });

  it("T2 未知产品 ID → 拒绝（不是假成功）", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const res = await call(a, "POST", "/api/product-transfers", {
      productIds: ["PROD-DOES-NOT-EXIST"],
      targetWorkspaceId: b,
      familyId: null,
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { blockers: Array<{ code: string }> } };
    expect(body.error.blockers.some((x) => x.code === "product_not_found")).toBe(true);
  });

  it("T3 source == target → 拒绝（原地迁移不算成功）", async () => {
    const a = await createWorkspace("A");
    const p = await createProduct(a, "P");
    const res = await call(a, "POST", "/api/product-transfers", {
      productIds: [p],
      targetWorkspaceId: a,
      familyId: null,
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { blockers: Array<{ code: string }> } };
    expect(body.error.blockers.some((x) => x.code === "same_workspace")).toBe(true);
  });
});

describe("5c. 锁内重验（确定性构造陈旧状态，不依赖并发调度）", () => {
  /**
   * PGlite 是单连接嵌入式库：持锁事务里再开事务必然自锁，**不能**用它造真并发。
   * 因此这里用另一种确定性手法——直连 SQL 制造「等锁前的校验已陈旧」的状态
   * （产品的 workspace 被绕过 API 改掉），再断言仓储在锁内重验时拒绝。
   * 真并发行为由 READ COMMITTED + advisory lock 保证（见契约 §7）。
   */
  it("关系写入：产品已被挪到别的空间 → 仓储在锁内重验时拒绝，不写入跨空间边", async () => {
    const db = await ensureDb();
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const c = await createWorkspace("C");
    const p1 = await createProduct(a, "P1");
    const p2 = await createProduct(a, "P2");

    // 造陈旧状态：p2 已被并发迁移到 C（直连 SQL 模拟，绕过路由层校验）
    await db.execute(sql`UPDATE products SET workspace_id = ${c} WHERE id = ${p2}`);

    const res = await call(a, "POST", "/api/product-relationships", {
      consumerProductId: p1,
      providerProductId: p2,
      kind: "uses_library",
      name: "stale-scope",
      basis: "b",
      reason: "r",
      idempotencyKey: "k-stale",
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("workspace_mismatch");
    // 没有写入任何关系
    expect((await (await call(a, "GET", "/api/product-relationships")).json()) as unknown[]).toHaveLength(0);
    expect((await (await call(c, "GET", "/api/product-relationships")).json()) as unknown[]).toHaveLength(0);
  });

  it("任务依赖写入：依赖任务已被挪到别的空间 → 锁内重验拒绝", async () => {
    const db = await ensureDb();
    const a = await createWorkspace("A");
    const c = await createWorkspace("C");
    const p1 = await createProduct(a, "P1");
    const act = await createActivity(a, p1, "活动");
    const story = await createStory(a, act, "故事");
    const mine = await createTask(a, { storyId: story, title: "本任务" });
    const other = await createTask(a, { storyId: story, title: "将被挪走" });
    expect(mine.status).toBe(201);
    expect(other.status).toBe(201);

    // 造陈旧状态：把 other 的产品锚定改到另一空间（模拟并发迁移后的残留）
    await db.execute(sql`UPDATE dev_tasks SET product_id = NULL WHERE id = ${other.id}`);
    const pC = await createProduct(c, "C产品");
    await db.execute(sql`UPDATE dev_tasks SET product_id = ${pC} WHERE id = ${other.id}`);

    const res = await call(a, "POST", "/api/dev-tasks", {
      storyId: story,
      title: "依赖越界任务",
      description: "",
      priority: "P2",
      estimation: 1,
      dependencies: [other.id!],
    });
    expect(res.status).toBe(403);
  });

  it("本任务父产品已被迁走、依赖仍在原空间 → 锁内重验拒绝（不只是校验依赖端）", async () => {
    const db = await ensureDb();
    const src = await createWorkspace("源");
    const dst = await createWorkspace("目标");

    const pA = await createProduct(src, "A产品");
    const actA = await createActivity(src, pA, "A活动");
    const storyA = await createStory(src, actA, "A故事");
    const taskA = await createTask(src, { storyId: storyA, title: "A任务" });

    // 另一个仍在源空间的产品与任务（依赖方，锚定即将失效）
    const pStay = await createProduct(src, "留在源空间");
    const actS = await createActivity(src, pStay, "S活动");
    const storyS = await createStory(src, actS, "S故事");
    const taskS = await createTask(src, { storyId: storyS, title: "S任务" });
    const frozen = await createTask(src, { storyId: storyS, title: "S任务2" });

    // 模拟「迁移先提交」：把 taskS 的父产品（含故事链）挪到目标空间
    await db.execute(sql`UPDATE products SET workspace_id = ${dst} WHERE id = ${pStay}`);

    // 现在 source=src、依赖端 taskA 仍在 src（校验会通过），但本任务父链已在 dst。
    // 若只校验依赖端，就会写出一条 src→dst 的跨空间边。
    const res = await call(src, "PATCH", `/api/dev-tasks/${frozen.id}`, {
      dependencies: [taskA.id!],
    });
    expect(res.status).toBe(403);
  });

  it("仓储层抛出的 WorkspaceError 必须映射为 4xx，不掉进通用 500（QA D4 回归）", async () => {
    /**
     * 这条**绕过路由层前置校验**，直接打仓储：路由的 crossScopeTaskIds 会先拦住
     * 大多数跨空间依赖，因此只有仓储层（锁内重验）会抛 WorkspaceError 的场景
     * 才暴露「全局 onError 不认它 → 500」的缺陷。
     */
    const db = await ensureDb();
    const a = await createWorkspace("A");
    const c = await createWorkspace("C");
    const pC = await createProduct(c, "C产品");
    const actC = await createActivity(c, pC, "C活动");
    const storyC = await createStory(c, actC, "C故事");
    const taskC = await createTask(c, { storyId: storyC, title: "C任务" });

    const pA = await createProduct(a, "A产品");
    const actA = await createActivity(a, pA, "A活动");
    const storyA = await createStory(a, actA, "A故事");
    const taskA = await createTask(a, { storyId: storyA, title: "A任务" });

    // 直接调用仓储的 update（带 dependencies + 声明 scope A），依赖任务在 C：
    // 路由层已过（这里不经过路由），锁内重验会抛 WorkspaceError。
    const { DevTaskRepository, WorkspaceError } = await import("@x-cartographer/db");
    const repo = new DevTaskRepository();
    let thrown: unknown;
    try {
      await repo.update(taskA.id!, {
        dependencies: [taskC.id!],
        workspace_id: a,
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(WorkspaceError);
    expect((thrown as { status: number }).status).toBe(403);

    // 且全局错误映射把同类错误变成 4xx 而非 500（与 app.ts 的 onError 同语义）
    const probe = new (await import("hono")).Hono().get("/boom", () => {
      throw thrown as Error;
    });
    probe.onError((err, ctx) => {
      const { workspaceErrorBody } = require("@x-cartographer/db");
      if (err instanceof WorkspaceError) return ctx.json(workspaceErrorBody(err), err.status);
      return ctx.json({ error: "internal" }, 500);
    });
    const res = (await probe.request("/boom")) as Response;
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("workspace_mismatch");
  });

  it("迁移提交：闭包内新增跨空间关系（直连 SQL 造）→ 提交重算发现并阻断", async () => {
    const db = await ensureDb();
    const a = await createWorkspace("源");
    const b = await createWorkspace("目标");
    const c = await createWorkspace("第三方");
    const p1 = await createProduct(a, "P1");
    const pC = await createProduct(c, "C产品");

    const pre = (await (await call(a, "GET", `/api/products/${p1}/transfer-preflight?targetWorkspaceId=${b}`)).json()) as {
      allowed: boolean;
    };
    expect(pre.allowed).toBe(true);

    await db.execute(sql`
      INSERT INTO product_relationships
        (id, consumer_product_id, provider_product_id, kind, name, description, status, provenance, basis, revision)
      VALUES ('REL-PHANTOM', ${p1}, ${pC}, 'uses_library', 'phantom', '', 'active', 'agent_inferred', 'b', 1)`);

    const res = await call(a, "POST", "/api/product-transfers", {
      productIds: [p1],
      targetWorkspaceId: b,
      familyId: null,
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("workspace_migration_blocked");
    expect(
      ((await (await call(a, "GET", `/api/products/${p1}`)).json()) as { workspace_id: string })
        .workspace_id,
    ).toBe(a);
  });
});

describe("5d. 依赖闭包：预检与提交必须一致（design-audit P0 回归）", () => {
  /**
   * 最小 fixture（刻意不对称，避免成环掩盖方向错误）：
   *   A(待迁) 无依赖；B 的任务依赖 A 的任务，B 的产品只在 B 空间。
   * 期望：预检阻断（downstream 跨空间）；提交同样阻断且零变更。
   */
  it("下游 task 属于**别的空间** → 预检与提交都阻断", async () => {
    const src = await createWorkspace("源");
    const dst = await createWorkspace("目标");

    // A 空间：待迁产品 + 一个任务
    const pA = await createProduct(src, "A产品");
    const actA = await createActivity(src, pA, "A活动");
    const storyA = await createStory(src, actA, "A故事");
    const taskA = await createTask(src, { storyId: storyA, title: "A任务" });
    expect(taskA.status).toBe(201);

    // 别的空间的产品 + 任务（依赖 A 的任务）——story 锚定，无 product_id。
    // 跨空间依赖本应被写路径拒绝，故直连 SQL 造历史脏数据来验证 fail-closed。
    const far = await createWorkspace("远处空间");
    const pFar = await createProduct(far, "远处产品");
    const actO = await createActivity(far, pFar, "O活动");
    const storyO = await createStory(far, actO, "O故事");
    const taskO = await createTask(far, { storyId: storyO, title: "下游任务" });
    expect(taskO.status).toBe(201);
    const db = await ensureDb();
    await db.execute(
      sql`UPDATE dev_tasks SET dependencies = ${JSON.stringify([taskA.id])}::jsonb WHERE id = ${taskO.id}`,
    );

    // 预检：必须阻断（下游跨出闭包）
    const pre = (await (
      await call(src, "GET", `/api/products/${pA}/transfer-preflight?targetWorkspaceId=${dst}`)
    ).json()) as {
      allowed: boolean;
      blockers: Array<{ code: string; entity_id: string }>;
      dependencies: { cross_workspace: Array<{ direction: string; counterpart_product_id: string }> };
      closure: { product_ids: string[] };
    };
    expect(pre.allowed).toBe(false);
    expect(pre.blockers.some((b) => b.code === "cross_workspace_dependency")).toBe(true);
    expect(pre.blockers.some((b) => b.entity_id === taskO.id!)).toBe(true);
    expect(pre.dependencies.cross_workspace.some((d) => d.direction === "downstream")).toBe(true);
    expect(pre.closure.product_ids).toEqual([pA]);

    // 提交：必须同样阻断，且零变更
    const res = await call(src, "POST", "/api/product-transfers", {
      productIds: [pA],
      targetWorkspaceId: dst,
      familyId: null,
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string; blockers: Array<{ code: string }> } };
    expect(body.error.code).toBe("workspace_migration_blocked");
    expect(body.error.blockers.some((x) => x.code === "cross_workspace_dependency")).toBe(true);
    expect(
      ((await (await call(src, "GET", `/api/products/${pA}`)).json()) as { workspace_id: string })
        .workspace_id,
    ).toBe(src);
  });

  it("同空间下游依赖 → 闭包递归纳入该产品，整包迁移成功", async () => {
    const src = await createWorkspace("源");
    const dst = await createWorkspace("目标");

    const pA = await createProduct(src, "A产品");
    const actA = await createActivity(src, pA, "A活动");
    const storyA = await createStory(src, actA, "A故事");
    const taskA = await createTask(src, { storyId: storyA, title: "A任务" });

    // 同空间另一产品，其任务依赖 A 的任务 → 必须一并迁入
    const pB = await createProduct(src, "B产品");
    const actB = await createActivity(src, pB, "B活动");
    const storyB = await createStory(src, actB, "B故事");
    const taskB = await createTask(src, { storyId: storyB, title: "B任务" });
    expect(
      (await call(src, "PATCH", `/api/dev-tasks/${taskB.id}`, { dependencies: [taskA.id!] })).status,
    ).toBe(200);

    const pre = (await (
      await call(src, "GET", `/api/products/${pA}/transfer-preflight?targetWorkspaceId=${dst}`)
    ).json()) as {
      allowed: boolean;
      closure: { product_ids: string[] };
      dependencies: { downstream: Array<{ product_id: string }> };
    };
    expect(pre.closure.product_ids.sort()).toEqual([pA, pB].sort());
    expect(pre.allowed).toBe(true);
    expect(pre.dependencies.downstream.some((d) => d.product_id === pB)).toBe(true);

    const res = await call(src, "POST", "/api/product-transfers", {
      productIds: [pA, pB],
      targetWorkspaceId: dst,
      familyId: null,
    });
    expect(res.status).toBe(200);
    for (const pid of [pA, pB]) {
      expect(
        ((await (await call(dst, "GET", `/api/products/${pid}`)).json()) as { workspace_id: string })
          .workspace_id,
      ).toBe(dst);
    }
    // 依赖边两端都在新空间 → 边仍可用
    const movedTaskB = (await (await call(dst, "GET", `/api/dev-tasks/${taskB.id}`)).json()) as {
      dependencies: string[];
    };
    expect(movedTaskB.dependencies).toEqual([taskA.id!]);
  });

  it("上游依赖跨空间 → 阻断（upstream 方向也覆盖）", async () => {
    const src = await createWorkspace("源");
    const dst = await createWorkspace("目标");
    const elsewhere = await createWorkspace("第三方");

    // 第三方空间的任务
    const pE = await createProduct(elsewhere, "E产品");
    const actE = await createActivity(elsewhere, pE, "E活动");
    const storyE = await createStory(elsewhere, actE, "E故事");
    const taskE = await createTask(elsewhere, { storyId: storyE, title: "E任务" });

    // 源空间产品，其任务依赖第三方任务（跨空间依赖本应被写路径拒绝，
    // 这里直连 SQL 造历史脏数据，验证预检/提交的 fail-closed）
    const pA = await createProduct(src, "A产品");
    const actA = await createActivity(src, pA, "A活动");
    const storyA = await createStory(src, actA, "A故事");
    const taskA = await createTask(src, { storyId: storyA, title: "A任务" });
    const db = await ensureDb();
    await db.execute(
      sql`UPDATE dev_tasks SET dependencies = ${JSON.stringify([taskE.id])}::jsonb WHERE id = ${taskA.id}`,
    );

    const pre = (await (
      await call(src, "GET", `/api/products/${pA}/transfer-preflight?targetWorkspaceId=${dst}`)
    ).json()) as {
      allowed: boolean;
      blockers: Array<{ code: string }>;
      dependencies: { cross_workspace: Array<{ direction: string }> };
    };
    expect(pre.allowed).toBe(false);
    expect(pre.dependencies.cross_workspace.some((d) => d.direction === "upstream")).toBe(true);

    const res = await call(src, "POST", "/api/product-transfers", {
      productIds: [pA],
      targetWorkspaceId: dst,
      familyId: null,
    });
    expect(res.status).toBe(409);
  });
});

describe("6. 证据归属与 append-only", () => {
  it("证据按空间隔离：原空间可见、别的空间不可见", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pid = await createProduct(a, "P");
    // 产品创建会写一条 constraint_written 账本
    const inA = (await (await call(a, "GET", `/api/status-changes?entityId=${pid}`)).json()) as unknown[];
    expect(inA.length).toBeGreaterThan(0);
    const inB = (await (await call(b, "GET", `/api/status-changes?entityId=${pid}`)).json()) as unknown[];
    expect(inB).toHaveLength(0);
  });

  it("墓碑：已删产品的证据归属可证 → 原空间仍可见，别空间不可见", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pid = await createProduct(a, "将被删");
    expect((await call(a, "DELETE", `/api/products/${pid}`)).status).toBe(200);

    const inA = (await (await call(a, "GET", `/api/status-changes?entityId=${pid}`)).json()) as unknown[];
    expect(inA.length).toBeGreaterThan(0);
    const inB = (await (await call(b, "GET", `/api/status-changes?entityId=${pid}`)).json()) as unknown[];
    expect(inB).toHaveLength(0);
  });

  it("无法解析归属的证据在任何空间都不可见（fail-closed）", async () => {
    const a = await createWorkspace("A");
    const db = await ensureDb();
    // 一条指向不存在实体的历史证据 + NULL 投影（模拟无法解析）
    await db.execute(sql`
      INSERT INTO status_changes (id, entity_id, entity_type, previous_status, new_status, reason)
      VALUES ('SC-ORPHAN', 'PROD-GONE', 'product', 'x', 'y', 'orphan')`);
    await db.execute(sql`
      INSERT INTO evidence_scope_index (ledger_kind, evidence_id, workspace_id)
      VALUES ('status_change', 'SC-ORPHAN', NULL)`);

    for (const ws of [a]) {
      const rows = (await (await call(ws, "GET", "/api/status-changes?entityId=PROD-GONE")).json()) as unknown[];
      expect(rows).toHaveLength(0);
      const all = (await (await call(ws, "GET", "/api/status-changes")).json()) as Array<{ id: string }>;
      expect(all.some((r) => r.id === "SC-ORPHAN")).toBe(false);
    }
  });

  it("证据正文 append-only：迁移不改正文，只改投影", async () => {
    const ws = await createWorkspace("W");
    const db = await ensureDb();
    const pid = await createProduct(ws, "P");
    const before = rowsOf(
      await db.execute(sql`SELECT id, entity_id, previous_status, new_status, reason FROM status_changes ORDER BY id`),
    );
    const beforeIds = new Set(before.map((r) => String(r.id)));
    const target = await createWorkspace("目标");
    const res = await call(ws, "POST", "/api/product-transfers", {
      productIds: [pid],
      targetWorkspaceId: target,
      familyId: null,
    });
    expect(res.status).toBe(200);
    // 只比对**迁移前已存在**的行：迁移会追加账本证据（合法 append），但绝不改写既有行
    const after = rowsOf(
      await db.execute(sql`SELECT id, entity_id, previous_status, new_status, reason FROM status_changes ORDER BY id`),
    ).filter((r) => beforeIds.has(String(r.id)));
    expect(after).toEqual(before);
    // 投影已迁到目标空间
    const moved = rowsOf(
      await db.execute(sql`SELECT workspace_id FROM evidence_scope_index WHERE owner_product_id = ${pid}`),
    );
    expect(moved.every((r) => r.workspace_id === target)).toBe(true);
  });
});

describe("7. 双锚定冲突 fail-closed", () => {
  it("story 父链与 productId 指向不同空间 → 409 workspace_anchor_conflict", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pa = await createProduct(a, "A产品");
    const actA = await createActivity(a, pa, "活动");
    const storyA = await createStory(a, actA, "故事");
    const pb = await createProduct(b, "B产品");

    const res = await createTask(a, { storyId: storyA, productId: pb, title: "冲突任务" });
    expect(res.status).toBe(409);
  });
});
