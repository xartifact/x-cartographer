"use client";

/**
 * 直接使用方（候选受影响产品）读取 hook — TASK-1224，设计 §5.3。
 *
 * 只消费已验收的 `GET /api/products/:id/consumers`（TASK-1222）。四条约定：
 * - **只读**：本 hook 没有任何 mutation，变更前复核不写关系、不建通知/任务；
 * - **未知产品 = null**：服务端对未知 id 返回 `200 + null`，这里转成可读错误，
 *   绝不把 null 当对象用（否则页面会渲染成「登记范围内无使用方」）；
 * - **逐字段窄化，不做整体断言**：外部 JSON 没有编译期形状；只把页面真正展示的
 *   字段校验出来，缺失即报「格式异常」——「读坏了」与「确实没有」必须可区分；
 * - **保留解释链**：关系 ID、类型、协作名称、依据、来源缺一不可，因为
 *   「因哪条登记关系被列入」就是复核理由，静默丢字段会让人无法复核。
 *
 * 与服务端契约一致：`depth` 固定 1；`retired` 关系不在响应内，页面无需再过滤。
 */

import { useQuery } from "@tanstack/react-query";
import type {
  ProductRelationshipKind,
  ProductRelationshipStatus,
} from "@x-cartographer/shared";
import { api } from "@/lib/api/client";
import { toApiError } from "@/lib/api/error";
import { scopedKey, useQueryScope } from "@/lib/api/query-keys";

/** 使用方复核结果同样按空间隔离：关系端点跨空间被排除，缓存也不能串 */
export const productConsumerKeys = {
  all: (scope: { server: string; workspaceId: string | null }) =>
    scopedKey(scope, "product-consumers"),
  detail: (scope: { server: string; workspaceId: string | null }, productId: string) =>
    scopedKey(scope, "product-consumers", productId),
};

/** 页面展示所需的关系字段（服务端契约的子集，逐字段校验后构造） */
export interface ConsumerRelationship {
  id: string;
  consumerProductId: string;
  providerProductId: string;
  kind: ProductRelationshipKind;
  name: string;
  basis: string;
  provenance: string;
  status: ProductRelationshipStatus;
  revision: number;
}

export interface ConsumerParty {
  id: string;
  name: string;
}

/** 一个候选使用方 + 本次命中的全部关系 */
export interface ConsumerGroup {
  product: ConsumerParty;
  relationships: ConsumerRelationship[];
}

export interface ProductConsumersView {
  productId: string;
  /** 固定一跳 */
  depth: 1;
  consumers: ConsumerGroup[];
  plannedConsumers: ConsumerGroup[];
  note: string;
  queriedAt: string;
}

/**
 * 请求被服务器接收但结果不可用（未知产品 / 结构异常）。
 * 两者都不得被读成「无影响」：前者说明 id 可能写错，后者说明数据读不完整。
 */
export class ProductConsumersRequestError extends Error {
  constructor(
    message: string,
    public code: "product_not_found" | "malformed_response",
  ) {
    super(message);
  }
}

const KINDS: readonly ProductRelationshipKind[] = ["uses_library", "calls_service", "consumes_data"];
const STATUSES: readonly ProductRelationshipStatus[] = ["planned", "active", "retired"];

/** 外部 JSON 无编译期形状：先取字段再按类型收窄 */
function fieldOf(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  const record: Record<string, unknown> = { ...value };
  return record[key];
}

function readString(value: unknown, key: string): string | undefined {
  const candidate = fieldOf(value, key);
  return typeof candidate === "string" ? candidate : undefined;
}

function readNumber(value: unknown, key: string): number | undefined {
  const candidate = fieldOf(value, key);
  return typeof candidate === "number" ? candidate : undefined;
}

function readParty(value: unknown): ConsumerParty | null {
  const id = readString(value, "id");
  const name = readString(value, "name");
  return id && name !== undefined ? { id, name } : null;
}

function readKind(value: unknown): ProductRelationshipKind | null {
  const raw = readString(value, "kind");
  return KINDS.find((k) => k === raw) ?? null;
}

function readStatus(value: unknown): ProductRelationshipStatus | null {
  const raw = readString(value, "status");
  return STATUSES.find((s) => s === raw) ?? null;
}

function readRelationship(value: unknown): ConsumerRelationship | null {
  const id = readString(value, "id");
  const consumerProductId = readString(value, "consumer_product_id");
  const providerProductId = readString(value, "provider_product_id");
  const name = readString(value, "name");
  const basis = readString(value, "basis");
  const provenance = readString(value, "provenance");
  const kind = readKind(value);
  const status = readStatus(value);
  const revision = readNumber(value, "revision");
  if (
    !id ||
    !consumerProductId ||
    !providerProductId ||
    name === undefined ||
    basis === undefined ||
    !provenance ||
    !kind ||
    !status ||
    revision === undefined
  )
    return null;
  return { id, consumerProductId, providerProductId, kind, name, basis, provenance, status, revision };
}

function readGroup(value: unknown): ConsumerGroup | null {
  const product = readParty(fieldOf(value, "product"));
  const raw = fieldOf(value, "relationships");
  if (!product || !Array.isArray(raw)) return null;
  const relationships: ConsumerRelationship[] = [];
  for (const entry of raw) {
    const relationship = readRelationship(entry);
    // 任一关系缺字段即整条响应不可用：丢弃会让「被谁列入」失真
    if (!relationship) return null;
    relationships.push(relationship);
  }
  return { product, relationships };
}

function readGroups(value: unknown): ConsumerGroup[] | null {
  if (!Array.isArray(value)) return null;
  const groups: ConsumerGroup[] = [];
  for (const entry of value) {
    const group = readGroup(entry);
    if (!group) return null;
    groups.push(group);
  }
  return groups;
}

/** 响应体 → 视图；结构异常抛错而不是退化成空列表 */
export function parseProductConsumers(body: unknown, productId: string): ProductConsumersView {
  if (body === null)
    throw new ProductConsumersRequestError(`产品不存在：${productId}`, "product_not_found");
  const consumers = readGroups(fieldOf(body, "consumers"));
  const plannedConsumers = readGroups(fieldOf(body, "planned_consumers"));
  const note = readString(body, "note");
  const queriedAt = readString(body, "queried_at");
  if (consumers === null || plannedConsumers === null || note === undefined || queriedAt === undefined)
    throw new ProductConsumersRequestError(
      "直接使用方响应格式异常：缺少必要字段，不能当作「没有使用方」",
      "malformed_response",
    );
  return {
    productId: readString(body, "product_id") ?? productId,
    // 服务端固定一跳；不在这里推导传递影响
    depth: 1,
    consumers,
    plannedConsumers,
    note,
    queriedAt,
  };
}

export function useProductConsumers(productId: string | undefined) {
  const scope = useQueryScope();
  return useQuery({
    queryKey: productConsumerKeys.detail(scope, productId ?? ""),
    queryFn: async () => {
      const res = await api.api.products[":id"].consumers.$get({ param: { id: productId! } });
      if (!res.ok) throw await toApiError(res, "直接使用方读取失败");
      return parseProductConsumers(await res.json(), productId!);
    },
    enabled: Boolean(productId) && Boolean(scope.workspaceId),
    // 复核结论依赖当前登记状态：切回页面重新读取，不长期复用缓存
    staleTime: 0,
  });
}
