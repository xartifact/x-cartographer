/**
 * 产品关系矩阵的纯视图辅助（无 React、无网络）。
 *
 * 与列表**共用同一批已筛选关系**：矩阵不是第二套数据，也不是第二个权威方向
 * （docs/design/product-portfolio.md §5.1「矩阵是同一组关系的比较视图」）。
 * 因此这里的输入永远是列表已经在用的那个集合，输出只做投影：
 * 行 = 使用方，列 = 提供方，单元格 = 该 (使用方, 提供方) 对上的全部关系。
 *
 * 三个语义边界：
 * 1. 空白 = **未登记**，不等于没有依赖；
 * 2. 对角线禁建：同产品内部协作看模块目录（SystemModule），不是产品关系；
 * 3. planned / retired 必须与 active 分开呈现，不能把计划混同当前使用。
 */

import type { Product, ProductRelationshipKind, ProductRelationshipView } from "@x-cartographer/shared";

export interface MatrixAxisProduct {
  id: string;
  name: string;
}

/**
 * 单元格的三种可选事实（必须区分，否则矩阵会给出错误断言）：
 * - `registered`：筛选后的集合里有该对的关系 → 显示类型/数量；
 * - `filtered-out`：**全量**集合里有该对记录，但当前筛选没有匹配 → 是筛选结果，
 *   不是「未登记」；
 * - `unregistered`：全量集合里也没有 → 未登记（仍不等于没有依赖）。
 */
export type MatrixCellState = "registered" | "filtered-out" | "unregistered";

export interface MatrixCell {
  consumerId: string;
  providerId: string;
  /** 该对上的全部关系（按 kind 分组计数时仍保留原始行，便于打开详情） */
  relationships: ProductRelationshipView[];
  total: number;
  /** 按类型计数：同一对可能有多种协作类型，也可能是同类型多条 */
  byKind: Array<{ kind: ProductRelationshipKind; count: number }>;
  /** 状态计数。active 是「维护者当前声明」，planned 只是计划，retired 已撤销 */
  active: number;
  planned: number;
  retired: number;
  /** 该对在**全量**关系集合中的条数（判断「未登记」vs「筛选无匹配」的唯一依据） */
  registeredElsewhere: number;
  state: MatrixCellState;
}

export interface RelationshipMatrix {
  consumers: MatrixAxisProduct[];
  providers: MatrixAxisProduct[];
  /** 单元格索引：`consumer\u0000provider` → 摘要（无可见关系则缺省） */
  cells: Map<string, MatrixCell>;
  /** 全量集合中每对的关系条数（用于判定空白格是「未登记」还是「筛选无匹配」） */
  registeredPairs: Map<string, number>;
}

/** 单元格键。用不可见分隔符避免产品 ID 里出现空格导致串键 */
export function pairKey(consumerId: string, providerId: string): string {
  return `${consumerId}\u0000${providerId}`;
}

/**
 * 构建矩阵。
 *
 * 轴产品取**完整产品目录**（而不是只取有关系的那几个）：产品目录规模是产品级
 * （几十个量级），这样「完全没有关系的产品」也能出现在矩阵里被看见——
 * 否则「没出现」会被误读成「没有依赖」，与空白单元格的语义冲突。
 */
export function buildRelationshipMatrix(
  relationships: readonly ProductRelationshipView[],
  products: readonly Product[],
  /** 全量集合：只有它才能回答「未登记」还是「当前筛选无匹配」 */
  allRelationships: readonly ProductRelationshipView[] = relationships,
): RelationshipMatrix {
  const consumers = [...products]
    .map((p) => ({ id: p.id, name: p.name }))
    .sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
  const providers = consumers.map((p) => ({ ...p }));

  const grouped = new Map<string, ProductRelationshipView[]>();
  for (const row of relationships) {
    const key = pairKey(row.consumer_product_id, row.provider_product_id);
    const bucket = grouped.get(key);
    if (bucket) bucket.push(row);
    else grouped.set(key, [row]);
  }

  // 全量侧的对计数：仅用于区分空白格语义，不参与展示的计数
  const registeredPairs = new Map<string, number>();
  for (const row of allRelationships) {
    const key = pairKey(row.consumer_product_id, row.provider_product_id);
    registeredPairs.set(key, (registeredPairs.get(key) ?? 0) + 1);
  }

  const cells = new Map<string, MatrixCell>();
  for (const [key, rows] of grouped) {
    const first = rows[0]!;
    cells.set(
      key,
      summarizeCell(
        first.consumer_product_id,
        first.provider_product_id,
        rows,
        registeredPairs.get(key) ?? rows.length,
      ),
    );
  }

  return { consumers, providers, cells, registeredPairs };
}

/** 单对关系的计数摘要：类型/数量 + 三种状态分开计数 */
export function summarizeCell(
  consumerId: string,
  providerId: string,
  relationships: readonly ProductRelationshipView[],
  registeredElsewhere = relationships.length,
): MatrixCell {
  const kindCounts = new Map<ProductRelationshipKind, number>();
  let active = 0;
  let planned = 0;
  let retired = 0;
  for (const row of relationships) {
    kindCounts.set(row.kind, (kindCounts.get(row.kind) ?? 0) + 1);
    if (row.status === "active") active += 1;
    else if (row.status === "planned") planned += 1;
    else retired += 1;
  }
  return {
    consumerId,
    providerId,
    relationships: [...relationships],
    total: relationships.length,
    byKind: [...kindCounts.entries()]
      .map(([kind, count]) => ({ kind, count }))
      .sort((a, b) => a.kind.localeCompare(b.kind)),
    active,
    planned,
    retired,
    registeredElsewhere,
    state: "registered",
  };
}

/** 取单元格；筛选后无可见关系时返回 undefined（空白格的语义由 `cellState` 判定） */
export function cellAt(
  matrix: RelationshipMatrix,
  consumerId: string,
  providerId: string,
): MatrixCell | undefined {
  return matrix.cells.get(pairKey(consumerId, providerId));
}

/**
 * 空白格到底是「未登记」还是「当前筛选无匹配」。
 *
 * 依据**全量**集合（页面已经批量取得，不需要新 API）：
 * 有记录但被筛掉 → filtered-out；全量也没有 → unregistered。
 * 两者都不代表「没有依赖」。
 */
export function cellState(
  matrix: RelationshipMatrix,
  consumerId: string,
  providerId: string,
): MatrixCellState {
  if (matrix.cells.has(pairKey(consumerId, providerId))) return "registered";
  return (matrix.registeredPairs.get(pairKey(consumerId, providerId)) ?? 0) > 0
    ? "filtered-out"
    : "unregistered";
}

/**
 * 对角线：同一产品的内部协作属于模块目录，矩阵不允许在这里建关系。
 * 已存在的关系（历史数据）仍然展示，但不提供「登记」入口。
 */
export function isDiagonalCell(consumerId: string, providerId: string): boolean {
  return consumerId === providerId;
}

/** 矩阵中出现的全部关系 ID（升序）——用于与列表做一致性校验 */
export function matrixRelationshipIds(matrix: RelationshipMatrix): string[] {
  return [...matrix.cells.values()]
    .flatMap((cell) => cell.relationships.map((r) => r.id))
    .sort();
}

/** 列表与矩阵必须覆盖同一集合：返回两边 ID 的对称差 */
export function relationshipIdDiff(
  listRows: readonly ProductRelationshipView[],
  matrix: RelationshipMatrix,
): { onlyInList: string[]; onlyInMatrix: string[] } {
  const list = new Set(listRows.map((r) => r.id));
  const cells = new Set(matrixRelationshipIds(matrix));
  return {
    onlyInList: [...list].filter((id) => !cells.has(id)).sort(),
    onlyInMatrix: [...cells].filter((id) => !list.has(id)).sort(),
  };
}

/** 单元格的状态标记文案（planned/retired 必须显式区别于当前使用） */
export function cellStatusLabel(summary: MatrixCell): string {
  const parts: string[] = [];
  if (summary.active) parts.push(`当前 ${summary.active}`);
  if (summary.planned) parts.push(`计划 ${summary.planned}`);
  if (summary.retired) parts.push(`已撤销 ${summary.retired}`);
  return parts.join(" · ");
}
