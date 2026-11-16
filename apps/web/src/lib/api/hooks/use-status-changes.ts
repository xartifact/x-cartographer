"use client";

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { StatusChangeRecord } from "@x-cartographer/shared";
import { toApiError } from "@/lib/api/error";import { scopedKey, useQueryScope } from "@/lib/api/query-keys";

import { api } from "@/lib/api/client";

/**
 * Status change history REST hooks (react-query)
 * Replaces trpc/hooks/use-status.ts, backed by the gateway REST API.
 */

/**
 * 可手工写入的状态变更实体类型。
 *
 * `StatusChangeRecord["entity_type"]` 由服务端证据口径扩展（含 workspace / product_family /
 * product_relationship），但**这条路由**只接受 8 类业务实体——关系与空间事件必须经各自
 * 的事务写入（服务端 status-changes.ts 的枚举即为此）。直接把共享联合类型透传会让
 * 类型检查通过而运行时 400，故在此收窄成路由真实接受的子集。
 */
export type StatusChangeEntityType = Exclude<
  StatusChangeRecord["entity_type"],
  "workspace" | "product_family" | "product_relationship"
>;

export interface CreateStatusChangeVariables {
  entityId: string;
  entityType: StatusChangeEntityType;
  previousStatus: string;
  newStatus: string;
  reason?: string;
  changedBy?: string;
}

// ─── Query Hooks ───────────────────────────────────────────────

export function useStatusHistory(entityId: string) {
  const scope = useQueryScope();
  return useQuery({
    queryKey: scopedKey(scope, "status-changes", entityId),
    queryFn: async () => {
      const res = await api.api["status-changes"].$get({ query: { entityId } });
      if (!res.ok) throw await toApiError(res, "请求失败，请重试");
      return res.json();
    },
    enabled: Boolean(scope.workspaceId) && (!!entityId),
  });
}

export function useAllStatusChanges() {
  const scope = useQueryScope();
  return useQuery({
    queryKey: scopedKey(scope, "status-changes"),
    queryFn: async () => {
      const res = await api.api["status-changes"].$get();
      if (!res.ok) throw await toApiError(res, "请求失败，请重试");
      return res.json();
    },
  });
}

// ─── Mutation Hooks ────────────────────────────────────────────

export function useCreateStatusChange() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (variables: CreateStatusChangeVariables) => {
      const res = await api.api["status-changes"].$post({ json: variables });
      if (!res.ok) throw await toApiError(res, "记录状态变更失败");
      return res.json();
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ["status-changes", variables.entityId] });
      queryClient.invalidateQueries({ queryKey: ["w"] });
    },
  });
}
