"use client";

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api/client";
import { toApiError } from "@/lib/api/error";
import { scopedKey, useQueryScope } from "@/lib/api/query-keys";
import { toWorkspaceApiError } from "@/lib/api/workspace-errors";
import type { ActiveAgentTask, DevTask, TaskStatus, TaskPriority } from "@x-cartographer/shared";

/**
 * DevTask REST hooks (react-query)
 * 原 use-tasks.ts 正名（执行域研发任务；type 字段已废除），backed by the gateway REST API。
 *
 * 工作空间 scope（contract §4）：dev-task 的归属由双锚定解析（story→activity→product
 * 或 product_id），服务端按 header 过滤；Web 侧负责两件事：
 * 1) 无 scope 不发业务请求（enabled=false，UI 进入空间选择）；
 * 2) key 带 server+workspace，切空间时不会读到旧空间的并行板/任务列表。
 */

export interface CreateDevTaskVariables {
  storyId?: string;
  moduleId?: string;
  productId?: string;
  title: string;
  description: string;
  priority: TaskPriority;
  estimation: number;
  dependencies?: string[];
  tags?: string[];
}

export interface UpdateDevTaskVariables {
  id: string;
  title?: string;
  description?: string;
  priority?: TaskPriority;
  estimation?: number;
  status?: TaskStatus;
  dependencies?: string[];
  tags?: string[];
  assignee?: string;
  affectedModules?: string[];
  moduleId?: string;
  productId?: string;
  storyId?: string | null;
}

export interface UpdateDevTaskStatusVariables {
  id: string;
  status: TaskStatus;
  reason?: string;
  expected_status?: TaskStatus;
}

// ─── Query Hooks ───────────────────────────────────────────────

export function useDevTask(id: string, refetchInterval: number | false = false) {
  const scope = useQueryScope();
  return useQuery({
    queryKey: scopedKey(scope, "dev-tasks", id),
    queryFn: async () => {
      const res = await api.api["dev-tasks"][":id"].$get({ param: { id } });
      if (!res.ok) throw await toApiError(res, "请求失败，请重试");
      return res.json();
    },
    enabled: !!id && Boolean(scope.workspaceId),
    refetchInterval,
  });
}

export function useDevTasksByStory(storyId: string) {
  const scope = useQueryScope();
  return useQuery({
    queryKey: scopedKey(scope, "dev-tasks", "story", storyId),
    queryFn: async () => {
      const res = await api.api["dev-tasks"].$get({ query: { storyId } });
      if (!res.ok) throw await toApiError(res, "请求失败，请重试");
      return res.json();
    },
    enabled: !!storyId && Boolean(scope.workspaceId),
  });
}

export interface AllDevTask extends DevTask {
  product: { id: string; name: string };
  story: { id: string; title: string } | null;
}

export function useAllDevTasks(options?: {
  productId?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  enabled?: boolean;
  refetchInterval?: number | false;
}) {
  const { productId, status, priority, enabled = true, refetchInterval = false } = options ?? {};
  const scope = useQueryScope();
  return useQuery({
    enabled: enabled && Boolean(scope.workspaceId),
    refetchInterval,
    queryKey: scopedKey(scope, "dev-tasks", "all", { productId, status, priority }),
    queryFn: async () => {
      const res = await api.api["dev-tasks"].all.$get({ query: { productId, status, priority } });
      if (!res.ok) throw await toApiError(res, "请求失败，请重试");
      return res.json() as Promise<AllDevTask[]>;
    },
  });
}

/** Visibility-aware polling: a task state is not an Agent heartbeat. */
export function useActiveAgentTasks() {
  const scope = useQueryScope();
  return useQuery({
    queryKey: scopedKey(scope, "dev-tasks", "active"),
    queryFn: async (): Promise<ActiveAgentTask[]> => {
      const res = await api.api["dev-tasks"].active.$get();
      if (!res.ok) throw await toApiError(res, "读取执行任务失败");
      return res.json() as Promise<ActiveAgentTask[]>;
    },
    // 并行板跨产品但**不跨空间**：无 scope 时不轮询（否则会打到 400）
    enabled: Boolean(scope.workspaceId),
    refetchInterval: 15_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: "always",
  });
}

export function useNextDevTask(productId: string) {
  const scope = useQueryScope();
  return useQuery({
    queryKey: scopedKey(scope, "dev-tasks", "next", productId),
    queryFn: async () => {
      const res = await api.api["dev-tasks"].next.$get({ query: { productId } });
      if (!res.ok) throw await toApiError(res, "请求失败，请重试");
      return res.json();
    },
    enabled: !!productId && Boolean(scope.workspaceId),
  });
}

// ─── Mutation Hooks ────────────────────────────────────────────

/** 服务端创建响应：携带序列分配的主键 */
export interface CreateDevTaskResult {
  success: boolean;
  id: string;
}

/**
 * 写后失效：统一失效整棵业务子树 `['w']`。
 *
 * 为什么不再逐条列举旧 key：任务写会同时改变「产品深树（含故事下任务）」「并行板」
 * 「统计」与「下一任务」，逐条列举必然漏（此前漏过 dev-tasks/next）。
 * 前缀失效只作用于当前 server+workspace 分支，天然不会碰到别的空间。
 */
function invalidateBusinessData(client: ReturnType<typeof useQueryClient>) {
  void client.invalidateQueries({ queryKey: ["w"] });
}

export function useCreateDevTask() {
  const queryClient = useQueryClient();

  return useMutation<CreateDevTaskResult, Error, CreateDevTaskVariables>({
    mutationFn: async (variables) => {
      const res = await api.api["dev-tasks"].$post({ json: variables });
      if (!res.ok) throw await toWorkspaceApiError(res, "创建研发任务失败");
      return (await res.json()) as CreateDevTaskResult;
    },
    onSuccess: () => invalidateBusinessData(queryClient),
  });
}

export function useUpdateDevTask() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (variables: UpdateDevTaskVariables) => {
      const { id, ...dto } = variables;
      const res = await api.api["dev-tasks"][":id"].$patch({ param: { id }, json: dto });
      if (!res.ok) throw await toWorkspaceApiError(res, "更新研发任务失败");
      return res.json();
    },
    onSuccess: () => invalidateBusinessData(queryClient),
  });
}

export function useUpdateDevTaskStatus() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (variables: UpdateDevTaskStatusVariables) => {
      const { id, ...body } = variables;
      const res = await api.api["dev-tasks"][":id"].status.$post({ param: { id }, json: body });
      if (!res.ok) throw await toWorkspaceApiError(res, "更新任务状态失败");
      return res.json();
    },
    onSuccess: () => {
      invalidateBusinessData(queryClient);
      // 证据按实体查询（带实体 ID），与业务子树的失效互不影响
      void queryClient.invalidateQueries({ queryKey: ["status-changes"] });
    },
  });
}

export function useDeleteDevTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (variables: { id: string }) => {
      const res = await api.api["dev-tasks"][":id"].$delete({ param: { id: variables.id } });
      if (!res.ok) throw await toApiError(res, "删除研发任务失败");
      return res.json();
    },
    onSuccess: () => invalidateBusinessData(queryClient),
  });
}
