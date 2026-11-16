"use client";

/**
 * 工作空间切换 —— 唯一的切换入口（spec §5.1、contract §1）。
 *
 * 顺序是契约的一部分：
 *   1. **守卫**：有未保存草稿 → 阻断并提示（不静默丢弃；用户确认后再切）；
 *   2. 记录旧 scope → 写新 scope（中央 client 的下一次请求就带新 header）；
 *   3. 移除旧空间的业务缓存条目（`['w', server, oldId, …]`）并让业务子树重取；
 *   4. 清 activeProductId：产品属于某个空间，跨空间保留它会直接读错对象；
 *   5. 若停留在 /products/$id 上，导航到产品列表（新空间里那个 id 不存在）。
 *
 * 为什么不「切换后清空全部缓存」：那会连另一个空间的缓存一起清掉——
 * 用户切回去又要全部重取；而且 serve 仍是同一个 server，其它空间的缓存是**有效**的。
 */

import { useCallback } from 'react';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { scopePrefix, type ScopeKey } from '@/lib/api/query-keys';
import { useWorkspaceScope } from '@/lib/api/workspace-scope';
import { useProjectStore } from '@/features/projects/stores';

/**
 * 草稿守卫注册表 —— 用模块级 registry 而不是 React context：
 * 守卫问答必须在**任何**组件树位置可用（Header 的切换器、侧栏、移动端选择器），
 * 而 registry 的读取发生在切换动作里，是命令式调用，天然适合模块级。
 */
type DraftGuard = { id: string; describe: () => string | null };

const draftGuards = new Map<string, DraftGuard>();

/**
 * 注册一个「有未保存内容就阻断切换」的守卫。
 *
 * `describe()` 返回 null 表示当前没有未保存内容；返回字符串表示阻断原因（可读文案，
 * 例如「产品资料的修改尚未保存」）。不要在这里做确认对话框——阻断判定必须同步，
 * 确认由 `useWorkspaceSwitch` 统一弹。
 */
export function useWorkspaceDraftGuard(id: string, describe: () => string | null) {
  draftGuards.set(id, { id, describe });
  // 组件卸载时注销：守卫是「当前挂载的表单」，不是全局常驻状态
  return () => {
    draftGuards.delete(id);
  };
}

/** 当前所有阻断原因（去重后返回，供确认对话框展示） */
export function collectDraftBlockers(): string[] {
  const reasons = new Set<string>();
  for (const guard of draftGuards.values()) {
    const reason = guard.describe();
    if (reason) reasons.add(reason);
  }
  return [...reasons];
}

/** 测试与切换流程共用：显式清空注册表 */
export function clearDraftGuards(): void {
  draftGuards.clear();
}

export interface WorkspaceSwitchRequest {
  /** 目标空间 id */
  workspaceId: string;
  /** 用户已在确认对话框里确认丢弃未保存内容 */
  discardDrafts?: boolean;
}

export interface WorkspaceSwitchResult {
  ok: boolean;
  /** 被草稿阻断时的原因（UI 弹确认，带这些文案） */
  blockedBy?: string[];
}

/**
 * 切换动作本身（不含 React 状态，便于测试直接调用）。
 */
export async function performWorkspaceSwitch(
  request: WorkspaceSwitchRequest,
  deps: {
    queryClient: ReturnType<typeof useQueryClient>;
    previousScope: ScopeKey;
    setWorkspaceId: (id: string | null) => void;
    clearActiveProduct: () => void;
  },
): Promise<WorkspaceSwitchResult> {
  const blockers = collectDraftBlockers();
  if (blockers.length > 0 && !request.discardDrafts) return { ok: false, blockedBy: blockers };

  const { queryClient, previousScope, setWorkspaceId, clearActiveProduct } = deps;

  // 2) scope 先行：从这里开始的所有请求都带新 header（key 也随之变化）
  setWorkspaceId(request.workspaceId);

  // 3) 旧空间缓存整体移除：旧空间的回包即使还在飞，也只会写回旧空间的 key（无人读取）
  if (previousScope.workspaceId !== request.workspaceId) {
    queryClient.removeQueries({ queryKey: scopePrefix(previousScope) });
    // 4) activeProduct 属于旧空间
    clearActiveProduct();
    // 新空间的业务数据必须重取（不要沿用任何跨空间聚合的旧结果）
    await queryClient.invalidateQueries({ queryKey: ['w'] });
  }
  return { ok: true };
}

/**
 * 组件侧封装：守卫 + 清理 + 导航。
 */
export function useWorkspaceSwitch() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const server = useWorkspaceScope((s) => s.server);
  const workspaceId = useWorkspaceScope((s) => s.workspaceId);
  const setWorkspaceId = useWorkspaceScope((s) => s.setWorkspaceId);
  const setActiveProjectId = useProjectStore((s) => s.setActiveProjectId);
  const pathname = useRouterState({ select: (state) => state.location.pathname });

  const switchWorkspace = useCallback(
    async (request: WorkspaceSwitchRequest): Promise<WorkspaceSwitchResult> => {
      const result = await performWorkspaceSwitch(request, {
        queryClient,
        previousScope: { server, workspaceId },
        setWorkspaceId,
        clearActiveProduct: () => setActiveProjectId(null),
      });
      if (!result.ok) return result;

      // 5) 产品详情页属于旧空间：新空间没有这个产品，留在原 URL 会一直 200+null
      if (pathname.startsWith('/products/')) {
        await navigate({ to: '/products' });
      }
      return result;
    },
    [navigate, pathname, queryClient, server, setActiveProjectId, setWorkspaceId, workspaceId],
  );

  return {
    switchWorkspace,
    currentWorkspaceId: workspaceId,
    server,
  };
}

/** 阻断提示（确认后调用方重新发起 `discardDrafts: true`） */
export function describeSwitchBlockers(reasons: string[]): string {
  const list = reasons.slice(0, 3).join('；');
  const more = reasons.length > 3 ? `；另有 ${reasons.length - 3} 处未保存修改` : '';
  return `${list}${more}`;
}

/** 统一 toast：切换成功的空间名由调用方提供（避免这里再查一次列表） */
export function notifyWorkspaceSwitched(name: string): void {
  toast.success(`已切换到「${name}」`, { description: '产品列表与统计已按新工作空间重取。' });
}
