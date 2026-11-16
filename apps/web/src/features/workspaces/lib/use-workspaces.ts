/**
 * Workspace 发现与管理 hooks（无 scope 允许，按 server 隔离）。
 *
 * 分工（契约 §1/§3）：
 * - 本文件只做 workspace 自身：列表/创建/改名/归档/解归档/删除；
 * - family 与产品归属在 `use-families.ts` / 产品 hooks 里，**必须带 scope**；
 * - 「发现」与「切换」是两件事：这里只读取清单，切换由 `useWorkspaceSwitch` 处理，
 *   因为切换要同时清产品上下文、草稿与缓存。
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { serverKey } from '@/lib/api/query-keys';
import { workspaceRest } from '@/lib/api/workspace-rest';
import { useWorkspaceScope } from '@/lib/api/workspace-scope';
import { parseWorkspace, parseWorkspaces, type Workspace } from './model';

export const workspaceKeys = {
  list: (server: string) => serverKey({ server }, 'workspaces'),
  detail: (server: string, id: string) => serverKey({ server }, 'workspaces', id),
};

export function useWorkspaces() {
  const server = useWorkspaceScope((s) => s.server);
  return useQuery({
    queryKey: workspaceKeys.list(server),
    queryFn: async (): Promise<Workspace[]> => {
      const res = await workspaceRest.list();
      if (!res.ok) throw res.error;
      return parseWorkspaces(res.body);
    },
    // 空间清单是导航的根本：切回窗口时要重读，不长期复用旧计数
    staleTime: 0,
  });
}

export function useWorkspace(id: string | null | undefined) {
  const server = useWorkspaceScope((s) => s.server);
  return useQuery({
    queryKey: workspaceKeys.detail(server, id ?? ''),
    queryFn: async (): Promise<Workspace | null> => {
      const res = await workspaceRest.get(id!);
      if (!res.ok) throw res.error;
      // 未知 id 服务端返回 200 + null（与既有 GET /:id 语义一致）
      return parseWorkspace(res.body);
    },
    enabled: Boolean(id),
  });
}

function invalidateWorkspaceLists(client: ReturnType<typeof useQueryClient>) {
  void client.invalidateQueries({ queryKey: ['s'] });
  // 空间的计数/只读状态影响所有业务读取的可用性
  void client.invalidateQueries({ queryKey: ['w'] });
}

export interface CreateWorkspaceInput {
  name: string;
  note?: string;
}

export function useCreateWorkspace() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: CreateWorkspaceInput) => {
      const res = await workspaceRest.create({
        name: input.name,
        note: input.note,
        provenance: 'human_asserted',
      });
      if (!res.ok) throw res.error;
      return res.body;
    },
    onSuccess: () => invalidateWorkspaceLists(queryClient),
  });
}

export function useRenameWorkspace() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { id: string; name?: string; note?: string }) => {
      const { id, ...patch } = input;
      const res = await workspaceRest.update(id, patch);
      if (!res.ok) throw res.error;
      return res.body;
    },
    onSuccess: () => invalidateWorkspaceLists(queryClient),
  });
}

/**
 * 归档/解归档：整空间只读切换。
 *
 * 归档后该空间仍然可读（这是「只读」而不是「删除」），因此不清理它的缓存，
 * 只让 UI 进入只读态并把写入口关掉。
 */
export function useSetWorkspaceArchived() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { id: string; archived: boolean }) => {
      const res = input.archived
        ? await workspaceRest.archive(input.id)
        : await workspaceRest.restore(input.id);
      if (!res.ok) throw res.error;
      return res.body;
    },
    onSuccess: () => invalidateWorkspaceLists(queryClient),
  });
}

export function useDeleteWorkspace() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await workspaceRest.remove(id);
      if (!res.ok) throw res.error;
      return res.body;
    },
    onSuccess: () => invalidateWorkspaceLists(queryClient),
  });
}

/**
 * 当前空间的只读状态（归档 = 整域只读）。
 *
 * 为什么做成 hook 而不是各组件自己算：同一条规则散落在行内操作、页头主按钮、
 * 空状态 CTA、创建对话框里，只要漏一处就会出现「横幅说只读、按钮却能点」——
 * 用户填完表单才被 403，比直接禁用更糟。所有写入口必须读**同一个**判定。
 *
 * 语义边界：`readOnly` 只表示「空间已归档」；服务端仍是最终裁决（403 workspace_archived），
 * 这里禁止的是把用户送进注定失败的流程。
 */
export function useWorkspaceReadOnly(): {
  readOnly: boolean;
  workspace: Workspace | null;
  isLoading: boolean;
} {
  const workspaceId = useWorkspaceScope((state) => state.workspaceId);
  const { data: workspaces = [], isLoading } = useWorkspaces();
  const workspace = workspaces.find((entry) => entry.id === workspaceId) ?? null;
  return { readOnly: workspace?.status === 'archived', workspace, isLoading };
}
