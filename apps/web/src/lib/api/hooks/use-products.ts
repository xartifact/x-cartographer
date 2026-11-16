"use client";

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api/client";
import { toApiError } from "@/lib/api/error";
import { scopedKey, useQueryScope } from "@/lib/api/query-keys";
import { toWorkspaceApiError } from "@/lib/api/workspace-errors";
import type { CreateProductDTO, UpdateProductDTO } from "@x-cartographer/shared";

/**
 * Product REST hooks (react-query)
 * 原 use-projects.ts 正名（产品 = 原 Project），backed by the gateway REST API。
 *
 * 工作空间 scope（contract §3）：
 * - 列表/搜索/单条读取都必须带 header；缺 scope 时 hook 不发请求（enabled=false），
 *   由 UI 进入「选择/创建工作空间」，而不是发一次注定 400 的业务请求；
 * - 所有 key 带 server + workspace，切换空间后不会读到旧空间缓存；
 * - 写操作的失败用 `toWorkspaceApiError` 解析，UI 能按 code 分支
 *   （workspace_archived / family_archived / family_workspace_mismatch / workspace_immutable…）。
 */

// ─── Query Hooks ───────────────────────────────────────────────

export function useProducts() {
  const scope = useQueryScope();
  return useQuery({
    queryKey: scopedKey(scope, "products"),
    queryFn: async () => {
      const res = await api.api.products.$get();
      if (!res.ok) throw await toApiError(res, "请求失败，请重试");
      return res.json();
    },
    enabled: Boolean(scope.workspaceId),
  });
}

export function useProduct(id: string | undefined) {
  const scope = useQueryScope();
  return useQuery({
    queryKey: scopedKey(scope, "products", id),
    queryFn: async () => {
      const res = await api.api.products[":id"].$get({ param: { id: id! } });
      if (!res.ok) throw await toApiError(res, "请求失败，请重试");
      // 跨空间读取服务端返回 200 + null（不泄露存在性）：这里保留 null，
      // 由页面区分「不属于当前空间」与「加载失败」
      return res.json();
    },
    enabled: Boolean(id) && Boolean(scope.workspaceId),
  });
}

export function useSearchProducts(query: string) {
  const scope = useQueryScope();
  return useQuery({
    queryKey: scopedKey(scope, "products", "search", query),
    queryFn: async () => {
      const res = await api.api.products.search.$get({ query: { q: query } });
      if (!res.ok) throw await toApiError(res, "请求失败，请重试");
      return res.json();
    },
    enabled: query.length > 0 && Boolean(scope.workspaceId),
  });
}

// ─── Mutation Hooks ────────────────────────────────────────────

/** 创建响应：服务端 201 只回 { success, id }（产品实体需要再 GET 一次） */
export interface CreateProductResult {
  success: boolean;
  id: string;
}

export function useCreateProduct() {
  const queryClient = useQueryClient();

  return useMutation<CreateProductResult, Error, CreateProductDTO>({
    mutationFn: async (dto) => {
      const res = await api.api.products.$post({
        json: { ...dto, provenance: dto.provenance ?? "human_asserted" },
      });
      if (!res.ok) throw await toWorkspaceApiError(res, "创建产品失败");
      // 路由成功分支恒为 { success, id }；这里显式窄化，避免调用方拿到联合类型
      return (await res.json()) as CreateProductResult;
    },
    onSuccess: () => {
      // 只失效业务子树（含当前 server+workspace 维度），不会碰到别的空间
      void queryClient.invalidateQueries({ queryKey: ["w"] });
      void queryClient.invalidateQueries({ queryKey: ["s"] });
    },
  });
}

export interface UpdateProductVariables extends UpdateProductDTO {
  id: string;
  /**
   * 归属写入（contract §3）：`null` = 移出族。
   * **不含 workspaceId**——换空间只能走迁移预检/提交，普通 PATCH 带它会被 400 workspace_immutable。
   */
  familyId?: string | null;
}

export function useUpdateProduct() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (variables: UpdateProductVariables) => {
      const { id, ...dto } = variables;
      const res = await api.api.products[":id"].$patch({ param: { id }, json: dto as never });
      if (!res.ok) throw await toWorkspaceApiError(res, "更新产品失败");
      return res.json();
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["w"] });
    },
  });
}

export function useDeleteProduct() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (variables: { id: string }) => {
      const res = await api.api.products[":id"].$delete({ param: { id: variables.id } });
      if (!res.ok) throw await toApiError(res, "删除产品失败");
      return res.json();
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["w"] });
    },
  });
}
