/**
 * 产品对象上的 workspace/族字段读取（Web 侧窄化）。
 *
 * 为什么单独一层：`Product` 的共享类型由 `packages/shared` 定义（本轮由 builder 扩展），
 * Web 端不能因为有新字段就整体 `as any`——那会丢掉所有既有字段的类型检查。
 * 这里只做**逐字段读出 + 窄化**：字段缺失时返回明确默认值，并保留「缺失」与「空值」的区别。
 */

import type { Product } from '@x-cartographer/shared';

export interface ProductScopeInfo {
  /** 归属空间；缺失（旧网关/旧快照）时为 null */
  workspaceId: string | null;
  familyId: string | null;
  familyName: string | null;
  /** 生态角色标签：唯一来源是 metadata.tags（contract §2，不新增列） */
  roles: string[];
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 读取产品归属信息（`workspace_id` / `family_id` / `family_name` / `metadata.tags`） */
export function readProductScope(product: Product | null | undefined): ProductScopeInfo {
  const raw = record(product);
  const metadata = record(raw?.metadata);
  const tags = Array.isArray(metadata?.tags)
    ? (metadata.tags as unknown[]).filter((tag): tag is string => typeof tag === 'string')
    : [];
  const workspaceId = typeof raw?.workspace_id === 'string' ? raw.workspace_id : null;
  const familyId = typeof raw?.family_id === 'string' ? raw.family_id : null;
  const familyName = typeof raw?.family_name === 'string' ? raw.family_name : null;
  return { workspaceId, familyId, familyName, roles: tags };
}

/**
 * 生态角色显示值：多个标签用「、」连接；无标签时统一显示 `未标注`。
 * 不把标签拆成徽章：角色是**多维分类**（领域/用途/技术），把每个都做成徽章会让行高不可控。
 */
export function roleLabel(roles: string[]): string {
  return roles.length > 0 ? roles.join('、') : '未标注';
}
