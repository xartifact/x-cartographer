// @vitest-environment jsdom
/**
 * 直接使用方解析层测试（TASK-1224）。
 *
 * 为什么单独测：解析层是「服务端 JSON → 页面可用视图」的唯一收窄点，页面测试打桩了
 * 它，所以真实响应形状、未知产品 null、结构异常、以及「不把空数组和读坏混为一谈」
 * 只能在这里验证。不发网络请求——只喂真实形状的对象。
 */
import { describe, expect, it } from "vitest";
import {
  ProductConsumersRequestError,
  parseProductConsumers,
} from "../use-product-consumers";

const NOTE = "仅覆盖已登记关系；空结果表示登记范围内无匹配使用方，不代表无影响。";

const REL = {
  id: "REL-001",
  consumer_product_id: "PROD-002",
  provider_product_id: "PROD-001",
  kind: "consumes_data",
  name: "频道实时消息",
  description: "订阅频道",
  status: "active",
  provenance: "human_asserted",
  basis: "docs/design/product-portfolio.md §7",
  revision: 3,
  created_at: "2026-11-04T08:00:00.000Z",
  updated_at: "2026-11-04T08:10:00.000Z",
  consumer: { id: "PROD-002", name: "x-scryer" },
  provider: { id: "PROD-001", name: "x-courier" },
};

function body(overrides: Record<string, unknown> = {}) {
  return {
    product_id: "PROD-001",
    depth: 1,
    consumers: [
      { product: { id: "PROD-002", name: "x-scryer" }, relationships: [REL] },
    ],
    planned_consumers: [],
    note: NOTE,
    queried_at: "2026-11-04T08:20:00.000Z",
    ...overrides,
  };
}

describe("正常响应", () => {
  it("保留两条命中关系与全部解释字段", () => {
    const rel2 = {
      ...REL,
      id: "REL-002",
      kind: "calls_service",
      name: "消息回执接口",
      basis: "docs/architecture/messaging.md",
      revision: 1,
    };
    const parsed = parseProductConsumers(
      body({
        consumers: [
          { product: { id: "PROD-002", name: "x-scryer" }, relationships: [REL, rel2] },
        ],
      }),
      "PROD-001",
    );

    expect(parsed.productId).toBe("PROD-001");
    expect(parsed.depth).toBe(1);
    expect(parsed.note).toBe(NOTE);
    expect(parsed.queriedAt).toBe("2026-11-04T08:20:00.000Z");
    expect(parsed.consumers).toHaveLength(1);
    expect(parsed.consumers[0].product).toEqual({ id: "PROD-002", name: "x-scryer" });
    expect(parsed.consumers[0].relationships.map((r) => r.id)).toEqual(["REL-001", "REL-002"]);
    expect(parsed.consumers[0].relationships[1]).toMatchObject({
      kind: "calls_service",
      name: "消息回执接口",
      basis: "docs/architecture/messaging.md",
      provenance: "human_asserted",
      status: "active",
    });
  });

  it("同一产品可同时存在于 active 与 planned，两组各自独立", () => {
    const planned = { ...REL, id: "REL-004", status: "planned", revision: 1 };
    const parsed = parseProductConsumers(
      body({
        consumers: [{ product: { id: "PROD-003", name: "x-wand" }, relationships: [REL] }],
        planned_consumers: [
          { product: { id: "PROD-003", name: "x-wand" }, relationships: [planned] },
        ],
      }),
      "PROD-001",
    );
    expect(parsed.consumers.map((g) => g.product.id)).toEqual(["PROD-003"]);
    expect(parsed.plannedConsumers.map((g) => g.product.id)).toEqual(["PROD-003"]);
    expect(parsed.plannedConsumers[0].relationships[0].status).toBe("planned");
    // 两组是独立集合：不合并、不去重
    expect(parsed.consumers[0].relationships[0].id).toBe("REL-001");
    expect(parsed.plannedConsumers[0].relationships[0].id).toBe("REL-004");
  });

  it("空结果仍是合法视图（两组空数组，不是错误）", () => {
    const parsed = parseProductConsumers(body({ consumers: [], planned_consumers: [] }), "PROD-001");
    expect(parsed.consumers).toEqual([]);
    expect(parsed.plannedConsumers).toEqual([]);
    expect(parsed.note).toContain("不代表无影响");
  });
});

describe("未知产品", () => {
  it("服务端 200 + null → product_not_found，不返回空列表", () => {
    expect(() => parseProductConsumers(null, "PROD-NOPE")).toThrow(ProductConsumersRequestError);
    try {
      parseProductConsumers(null, "PROD-NOPE");
    } catch (err) {
      expect(err).toBeInstanceOf(ProductConsumersRequestError);
      expect((err as ProductConsumersRequestError).code).toBe("product_not_found");
      expect((err as Error).message).toContain("PROD-NOPE");
    }
  });
});

describe("结构异常不得被当成空结果", () => {
  it("缺 consumers 字段", () => {
    const broken = body();
    delete (broken as Record<string, unknown>).consumers;
    expect(() => parseProductConsumers(broken, "PROD-001")).toThrow(/格式异常/);
  });

  it("缺 note 字段", () => {
    const broken = body();
    delete (broken as Record<string, unknown>).note;
    expect(() => parseProductConsumers(broken, "PROD-001")).toThrow(/格式异常/);
  });

  it("关系缺 basis（解释链断了）→ 整条响应不可用", () => {
    const brokenRel = { ...REL };
    delete (brokenRel as Record<string, unknown>).basis;
    expect(() =>
      parseProductConsumers(
        body({ consumers: [{ product: { id: "PROD-002", name: "x-scryer" }, relationships: [brokenRel] }] }),
        "PROD-001",
      ),
    ).toThrow(/格式异常/);
  });

  it("关系 kind 不在枚举内 → 不可用", () => {
    const brokenRel = { ...REL, kind: "integration" };
    expect(() =>
      parseProductConsumers(
        body({ consumers: [{ product: { id: "PROD-002", name: "x-scryer" }, relationships: [brokenRel] }] }),
        "PROD-001",
      ),
    ).toThrow(/格式异常/);
  });

  it("consumers 不是数组 → 不可用", () => {
    expect(() => parseProductConsumers(body({ consumers: null }), "PROD-001")).toThrow(/格式异常/);
  });

  it("错误码是 malformed_response（与未知产品可区分）", () => {
    try {
      parseProductConsumers(body({ planned_consumers: "no" }), "PROD-001");
    } catch (err) {
      expect((err as ProductConsumersRequestError).code).toBe("malformed_response");
    }
  });
});

describe("只读边界", () => {
  it("解析层不产生副作用：输入对象未被修改", () => {
    const input = body();
    const snapshot = JSON.stringify(input);
    parseProductConsumers(input, "PROD-001");
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  it("retired 关系即使出现在响应里也不会被提升为当前使用方（状态原样保留）", () => {
    const retired = { ...REL, id: "REL-006", status: "retired" };
    // 服务端不会返回 retired；若契约被破坏，解析层至少不会把它改名成 active
    const parsed = parseProductConsumers(
      body({ consumers: [{ product: { id: "PROD-002", name: "x-scryer" }, relationships: [retired] }] }),
      "PROD-001",
    );
    expect(parsed.consumers[0].relationships[0].status).toBe("retired");
  });
});
