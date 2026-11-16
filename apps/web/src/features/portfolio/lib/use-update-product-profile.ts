"use client";

/**
 * 产品资料写入 hook — US-456 / TASK-1332。
 *
 * 直接调用既有 `PATCH /api/products/:id`（不新增端点）：请求体外层是 `metadata`
 * （jsonb 透传结构），内层 `profile` 键名与 GET 输出一致（snake_case）。
 * 服务端对 `profile` 做嵌套合并，只提交改动过的子键即可保住兄弟字段。
 *
 * 为什么不复用 `useUpdateProduct`：那个 hook 失效的是 `["products"]` 缓存，而产品
 * 目录读的是独立聚合端点（含 ADR 技术栈），不失效它就会显示陈旧资料。这里显式失效
 * 目录缓存，同时复用同一 HTTP 契约，避免两套写入路径。
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api/client";
import { toWorkspaceApiError } from "@/lib/api/workspace-errors";

export function useUpdateProductProfile() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, patch }: { id: string; patch: Record<string, unknown> }) => {
      const res = await api.api.products[":id"].$patch({ param: { id }, json: patch as never });
      if (!res.ok) throw await toWorkspaceApiError(res, "保存产品资料失败");
      return res.json();
    },
    onSuccess: () => {
      // 目录含 ADR 聚合，必须整体重取；只失效当前 server+workspace 的业务子树
      void queryClient.invalidateQueries({ queryKey: ["w"] });
    },
  });
}
