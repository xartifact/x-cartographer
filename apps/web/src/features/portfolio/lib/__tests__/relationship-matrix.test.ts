import { describe, expect, it } from "vitest";
import type { Product, ProductRelationshipView } from "@x-cartographer/shared";
import {
  buildRelationshipMatrix,
  cellAt,
  cellState,
  cellStatusLabel,
  isDiagonalCell,
  matrixRelationshipIds,
  pairKey,
  relationshipIdDiff,
  summarizeCell,
} from "../relationship-matrix";

/** 测试只关心轴身份；其余 Product 字段与矩阵无关 */
function product(id: string, name: string): Product {
  return {
    id,
    name,
    user_activities: [],
    metadata: { tech_stack: [], version: "1.0.0", tags: [] },
    settings: {
      auto_save: true,
      display_preferences: { show_priority_colors: true, show_estimation: true, default_view: "map" },
    },
    created_at: "2026-10-30T00:00:00.000Z",
    updated_at: "2026-10-30T00:00:00.000Z",
  };
}

function rel(overrides: Partial<ProductRelationshipView> = {}): ProductRelationshipView {
  return {
    id: "REL-001",
    consumer_product_id: "PROD-A",
    provider_product_id: "PROD-B",
    kind: "consumes_data",
    name: "频道实时消息",
    description: "",
    status: "active",
    provenance: "human_asserted",
    basis: "b",
    revision: 1,
    created_at: "2026-10-30T00:00:00.000Z",
    updated_at: "2026-10-30T00:00:00.000Z",
    consumer: { id: "PROD-A", name: "A" },
    provider: { id: "PROD-B", name: "B" },
    ...overrides,
  } as ProductRelationshipView;
}

const products = [product("PROD-A", "A 产品"), product("PROD-B", "B 产品"), product("PROD-C", "C 产品")];

describe("矩阵方向与单元格", () => {
  it("A→B 只落在「行 A 列 B」，不会镜像到行 B 列 A", () => {
    const matrix = buildRelationshipMatrix([rel()], products);
    expect(cellAt(matrix, "PROD-A", "PROD-B")?.total).toBe(1);
    // 反向格未登记（空白），不能因为列表里有 A→B 就自动生成 B→A
    expect(cellAt(matrix, "PROD-B", "PROD-A")).toBeUndefined();
  });

  it("双向关系各自独立成格，计数互不合并", () => {
    const matrix = buildRelationshipMatrix(
      [
        rel({ id: "REL-1" }),
        rel({
          id: "REL-2",
          consumer_product_id: "PROD-B",
          provider_product_id: "PROD-A",
          kind: "calls_service",
          name: "回调通知",
        }),
      ],
      products,
    );
    expect(cellAt(matrix, "PROD-A", "PROD-B")?.relationships.map((r) => r.id)).toEqual(["REL-1"]);
    expect(cellAt(matrix, "PROD-B", "PROD-A")?.relationships.map((r) => r.id)).toEqual(["REL-2"]);
  });

  it("同一对的多条关系按类型计数，保留全部命中行", () => {
    const matrix = buildRelationshipMatrix(
      [
        rel({ id: "REL-1", kind: "uses_library", name: "x-core" }),
        rel({ id: "REL-2", kind: "uses_library", name: "x-llm-io" }),
        rel({ id: "REL-3", kind: "calls_service", name: "调度" }),
      ],
      products,
    );
    const cell = cellAt(matrix, "PROD-A", "PROD-B")!;
    expect(cell.total).toBe(3);
    expect(cell.byKind).toEqual([
      { kind: "calls_service", count: 1 },
      { kind: "uses_library", count: 2 },
    ]);
    // 点格子要能看到全部命中关系，不只是计数
    expect(cell.relationships.map((r) => r.id).sort()).toEqual(["REL-1", "REL-2", "REL-3"]);
  });

  it("轴包含没有关系的产品（否则「没出现」会被误读成「无依赖」）", () => {
    const matrix = buildRelationshipMatrix([rel()], products);
    expect(matrix.consumers.map((p) => p.id)).toEqual(["PROD-A", "PROD-B", "PROD-C"]);
    expect(matrix.providers.map((p) => p.id)).toEqual(["PROD-A", "PROD-B", "PROD-C"]);
    // C 没有任何关系，仍是轴成员；其格子全部未登记
    expect(cellAt(matrix, "PROD-C", "PROD-A")).toBeUndefined();
  });

  it("5×5 与 2×2 网格形状由产品目录决定，不随关系数变化", () => {
    const matrix = buildRelationshipMatrix([], products);
    expect(matrix.cells.size).toBe(0);
    expect(matrix.consumers.length).toBe(3);
    expect(matrix.providers.length).toBe(3);
  });
});

describe("状态区分", () => {
  it("planned 与 retired 不混同当前使用，均有独立计数字样", () => {
    const summary = summarizeCell("PROD-A", "PROD-B", [
      rel({ id: "R1", status: "active" }),
      rel({ id: "R2", status: "planned" }),
      rel({ id: "R3", status: "planned" }),
      rel({ id: "R4", status: "retired" }),
    ]);
    expect(summary.active).toBe(1);
    expect(summary.planned).toBe(2);
    expect(summary.retired).toBe(1);
    expect(cellStatusLabel(summary)).toBe("当前 1 · 计划 2 · 已撤销 1");
  });

  it("只有计划关系时，状态文案明确写「计划」而非当前", () => {
    const summary = summarizeCell("PROD-A", "PROD-B", [rel({ status: "planned" })]);
    expect(cellStatusLabel(summary)).toBe("计划 1");
    expect(cellStatusLabel(summary)).not.toContain("当前");
  });
});

describe("筛选隐藏已登记关系（不能断言「未登记」）", () => {
  const planned = rel({ id: "REL-PLANNED", status: "planned" });

  it("全量有该对、筛选后为空 → filtered-out，而不是未登记", () => {
    // 列表默认 active：只剩 planned 的那一对在筛选后没有可见关系
    const matrix = buildRelationshipMatrix([], products, [planned]);
    expect(cellAt(matrix, "PROD-A", "PROD-B")).toBeUndefined();
    expect(cellState(matrix, "PROD-A", "PROD-B")).toBe("filtered-out");
  });

  it("全量也没有该对 → unregistered", () => {
    const matrix = buildRelationshipMatrix([], products, [planned]);
    expect(cellState(matrix, "PROD-B", "PROD-C")).toBe("unregistered");
  });

  it("筛选后有可见关系 → registered（不看全量）", () => {
    const active = rel({ id: "REL-ACTIVE" });
    const matrix = buildRelationshipMatrix([active], products, [active, planned]);
    expect(cellState(matrix, "PROD-A", "PROD-B")).toBe("registered");
    expect(cellAt(matrix, "PROD-A", "PROD-B")?.registeredElsewhere).toBe(2);
  });

  it("按 kind 过滤掉全部已有类型时同样是 filtered-out", () => {
    const matrix = buildRelationshipMatrix([], products, [rel({ kind: "calls_service" })]);
    expect(cellState(matrix, "PROD-A", "PROD-B")).toBe("filtered-out");
  });
});

describe("对角线", () => {
  it("同产品格标记为对角线，UI 不提供登记入口", () => {
    expect(isDiagonalCell("PROD-A", "PROD-A")).toBe(true);
    expect(isDiagonalCell("PROD-A", "PROD-B")).toBe(false);
  });

  it("历史自关系（若存在）仍可被读到，不隐藏证据", () => {
    const matrix = buildRelationshipMatrix(
      [rel({ id: "REL-SELF", consumer_product_id: "PROD-A", provider_product_id: "PROD-A" })],
      products,
    );
    expect(cellAt(matrix, "PROD-A", "PROD-A")?.relationships.map((r) => r.id)).toEqual(["REL-SELF"]);
  });
});

describe("列表 / 矩阵一致性", () => {
  it("同一筛选集合下，两边关系 ID 完全相同", () => {
    const rows = [
      rel({ id: "REL-1" }),
      rel({
        id: "REL-2",
        consumer_product_id: "PROD-B",
        provider_product_id: "PROD-C",
        kind: "uses_library",
        status: "planned",
      }),
    ];
    const matrix = buildRelationshipMatrix(rows, products);
    expect(matrixRelationshipIds(matrix)).toEqual(["REL-1", "REL-2"]);
    expect(relationshipIdDiff(rows, matrix)).toEqual({ onlyInList: [], onlyInMatrix: [] });
  });

  it("不一致时能指出差异方向（防止矩阵偷偷多/少一条）", () => {
    const rows = [rel({ id: "REL-1" }), rel({ id: "REL-2", consumer_product_id: "PROD-B" })];
    const matrix = buildRelationshipMatrix([rel({ id: "REL-1" })], products);
    expect(relationshipIdDiff(rows, matrix)).toEqual({ onlyInList: ["REL-2"], onlyInMatrix: [] });
  });

  it("pairKey 不会因产品 ID 含空格而串键", () => {
    expect(pairKey("PROD A", "PROD B")).not.toBe(pairKey("PROD", "A B"));
  });
});
