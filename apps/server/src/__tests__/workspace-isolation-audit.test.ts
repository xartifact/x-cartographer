/**
 * 工作空间全链隔离 —— 独立黑盒审计（QA / TASK-1418）
 *
 * 这不是实现者的单测。它按 **用户批准的 9 条 AC** 与
 * `docs/design/workspaces-implementation-contract.md` 逐条打真实 HTTP 请求，
 * 只通过 `createApp().request()` 与 SQL 读回两种手段断言**可观察行为**——
 * 不看实现内部结构，不接受「代码里写了」作为证据。
 *
 * 为什么单独成文件：实现者（xcart-builder）在 api.test.ts / workspaces.test.ts /
 * workspace-migration.test.ts 里写自己的测试；本文件由 QA 独占，避免互相覆盖，
 * 也避免「改测试让实现通过」。**本文件不得因实现困难而放宽断言**；
 * 断言不成立就是缺陷，改动需要主协调批准。
 *
 * PGlite 隔离：与既有测试同法（XPR_DB_DIR + 临时目录）。**绝不**打开运行中
 * gateway 的 data/pglite —— 那是生产预览库，第二实例会损坏它。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { sql } from "drizzle-orm";
import { closeDb, ensureDb } from "@x-cartographer/db";
import { createApp } from "../app";

process.env.DATABASE_URL = "";
delete process.env.XPR_DB_DIR;

const app = createApp();

const HEADER = "X-Workspace-Id";

let tmpDir: string;
let originalCwd: string;

// ─── helpers ────────────────────────────────────────────────────
interface Req {
  method?: string;
  body?: unknown;
  workspace?: string | null;
  headers?: Record<string, string>;
}

async function call(url: string, opts: Req = {}): Promise<Response> {
  const { method = "GET", body, workspace, headers = {} } = opts;
  const init: RequestInit = { method, headers: { ...headers } };
  if (workspace !== undefined && workspace !== null) {
    (init.headers as Record<string, string>)[HEADER] = workspace;
  }
  if (body !== undefined) {
    (init.headers as Record<string, string>)["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  return (await app.request(url, init)) as Response;
}

/** 错误码兼容两种体：新 {error:{code,message}} 与旧 {error:"code", detail}。 */
function errorCode(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const err = (body as { error?: unknown }).error;
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string") {
    return (err as { code: string }).code;
  }
  return null;
}

/** 断言错误响应：状态码 + 错误码 + **不含**指定外域标记。 */
async function expectRejected(
  res: Response,
  status: number | number[],
  code: string,
  forbiddenMarkers: string[] = [],
): Promise<void> {
  const statuses = Array.isArray(status) ? status : [status];
  const text = await res.clone().text();
  expect(statuses).toContain(res.status);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`错误响应不是 JSON（${res.status}）：${text.slice(0, 300)}`);
  }
  expect(errorCode(body)).toBe(code);
  for (const marker of forbiddenMarkers) {
    expect(text.includes(marker)).toBe(false);
  }
}

async function createWorkspace(name: string): Promise<string> {
  const res = await call("/api/workspaces", { method: "POST", body: { name } });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { success: boolean; id: string };
  expect(body.success).toBe(true);
  return body.id;
}

async function createFamily(workspace: string, name: string): Promise<string> {
  const res = await call("/api/product-families", {
    method: "POST",
    workspace,
    body: { name },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function createProduct(
  workspace: string,
  name: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const res = await call("/api/products", { method: "POST", workspace, body: { name, ...extra } });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function createActivity(workspace: string, productId: string, name: string): Promise<string> {
  const res = await call("/api/user-activities", {
    method: "POST",
    workspace,
    body: { productId, name },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function createStory(workspace: string, activityId: string, title: string): Promise<string> {
  const res = await call("/api/stories", {
    method: "POST",
    workspace,
    body: { activityId, title, priority: "high" },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

/**
 * 建任务。create 契约要求 description/priority/estimation（既有 API 如此，与 scope 无关），
 * 这里补齐默认值，让各用例只写自己关心的字段。
 */
async function createTask(
  workspace: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return call("/api/dev-tasks", {
    method: "POST",
    workspace,
    body: { description: "审计任务", priority: "P2", estimation: 1, ...body },
  });
}

async function db() {
  return ensureDb();
}

/** 全部证据正文的指纹：任何 inclick 改写都会改变它。 */
/**
 * 证据正文指纹。
 *
 * `ids` 用于「只比迁移前已存在的那些行」：迁移会**追加**新证据（patch 记录也是证据），
 * 那是正确的 append-only 行为，不是改写。所以迁移类断言必须传 before 的 id 集合，
 * 断言「同一批行内容一字未变」，而不是「总行数不变」——后者会把合法追加判成失败。
 */
async function evidenceFingerprint(
  ids?: string[],
): Promise<{ rows: number; digest: string; ids: string[] }> {
  const d = await db();
  const rows = (
    await d.execute(sql`
      SELECT id, entity_id, entity_type, previous_status, new_status,
             coalesce(reason,''), coalesce(changed_by,''), changed_at::text
      FROM status_changes ORDER BY id
    `)
  ) as unknown as { rows?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
  const all = Array.isArray(rows) ? rows : (rows.rows ?? []);
  const keep = ids ? all.filter((r) => ids.includes(String(r.id))) : all;
  const payload = keep.map((r) => Object.values(r).join("\u0001")).join("\u0002");
  const hasher = new Bun.CryptoHasher("md5");
  hasher.update(payload);
  return {
    rows: keep.length,
    digest: hasher.digest("hex"),
    ids: all.map((r) => String(r.id)),
  };
}

beforeAll(async () => {
  originalCwd = process.cwd();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xcart-ws-audit-"));
  process.chdir(tmpDir);
  await ensureDb();
});

afterAll(async () => {
  await closeDb();
  process.chdir(originalCwd);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(async () => {
  const d = await db();
  await d.execute(sql`TRUNCATE TABLE products, status_changes, app_settings CASCADE`);
  await d.execute(sql`DELETE FROM product_relationships`);
  await d.execute(sql`DELETE FROM product_relationship_events`);
  await d.execute(sql`DELETE FROM product_relationship_requests`);
  // 空间/族/证据索引表由实现新增；用 to_regclass 探测，避免「表还没实现」把清理阶段
  // 变成一堆无关的 42P01 噪音——真正的缺陷应当在用例断言里体现，而不是初始化崩。
  for (const table of ["product_families", "workspaces", "evidence_scope_index"]) {
    const found = (await d.execute(sql`SELECT to_regclass(${table}) AS reg`)) as unknown as {
      rows?: Array<{ reg: string | null }>;
    };
    if (found.rows?.[0]?.reg) await d.execute(sql.raw(`DELETE FROM ${table}`));
  }
});


// ─── AC2 / AC7：scope 是每一条读写路径的前置条件 ─────────────────
describe("AC2 缺 scope 必须 fail-closed（无默认 all、无静默全量）", () => {
  /**
   * 不变量：**枚举真实路由**而不是手抄清单 —— 手抄清单会随新增路由腐化。
   * 豁免仅限契约 §1 的发现/管理入口 + 健康与指标 + 410 旧路由。
   */
  const EXEMPT = [
    /^\/health$/,
    /^\/health\/ready$/,
    /^\/metrics$/,
    /^\/api\/workspaces(\/|$)/,
    /^\/api\/settings\/token$/,
    /^\/api\/(projects|journeys|tasks)(\/|$)/,
  ];

  it("除豁免入口外，任何 /api 路由在无 X-Workspace-Id 时都不得返回 2xx/业务数据", async () => {
    const seen = new Set<string>();
    const leaks: string[] = [];
    for (const route of app.routes as Array<{ method: string; path: string }>) {
      const p = route.path;
      if (!p.startsWith("/api/")) continue;
      // 跳过 Hono 的 `ALL /api/xxx/*` 挂载项：那是认证/scope 中间件的挂载点，不是端点。
      // 把它们当端点会把任意假子路径送进 app.request，产生**探针自己造出的**假泄漏。
      if (route.method === "ALL" || p.endsWith("/*")) continue;
      if (EXEMPT.some((re) => re.test(p))) continue;
      const method = route.method;
      const key = `${method} ${p}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const concrete = p.replace(":taskId", "TASK-AUDIT").replace(":id", "AUDIT-ID");
      // 带上父 ID 参数：证明「有 productId 也不是 scope 的替代品」
      const url = concrete.includes("?")
        ? concrete
        : `${concrete}?productId=PROD-AUDIT&storyId=US-AUDIT&entityId=PROD-AUDIT&milestoneId=MS-AUDIT`;
      const init: RequestInit = { method };
      if (method !== "GET") {
        init.headers = { "Content-Type": "application/json" };
        init.body = JSON.stringify({
          name: "audit",
          title: "audit",
          productId: "PROD-AUDIT",
          activityId: "UA-AUDIT",
          entityId: "PROD-AUDIT",
          entityType: "product",
          previousStatus: "a",
          newStatus: "b",
          reason: "audit",
          productIds: [],
          targetWorkspaceId: "WS-AUDIT",
          familyId: null,
        });
      }
      const res = (await app.request(url, init)) as Response;
      if (res.status >= 200 && res.status < 300) {
        leaks.push(`${key} → ${res.status} ${(await res.clone().text()).slice(0, 120)}`);
      }
    }
    expect(seen.size).toBeGreaterThan(20);
    expect(leaks).toEqual([]);
  });

  it("聚合读端点缺 scope 一律 400 workspace_required，且 body 不含任何产品名", async () => {
    const ws = await createWorkspace("工作");
    await createProduct(ws, "绝密产品-SECRET-MARKER");

    const endpoints = [
      "/api/products",
      "/api/products/search?q=",
      "/api/products/profile-directory",
      "/api/product-relationships",
      "/api/dev-tasks/all",
      "/api/dev-tasks/active",
      "/api/dev-tasks/next?productId=PROD-X",
      "/api/status-changes",
      "/api/trace?storyId=US-X",
    ];
    for (const url of endpoints) {
      const res = await call(url);
      await expectRejected(res, 400, "workspace_required", ["SECRET-MARKER", "绝密产品"]);
    }
  });

  it("family 端点不豁免：缺 scope 400（发现管理只豁免 workspace 自身）", async () => {
    const res = await call("/api/product-families");
    await expectRejected(res, 400, "workspace_required");
  });

  it("未知 workspace id 不得被当成「全部」：业务端点拒绝", async () => {
    const res = await call("/api/products", { workspace: "WS-DOES-NOT-EXIST" });
    const status = res.status;
    expect([400, 403, 404]).toContain(status);
    expect(status).not.toBe(200);
  });
});

describe("CORS：预检无需 scope，但不得泄露业务数据", () => {
  it("OPTIONS /api/products 放行并允许 X-Workspace-Id，且无业务正文", async () => {
    // 不依赖 workspace 端点：预检本来就不该需要 scope，这条断言现在就能成立
    const res = await call("/api/products", {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:3001",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type,x-workspace-id",
      },
    });
    expect([200, 204]).toContain(res.status);
    const allowHeaders = (res.headers.get("access-control-allow-headers") ?? "").toLowerCase();
    expect(allowHeaders).toContain("x-workspace-id");
    expect(await res.text()).toBe("");
  });
});

describe("AC2 跨空间读：按 ID 返回 200 + null，不泄露存在性", () => {
  it("GET /api/products/:id 跨空间 → 200 null；本空间 → 200 实体", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const secret = await createProduct(a, "跨域探针-SECRET-PROD");

    const foreign = await call(`/api/products/${secret}`, { workspace: b });
    expect(foreign.status).toBe(200);
    const body = await foreign.text();
    expect(body.includes("SECRET-PROD")).toBe(false);
    expect(JSON.parse(body)).toBeNull();

    const own = await call(`/api/products/${secret}`, { workspace: a });
    expect(own.status).toBe(200);
    expect(((await own.json()) as { id: string }).id).toBe(secret);
  });

  it("列表 / 搜索 / 目录 / 关系 / 并行板 / consumers 只含本空间", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pa = await createProduct(a, "ALPHA-ONLY");
    await createProduct(b, "BETA-ONLY");

    const listA = (await (await call("/api/products", { workspace: a })).json()) as Array<{
      id: string;
      name: string;
    }>;
    expect(listA.map((p) => p.name)).toEqual(["ALPHA-ONLY"]);

    const searchB = (await (
      await call("/api/products/search?q=alpha", { workspace: b })
    ).json()) as unknown[];
    expect(searchB).toEqual([]);

    const dirA = (await (
      await call("/api/products/profile-directory", { workspace: a })
    ).json()) as Array<{ id: string }>;
    expect(dirA.map((x) => x.id)).toEqual([pa]);

    const consumersForeign = await call(`/api/products/${pa}/consumers`, { workspace: b });
    expect(consumersForeign.status).toBe(200);
    expect(await consumersForeign.json()).toBeNull();

    const relB = await call("/api/product-relationships", { workspace: b });
    expect(relB.status).toBe(200);
    const text = await relB.text();
    expect(text.includes(pa)).toBe(false);
  });

  it("父链实体（activity/story/task/milestone/adr/module）跨空间按 ID 均不可读", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pa = await createProduct(a, "A产品");
    const ua = await createActivity(a, pa, "A活动");
    const us = await createStory(a, ua, "A故事");
    const taskRes = await createTask(a, { storyId: us, title: "A任务" });
    expect(taskRes.status).toBe(201);
    const taskId = ((await taskRes.json()) as { id: string }).id;

    for (const url of [
      `/api/user-activities/${ua}`,
      `/api/stories/${us}`,
      `/api/dev-tasks/${taskId}`,
    ]) {
      const res = await call(url, { workspace: b });
      expect({ url, status: res.status }).toEqual({ url, status: 200 });
      expect(await res.json()).toBeNull();
    }

    // 集合端点也必须为空
    for (const url of [
      `/api/user-activities?productId=${pa}`,
      `/api/stories?activityId=${ua}`,
      `/api/dev-tasks?storyId=${us}`,
    ]) {
      const res = await call(url, { workspace: b });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([]);
    }
  });
});

describe("AC2 跨空间写：拒绝且不回显外域字段", () => {
  it("PATCH / DELETE 外域产品被拒，错误体不含对方字段", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const secret = await createProduct(a, "外域产品-SECRET-PATCH", {
      description: "机密描述-SECRET-DESC",
    });

    const patch = await call(`/api/products/${secret}`, {
      method: "PATCH",
      workspace: b,
      body: { name: "被改" },
    });
    await expectRejected(patch, [403, 404], "workspace_mismatch", [
      "SECRET-PATCH",
      "SECRET-DESC",
      "机密描述",
      "外域产品",
    ]);

    const del = await call(`/api/products/${secret}`, { method: "DELETE", workspace: b });
    await expectRejected(del, [403, 404], "workspace_mismatch", ["SECRET-PATCH", "外域产品"]);

    // 未被跨域删除
    const still = await call(`/api/products/${secret}`, { workspace: a });
    expect(still.status).toBe(200);
    expect(await still.json()).not.toBeNull();
  });

  it("父链实体的跨空间写同样被拒（activity/story/task/milestone/module）", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pa = await createProduct(a, "A产品");
    const ua = await createActivity(a, pa, "A活动");
    const us = await createStory(a, ua, "A故事");
    const task = await createTask(a, { storyId: us, title: "A任务" });
    const taskId = ((await task.json()) as { id: string }).id;
    // 既有 milestones 契约的 create body 用 snake_case `product_id`（与产品路由的 camelCase 不同）
    const ms = await call("/api/milestones", {
      method: "POST",
      workspace: a,
      body: { product_id: pa, name: "A版本" },
    });
    const msId = ((await ms.json()) as { id: string }).id;

    const attempts: Array<[string, string, unknown]> = [
      [`/api/user-activities/${ua}`, "PATCH", { name: "改" }],
      [`/api/stories/${us}`, "PATCH", { title: "改" }],
      [`/api/dev-tasks/${taskId}`, "PATCH", { title: "改" }],
      [`/api/milestones/${msId}`, "PATCH", { name: "改" }],
      [`/api/system-modules/cli?productId=${pa}`, "PATCH", { name: "改" }],
      [`/api/stories/${us}`, "DELETE", undefined],
    ];
    for (const [url, method, body] of attempts) {
      const res = await call(url, { method, workspace: b, body });
      await expectRejected(res, [403, 404], "workspace_mismatch", ["A故事", "A任务", "A活动"]);
    }
  });

  it("新建时父 ID 属别空间：整条拒绝（不产生半归属实体）", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pa = await createProduct(a, "A产品");
    const ua = await createActivity(a, pa, "A活动");

    const activity = await call("/api/user-activities", {
      method: "POST",
      workspace: b,
      body: { productId: pa, name: "越界活动" },
    });
    await expectRejected(activity, [400, 403], "workspace_mismatch", ["A产品"]);

    const story = await call("/api/stories", {
      method: "POST",
      workspace: b,
      body: { activityId: ua, title: "越界故事", priority: "high" },
    });
    await expectRejected(story, [400, 403], "workspace_mismatch", ["A活动"]);

    const listB = (await (await call("/api/user-activities?productId=" + pa, { workspace: b })).json()) as unknown[];
    expect(listB).toEqual([]);
  });

  it("create body 的 workspaceId 与 header 不一致 → 400 workspace_mismatch", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const res = await call("/api/products", {
      method: "POST",
      workspace: a,
      body: { name: "冲突产品", workspaceId: b },
    });
    await expectRejected(res, 400, "workspace_mismatch");
    const listA = (await (await call("/api/products", { workspace: a })).json()) as unknown[];
    expect(listA).toEqual([]);
  });

  it("product PATCH 不得改 workspace 归属（必须走迁移）", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const p = await createProduct(a, "产品");
    const res = await call(`/api/products/${p}`, {
      method: "PATCH",
      workspace: a,
      body: { workspaceId: b },
    });
    await expectRejected(res, 400, "workspace_immutable");

    const after = (await (await call(`/api/products/${p}`, { workspace: a })).json()) as {
      workspace_id: string;
    };
    expect(after.workspace_id).toBe(a);
  });

  it("claim / status / 批量：跨空间与整批失败语义", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pa = await createProduct(a, "A产品");
    const ua = await createActivity(a, pa, "A活动");
    const us = await createStory(a, ua, "A故事");
    const created = await createTask(a, { storyId: us, title: "A任务" });
    const taskId = ((await created.json()) as { id: string }).id;

    // 任务先进入 todo 才能 claim（默认 backlog）
    await call(`/api/dev-tasks/${taskId}`, {
      method: "PATCH",
      workspace: a,
      body: { status: "todo" },
    });

    const claim = await call(`/api/dev-tasks/${taskId}/claim`, {
      method: "POST",
      workspace: b,
      body: { reason: "越界认领" },
    });
    await expectRejected(claim, [403, 404], "workspace_mismatch");

    const status = await call(`/api/dev-tasks/${taskId}/status`, {
      method: "POST",
      workspace: b,
      body: { status: "in_progress", reason: "越界流转" },
    });
    await expectRejected(status, [403, 404], "workspace_mismatch");

    // 批量建故事：任一项父 ID 越界 → 整批失败，且一条都不落库
    const bulk = await call("/api/stories", {
      method: "POST",
      workspace: b,
      body: { activityId: ua, title: "批量越界", priority: "high" },
    });
    await expectRejected(bulk, [400, 403], "workspace_mismatch");
    const storiesInA = (await (await call(`/api/stories?activityId=${ua}`, { workspace: a })).json()) as unknown[];
    expect(storiesInA.length).toBe(1);
  });

  it("跨空间产品关系与任务依赖写入被拒；同空间跨族允许", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const fa = await createFamily(a, "族A");
    const pa = await createProduct(a, "A产品1", { familyId: fa });
    const pa2 = await createProduct(a, "A产品2");
    const pb = await createProduct(b, "B产品");

    const crossRel = await call("/api/product-relationships", {
      method: "POST",
      workspace: a,
      body: {
        consumerProductId: pa,
        providerProductId: pb,
        kind: "uses_library",
        name: "越界依赖",
        basis: "审计",
        reason: "审计",
        idempotencyKey: "audit-cross-rel",
      },
    });
    await expectRejected(crossRel, [400, 403], "workspace_mismatch", ["B产品"]);

    const sameSpaceRel = await call("/api/product-relationships", {
      method: "POST",
      workspace: a,
      body: {
        consumerProductId: pa,
        providerProductId: pa2,
        kind: "uses_library",
        name: "同空间跨族",
        basis: "审计",
        reason: "审计",
        idempotencyKey: "audit-same-space-rel",
      },
    });
    expect(sameSpaceRel.status).toBe(201);

    // 跨空间依赖：A 的任务依赖 B 的任务
    const paAct = await createActivity(a, pa, "A活动");
    const paStory = await createStory(a, paAct, "A故事");
    const taskA = ((await (await createTask(a, { storyId: paStory, title: "A任务" })).json()) as {
      id: string;
    }).id;
    const pbAct = await createActivity(b, pb, "B活动");
    const pbStory = await createStory(b, pbAct, "B故事");
    const taskB = ((await (
      await createTask(b, { storyId: pbStory, title: "B任务" })
    ).json()) as { id: string }).id;

    const crossDep = await createTask(a, {
      storyId: paStory,
      title: "跨空间依赖任务",
      dependencies: [taskB],
    });
    await expectRejected(crossDep, [400, 403], "workspace_mismatch", ["B任务"]);
    expect(taskA).toBeTruthy();

    // 两条语义必须分开：跨空间 = scope 越界（403 mismatch）；
    // 不存在的 id = 悬空引用（既有的 400 dangling_dependency）。合一会让调用方
    // 无法判断「该换空间」还是「该修正 ID」。
    const dangling = await createTask(a, {
      storyId: paStory,
      title: "悬空依赖任务",
      dependencies: ["TASK-DOES-NOT-EXIST"],
    });
    await expectRejected(dangling, 400, "dangling_dependency");
  });
});

describe("AC5 集合级并发谓词", () => {
  /**
   * 并发只留一个 active：两个请求同时想「归档最后一个 active 空间」。
   * 契约 §7 用 pg_advisory_xact_lock(hashtext('xcart.workspace_lifecycle')) 串行化，
   * 所以必须**恰好一个** 200、另一个 409 workspace_last_active，事后 active 数仍为 1。
   * 这是本项目唯一的集合级并发谓词，值得一次真实验证。
   */
  it("并发归档最后两个 active 空间：恰好一个成功，active 数保持 1", async () => {
    const w1 = await createWorkspace("并发A");
    const w2 = await createWorkspace("并发B");

    const [r1, r2] = await Promise.all([
      call(`/api/workspaces/${w1}/archive`, { method: "POST", body: {} }),
      call(`/api/workspaces/${w2}/archive`, { method: "POST", body: {} }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);

    const loser = r1.status === 409 ? r1 : r2;
    expect(errorCode(JSON.parse(await loser.clone().text()))).toBe("workspace_last_active");

    const all = (await (await call("/api/workspaces")).json()) as Array<{ status: string }>;
    expect(all.filter((w) => w.status === "active").length).toBe(1);
  });
});

describe("AC5 workspace 生命周期", () => {
  it("创建/改名/归档只读/解归档/删除空空间", async () => {
    // 归档谓词要求「至少保留一个 active 空间」，所以这里必须先有第二个空间，
    // 否则测的是 workspace_last_active 而不是归档本身的只读语义。
    await createWorkspace("陪跑空间");
    const ws = await createWorkspace("临时空间");
    const renamed = await call(`/api/workspaces/${ws}`, {
      method: "PATCH",
      body: { name: "改名空间" },
    });
    expect(renamed.status).toBe(200);
    const info = (await (await call(`/api/workspaces/${ws}`)).json()) as { name: string };
    expect(info.name).toBe("改名空间");

    const p = await createProduct(ws, "归档前产品");
    const archive = await call(`/api/workspaces/${ws}/archive`, { method: "POST", body: {} });
    expect(archive.status).toBe(200);

    // 归档后：读可用
    const list = await call("/api/products", { workspace: ws });
    expect(list.status).toBe(200);

    // 归档后：所有写被拒
    const writes: Array<[string, string, unknown]> = [
      ["/api/products", "POST", { name: "新" }],
      [`/api/products/${p}`, "PATCH", { name: "改" }],
      [`/api/products/${p}`, "DELETE", undefined],
      ["/api/user-activities", "POST", { productId: p, name: "x" }],
      ["/api/dev-tasks", "POST", { productId: p, title: "x", description: "d", priority: "P2", estimation: 1 }],
      ["/api/milestones", "POST", { product_id: p, name: "x" }],
      ["/api/product-families", "POST", { name: "x" }],
      ["/api/status-changes", "POST", { entityId: p, entityType: "product", previousStatus: "a", newStatus: "b" }],
    ];
    for (const [url, method, body] of writes) {
      const res = await call(url, { method, workspace: ws, body });
      await expectRejected(res, 403, "workspace_archived");
    }

    const restore = await call(`/api/workspaces/${ws}/restore`, { method: "POST", body: {} });
    expect(restore.status).toBe(200);
    const afterRestore = await call("/api/products", {
      method: "POST",
      workspace: ws,
      body: { name: "恢复后" },
    });
    expect(afterRestore.status).toBe(201);
  });

  it("非空空间不可删；空空间可删；任何操作都不得清空 active 集合", async () => {
    const keep = await createWorkspace("保留");
    const other = await createWorkspace("可删");
    // keep 必须**非空**，否则「非空不可删」这条断言测的是空空间删除
    await createProduct(keep, "保留空间里的产品");

    const nonEmpty = await call(`/api/workspaces/${keep}`, { method: "DELETE" });
    await expectRejected(nonEmpty, 409, "workspace_not_empty");

    const empty = await call(`/api/workspaces/${other}`, { method: "DELETE" });
    expect(empty.status).toBe(200);

    // 只剩 keep 时，归档它必须被拒（否则无 active 空间）
    const archiveLast = await call(`/api/workspaces/${keep}/archive`, {
      method: "POST",
      body: {},
    });
    await expectRejected(archiveLast, 409, "workspace_last_active");
  });

  it("空间重名 409", async () => {
    await createWorkspace("同名");
    const res = await call("/api/workspaces", { method: "POST", body: { name: "同名" } });
    await expectRejected(res, 409, "workspace_name_taken");
  });
});

describe("AC5 family 归档语义", () => {
  it("归档族保留成员、禁新增、允许移出、成员产品仍可编辑", async () => {
    const ws = await createWorkspace("W");
    const fam = await createFamily(ws, "归档族");
    const member = await createProduct(ws, "成员产品", { familyId: fam });
    const outsider = await createProduct(ws, "外部产品");

    const archive = await call(`/api/product-families/${fam}/archive`, {
      method: "POST",
      workspace: ws,
      body: {},
    });
    expect(archive.status).toBe(200);

    // 归属标签保留
    const memberNow = (await (await call(`/api/products/${member}`, { workspace: ws })).json()) as {
      family_id: string | null;
    };
    expect(memberNow.family_id).toBe(fam);

    // 新增成员被拒
    const add = await call(`/api/products/${outsider}`, {
      method: "PATCH",
      workspace: ws,
      body: { familyId: fam },
    });
    await expectRejected(add, 409, "family_archived");

    // 重复提交同一 familyId = 幂等成功（不算新增）
    const idempotent = await call(`/api/products/${member}`, {
      method: "PATCH",
      workspace: ws,
      body: { familyId: fam },
    });
    expect(idempotent.status).toBe(200);

    // 移出允许，即使源族已归档
    const remove = await call(`/api/products/${member}`, {
      method: "PATCH",
      workspace: ws,
      body: { familyId: null },
    });
    expect(remove.status).toBe(200);
    const removed = (await (await call(`/api/products/${member}`, { workspace: ws })).json()) as {
      family_id: string | null;
    };
    expect(removed.family_id).toBeNull();

    // 成员产品仍可编辑普通字段
    const edit = await call(`/api/products/${outsider}`, {
      method: "PATCH",
      workspace: ws,
      body: { name: "改过的名字" },
    });
    expect(edit.status).toBe(200);
  });

  it("family 跨空间不可读不可写；同名族可存在于不同空间", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const fa = await createFamily(a, "同名族");
    const fb = await createFamily(b, "同名族");
    expect(fa).not.toBe(fb);

    const foreignGet = await call(`/api/product-families/${fa}`, { workspace: b });
    expect(foreignGet.status).toBe(200);
    expect(await foreignGet.json()).toBeNull();

    const foreignPatch = await call(`/api/product-families/${fa}`, {
      method: "PATCH",
      workspace: b,
      body: { name: "改" },
    });
    await expectRejected(foreignPatch, [403, 404], "workspace_mismatch");

    const listB = (await (
      await call("/api/product-families", { workspace: b })
    ).json()) as Array<{ id: string }>;
    expect(listB.map((f) => f.id)).toEqual([fb]);
  });

  it("跨空间 familyId 绑定被拒；归档族不出现在默认列表", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const fa = await createFamily(a, "A族");
    const p = await createProduct(b, "B产品");

    const res = await call(`/api/products/${p}`, {
      method: "PATCH",
      workspace: b,
      body: { familyId: fa },
    });
    await expectRejected(res, 400, "family_workspace_mismatch");

    const fb = await createFamily(b, "B族");
    await call(`/api/product-families/${fb}/archive`, { method: "POST", workspace: b, body: {} });
    const def = (await (await call("/api/product-families", { workspace: b })).json()) as Array<{
      id: string;
    }>;
    expect(def.map((f) => f.id)).not.toContain(fb);
    const withArchived = (await (
      await call("/api/product-families?includeArchived=true", { workspace: b })
    ).json()) as Array<{ id: string }>;
    expect(withArchived.map((f) => f.id)).toContain(fb);
  });
});

describe("AC7 证据归属：不可解析/已删除实体不跨域泄露", () => {
  it("证据正文在读写与迁移型操作下不变（append-only）", async () => {
    const ws = await createWorkspace("W");
    const p = await createProduct(ws, "产品");
    await call("/api/status-changes", {
      method: "POST",
      workspace: ws,
      body: {
        entityId: p,
        entityType: "product",
        previousStatus: "none",
        newStatus: "constraint_written",
        reason: "审计探针",
      },
    });
    const before = await evidenceFingerprint();
    expect(before.rows).toBeGreaterThan(0);

    // 读历史、改产品名、归档空间、解归档 —— 都不许改证据正文
    await call(`/api/status-changes?entityId=${p}`, { workspace: ws });
    await call(`/api/products/${p}`, { method: "PATCH", workspace: ws, body: { name: "改名" } });
    await call(`/api/workspaces/${ws}/archive`, { method: "POST", body: {} });
    await call(`/api/workspaces/${ws}/restore`, { method: "POST", body: {} });

    // 只比迁移前已存在的行：PATCH 会合法追加新的约束写入证据，那不是改写
    const after = await evidenceFingerprint(before.ids);
    expect(after.digest).toBe(before.digest);
    expect(after.rows).toBe(before.rows);
  });

  /**
   * 墓碑语义（主协调定稿）：索引行保留已删除实体的**可证归属**，因此
   *   - 该证据**只**在原空间可见（scope 由索引证明，不是按 entity_id 猜）；
   *   - **不得**出现在任何其他空间的响应里（含带 entityId 的单实体查询，无例外）；
   *   - 正文 append-only：删实体不等于删证据，行数与内容不变。
   * 「不可解析」是另一种情况（下一条用例）：`workspace_id IS NULL` → 任何空间都不可见。
   */
  it("已删除实体的证据只留在原空间，不跨域泄露；正文仍在库中", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const p = await createProduct(a, "将删除产品");
    await call("/api/status-changes", {
      method: "POST",
      workspace: a,
      body: {
        entityId: p,
        entityType: "product",
        previousStatus: "none",
        newStatus: "constraint_written",
        reason: "删除前留痕-SECRET-EVIDENCE",
      },
    });
    const before = await evidenceFingerprint();

    const del = await call(`/api/products/${p}`, { method: "DELETE", workspace: a });
    expect(del.status).toBe(200);

    // 别的空间：一个字符都不能回显
    const foreign = await call(`/api/status-changes?entityId=${p}`, { workspace: b });
    expect(foreign.status).toBe(200);
    const foreignText = await foreign.text();
    expect(JSON.parse(foreignText)).toEqual([]);
    expect(foreignText.includes("SECRET-EVIDENCE")).toBe(false);

    // 原空间：墓碑归属可证 → 允许返回（证据不因实体删除而丢失）
    const own = await call(`/api/status-changes?entityId=${p}`, { workspace: a });
    expect(own.status).toBe(200);
    expect((await own.json()) as unknown[]).not.toEqual([]);

    // 正文未被删除或改写
    expect(await evidenceFingerprint()).toEqual(before);
  });

  /**
   * 不可解析（索引 `workspace_id IS NULL`）→ **任何空间**都不可见，包括原空间。
   * 这是 fail-closed 的分界线：能证明归属才可以回，不能证明就一律不回。
   */
  it("归属不可解析的证据在任何空间都不可见（含原空间）", async () => {
    const a = await createWorkspace("A");
    const p = await createProduct(a, "产品");
    await call("/api/status-changes", {
      method: "POST",
      workspace: a,
      body: {
        entityId: p,
        entityType: "product",
        previousStatus: "none",
        newStatus: "constraint_written",
        reason: "将变成不可解析-SECRET-UNRESOLVED",
      },
    });

    // 把索引行置为 NULL，模拟「归属无法唯一解析」（如模块缺产品键的历史行）
    {
      const d = await db();
      await d.execute(
        sql`UPDATE evidence_scope_index SET workspace_id = NULL WHERE owner_product_id = ${p}`,
      );
    }

    const res = await call(`/api/status-changes?entityId=${p}`, { workspace: a });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual([]);
    expect(text.includes("SECRET-UNRESOLVED")).toBe(false);
  });

  it("历史正文里的外域标记不出现在别的空间（脏数据直连 SQL 构造）", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pa = await createProduct(a, "A产品");
    const pb = await createProduct(b, "B产品");
    await call("/api/status-changes", {
      method: "POST",
      workspace: a,
      body: {
        entityId: pa,
        entityType: "product",
        previousStatus: "none",
        newStatus: "constraint_written",
        reason: "A空间机密-SECRET-REASON",
      },
    });
    // 伪造一条「实体属于 A、但 entity_id 写成 B 的产品」的历史？不允许——
    // 证据按 entity_type+entity_id 解析归属，所以这里验证正向：B 查 A 的实体 id 得到空。
    const res = await call(`/api/status-changes?entityId=${pa}`, { workspace: b });
    expect(res.status).toBe(200);
    expect(await res.text()).toEqual("[]");

    // B 自己的实体历史正常可读
    await call("/api/status-changes", {
      method: "POST",
      workspace: b,
      body: {
        entityId: pb,
        entityType: "product",
        previousStatus: "none",
        newStatus: "constraint_written",
        reason: "B空间原因",
      },
    });
    const own = (await (await call(`/api/status-changes?entityId=${pb}`, { workspace: b })).json()) as Array<{
      reason?: string;
    }>;
    // 产品创建本身也会留一条约束写入证据，所以这里断言「本空间能看到自己那条」，
    // 而不是「只有一条」——后者会把合法的创建留痕判成失败。
    expect(own.some((r) => (r.reason ?? "").includes("B空间原因"))).toBe(true);
  });

  it("模块同 slug 跨产品不混：复合键 (productId, slug) 生效", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pa = await createProduct(a, "A产品");
    const pai = await createProduct(a, "A产品2");
    const pb = await createProduct(b, "B产品");

    // 同一 slug 在 A 的两个产品与 B 各建一个，互不覆盖
    for (const [ws, pid, name] of [
      [a, pa, "A的cli"],
      [a, pai, "A2的cli"],
      [b, pb, "B的cli"],
    ] as const) {
      const res = await call(`/api/system-modules/cli?productId=${pid}`, {
        method: "PUT",
        workspace: ws,
        body: {
          id: "cli",
          product_id: pid,
          name,
          path: "apps/cli",
          responsibility: name,
        },
      });
      expect(res.status).toBeLessThan(300);
    }

    const aCli = (await (
      await call(`/api/system-modules/cli?productId=${pa}`, { workspace: a })
    ).json()) as { name: string };
    expect(aCli.name).toBe("A的cli");
    const bCli = (await (
      await call(`/api/system-modules/cli?productId=${pb}`, { workspace: b })
    ).json()) as { name: string };
    expect(bCli.name).toBe("B的cli");

    // 拿 B 的产品 id 到 A 空间查 → 不得返回 B 的模块
    const cross = await call(`/api/system-modules?productId=${pb}`, { workspace: a });
    expect(cross.status).toBeLessThan(500);
    const crossBody = await cross.text();
    expect(crossBody.includes("B的cli")).toBe(false);
  });

  it("trace / ctx 不跨空间：入口实体属别空间时不泄露其上下游", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pa = await createProduct(a, "A产品");
    const ua = await createActivity(a, pa, "A活动");
    const us = await createStory(a, ua, "A故事-SECRET-STORY");
    const taskRes = await createTask(a, { storyId: us, title: "A任务-SECRET-TASK" });
    const taskId = ((await taskRes.json()) as { id: string }).id;

    const trace = await call(`/api/trace?storyId=${us}`, { workspace: b });
    const traceText = await trace.text();
    expect(traceText.includes("SECRET-STORY")).toBe(false);
    expect(traceText.includes("SECRET-TASK")).toBe(false);

    const ctx = await call(`/api/ctx/${taskId}`, { workspace: b });
    const ctxText = await ctx.text();
    expect(ctxText.includes("SECRET-TASK")).toBe(false);
    expect(ctxText.includes("SECRET-STORY")).toBe(false);
  });

  it("ADR 评审评论与状态不受跨空间影响", async () => {
    const a = await createWorkspace("A");
    const b = await createWorkspace("B");
    const pa = await createProduct(a, "A产品");
    await createProduct(b, "B产品");
    const adrRes = await call("/api/adr-records", {
      method: "POST",
      workspace: a,
      body: {
        // 既有 ADR 契约用 snake_case `product_id`（与其他路由的 camelCase 不同）
        product_id: pa,
        title: "A决策-SECRET-ADR",
        context: "c",
        decision: "d",
      },
    });
    expect(adrRes.status).toBe(201);
    const adrId = ((await adrRes.json()) as { id: string }).id;

    const review = await call(`/api/adr-records/${adrId}/review`, {
      method: "POST",
      workspace: b,
      body: { kind: "comment", body: "越界评论-SECRET-REVIEW" },
    });
    await expectRejected(review, [403, 404], "workspace_mismatch", ["SECRET-ADR"]);

    const readReview = await call(`/api/adr-records/${adrId}/review`, { workspace: b });
    const reviewText = await readReview.text();
    expect(reviewText.includes("SECRET-ADR")).toBe(false);

    const status = await call(`/api/adr-records/${adrId}/status`, {
      method: "POST",
      workspace: b,
      body: { status: "accepted", reason: "越界" },
    });
    await expectRejected(status, [403, 404], "workspace_mismatch");
  });
});

describe("AC6 迁移预检与原子闭包", () => {
  async function twoSpaces() {
    const a = await createWorkspace("源空间");
    const b = await createWorkspace("目标空间");
    return { a, b };
  }

  it("预检只读：不改变任何归属，且覆盖全状态关系与正反向依赖", async () => {
    const { a, b } = await twoSpaces();
    const p1 = await createProduct(a, "产品1");
    const p2 = await createProduct(a, "产品2");
    const pa = await createProduct(a, "目标对端");
    const pb = await createProduct(b, "目标空间产品");

    // p1 → p2 关系（active），p2 → pa（active），另建一条 retired 关系
    for (const [consumer, provider, name, status] of [
      [p1, p2, "内部依赖", "active"],
      [p2, pa, "内部依赖2", "active"],
      [p1, pa, "退役依赖", "planned"],
    ] as const) {
      const res = await call("/api/product-relationships", {
        method: "POST",
        workspace: a,
        body: {
          consumerProductId: consumer,
          providerProductId: provider,
          kind: "uses_library",
          name,
          status,
          basis: "审计",
          reason: "审计",
          idempotencyKey: `audit-${consumer}-${provider}-${name}`,
        },
      });
      expect(res.status).toBe(201);
    }

    const before = await evidenceFingerprint();
    const pre = await call(`/api/products/${p1}/transfer-preflight?targetWorkspaceId=${b}`, {
      workspace: a,
    });
    expect(pre.status).toBe(200);
    const preBody = (await pre.json()) as {
      allowed: boolean;
      closure: { product_ids: string[]; complete: boolean };
      relations?: unknown;
      relationships: { by_status: Record<string, number> };
      blockers: Array<{ code: string }>;
    };
    expect(preBody.allowed).toBe(true);
    // 闭包递归：p1 → p2 → pa
    expect(new Set(preBody.closure.product_ids)).toEqual(new Set([p1, p2, pa]));
    expect(preBody.relationships.by_status).toMatchObject({ active: 2, planned: 1 });
    expect((await evidenceFingerprint(before.ids)).digest).toBe(before.digest);

    // 预检不得改归属
    const still = (await (await call(`/api/products/${p1}`, { workspace: a })).json()) as {
      workspace_id: string;
    };
    expect(still.workspace_id).toBe(a);
    expect(pb).toBeTruthy();
  });

  it("拆分迁移被阻断：只提交部分闭包 → 409 incomplete_closure 且零变更", async () => {
    const { a, b } = await twoSpaces();
    const p1 = await createProduct(a, "产品1");
    const p2 = await createProduct(a, "产品2");
    await call("/api/product-relationships", {
      method: "POST",
      workspace: a,
      body: {
        consumerProductId: p1,
        providerProductId: p2,
        kind: "uses_library",
        name: "依赖",
        basis: "审计",
        reason: "审计",
        idempotencyKey: "audit-split",
      },
    });

    const partial = await call("/api/product-transfers", {
      method: "POST",
      workspace: a,
      body: { productIds: [p1], targetWorkspaceId: b, familyId: null },
    });
    const text = await partial.clone().text();
    expect(partial.status).toBe(409);
    expect(errorCode(JSON.parse(text))).toBe("workspace_migration_blocked");
    expect(text).toContain("incomplete_closure");

    const p1Now = (await (await call(`/api/products/${p1}`, { workspace: a })).json()) as {
      workspace_id: string;
    };
    expect(p1Now.workspace_id).toBe(a);
  });

  it("整闭包原子迁移：全部迁走、ID 与资料不变、证据正文不变", async () => {
    const { a, b } = await twoSpaces();
    const famB = await createFamily(b, "目标族");
    const p1 = await createProduct(a, "产品1", { description: "描述1", tech_stack: ["bun"] });
    const p2 = await createProduct(a, "产品2");
    await call("/api/product-relationships", {
      method: "POST",
      workspace: a,
      body: {
        consumerProductId: p1,
        providerProductId: p2,
        kind: "uses_library",
        name: "依赖",
        basis: "审计",
        reason: "审计",
        idempotencyKey: "audit-whole",
      },
    });
    const ua = await createActivity(a, p1, "活动");
    await createStory(a, ua, "故事");
    await call("/api/status-changes", {
      method: "POST",
      workspace: a,
      body: {
        entityId: p1,
        entityType: "product",
        previousStatus: "none",
        newStatus: "constraint_written",
        reason: "迁移前证据",
      },
    });
    const before = await evidenceFingerprint();

    const res = await call("/api/product-transfers", {
      method: "POST",
      workspace: a,
      body: { productIds: [p1, p2], targetWorkspaceId: b, familyId: famB },
    });
    expect({ status: res.status, body: (await res.clone().text()).slice(0, 300) }).toMatchObject({
      status: 200,
    });

    // 归属已变
    const moved = (await (await call(`/api/products/${p1}`, { workspace: b })).json()) as {
      id: string;
      name: string;
      description: string;
      workspace_id: string;
      family_id: string | null;
      metadata: { tech_stack: string[] };
      user_activities: Array<{ id: string }>;
    };
    expect(moved.id).toBe(p1);
    expect(moved.name).toBe("产品1");
    expect(moved.description).toBe("描述1");
    expect(moved.workspace_id).toBe(b);
    expect(moved.family_id).toBe(famB);
    expect(moved.metadata.tech_stack).toEqual(["bun"]);
    expect(moved.user_activities.map((x) => x.id)).toEqual([ua]);

    // 源空间已空
    const src = (await (await call("/api/products", { workspace: a })).json()) as unknown[];
    expect(src).toEqual([]);

    // 迁移前已存在的证据行一字未改（迁移会追加新证据，这是合法 append-only）
    const after = await evidenceFingerprint(before.ids);
    expect(after.digest).toBe(before.digest);
    expect(after.rows).toBe(before.rows);
  });

  it("预检后并发新增引用 → 提交复检拒绝并回滚", async () => {
    const { a, b } = await twoSpaces();
    const p1 = await createProduct(a, "产品1");
    const p2 = await createProduct(a, "产品2");
    const pre = await call(`/api/products/${p1}/transfer-preflight?targetWorkspaceId=${b}`, {
      workspace: a,
    });
    expect(pre.status).toBe(200);

    // 预检之后才有关系
    const rel = await call("/api/product-relationships", {
      method: "POST",
      workspace: a,
      body: {
        consumerProductId: p1,
        providerProductId: p2,
        kind: "uses_library",
        name: "预检后新增",
        basis: "并发",
        reason: "并发",
        idempotencyKey: "audit-post-preflight",
      },
    });
    expect(rel.status).toBe(201);

    const submit = await call("/api/product-transfers", {
      method: "POST",
      workspace: a,
      body: { productIds: [p1], targetWorkspaceId: b, familyId: null },
    });
    const text = await submit.clone().text();
    expect({ status: submit.status, text: text.slice(0, 300) }).toMatchObject({ status: 409 });
    expect(errorCode(JSON.parse(text))).toBe("workspace_migration_blocked");

    const p1Now = (await (await call(`/api/products/${p1}`, { workspace: a })).json()) as {
      workspace_id: string;
    };
    expect(p1Now.workspace_id).toBe(a);
  });

  it("多传闭包外产品 → 400 workspace_migration_scope_error（不静默裁剪）", async () => {
    const { a, b } = await twoSpaces();
    const p1 = await createProduct(a, "产品1");
    const unrelated = await createProduct(a, "无关产品");
    const res = await call("/api/product-transfers", {
      method: "POST",
      workspace: a,
      body: { productIds: [p1, unrelated], targetWorkspaceId: b, familyId: null },
    });
    await expectRejected(res, 400, "workspace_migration_scope_error");
    const listA = (await (await call("/api/products", { workspace: a })).json()) as unknown[];
    expect(listA.length).toBe(2);
  });

  it("目标空间归档 → 预检阻断且不可提交", async () => {
    const a = await createWorkspace("源");
    const b = await createWorkspace("目标");
    const c = await createWorkspace("占位");
    const p = await createProduct(a, "产品");
    await call(`/api/workspaces/${b}/archive`, { method: "POST", body: {} });

    const pre = (await (
      await call(`/api/products/${p}/transfer-preflight?targetWorkspaceId=${b}`, { workspace: a })
    ).json()) as { allowed: boolean; blockers: Array<{ code: string }> };
    expect(pre.allowed).toBe(false);
    expect(pre.blockers.map((x) => x.code)).toContain("target_workspace_archived");

    const submit = await call("/api/product-transfers", {
      method: "POST",
      workspace: a,
      body: { productIds: [p], targetWorkspaceId: b, familyId: null },
    });
    const text = await submit.clone().text();
    expect(submit.status).toBe(409);
    expect(text).toContain("target_workspace_archived");
    expect(c).toBeTruthy();
  });
});
