/**
 * 工作空间/产品族写失败：`code` 直接映射契约里的错误码，`status` 映射 HTTP 码。
 *
 * 与 `ProductRelationshipError` 同一形态：调用方（路由/CLI/web）只按 `code` 分支，
 * 不做中文文案匹配，也不再从 message 反推语义。
 */
import type { WorkspaceErrorCode } from "@x-cartographer/shared";

export class WorkspaceError extends Error {
  constructor(
    public code: WorkspaceErrorCode,
    message: string,
    public status: 400 | 403 | 404 | 409 = 400,
    /** 附加结构化上下文（如迁移阻断项） */
    public extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** 契约 §1 的统一错误体：`{ error: { code, message, …extra } }` */
export function workspaceErrorBody(err: WorkspaceError): {
  error: { code: WorkspaceErrorCode; message: string; [k: string]: unknown };
} {
  return { error: { code: err.code, message: err.message, ...(err.extra ?? {}) } };
}
