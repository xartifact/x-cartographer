"use client";

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api/client";
import { toApiError } from "@/lib/api/error";import { scopedKey, useQueryScope } from "@/lib/api/query-keys";

import type { CreateUserActivityDTO, UpdateUserActivityDTO } from "@x-cartographer/shared";

/**
 * UserActivity REST hooks (react-query)
 * 原 use-journeys.ts 正名（backbone 用户活动），backed by the gateway REST API。
 */

// ─── Query Hooks ───────────────────────────────────────────────

export function useActivitiesByProduct(productId: string) {
  const scope = useQueryScope();
  return useQuery({
    queryKey: scopedKey(scope, "user-activities", productId),
    queryFn: async () => {
      const res = await api.api["user-activities"].$get({ query: { productId } });
      if (!res.ok) throw await toApiError(res, "请求失败，请重试");
      return res.json();
    },
    enabled: Boolean(scope.workspaceId) && (!!productId),
  });
}

// ─── Mutation Hooks ────────────────────────────────────────────

export function useCreateActivity() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (
      variables: { productId: string } & Omit<CreateUserActivityDTO, "product_id">,
    ) => {
      const { productId, ...dto } = variables;
      const res = await api.api["user-activities"].$post({
        json: { productId, ...dto, provenance: dto.provenance ?? "human_asserted" },
      });
      if (!res.ok) throw await toApiError(res, "创建活动失败");
      return res.json();
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ["user-activities", variables.productId] });
      // Also invalidate parent product (deep tree)
      queryClient.invalidateQueries({ queryKey: ["w"] });
    },
  });
}

export function useUpdateActivity() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (variables: { id: string } & UpdateUserActivityDTO) => {
      const { id, ...dto } = variables;
      const res = await api.api["user-activities"][":id"].$patch({ param: { id }, json: dto });
      if (!res.ok) throw await toApiError(res, "更新活动失败");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["w"] });
    },
  });
}

export function useDeleteActivity() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (variables: { id: string }) => {
      const res = await api.api["user-activities"][":id"].$delete({ param: { id: variables.id } });
      if (!res.ok) throw await toApiError(res, "删除活动失败");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["w"] });
    },
  });
}
