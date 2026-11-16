/**
 * 产品关系（ProductRelationship）类型定义
 *
 * 权威语义见 docs/design/product-portfolio.md §3/§4（ADR-028 仍为 proposed）：
 * - 方向单一权威：consumer（使用方）→ provider（提供方），表示能力依赖；
 * - kind 为有限枚举，集成不是类型，必须落到具体机制；
 * - status：planned / active / retired，与 provenance 是两条独立轴；
 * - 关系允许双向与环，**不套用** DevTask 依赖 DAG 规则。
 */

import { Timestamp, type Provenance } from "./common";

/** 能力供需机制：共享库 / 调用服务 / 消费数据 */
export type ProductRelationshipKind = "uses_library" | "calls_service" | "consumes_data";

/** 关系生命周期：计划、当前声明使用、已撤销（撤销后只读，无物理删除） */
export type ProductRelationshipStatus = "planned" | "active" | "retired";

export const PRODUCT_RELATIONSHIP_KINDS: readonly ProductRelationshipKind[] = [
  "uses_library",
  "calls_service",
  "consumes_data",
];

export const PRODUCT_RELATIONSHIP_STATUSES: readonly ProductRelationshipStatus[] = [
  "planned",
  "active",
  "retired",
];

/** 关系写入动作（事件 action） */
export type ProductRelationshipAction = "created" | "updated" | "retired";

/** 对端产品摘要（读查询批量返回，不递归拉故事树） */
export interface ProductRelationshipParty {
  id: string;
  name: string;
}

/** 关系实体（API 输出 snake_case） */
export interface ProductRelationship {
  /** 稳定关系身份，格式: REL-XXX */
  id: string;
  /** 使用方产品 ID（能力依赖方） */
  consumer_product_id: string;
  /** 提供方产品 ID（能力提供方） */
  provider_product_id: string;
  kind: ProductRelationshipKind;
  /** 协作内容名称，区别同类型的多条关系 */
  name: string;
  description: string;
  status: ProductRelationshipStatus;
  provenance: Provenance;
  /** 必填文字依据（可含文档或代码路径，不冒充已校验链接） */
  basis: string;
  /** 并发写保护；每次成功写入 +1 */
  revision: number;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/** 读视图：关系 + 对端产品摘要 */
export interface ProductRelationshipView extends ProductRelationship {
  consumer: ProductRelationshipParty;
  provider: ProductRelationshipParty;
}

/**
 * 追加型关系事件：业务写与事件同事务提交。
 * previous 在 created 时为 null；撤销事件之后不再产生新事件（关系只读）。
 */
export interface ProductRelationshipEvent {
  id: string;
  relationship_id: string;
  action: ProductRelationshipAction;
  previous: ProductRelationship | null;
  current: ProductRelationship;
  revision: number;
  provenance: Provenance;
  reason: string;
  changed_by?: string;
  changed_at: Timestamp;
  seq: number;
}

/**
 * 统一历史入口（GET /api/status-changes?entityId=）投影出的关系事件条目。
 * 保留既有 StatusChangeRecord 的读取字段，并增加前后快照与修订号——
 * 既有消费者按老字段读取不破，新消费者能拿到完整变更内容。
 */
export interface ProductRelationshipHistoryEntry {
  id: string;
  entity_id: string;
  entity_type: "product_relationship";
  previous_status: string;
  new_status: string;
  reason: string;
  changed_by?: string;
  changed_at: Timestamp;
  action: ProductRelationshipAction;
  revision: number;
  previous: ProductRelationship | null;
  current: ProductRelationship;
}

/** 创建 DTO（服务端内部 snake_case；路由层负责 camelCase 映射） */
export interface CreateProductRelationshipDTO {
  consumer_product_id: string;
  provider_product_id: string;
  kind: ProductRelationshipKind;
  name: string;
  description?: string;
  /** 缺省 planned；声明 active 时必须提供 basis */
  status?: ProductRelationshipStatus;
  basis: string;
  provenance?: Provenance;
  reason: string;
  changed_by?: string;
  /**
   * 请求声明的空间 scope（来自 X-Workspace-Id）。
   *
   * 仓储在闭包锁内用它**重新校验**两端归属——路由层在等锁前的校验可能已陈旧
   * （迁移恰好提交），不能作为结论。
   */
  workspace_id?: string;
  /** 关系写入幂等键（专用存储，非全站框架） */
  idempotency_key: string;
}

/** 更新 DTO：双方、kind、name 创建后固定，只能改描述/依据/状态 */
export interface UpdateProductRelationshipDTO {
  description?: string;
  basis?: string;
  /** 仅允许 planned → active；撤销走 retire */
  status?: "active";
  expected_revision: number;
  provenance?: Provenance;
  reason: string;
  changed_by?: string;
  idempotency_key: string;
}

export interface RetireProductRelationshipDTO {
  expected_revision: number;
  reason: string;
  changed_by?: string;
  idempotency_key: string;
}

/** 关系写入结果（幂等重放返回同一形状） */
export interface ProductRelationshipWriteResult {
  relationship: ProductRelationship;
  /** 命中既有未撤销关系时为 true：不新增记录、不追加事件 */
  duplicate: boolean;
  hint?: string;
}

export interface ProductRelationshipListQuery {
  productId?: string;
  /** outgoing = 该产品为使用方；incoming = 该产品为提供方 */
  direction?: "outgoing" | "incoming" | "both";
  kind?: ProductRelationshipKind;
  /** 缺省 active；all 表示不按状态过滤 */
  status?: ProductRelationshipStatus | "all";
}
