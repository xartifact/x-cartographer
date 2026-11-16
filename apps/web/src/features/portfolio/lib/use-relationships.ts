"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ProductRelationshipView } from "@x-cartographer/shared";
import { api } from "@/lib/api/client";
import { scopedKey, useQueryScope } from "@/lib/api/query-keys";
import type { RelationshipFailure } from "../lib/relationship-form";

/**
 * 产品关系 REST hooks（后端已在 TASK-1219/1220 验收，Web 只消费）。
 *
 * 三条约定：
 * - 写入 camelCase（服务端路由 zod 校验 camelCase），读取 snake_case；
 * - 未知 id 服务端返回 `200 + null`，这里转成可读错误，不把 null 当对象用；
 * - 失败必须区分「明确拒绝」与「结果未知」，见 `parseFailure`——UI 依据它决定
 *   是否保留原幂等键与 payload 重试。
 */

/**
 * 关系 key 必须带 scope：跨空间关系在服务端被排除，缓存若不带 space
 * 就会把 A 空间的关系矩阵显示在 B 空间（隔离只靠服务端过滤不够，前端也要分离）。
 */
export const relationshipKeys = {
  all: (scope: { server: string; workspaceId: string | null }) =>
    scopedKey(scope, "product-relationships"),
  list: (scope: { server: string; workspaceId: string | null }, status: string) =>
    scopedKey(scope, "product-relationships", "list", status),
  detail: (scope: { server: string; workspaceId: string | null }, id: string) =>
    scopedKey(scope, "product-relationships", "detail", id),
};

/** 带失败分类的错误：hooks 抛出它，UI 用 classifyFailure 统一读取 */
export class RelationshipRequestError extends Error {
  constructor(
    public kind: RelationshipFailure["kind"],
    message: string,
    public code?: string,
    public current?: ProductRelationshipView,
    public currentRevision?: number,
  ) {
    super(message);
  }
}

/**
 * HTTP 响应 → 失败分类。
 *
 * 409 = 服务端明确拒绝且**未写入**（revision 冲突、已撤销、幂等键冲突）；
 * 其余 4xx = 请求不合法，也未写入；
 * 5xx = 服务端可能已写入（事务结果未知），按 `unknown` 处理，不得宣称已回滚。
 */
async function parseFailure(res: {
  status: number;
  json(): Promise<unknown>;
}): Promise<RelationshipRequestError> {
  const body = await res.json().catch(() => null);
  const code = readString(body, "error");
  const detail = readString(body, "detail") ?? readString(body, "error");
  const current = readCurrent(body);
  const currentRevision =
    readNumber(body, "current") ?? readNumber(current, "revision");
  const kind: RelationshipFailure["kind"] =
    res.status === 409 ? "conflict" : res.status >= 500 ? "unknown" : "rejected";
  return new RelationshipRequestError(
    kind,
    detail ?? `请求失败（HTTP ${res.status}）`,
    code,
    current,
    currentRevision,
  );
}

/** 安全读取对象字段：外部 JSON 无编译期形状，先窄化再取值 */
function field(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  const record: Record<string, unknown> = { ...value };
  return record[key];
}

function readString(value: unknown, key: string): string | undefined {
  const candidate = field(value, key);
  return typeof candidate === "string" ? candidate : undefined;
}

function readNumber(value: unknown, key: string): number | undefined {
  const candidate = field(value, key);
  return typeof candidate === "number" ? candidate : undefined;
}

function readCurrent(body: unknown): ProductRelationshipView | undefined {
  const candidate = field(body, "current");
  if (!candidate || typeof candidate !== "object") return undefined;
  // 仅当确有 id 字符串时才当作关系快照（服务端 409 的 current 字段）
  return typeof field(candidate, "id") === "string"
    ? (candidate as ProductRelationshipView)
    : undefined;
}

function asArray(value: unknown): ProductRelationshipView[] {
  if (!Array.isArray(value)) throw new RelationshipRequestError("rejected", "关系列表格式异常");
  return value as ProductRelationshipView[];
}

// ─── 读 ────────────────────────────────────────────────────────

/**
 * 拉取关系集合。
 *
 * 一次取全量（`status=all`）而不是按筛选逐次请求：集合规模是产品级关系数（十几条量级），
 * 来源过滤服务端还不支持，客户端过滤必须基于同一份数据——否则「筛选后为空」
 * 与「确实没有」无法区分。
 */
export function useAllRelationships() {
  const scope = useQueryScope();
  return useQuery({
    queryKey: relationshipKeys.list(scope, "all"),
    queryFn: async () => {
      const res = await api.api["product-relationships"].$get({ query: { status: "all" } });
      if (!res.ok) throw await parseFailure(res);
      return asArray(await res.json());
    },
    enabled: Boolean(scope.workspaceId),
  });
}

export function useRelationship(id: string | null) {
  const scope = useQueryScope();
  return useQuery({
    queryKey: relationshipKeys.detail(scope, id ?? ""),
    queryFn: async () => {
      const res = await api.api["product-relationships"][":id"].$get({ param: { id: id! } });
      if (!res.ok) throw await parseFailure(res);
      const data = await res.json();
      // 服务端对未知 id 返回 200 + null：不当作对象用
      if (!data || typeof data !== "object" || !("id" in data))
        throw new RelationshipRequestError("rejected", `关系不存在：${id}`);
      return data as ProductRelationshipView;
    },
    enabled: Boolean(id),
  });
}

// ─── 写 ────────────────────────────────────────────────────────

export interface CreateRelationshipVariables {
  payload: Record<string, unknown>;
  idempotencyKey: string;
}

export function useCreateRelationship() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ payload, idempotencyKey }: CreateRelationshipVariables) => {
      const res = await api.api["product-relationships"].$post({
        json: { ...payload, idempotencyKey } as never,
      });
      if (!res.ok) throw await parseFailure(res);
      return (await res.json()) as unknown;
    },
    // 成功才失效缓存；未知结果不失效（列表内容未确认）
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["w"] });
    },
  });
}

export interface UpdateRelationshipVariables {
  id: string;
  /** CAS：必须带提交时读到的 revision */
  expectedRevision: number;
  payload: Record<string, unknown>;
  idempotencyKey: string;
}

export function useUpdateRelationship() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, expectedRevision, payload, idempotencyKey }: UpdateRelationshipVariables) => {
      const res = await api.api["product-relationships"][":id"].$patch({
        param: { id },
        json: { ...payload, expectedRevision, idempotencyKey } as never,
      });
      if (!res.ok) throw await parseFailure(res);
      return (await res.json()) as unknown;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["w"] });
    },
  });
}

export interface RetireRelationshipVariables {
  id: string;
  expectedRevision: number;
  reason: string;
  idempotencyKey: string;
}

export function useRetireRelationship() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, expectedRevision, reason, idempotencyKey }: RetireRelationshipVariables) => {
      const res = await api.api["product-relationships"][":id"].retire.$post({
        param: { id },
        json: { expectedRevision, reason, idempotencyKey },
      });
      if (!res.ok) throw await parseFailure(res);
      return (await res.json()) as unknown;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["w"] });
    },
  });
}
