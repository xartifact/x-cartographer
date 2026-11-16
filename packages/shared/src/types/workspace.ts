/**
 * 工作空间与产品族 —— 共享契约（服务端 / CLI / web 的唯一来源）
 *
 * 设计权威：docs/design/workspaces-and-product-families.md（用户批准）
 * 实现契约：docs/design/workspaces-implementation-contract.md（钉死的接口形状）
 *
 * 术语纪律：本文的 **Workspace 是用户侧内容容器**（工作/个人/试验场…），与
 * domain-model.md 的领域分区（Constraint/Work/Evidence）**正交**。空间名只是用户标签，
 * 系统**不得**按名字做行为分支（尤其不能按「工作/个人」推断归属）。
 *
 * 单用户逻辑隔离：scope 用于避免误读误操作，**不是**访问控制，也不承诺保密隔离。
 */

import type { Provenance } from "./common";

/** 内容 scope 的 canonical header。请求体不重复声明 scope。 */
export const WORKSPACE_HEADER = "X-Workspace-Id";

/** CLI 侧环境变量规范名（唯一，无别名）；优先级：--workspace > 此变量 > 配置 */
export const WORKSPACE_ENV = "XCART_WORKSPACE_ID";

/**
 * 存量兜底空间的固定 id。
 *
 * 存在的理由：迁移必须杜绝「无空间产品」，而系统又禁止按产品名推断空间归属，
 * 因此所有存量产品先进入这个中性空间，由用户显式选择后再移动。
 * 它是普通可改名的空间（不是保留字空间），只是 id 固定以便客户端识别兜底用途。
 */
export const PENDING_WORKSPACE_ID = "WS-000";

/** 兜底空间的默认名称（可改；系统不依赖该名字做行为） */
export const PENDING_WORKSPACE_NAME = "待归类";

export const WORKSPACE_STATUSES = ["active", "archived"] as const;
export type WorkspaceStatus = (typeof WORKSPACE_STATUSES)[number];

/**
 * 工作空间生命周期串行化的 advisory lock 键（删除/归档/恢复共用）。
 *
 * 「至少保留一个 active 空间」与「非空不可删」都是**集合级**谓词：两个并发请求各自
 * 看到 2 个 active 空间时都可能判定通过，于是双双成功。取事务级 advisory lock 后
 * 判定与写入同处一个临界区，才能保证恰好一个成功。
 */
export const WORKSPACE_LIFECYCLE_LOCK_KEY = "xcart.workspace_lifecycle";

/** 空间（snake_case：HTTP 输出形状） */
export interface WorkspaceJson {
  id: string;
  name: string;
  note: string;
  status: WorkspaceStatus;
  archived_at: string | null;
  provenance: Provenance;
  created_at: string;
  updated_at: string;
  /** 族数量（计数字段一律 `*_count`） */
  family_count: number;
  /** 产品数量 */
  product_count: number;
}

/** 产品族（扁平、不嵌套、只属一个空间；snake_case） */
export interface ProductFamilyJson {
  id: string;
  workspace_id: string;
  name: string;
  note: string;
  status: WorkspaceStatus;
  archived_at: string | null;
  provenance: Provenance;
  created_at: string;
  updated_at: string;
  product_count: number;
}

/** 写入参数（camelCase：请求体形状） */
export interface CreateWorkspaceInput {
  name: string;
  note?: string;
  provenance?: Provenance;
}

export interface UpdateWorkspaceInput {
  name?: string;
  note?: string;
  provenance?: Provenance;
}

export interface CreateProductFamilyInput {
  name: string;
  note?: string;
  provenance?: Provenance;
}

export interface UpdateProductFamilyInput {
  name?: string;
  note?: string;
}

/**
 * scope 相关错误码。CLI / web 一律按 `code` 分支，不做中文文案匹配。
 *
 * `workspace_scope_unsupported` 由**客户端**产生（探测到旧网关），服务端新版本不下发。
 */
export const WORKSPACE_ERROR_CODES = {
  REQUIRED: "workspace_required",
  NOT_FOUND: "workspace_not_found",
  ARCHIVED: "workspace_archived",
  MISMATCH: "workspace_mismatch",
  IMMUTABLE: "workspace_immutable",
  NAME_TAKEN: "workspace_name_taken",
  NOT_EMPTY: "workspace_not_empty",
  LAST_ACTIVE: "workspace_last_active",
  FAMILY_WORKSPACE_MISMATCH: "family_workspace_mismatch",
  FAMILY_ARCHIVED: "family_archived",
  FAMILY_NAME_TAKEN: "family_name_taken",
  FAMILY_NOT_EMPTY: "family_not_empty",
  MIGRATION_BLOCKED: "workspace_migration_blocked",
  MIGRATION_SCOPE_ERROR: "workspace_migration_scope_error",
  ANCHOR_CONFLICT: "workspace_anchor_conflict",
  UNRESOLVABLE_EVIDENCE_OWNER: "unresolvable_evidence_owner",
  SCOPE_UNSUPPORTED: "workspace_scope_unsupported",
} as const;

export type WorkspaceErrorCode = (typeof WORKSPACE_ERROR_CODES)[keyof typeof WORKSPACE_ERROR_CODES];

/** 新端点的统一错误体（既有端点的旧错误体不变） */
export interface WorkspaceErrorBody {
  error: {
    code: WorkspaceErrorCode;
    message: string;
    [extra: string]: unknown;
  };
}

/* ── 跨空间迁移（P3）────────────────────────────────────────── */

export const TRANSFER_BLOCKER_CODES = [
  /** 同空间可达的对端产品未一并迁入（缺项） */
  "incomplete_closure",
  /** 预检之后出现了新的跨空间引用 */
  "closure_changed",
  /** 关系对端留在源空间 */
  "cross_workspace_relationship",
  /** 任务依赖对端留在源空间 */
  "cross_workspace_dependency",
  "target_workspace_not_found",
  "target_workspace_archived",
  "target_family_invalid",
  "product_not_found",
  "same_workspace",
  /** 任务双锚定（story 父链 vs product_id）冲突 */
  "anchor_conflict",
] as const;
export type TransferBlockerCode = (typeof TRANSFER_BLOCKER_CODES)[number];

export interface TransferBlocker {
  code: TransferBlockerCode;
  /** 可读文案；**不得**含外域字段值（只允许出现请求方已能看到的 ID） */
  message: string;
  entity_type: "product_relationship" | "dev_task" | "product" | "workspace" | "family";
  entity_id: string;
}

export interface TransferRelationshipRef {
  id: string;
  kind: string;
  status: string;
  consumer_product_id: string;
  provider_product_id: string;
}

export interface TransferCrossRelationshipRef {
  id: string;
  kind: string;
  status: string;
  counterpart_product_id: string;
}

export interface TransferDependencyRef {
  task_id: string;
  product_id: string;
  status: string;
}

export interface TransferCrossDependencyRef {
  task_id: string;
  counter_task_id: string;
  direction: "upstream" | "downstream";
  counterpart_product_id: string;
}

export interface TransferPreflightJson {
  product_id: string;
  source_workspace_id: string;
  target_workspace_id: string;
  allowed: boolean;
  blockers: TransferBlocker[];
  closure: {
    product_ids: string[];
    /** 递归是否收敛（有环也算收敛），false 表示闭包不可完整枚举 */
    complete: boolean;
  };
  relationships: {
    total: number;
    by_status: { active: number; planned: number; retired: number };
    internal: TransferRelationshipRef[];
    cross_workspace: TransferCrossRelationshipRef[];
  };
  dependencies: {
    /** 本闭包任务是别人的下游（依赖别人） */
    upstream: TransferDependencyRef[];
    /** 本闭包任务是别人的上游（被别人依赖） */
    downstream: TransferDependencyRef[];
    cross_workspace: TransferCrossDependencyRef[];
  };
  counts: {
    user_activities: number;
    user_tasks: number;
    stories: number;
    dev_tasks: number;
    milestones: number;
    adrs: number;
    system_modules: number;
    status_changes: number;
  };
  profile: {
    english_name: string;
    chinese_name: string;
    naming_rationale: string;
    tech_stack: string[];
  };
  generated_at: string;
}

/** 迁移提交（必须显式给全闭包；服务端不替调用方补，也不静默裁剪多余项）。 */
export interface TransferCommitInput {
  productIds: string[];
  targetWorkspaceId: string;
  familyId: string | null;
}

export interface TransferCommitResult {
  success: true;
  moved_product_ids: string[];
  target_workspace_id: string;
  updated: { products: number; status_changes: number; relationship_events: number };
}

/* ── 证据 scope 投影（技术索引，非领域实体）────────────────── */

/** 两个 append-only 证据账本（各自 id 序号独立，故索引必须带 kind） */
export const EVIDENCE_LEDGER_KINDS = ["status_change", "relationship_event"] as const;
export type EvidenceLedgerKind = (typeof EVIDENCE_LEDGER_KINDS)[number];

/** 证据 scope 解析状态（写入端用它判定是否 fail-closed 拒绝） */
export interface EvidenceOwner {
  workspace_id: string;
  /** 归属产品（模块复合键的产品半边）；空间/族自身为 null */
  owner_product_id: string | null;
  /** 模块 slug（复合键另一半）；其他实体为 null */
  owner_module_slug: string | null;
}
