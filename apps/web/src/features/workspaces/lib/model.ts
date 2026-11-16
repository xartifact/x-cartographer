/**
 * Workspace / ProductFamily 读模型与解析器。
 *
 * 为什么手写窄化而不直接用 server 推断类型：这些端点由 builder 并行实现，
 * Web 端必须能区分三种「看起来都是空」的状态——
 *   1. 网关版本不支持 workspace（旧网关：2xx 但体内没有 workspace_id）→ 引导升级；
 *   2. scope 写错（workspace_not_found）→ 选择器问题；
 *   3. 真的没有数据 → 空态。
 * 整体断言成 any 会把三者压成「空列表」，用户会以为数据被删了。
 */

import { PENDING_WORKSPACE_ID } from '@/lib/api/workspace-scope';

export type WorkspaceStatus = 'active' | 'archived';

export interface Workspace {
  id: string;
  name: string;
  note: string;
  status: WorkspaceStatus;
  archivedAt: string | null;
  productCount: number;
  familyCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProductFamily {
  id: string;
  workspaceId: string;
  name: string;
  note: string;
  status: WorkspaceStatus;
  archivedAt: string | null;
  productCount: number;
  createdAt: string;
  updatedAt: string;
}

export function fieldOf(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  return record[key];
}

export function readString(value: unknown, key: string): string {
  const candidate = fieldOf(value, key);
  return typeof candidate === 'string' ? candidate : '';
}

export function readNullableString(value: unknown, key: string): string | null {
  const candidate = fieldOf(value, key);
  return typeof candidate === 'string' ? candidate : null;
}

export function readNumber(value: unknown, key: string): number {
  const candidate = fieldOf(value, key);
  return typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : 0;
}

function readStatus(value: unknown): WorkspaceStatus {
  return fieldOf(value, 'status') === 'archived' ? 'archived' : 'active';
}

/** 单条 workspace；缺 id 视为格式异常（返回 null 由调用方决定报错还是过滤） */
export function parseWorkspace(raw: unknown): Workspace | null {
  const id = readString(raw, 'id');
  if (!id) return null;
  return {
    id,
    name: readString(raw, 'name'),
    note: readString(raw, 'note'),
    status: readStatus(raw),
    archivedAt: readNullableString(raw, 'archived_at'),
    // 计数键就是 *_count（契约 §2）
    productCount: readNumber(raw, 'product_count'),
    familyCount: readNumber(raw, 'family_count'),
    createdAt: readString(raw, 'created_at'),
    updatedAt: readString(raw, 'updated_at'),
  };
}

export function parseFamilies(raw: unknown): ProductFamily[] {
  if (!Array.isArray(raw)) return [];
  const families: ProductFamily[] = [];
  for (const entry of raw) {
    const id = readString(entry, 'id');
    if (!id) continue;
    families.push({
      id,
      workspaceId: readString(entry, 'workspace_id'),
      name: readString(entry, 'name'),
      note: readString(entry, 'note'),
      status: readStatus(entry),
      archivedAt: readNullableString(entry, 'archived_at'),
      productCount: readNumber(entry, 'product_count'),
      createdAt: readString(entry, 'created_at'),
      updatedAt: readString(entry, 'updated_at'),
    });
  }
  return families;
}

export class WorkspacesResponseError extends Error {
  constructor(
    message: string,
    public code: 'malformed_response' | 'scope_unsupported',
  ) {
    super(message);
    this.name = 'WorkspacesResponseError';
  }
}

/**
 * GET /api/workspaces → 空间列表。
 *
 * 空数组是合法响应（一个空间都没有）；非数组是格式异常。
 */
export function parseWorkspaces(raw: unknown): Workspace[] {
  if (!Array.isArray(raw))
    throw new WorkspacesResponseError('工作空间列表响应格式异常：应为数组', 'malformed_response');
  const workspaces: Workspace[] = [];
  for (const entry of raw) {
    const parsed = parseWorkspace(entry);
    if (!parsed)
      throw new WorkspacesResponseError(
        '工作空间列表响应格式异常：缺少 id',
        'malformed_response',
      );
    workspaces.push(parsed);
  }
  return workspaces;
}

/** 空间是否只读（归档后整域只读） */
export function isReadOnly(workspace: Workspace | null | undefined): boolean {
  return workspace?.status === 'archived';
}

/** 待归类兜底空间（系统创建，用于展示归类入口） */
export function isPendingWorkspace(workspace: { id: string } | null | undefined): boolean {
  return workspace?.id === PENDING_WORKSPACE_ID;
}
