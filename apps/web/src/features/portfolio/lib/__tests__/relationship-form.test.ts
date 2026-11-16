import { describe, expect, it } from "vitest";
import type { ProductRelationshipView } from "@x-cartographer/shared";
import {
  EMPTY_FILTERS,
  EMPTY_RELATIONSHIP_DRAFT,
  classifyFailure,
  describeRelationship,
  draftFromRelationship,
  filterRelationships,
  hasActiveFilters,
  resolvePendingOperation,
  settlePendingOperation,
  splitBySide,
  toRelationshipPayload,
  toRelationshipUpdatePayload,
  validateRelationshipDraft,
} from "../relationship-form";

function relationship(overrides: Partial<ProductRelationshipView> = {}): ProductRelationshipView {
  return {
    id: "REL-001",
    consumer_product_id: "PROD-1",
    provider_product_id: "PROD-2",
    kind: "consumes_data",
    name: "频道实时消息",
    description: "订阅频道",
    status: "active",
    provenance: "human_asserted",
    basis: "docs/design/product-portfolio.md",
    revision: 2,
    created_at: "2026-10-30T00:00:00.000Z",
    updated_at: "2026-10-30T00:00:00.000Z",
    consumer: { id: "PROD-1", name: "x-scryer" },
    provider: { id: "PROD-2", name: "x-courier" },
    ...overrides,
  } as ProductRelationshipView;
}

describe("关系草稿与校验", () => {
  it("新建缺省 planned，且不因填写依据/描述推断为 active", () => {
    const draft = { ...EMPTY_RELATIONSHIP_DRAFT, basis: "已在生产调用", description: "已接入" };
    expect(toRelationshipPayload(draft).status).toBe("planned");
  });

  it("status 与 provenance 是两条独立轴，均按表单显式值提交", () => {
    const payload = toRelationshipPayload({
      ...EMPTY_RELATIONSHIP_DRAFT,
      consumerProductId: "PROD-1",
      providerProductId: "PROD-2",
      name: "共享库",
      basis: "b",
      reason: "r",
      status: "active",
      provenance: "human_asserted",
    });
    expect(payload).toMatchObject({ status: "active", provenance: "human_asserted" });
  });

  it("自关系与缺失端点被前端先拦下（服务端仍会拒绝）", () => {
    const errors = validateRelationshipDraft({
      ...EMPTY_RELATIONSHIP_DRAFT,
      consumerProductId: "PROD-1",
      providerProductId: "PROD-1",
      name: "x",
      basis: "b",
      reason: "r",
    });
    expect(errors.provider).toContain("不能是同一个产品");
    expect(validateRelationshipDraft(EMPTY_RELATIONSHIP_DRAFT).consumer).toBeTruthy();
  });

  it("依据与理由必填", () => {
    const errors = validateRelationshipDraft({
      ...EMPTY_RELATIONSHIP_DRAFT,
      consumerProductId: "PROD-1",
      providerProductId: "PROD-2",
      name: "x",
    });
    expect(errors.basis).toBeTruthy();
    expect(errors.reason).toBeTruthy();
  });

  it("create 省略空描述，update 显式提交空描述以清空旧内容", () => {
    const draft = { ...EMPTY_RELATIONSHIP_DRAFT, description: "   " };
    // 新建：空描述等于没填，不带字段
    expect(toRelationshipPayload({ ...draft, consumerProductId: "A", providerProductId: "B" })).not.toHaveProperty(
      "description",
    );
    // 编辑：必须发送空串，否则把描述删空后旧内容仍在库里
    const update = toRelationshipUpdatePayload(
      { ...draft, basis: "b", reason: "清空描述" },
      { status: "planned", basis: "b" },
    );
    expect(update).toHaveProperty("description", "");
  });

  /**
   * 状态机契约（reviewer S3 P1）：服务端 PATCH 只接受 `status: "active"`，
   * 且 `active → active` 会被仓库判为 invalid_transition。因此
   * - 状态不变时必须**完全省略** status；
   * - 只有 planned → active 才发送；
   * - active 不能降回 planned。
   */
  it("状态不变时省略 status（active→active 与 planned→planned 都不发送）", () => {
    const base = { ...EMPTY_RELATIONSHIP_DRAFT, description: "d", basis: "b", reason: "r" };
    const stayActive = toRelationshipUpdatePayload(
      { ...base, status: "active" },
      { status: "active", basis: "b" },
    );
    expect(stayActive).not.toHaveProperty("status");
    const stayPlanned = toRelationshipUpdatePayload(
      { ...base, status: "planned" },
      { status: "planned", basis: "b" },
    );
    expect(stayPlanned).not.toHaveProperty("status");
  });

  it("只有 planned → active 晋升才发送 status: active", () => {
    const payload = toRelationshipUpdatePayload(
      { ...EMPTY_RELATIONSHIP_DRAFT, basis: "b", reason: "r", status: "active" },
      { status: "planned", basis: "b" },
    );
    expect(payload).toMatchObject({ status: "active" });
  });

  it("active 关系不会被构造成降级 payload（即使草稿被改成 planned）", () => {
    const payload = toRelationshipUpdatePayload(
      { ...EMPTY_RELATIONSHIP_DRAFT, basis: "b", reason: "r", status: "planned" },
      { status: "active", basis: "b" },
    );
    expect(payload).not.toHaveProperty("status");
  });

  it("编辑反填保留服务端 identity 与当前值", () => {
    const draft = draftFromRelationship(relationship());
    expect(draft).toMatchObject({
      consumerProductId: "PROD-1",
      providerProductId: "PROD-2",
      kind: "consumes_data",
      name: "频道实时消息",
      basis: "docs/design/product-portfolio.md",
      status: "active",
      provenance: "human_asserted",
      reason: "",
    });
  });
});

describe("句子预览方向", () => {
  it("读出使用方 → 提供方与能力类型", () => {
    expect(
      describeRelationship({
        consumerName: "x-scryer",
        providerName: "x-courier",
        kind: "consumes_data",
        name: "频道实时消息",
      }),
    ).toBe("x-scryer 消费 x-courier 提供的「频道实时消息」");
  });

  it("缺名称时给出占位而不是残缺句子", () => {
    expect(describeRelationship({ kind: "uses_library", consumerName: "A", providerName: "B" })).toContain(
      "（协作名称）",
    );
  });
});

describe("失败分类", () => {
  it("413 类非 409 的服务端拒绝归为 rejected，5xx/网络错误归为 unknown", () => {
    expect(classifyFailure(Object.assign(new Error("x"), { kind: "rejected" })).kind).toBe("rejected");
    expect(classifyFailure(Object.assign(new Error("x"), { kind: "conflict" })).kind).toBe("conflict");
    // 无形状错误（fetch 抛错 / 超时）：结果未知，不得假设已回滚
    expect(classifyFailure(new Error("Failed to fetch")).kind).toBe("unknown");
    expect(classifyFailure("boom").kind).toBe("unknown");
  });
});

describe("幂等键与 payload 绑定", () => {
  it("未知结果 + 未改内容 → 复用同一 key 与 payload", () => {
    const first = resolvePendingOperation({ payload: '{"a":1}' });
    const again = resolvePendingOperation({
      payload: '{"a":1}',
      previous: first,
      previousKind: "unknown",
    });
    expect(again.key).toBe(first.key);
    expect(again.payload).toBe(first.payload);
  });

  it("内容改动后是新操作 → 新 key", () => {
    const first = resolvePendingOperation({ payload: '{"a":1}' });
    const changed = resolvePendingOperation({
      payload: '{"a":2}',
      previous: first,
      previousKind: "unknown",
    });
    expect(changed.key).not.toBe(first.key);
  });

  it("服务端明确拒绝（冲突/拒绝）后重试使用新 key", () => {
    const first = resolvePendingOperation({ payload: '{"a":1}' });
    expect(
      resolvePendingOperation({ payload: '{"a":1}', previous: first, previousKind: "conflict" }).key,
    ).not.toBe(first.key);
    expect(
      resolvePendingOperation({ payload: '{"a":1}', previous: first, previousKind: "rejected" }).key,
    ).not.toBe(first.key);
  });

  it("成功后清空待重试状态", () => {
    const pending = resolvePendingOperation({ payload: "p" });
    expect(settlePendingOperation(pending, "success")).toBeNull();
    expect(settlePendingOperation(pending, "unknown")).toBe(pending);
  });
});

describe("筛选与单产品视角", () => {
  const rows = [
    relationship({ id: "REL-1", status: "active", kind: "consumes_data", provenance: "human_asserted" }),
    relationship({
      id: "REL-2",
      consumer_product_id: "PROD-3",
      provider_product_id: "PROD-1",
      status: "planned",
      kind: "calls_service",
      provenance: "agent_inferred",
      name: "回调通知",
    }),
    relationship({
      id: "REL-3",
      consumer_product_id: "PROD-9",
      provider_product_id: "PROD-8",
      status: "retired",
      kind: "uses_library",
      provenance: "imported",
      name: "共享库",
    }),
  ];

  it("来源过滤在客户端执行（服务端不支持该筛选）", () => {
    const result = filterRelationships(rows, { ...EMPTY_FILTERS, provenance: "agent_inferred" });
    expect(result.map((r) => r.id)).toEqual(["REL-2"]);
  });

  it("产品 + 方向：outgoing 只看使用方，incoming 只看提供方", () => {
    expect(
      filterRelationships(rows, { ...EMPTY_FILTERS, productId: "PROD-1", direction: "outgoing" }).map((r) => r.id),
    ).toEqual(["REL-1"]);
    expect(
      filterRelationships(rows, { ...EMPTY_FILTERS, productId: "PROD-1", direction: "incoming" }).map((r) => r.id),
    ).toEqual(["REL-2"]);
    expect(
      filterRelationships(rows, { ...EMPTY_FILTERS, productId: "PROD-1", direction: "both" }).map((r) => r.id),
    ).toEqual(["REL-1", "REL-2"]);
  });

  it("状态可独立筛选，retired 只在显式选择时出现", () => {
    expect(filterRelationships(rows, { ...EMPTY_FILTERS, status: "retired" }).map((r) => r.id)).toEqual(["REL-3"]);
    expect(filterRelationships(rows, { ...EMPTY_FILTERS, status: "planned" }).map((r) => r.id)).toEqual(["REL-2"]);
  });

  it("区分「空」与「筛选后为空」", () => {
    // 空筛选 = 没有任何条件（页面默认 status=active 属初始视图，另行判断）
    expect(hasActiveFilters(EMPTY_FILTERS)).toBe(false);
    expect(hasActiveFilters({ ...EMPTY_FILTERS, direction: "incoming" })).toBe(true);
    expect(hasActiveFilters({ ...EMPTY_FILTERS, provenance: "imported" })).toBe(true);
  });

  it("单产品视角把同一集合拆成使用的能力 / 提供给其他产品", () => {
    const split = splitBySide(rows, "PROD-1");
    expect(split.consuming.map((r) => r.id)).toEqual(["REL-1"]);
    expect(split.providing.map((r) => r.id)).toEqual(["REL-2"]);
  });
});
