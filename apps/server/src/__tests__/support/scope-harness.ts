/**
 * 测试用 scope harness（apps/server/src/__tests__/support/scope-harness.ts）
 *
 * 全部业务端点都需要 `X-Workspace-Id`，因此旧测试必须**显式**给出 scope
 * ——这正是契约要的效果：测试不能靠「服务端退回全量」蒙对。
 *
 * 本模块做两件事：
 * 1. `createScopeFixture()`：在测试库内建一个 ready 的空间，返回 id 与带 header 的请求器。
 * 2. `scopedRequest()`：包装 `app.request`，默认注入 header，也支持
 *    `{ workspaceId: null }` 显式**不**注入（用于断言缺 scope 时 fail-closed）。
 *
 * 刻意不提供「无 header 时自动补默认空间」的全局兜底：那会让「忘写 scope」的测试
 * 静默通过，把隔离契约的回归测试变成摆设。
 */

import { sql } from "drizzle-orm";
import { ensureDb, WorkspaceRepository } from "@x-cartographer/db";
import { WORKSPACE_HEADER } from "@x-cartographer/shared";

export interface ScopeFixture {
  workspaceId: string;
  request: (method: string, url: string, body?: unknown) => Promise<Response>;
  /** 不带 header 的请求：用于断言 400 workspace_required */
  requestUnscoped: (method: string, url: string, body?: unknown) => Promise<Response>;
  /** 指定任意 header 的请求（跨空间断言用） */
  requestAs: (workspaceId: string, method: string, url: string, body?: unknown) => Promise<Response>;
}

/** 每个测试文件共享一次的空间创建（TRUNCATE 会清掉它，故用 ensure 语义） */
const created = new Map<string, string>();

/**
 * 建（或复用）一个 ready 空间。
 *
 * 名称带随机后缀，避免与并发测试文件互相撞唯一索引；`TRUNCATE workspaces` 之后
 * 缓存失效重建。
 */
export async function createWorkspaceFixture(
  app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> },
  label = "test",
): Promise<ScopeFixture> {
  const repo = new WorkspaceRepository();
  const cacheKey = `${label}`;
  let workspaceId = created.get(cacheKey);
  if (workspaceId && !(await repo.exists(workspaceId))) workspaceId = undefined;
  if (!workspaceId) {
    workspaceId = await repo.create({ name: `WS-test-${label}-${Math.random().toString(36).slice(2, 8)}` });
    created.set(cacheKey, workspaceId);
  }

  const make = (headers: Record<string, string>) =>
    async (method: string, url: string, body?: unknown): Promise<Response> => {
      const init: RequestInit = { method };
      if (body !== undefined) {
        init.body = JSON.stringify(body);
        init.headers = { "Content-Type": "application/json", ...headers };
      } else if (Object.keys(headers).length) {
        init.headers = headers;
      }
      return app.request(url, init) as Promise<Response>;
    };

  return {
    workspaceId,
    request: make({ [WORKSPACE_HEADER]: workspaceId }),
    requestUnscoped: make({}),
    requestAs: (ws, method, url, body) => make({ [WORKSPACE_HEADER]: ws })(method, url, body),
  };
}

/** 清空全部业务表（含新表的 scope 索引与空间/族） */
export async function truncateAll(): Promise<void> {
  const db = await ensureDb();
  await db.execute(sql`
    TRUNCATE TABLE
      evidence_scope_index,
      product_relationship_events,
      product_relationship_requests,
      status_changes,
      products,
      workspaces,
      product_families,
      app_settings
    CASCADE`);
  created.clear();
}
