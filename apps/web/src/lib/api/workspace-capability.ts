/**
 * 网关能力握手 —— 判断目标 server 是否支持 workspace scope。
 *
 * 为什么必须单独握手（contract §1「能力握手」）：
 * 不能用「业务响应里有没有 workspace_id」判断。合法的 workspace list 可能只有
 * `{id,name,status}`，合法的 task/story 写回是 `{success:true}`，都不含该键——
 * 用那种判据会把**正常的新网关**误判成旧网关并拒绝服务。
 *
 * 判据（唯一）：
 * - `GET /api/workspaces`（无 scope，豁免）200 且 body 是数组、每项有 `id` → supported；
 * - `200 + null`、404/405、非 JSON（HTML 回退）、非数组、元素缺 `id` → unsupported。
 *
 * 结论按 **server 身份**缓存在本会话内（Map，不做持久化）：升级网关后刷新页面即重新握手；
 * 反向地，握手成功也不会被某次业务异常改回 unsupported。
 */

import { apiFetch } from './client';
import { serverIdentity, type WorkspaceErrorCode } from './workspace-scope';

export type CapabilityState = 'unknown' | 'checking' | 'supported' | 'unsupported';

export interface CapabilityResult {
  supported: boolean;
  /** 失败原因（可读），用于 UI 说明为什么业务入口被禁用 */
  reason?: string;
  /** 原始判定码：unsupported 时用于日志与测试断言 */
  code?: WorkspaceErrorCode;
}

const cache = new Map<string, CapabilityResult>();
const inflight = new Map<string, Promise<CapabilityResult>>();

/** 生产代码不提供绕过开关：测试也必须走同一握手（用 fixtures 模拟真实响应） */
function cacheKey(baseUrl: string): string {
  return serverIdentity(baseUrl);
}

export function cachedCapability(baseUrl: string): CapabilityResult | null {
  return cache.get(cacheKey(baseUrl)) ?? null;
}

/** 仅测试用：清空握手缓存（模拟「换了一个网关」或页面刷新） */
export function resetCapabilityCache(): void {
  cache.clear();
  inflight.clear();
}

interface WorkspaceProbe {
  supported: boolean;
  reason?: string;
  code?: WorkspaceErrorCode;
}

function judge(status: number, body: unknown): WorkspaceProbe {
  if (status === 404 || status === 405)
    return {
      supported: false,
      code: 'workspace_scope_unsupported',
      reason: '当前网关没有工作空间接口',
    };
  if (status >= 400)
    return {
      supported: false,
      code: 'workspace_scope_unsupported',
      reason: `工作空间发现接口不可用（HTTP ${status}）`,
    };
  // 200 + null 是「路由存在但实现退回旧语义」的典型形态
  if (body === null || body === undefined)
    return {
      supported: false,
      code: 'workspace_scope_unsupported',
      reason: '工作空间发现接口返回空响应',
    };
  if (!Array.isArray(body))
    return {
      supported: false,
      code: 'workspace_scope_unsupported',
      reason: '工作空间发现接口返回了非列表结果（可能是旧网关或 HTML 回退）',
    };
  for (const entry of body) {
    if (!entry || typeof entry !== 'object' || typeof (entry as { id?: unknown }).id !== 'string')
      return {
        supported: false,
        code: 'workspace_scope_unsupported',
        reason: '工作空间列表形状不符合约定（缺少 id）',
      };
  }
  return { supported: true };
}

/**
 * 执行（或复用）能力握手。
 *
 * 同一 server 并发调用只会发一次真实请求；`force` 仅用于用户手动重试。
 */
export async function ensureWorkspaceCapability(
  baseUrl: string,
  options?: { force?: boolean },
): Promise<CapabilityResult> {
  const key = cacheKey(baseUrl);
  if (!options?.force) {
    const hit = cache.get(key);
    if (hit) return hit;
    const pending = inflight.get(key);
    if (pending) return pending;
  }

  const task = (async (): Promise<CapabilityResult> => {
    let result: CapabilityResult;
    try {
      // 直接走 apiFetch：`/api/workspaces` 在免 scope 白名单内，不会触发 scope 守卫
      const res = await apiFetch('/api/workspaces', { method: 'GET' });
      const text = await res.text();
      let body: unknown = null;
      if (text.length > 0) {
        try {
          body = JSON.parse(text) as unknown;
        } catch {
          body = text; // HTML 回退 / 非 JSON：判 unsupported
        }
      }
      result = judge(res.status, typeof body === 'string' ? undefined : body);
      if (!result.supported && typeof body === 'string')
        result = {
          supported: false,
          code: 'workspace_scope_unsupported',
          reason: '工作空间发现接口返回了非 JSON 内容（可能是旧网关的 HTML 回退）',
        };
    } catch (err) {
      // 网络层失败不等于「不支持」：不动缓存，让调用方可以重试
      return {
        supported: false,
        reason: err instanceof Error ? err.message : '工作空间能力检测失败',
      };
    }
    cache.set(key, result);
    return result;
  })();

  inflight.set(key, task);
  try {
    return await task;
  } finally {
    inflight.delete(key);
  }
}
