/**
 * ProductFamily hooks —— 全部需要 scope（契约 §1：family 不豁免）。
 *
 * 语义边界（spec §3.3）：
 * - 族归档保留成员 `family_id` 与历史，**禁止新增成员**，允许显式移出；
 * - 产品除「加入归档族」外的其余编辑不受族状态影响；
 * - 空间归档时整域只读（写操作由 server 403，UI 提前禁用）。
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { scopedKey } from '@/lib/api/query-keys';
import { familyRest } from '@/lib/api/workspace-rest';
import { useWorkspaceScope } from '@/lib/api/workspace-scope';
import { parseFamilies, type ProductFamily } from './model';

export const familyKeys = {
  all: (scope: { server: string; workspaceId: string | null }) => scopedKey(scope, 'families'),
  list: (scope: { server: string; workspaceId: string | null }, includeArchived: boolean) =>
    scopedKey(scope, 'families', { includeArchived }),
  detail: (scope: { server: string; workspaceId: string | null }, id: string) =>
    scopedKey(scope, 'families', id),
};

/** 当前空间的产品族；缺 scope 时不发请求（enabled=false，不算失败） */
export function useFamilies(options?: { includeArchived?: boolean }) {
  const includeArchived = options?.includeArchived ?? false;
  const server = useWorkspaceScope((s) => s.server);
  const workspaceId = useWorkspaceScope((s) => s.workspaceId);
  const scope = { server, workspaceId };

  return useQuery({
    queryKey: familyKeys.list(scope, includeArchived),
    queryFn: async (): Promise<ProductFamily[]> => {
      const res = await familyRest.list(includeArchived);
      if (!res.ok) throw res.error;
      return parseFamilies(res.body);
    },
    enabled: Boolean(workspaceId),
    staleTime: 0,
  });
}

function invalidateFamilies(client: ReturnType<typeof useQueryClient>) {
  void client.invalidateQueries({ queryKey: ['w'] });
}

export function useCreateFamily() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { name: string; note?: string }) => {
      const res = await familyRest.create({
        name: input.name,
        note: input.note,
        provenance: 'human_asserted',
      });
      if (!res.ok) throw res.error;
      return res.body;
    },
    onSuccess: () => invalidateFamilies(queryClient),
  });
}

export function useUpdateFamily() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { id: string; name?: string; note?: string }) => {
      const { id, ...patch } = input;
      const res = await familyRest.update(id, patch);
      if (!res.ok) throw res.error;
      return res.body;
    },
    onSuccess: () => invalidateFamilies(queryClient),
  });
}

export function useSetFamilyArchived() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { id: string; archived: boolean }) => {
      const res = input.archived
        ? await familyRest.archive(input.id)
        : await familyRest.restore(input.id);
      if (!res.ok) throw res.error;
      return res.body;
    },
    onSuccess: () => invalidateFamilies(queryClient),
  });
}

export function useDeleteFamily() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await familyRest.remove(id);
      if (!res.ok) throw res.error;
      return res.body;
    },
    onSuccess: () => invalidateFamilies(queryClient),
  });
}
