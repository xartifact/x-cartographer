// @x-cartographer/db - Data layer: schema, client, repositories, logger

export { AGENT_CLAIM_DDL } from "./db/agent-claim-ddl";
export { ADR_REVIEW_DDL } from "./db/adr-review-ddl";
export { PRODUCT_RELATIONSHIP_DDL } from "./db/product-relationship-ddl";
export { WORKSPACE_DDL } from "./db/workspace-ddl";

// Database schema
export * from "./db/schema";

// Database client
export { ensureDb, getDb, closeDb, rowsOf } from "./db/client";
export type { DbInstance } from "./db/client";

// Repositories
export * from "./repositories";

// ID 生成（序列分配；规格供迁移脚本复用）
export {
  ID_SPECS,
  generateShortId,
  formatShortId,
  parseShortId,
  bumpSequenceTo,
} from "./lib/short-id";
export type { ShortIdKind } from "./lib/short-id";

// 内容 scope 解析（全链隔离的唯一判定入口）
export {
  workspaceOfProduct,
  workspaceByProductIds,
  productIdOfActivity,
  productIdOfUserTask,
  productIdOfStory,
  productIdOfMilestone,
  productIdOfAdr,
  resolveTaskProduct,
  workspaceOfTask,
  moduleOwnerProductId,
  resolveEvidenceOwner,
  writeEvidenceScope,
  indexStatusChangeScope,
  evidenceScopes,
  evidenceBelongsToWorkspace,
  lockWorkspaceLifecycle,
  lockClosureWrites,
  productsOutsideScope,
  CLOSURE_WRITE_LOCK_KEY,
  scopeCounts,
  allInWorkspace,
} from "./lib/scope";
export type { EvidenceEntityType, ScopeDb } from "./lib/scope";

// Logger
export { createLogger, getRootLoggerInstance } from "./lib/logger";
export type { LogLevel } from "./lib/logger";
