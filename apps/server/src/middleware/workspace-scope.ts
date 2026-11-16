/**
 * 工作空间 scope 中间件 —— 隔离契约的统一入口
 *
 * 设计：docs/design/workspaces-and-product-families.md §4；
 * 契约：docs/design/workspaces-implementation-contract.md §1/§4。
 *
 * 分工（重要）：
 * - 本中间件只负责**把 header 变成已验证的 scope**（存在性 + 非空），以及**写请求的归档判定**。
 * - 真正的数据过滤在各仓储方法里（它们都要求显式 workspaceId 参数）——这样
 *   「漏判」会变成类型错误或空结果，而不是安静地返回别空间的数据。
 *
 * 为什么归档判定放在中间件：归档是整空间只读，涉及十几个路由。逐个路由重复写
 * `if (archived) return 403` 一定会漏掉一两个（历史缺陷模式），而中间件按 HTTP 方法
 * 一处判定即可；读请求继续放行。
 */

import type { Context, MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";
import { WorkspaceRepository } from "@x-cartographer/db";
import { WORKSPACE_ERROR_CODES, WORKSPACE_HEADER } from "@x-cartographer/shared";
import type { WorkspaceErrorCode } from "@x-cartographer/shared";

/** Hono context 上的 scope 变量类型 */
export type ScopeEnv = {
  Variables: {
    /** 已校验存在的工作空间 id */
    workspaceId: string;
  };
};

const workspaceRepo = new WorkspaceRepository();

/** 写方法：归档空间一律拒绝（读方法放行） */
const WRITE_METHODS: Record<string, true> = { POST: true, PATCH: true, PUT: true, DELETE: true };

/** 契约 §1 的统一错误响应 */
export function workspaceError(
  c: Context,
  code: WorkspaceErrorCode,
  message: string,
  status: 400 | 403 | 404 | 409 = 400,
): Response {
  return c.json({ error: { code, message } }, status);
}

/**
 * 读取并校验 header。
 *
 * - 缺失/空串 → 400 `workspace_required`（**不返回任何业务数据**）
 * - 指向不存在的空间 → 404 `workspace_not_found`
 * - 空间已归档 + 写方法 → 403 `workspace_archived`
 *
 * 不做「无 scope 时退回全量」的兜底：那正是设计明确要消灭的隐式行为。
 */
export function requireWorkspace(options: { allowArchivedWrites?: boolean } = {}): MiddlewareHandler<ScopeEnv> {
  return createMiddleware<ScopeEnv>(async (c, next) => {
    const raw = c.req.header(WORKSPACE_HEADER);
    const workspaceId = raw?.trim();
    if (!workspaceId) {
      return workspaceError(
        c,
        WORKSPACE_ERROR_CODES.REQUIRED,
        `缺少 ${WORKSPACE_HEADER}：本次请求未声明工作空间，拒绝返回任何空间的数据`,
        400,
      );
    }
    const status = await workspaceRepo.statusOf(workspaceId);
    if (!status) {
      return workspaceError(
        c,
        WORKSPACE_ERROR_CODES.NOT_FOUND,
        `工作空间 ${workspaceId} 不存在`,
        404,
      );
    }
    if (status === "archived" && WRITE_METHODS[c.req.method] && !options.allowArchivedWrites) {
      return workspaceError(
        c,
        WORKSPACE_ERROR_CODES.ARCHIVED,
        `工作空间 ${workspaceId} 已归档（整空间只读），不能执行写操作`,
        403,
      );
    }
    c.set("workspaceId", workspaceId);
    await next();
  });
}

/** 取当前请求 scope（中间件已保证存在；缺失说明路由装配错误） */
export function scopeOf(c: Context<ScopeEnv>): string {
  const workspaceId = c.get("workspaceId");
  if (!workspaceId) {
    throw new Error(
      "scopeOf() 在未挂 requireWorkspace() 的路由上被调用——这是路由装配错误，不是请求错误",
    );
  }
  return workspaceId;
}
