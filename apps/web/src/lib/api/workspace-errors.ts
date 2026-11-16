/**
 * API 错误体解析（兼容两种形状，供 error code 分支使用）。
 *
 * 契约 §1：**新端点**统一 `{error:{code,message}}`；既有端点沿用旧形状
 * （`{error:'字符串'}` / `{detail}` / zod 的 `{error:{name,message}}`）。
 * 因此解析必须两种都认，否则要么新端点的 code 拿不到、要么既有错误变成「未知失败」。
 */

import type { WorkspaceErrorCode } from './workspace-scope';

/** 已知 workspace/family 错误码（UI 据此分支，不匹配中文文案） */
const KNOWN_CODES: Record<string, true> = {
  workspace_required: true,
  workspace_scope_unsupported: true,
  workspace_not_found: true,
  workspace_archived: true,
  workspace_mismatch: true,
  workspace_immutable: true,
  workspace_name_taken: true,
  workspace_not_empty: true,
  workspace_last_active: true,
  family_workspace_mismatch: true,
  family_archived: true,
  family_not_empty: true,
  family_name_taken: true,
  workspace_migration_blocked: true,
  workspace_migration_scope_error: true,
};

function isKnownCode(code: string | null): code is WorkspaceErrorCode {
  return code !== null && KNOWN_CODES[code] === true;
}

export interface ParsedApiError {
  /** 已知 code（未知/缺失时为 null，不要用文案猜测） */
  code: WorkspaceErrorCode | null;
  message: string;
  /** 迁移阻断项（error.blockers[]） */
  blockers: MigrationBlocker[];
  /** 原始 code 字符串（未知 code 也保留，便于日志与测试断言） */
  rawCode: string | null;
}

export interface MigrationBlocker {
  code: string;
  message: string;
  entityType: string;
  entityId: string;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function obj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseBlockers(value: unknown): MigrationBlocker[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    const record = obj(entry) ?? {};
    return {
      code: str(record.code) ?? '',
      message: str(record.message) ?? '',
      entityType: str(record.entity_type) ?? '',
      entityId: str(record.entity_id) ?? '',
    };
  });
}

/**
 * 响应体 → 可读错误。
 *
 * `fallback` 只在完全无法解析时使用（含 HTTP 状态码提示），不会替代服务端 message：
 * 「操作被拒的原因」必须来自服务端，前端不能自己编。
 */
export function parseApiErrorBody(body: unknown, fallback: string, status?: number): ParsedApiError {
  const root = obj(body);
  const errorField = root?.error;

  // 新形状：{ error: { code, message, blockers? } }
  const errorObject = obj(errorField);
  if (errorObject) {
    const rawCode = str(errorObject.code);
    // zod 形状 { error: { name, message } } 没有 code
    const message = str(errorObject.message) ?? str(errorObject.detail) ?? fallback;
    return {
      code: isKnownCode(rawCode) ? rawCode : null,
      message,
      blockers: parseBlockers(errorObject.blockers),
      rawCode,
    };
  }

  // 旧形状：{ error: '字符串', detail? }
  const legacy = str(errorField);
  if (legacy)
    return {
      code: isKnownCode(legacy) ? legacy : null,
      message: str(root?.detail) ?? legacy,
      blockers: parseBlockers(root?.blockers),
      rawCode: legacy,
    };

  // 兜底：有的旧端点把说明放在 detail
  const detail = str(root?.detail);
  if (detail)
    return {
      code: null,
      message: detail,
      blockers: parseBlockers(root?.blockers),
      rawCode: null,
    };

  return {
    code: null,
    message: status ? `${fallback}（HTTP ${status}）` : fallback,
    blockers: [],
    rawCode: null,
  };
}

/** 带解析结果的错误对象：UI 用 code 分支、用 message 展示 */
export class WorkspaceApiError extends Error {
  constructor(
    public code: WorkspaceErrorCode | null,
    message: string,
    public rawCode: string | null = null,
    public blockers: MigrationBlocker[] = [],
  ) {
    super(message);
    this.name = 'WorkspaceApiError';
  }
}

/** 非 2xx 响应 → WorkspaceApiError */
export async function toWorkspaceApiError(
  res: { status: number; json(): Promise<unknown> },
  fallback: string,
): Promise<WorkspaceApiError> {
  const parsed = parseApiErrorBody(await res.json().catch(() => null), fallback, res.status);
  return new WorkspaceApiError(parsed.code, parsed.message, parsed.rawCode, parsed.blockers);
}
