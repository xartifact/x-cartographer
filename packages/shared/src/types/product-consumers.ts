/**
 * 直接使用方复核查询（docs/design/product-portfolio.md §5.3/§6，切片 C）
 *
 * 方向：从**提供方**反查 consumer（provider → consumer 的一跳 incoming 关系）。
 * 结果名称是「候选复核对象」：只说明「在当前登记范围内，谁声明使用了该产品」，
 * 不宣称一定受影响，也不推导传递影响（depth 固定 1）。
 *
 * 归并规则：
 * - `active` 与 `planned` 分两组呈现，`retired` 不进入候选列表（撤销 ≠ 当前使用）；
 * - 同一使用方的多条关系归为一条，但**保留每条命中的关系**（ID/kind/name/basis/provenance），
 *   因为「因哪条登记关系被列入」本身就是复核理由；
 * - 组内与组间顺序沿用输入顺序（仓库按 created_at, id 稳定排序），不做二次随机化。
 */

import type { Timestamp } from './common';
import type {
  ProductRelationshipParty,
  ProductRelationshipView,
} from './product-relationship';

/** 单个候选复核对象：使用方产品 + 本次命中的全部关系 */
export interface ProductConsumerGroup {
  /** 使用方产品摘要（对端只给摘要，不递归其故事与任务） */
  product: ProductRelationshipParty;
  /** 命中该使用方的全部关系，依身份与依据逐条保留 */
  relationships: ProductRelationshipView[];
}

/** GET /api/products/:id/consumers 的响应体（全站 snake_case 契约） */
export interface ProductDirectConsumersView {
  /** 被查询的提供方产品 ID */
  product_id: string;
  /** 固定一跳：不递归推导传递影响 */
  depth: 1;
  /** 当前声明使用（active）的候选复核对象 */
  consumers: ProductConsumerGroup[];
  /** 计划采用（planned）：单列，不混入当前使用方 */
  planned_consumers: ProductConsumerGroup[];
  /** 覆盖边界说明：仅已登记关系，未登记不等于无影响 */
  note: string;
  queried_at: Timestamp;
}

// 覆盖边界说明文字由服务端产出（documented in note 字段）：本包只承载类型契约。
