// @x-cartographer/shared - Shared types, Zod schemas, and constants

// Core types
export * from './types/common';
export * from './types/product';
export * from './types/user-activity';
export * from './types/user-task';
export * from './types/user-story';
export * from './types/milestone';
export * from './types/dev-task';
export * from './types/constitution';
export * from './types/product-relationship';
// 直接使用方复核查询（provider → consumer 一跳；服务端与 CLI 共用归并与说明）
export * from './types/product-consumers';
// 工作空间与产品族（内容 scope；单用户逻辑隔离，非 RBAC）
export * from './types/workspace';

// Architecture context（§4 有效架构上下文过滤，CLI/Web 共用）
export * from './architecture-context';

// PI predictability (CLI/Web shared domain calculation)
export * from './predictability';
