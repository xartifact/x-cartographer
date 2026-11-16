'use client';

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/client';
import { toApiError } from '@/lib/api/error';
import { scopedKey, useQueryScope } from '@/lib/api/query-keys';
import type { CreateMilestoneDTO, Milestone, UpdateMilestoneDTO } from '@x-cartographer/shared';

/**
 * Milestone REST hooks (react-query)
 * 排期模型：里程碑/版本 CRUD
 */

// ─── Query Hooks ───────────────────────────────────────────────

export function useMilestonesByProduct(productId: string) {
  const scope = useQueryScope();
  return useQuery({
    queryKey: scopedKey(scope, 'milestones', productId),
    queryFn: async (): Promise<Milestone[]> => {
      const res = await api.api.milestones.$get({ query: { productId } });
      const data = await res.json();
      if (Array.isArray(data)) return data as Milestone[];
      return [];
    },
    enabled: Boolean(scope.workspaceId) && (!!productId),
  });
}

// ─── Mutation Hooks ────────────────────────────────────────────

export function useCreateMilestone() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (dto: CreateMilestoneDTO) => {
      const res = await api.api.milestones.$post({ json: dto });
      if (!res.ok) throw await toApiError(res, '创建版本失败');
      return res.json();
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ['milestones', variables.product_id] });
    },
  });
}

export function useUpdateMilestone() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (variables: { id: string; productId: string } & UpdateMilestoneDTO) => {
      const { id, productId: _productId, ...dto } = variables;
      const res = await api.api.milestones[':id'].$patch({ param: { id }, json: dto });
      if (!res.ok) throw await toApiError(res, '更新版本失败');
      return res.json();
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ['milestones', variables.productId] });
    },
  });
}

export function useDeleteMilestone() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (variables: { id: string; productId: string }) => {
      const { id, productId } = variables;
      const res = await api.api.milestones[':id'].$delete({ param: { id } });
      if (!res.ok) throw await toApiError(res, '删除版本失败');
      return { res: res.json(), productId };
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ['milestones', variables.productId] });
      queryClient.invalidateQueries({ queryKey: ["w"] });
    },
  });
}
