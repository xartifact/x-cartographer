/**
 * 直接使用方复核查询（GET /api/products/:id/consumers）行为测试
 * —— docs/design/product-portfolio.md §5.3 / §6，US-435，切片 C（TASK-1222）。
 *
 * 为什么单独一个文件：api.test.ts 已承载全站字段落库审计，本切片要断言的是
 * 「方向、归并、状态隔离、边界说明、无副作用」这几条语义，彼此独立于此。
 *
 * PGlite 隔离：与 api.test.ts 同一手法（client.ts 的目录由 XPR_DB_DIR 或
 * process.cwd() 决定），这里显式指向临时目录——**不**打开运行中 gateway 的
 * data/pglite。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { sql } from "drizzle-orm";
import { closeDb, ensureDb } from "@x-cartographer/db";
import type {
  ProductConsumerGroup,
  ProductDirectConsumersView,
  ProductRelationshipView,
} from "@x-cartographer/shared";
import { createApp } from "../app";
import { createWorkspaceFixture, truncateAll, type ScopeFixture } from "./support/scope-harness";

let tmpDir: string;
let originalCwd: string;
const originalDbDir = process.env.XPR_DB_DIR;

// 强制 PGlite（环境里若存在 DATABASE_URL 会误连 PostgreSQL）
process.env.DATABASE_URL = "";
delete process.env.XPR_DB_DIR;

const app = createApp();

let scope: ScopeFixture;

/** 带 scope 的请求器：全部业务端点都需要 X-Workspace-Id */
function jsonRequest(method: string, url: string, body?: unknown): Promise<Response> {
  return scope.request(method, url, body);
}

async function createProduct(name: string): Promise<string> {
  const res = await jsonRequest("POST", "/api/products", { name, description: `${name} desc` });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { id: string };
  return body.id;
}

interface RelationInput {
  consumer: string;
  provider: string;
  kind?: string;
  name: string;
  status?: "planned" | "active";
  basis?: string;
  provenance?: string;
  description?: string;
}

/** 建关系：新建缺省 planned，`status: active` 走一次 update（模拟真实登记流程） */
async function createRelationship(input: RelationInput): Promise<string> {
  const idempotencyKey = `consumers-test-${crypto.randomUUID()}`;
  const res = await jsonRequest("POST", "/api/product-relationships", {
    consumerProductId: input.consumer,
    providerProductId: input.provider,
    kind: input.kind ?? "calls_service",
    name: input.name,
    description: input.description ?? `${input.name} 用途`,
    basis: input.basis ?? `${input.name} 依据`,
    provenance: input.provenance ?? "human_asserted",
    status: "planned",
    reason: "登记关系",
    idempotencyKey,
  });
  expect(res.status).toBe(201);
  const created = (await res.json()) as { id: string; relationship: { revision: number } };
  if (input.status === "active") {
    const patch = await jsonRequest("PATCH", `/api/product-relationships/${created.id}`, {
      status: "active",
      expectedRevision: created.relationship.revision,
      reason: "确认当前使用",
      idempotencyKey: `${idempotencyKey}-activate`,
    });
    expect(patch.status).toBe(200);
  }
  return created.id;
}

async function retireRelationship(id: string): Promise<void> {
  const detail = (await (await jsonRequest("GET", `/api/product-relationships/${id}`)).json()) as {
    revision: number;
  };
  const res = await jsonRequest("POST", `/api/product-relationships/${id}/retire`, {
    expectedRevision: detail.revision,
    reason: "停止使用",
    idempotencyKey: `consumers-test-retire-${id}`,
  });
  expect(res.status).toBe(200);
}

async function consumersOf(productId: string): Promise<ProductDirectConsumersView> {
  const res = await jsonRequest("GET", `/api/products/${productId}/consumers`);
  expect(res.status).toBe(200);
  return (await res.json()) as ProductDirectConsumersView;
}

/** 组内取全部关系 ID（顺序无关断言用） */
function relationshipIds(groups: ProductConsumerGroup[]): string[] {
  return groups.flatMap((g) => g.relationships.map((r: ProductRelationshipView) => r.id)).sort();
}

beforeAll(async () => {
  originalCwd = process.cwd();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xcart-consumers-test-"));
  process.chdir(tmpDir);
  await ensureDb();
});

afterAll(async () => {
  // 显式关闭 PGlite，否则 bun 以退出码 99 结束（0 失败但非 0 退出）
  await closeDb();
  process.chdir(originalCwd);
  if (originalDbDir === undefined) delete process.env.XPR_DB_DIR;
  else process.env.XPR_DB_DIR = originalDbDir;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await truncateAll();
  scope = await createWorkspaceFixture(app, "consumers");
});

describe("方向：从提供方反查使用方，一跳", () => {
  it("provider 查到 consumer；consumer 侧不会把 provider 当成使用方", async () => {
    const provider = await createProduct("提供方");
    const consumer = await createProduct("使用方");
    const relId = await createRelationship({
      consumer,
      provider,
      name: "频道实时消息",
      status: "active",
    });

    const providerView = await consumersOf(provider);
    expect(providerView.consumers).toHaveLength(1);
    expect(providerView.consumers[0].product).toEqual({ id: consumer, name: "使用方" });
    expect(providerView.consumers[0].relationships.map((r) => r.id)).toEqual([relId]);
    expect(providerView.planned_consumers).toEqual([]);

    // 反向查询：该产品作为使用方时，没有别人使用它
    const consumerView = await consumersOf(consumer);
    expect(consumerView.consumers).toEqual([]);
    expect(consumerView.planned_consumers).toEqual([]);
  });

  it("双向协作（环）只返回一跳对端，不递归", async () => {
    const alpha = await createProduct("Alpha");
    const beta = await createProduct("Beta");
    const alphaToBeta = await createRelationship({
      consumer: alpha,
      provider: beta,
      name: "Alpha 调 Beta",
      status: "active",
    });
    const betaToAlpha = await createRelationship({
      consumer: beta,
      provider: alpha,
      name: "Beta 调 Alpha",
      status: "active",
    });

    const betaView = await consumersOf(beta);
    expect(betaView.depth).toBe(1);
    expect(betaView.consumers.map((g) => g.product.id)).toEqual([alpha]);
    expect(relationshipIds(betaView.consumers)).toEqual([alphaToBeta]);
    expect(betaView.planned_consumers).toEqual([]);

    const alphaView = await consumersOf(alpha);
    expect(alphaView.depth).toBe(1);
    expect(alphaView.consumers.map((g) => g.product.id)).toEqual([beta]);
    expect(relationshipIds(alphaView.consumers)).toEqual([betaToAlpha]);
  });
});

describe("归并：同使用方多条关系保留全部依据", () => {
  it("按使用方归并，保留每条关系 ID/kind/name/basis/provenance", async () => {
    const provider = await createProduct("共享核心");
    const consumer = await createProduct("消费产品");
    const libraryId = await createRelationship({
      consumer,
      provider,
      kind: "uses_library",
      name: "核心工具库",
      basis: "package.json 依赖 x-core",
      status: "active",
    });
    const serviceId = await createRelationship({
      consumer,
      provider,
      kind: "calls_service",
      name: "编排接口",
      basis: "调用 /api/orchestrate",
      provenance: "imported",
      status: "active",
    });

    const view = await consumersOf(provider);
    expect(view.consumers).toHaveLength(1);
    const [group] = view.consumers;
    expect(group.product).toEqual({ id: consumer, name: "消费产品" });
    expect(relationshipIds(view.consumers)).toEqual([libraryId, serviceId].sort());

    const byId = new Map(group.relationships.map((r) => [r.id, r]));
    expect(byId.get(libraryId)).toMatchObject({
      kind: "uses_library",
      name: "核心工具库",
      basis: "package.json 依赖 x-core",
      provenance: "human_asserted",
      status: "active",
      consumer_product_id: consumer,
      provider_product_id: provider,
    });
    expect(byId.get(serviceId)).toMatchObject({
      kind: "calls_service",
      name: "编排接口",
      basis: "调用 /api/orchestrate",
      provenance: "imported",
    });
  });

  it("多个使用方各成一组，互不混入对方关系", async () => {
    const provider = await createProduct("被使用方");
    const first = await createProduct("使用方一");
    const second = await createProduct("使用方二");
    const firstRel = await createRelationship({
      consumer: first,
      provider,
      kind: "consumes_data",
      name: "一消费数据",
      status: "active",
    });
    const secondRel = await createRelationship({
      consumer: second,
      provider,
      kind: "calls_service",
      name: "二调用服务",
      status: "active",
    });

    const view = await consumersOf(provider);
    expect(view.consumers.map((g) => g.product.id).sort()).toEqual([first, second].sort());
    for (const group of view.consumers) {
      const expected = group.product.id === first ? firstRel : secondRel;
      expect(group.relationships.map((r) => r.id)).toEqual([expected]);
    }
  });
});

describe("状态隔离：active / planned / retired", () => {
  it("planned 单列且不进入 consumers；retired 两组都不出现", async () => {
    const provider = await createProduct("状态提供方");
    const activeConsumer = await createProduct("当前使用方");
    const plannedConsumer = await createProduct("计划使用方");
    const retiredConsumer = await createProduct("已撤销使用方");

    const activeRel = await createRelationship({
      consumer: activeConsumer,
      provider,
      name: "当前协作",
      status: "active",
    });
    const plannedRel = await createRelationship({
      consumer: plannedConsumer,
      provider,
      name: "未来协作",
    });
    const retiredRel = await createRelationship({
      consumer: retiredConsumer,
      provider,
      name: "曾用协作",
      status: "active",
    });
    await retireRelationship(retiredRel);

    const view = await consumersOf(provider);
    expect(view.consumers.map((g) => g.product.id)).toEqual([activeConsumer]);
    expect(relationshipIds(view.consumers)).toEqual([activeRel]);
    expect(view.planned_consumers.map((g) => g.product.id)).toEqual([plannedConsumer]);
    expect(relationshipIds(view.planned_consumers)).toEqual([plannedRel]);
    // retired 既不属当前使用也不是未来计划
    const allIds = relationshipIds([...view.consumers, ...view.planned_consumers]);
    expect(allIds).not.toContain(retiredRel);
  });

  it("同一使用方同时有 active 与 planned 关系时，两段各留自己的命中关系", async () => {
    const provider = await createProduct("双态提供方");
    const consumer = await createProduct("双态使用方");
    const activeRel = await createRelationship({
      consumer,
      provider,
      kind: "calls_service",
      name: "当前调用",
      status: "active",
    });
    const plannedRel = await createRelationship({
      consumer,
      provider,
      kind: "consumes_data",
      name: "计划消费",
    });

    const view = await consumersOf(provider);
    expect(view.consumers).toHaveLength(1);
    expect(relationshipIds(view.consumers)).toEqual([activeRel]);
    expect(view.planned_consumers).toHaveLength(1);
    expect(relationshipIds(view.planned_consumers)).toEqual([plannedRel]);
    expect(view.consumers[0].product.id).toBe(consumer);
    expect(view.planned_consumers[0].product.id).toBe(consumer);
  });
});

describe("边界与契约", () => {
  it("未知产品返回 200 + null（CLI 负责转成可读错误）", async () => {
    const res = await jsonRequest("GET", "/api/products/PROD-NOT-EXIST/consumers");
    expect(res.status).toBe(200);
    expect(await res.json()).toBeNull();
  });

  it("空结果仍返回完整契约，note 不声称无影响", async () => {
    const lonely = await createProduct("无人使用");
    const view = await consumersOf(lonely);

    expect(view.product_id).toBe(lonely);
    expect(view.depth).toBe(1);
    expect(view.consumers).toEqual([]);
    expect(view.planned_consumers).toEqual([]);
    expect(view.note).toContain("仅覆盖已登记关系");
    expect(view.note).toContain("不代表无影响");
    expect(Number.isNaN(Date.parse(view.queried_at))).toBe(false);
  });

  it("响应键全为 snake_case，且不含故事树字段", async () => {
    const provider = await createProduct("契约提供方");
    const consumer = await createProduct("契约使用方");
    await createRelationship({ consumer, provider, name: "契约协作", status: "active" });

    const body = (await (
      await jsonRequest("GET", `/api/products/${provider}/consumers`)
    ).json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "consumers",
      "depth",
      "note",
      "planned_consumers",
      "product_id",
      "queried_at",
    ]);
    expect(body).not.toHaveProperty("productId");
    expect(body).not.toHaveProperty("plannedConsumers");

    const [group] = body.consumers as ProductConsumerGroup[];
    expect(Object.keys(group).sort()).toEqual(["product", "relationships"]);
    const [relationship] = group.relationships;
    expect(relationship).toMatchObject({
      consumer_product_id: consumer,
      provider_product_id: provider,
      consumer: { id: consumer, name: "契约使用方" },
      provider: { id: provider, name: "契约提供方" },
    });
    // 对端只给摘要，不递归其故事与任务
    expect(group.product).toEqual({ id: consumer, name: "契约使用方" });
  });
});

describe("无副作用", () => {
  it("查询不写关系、不写历史、不建任务或故事", async () => {
    const provider = await createProduct("只读提供方");
    const consumer = await createProduct("只读使用方");
    const relId = await createRelationship({
      consumer,
      provider,
      name: "只读协作",
      status: "active",
    });

    const db = await ensureDb();
    const snapshot = async () => {
      const result = await db.execute<{ count: string }>(sql`
        SELECT
          (SELECT count(*) FROM product_relationships)::text AS relationships,
          (SELECT count(*) FROM product_relationship_events)::text AS events,
          (SELECT count(*) FROM product_relationship_requests)::text AS requests,
          (SELECT count(*) FROM status_changes)::text AS status_changes,
          (SELECT count(*) FROM dev_tasks)::text AS dev_tasks,
          (SELECT count(*) FROM user_stories)::text AS stories,
          (SELECT sum(revision) FROM product_relationships)::text AS revision_sum
      `);
      return result.rows[0];
    };

    const before = await snapshot();
    await consumersOf(provider);
    await consumersOf(provider);
    await consumersOf(consumer);
    const after = await snapshot();

    expect(after).toEqual(before);

    // 关系内容本身也未变（状态、修订、依据）
    const detail = (await (await jsonRequest("GET", `/api/product-relationships/${relId}`)).json()) as {
      status: string;
      revision: number;
      basis: string;
    };
    expect(detail).toMatchObject({ status: "active", revision: 2, basis: "只读协作 依据" });
  });
});
