"use client";

/**
 * 产品目录读取 hook — US-456 / TASK-1332。
 *
 * 数据源 `GET /api/products/profile-directory`（TASK-1331，只读聚合）：
 * 五列里的技术栈来自该产品的 ADR current 生效折叠，**不**读已弃用的
 * `metadata.tech_stack`；本 hook 只做逐字段收窄，不重新推导任何语义。
 *
 * 结构异常必须报错而不是退化成空目录——「读坏了」与「还没有产品」在 UI 上
 * 必须能区分，否则用户会以为产品被删了。
 */

import { useQuery } from "@tanstack/react-query";
import type { ProductProfile, ProductProfileDirectoryEntry } from "@x-cartographer/shared";
import { api } from "@/lib/api/client";
import { toApiError } from "@/lib/api/error";
import { scopedKey } from "@/lib/api/query-keys";
import { useQueryScope } from "@/lib/api/query-keys";

/**
 * 目录 key 必须带 scope：技术栈来自 ADR 聚合，跨空间不共享；
 * 不带 scope 时切到 B 会短暂显示 A 的目录（缓存有效期内）。
 */
export const productDirectoryKeys = {
  all: (scope: { server: string; workspaceId: string | null }) =>
    scopedKey(scope, "product-directory"),
};

export class ProductDirectoryError extends Error {
  constructor(
    message: string,
    public code: "malformed_response",
  ) {
    super(message);
  }
}

function fieldOf(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  const record: Record<string, unknown> = { ...value };
  return record[key];
}

function readString(value: unknown, key: string): string {
  const candidate = fieldOf(value, key);
  return typeof candidate === "string" ? candidate : "";
}

function readProfile(value: unknown): ProductProfile {
  if (!value || typeof value !== "object") return {};
  const profile: ProductProfile = {};
  for (const key of ["english_name", "chinese_name", "naming_rationale"] as const) {
    const raw = fieldOf(value, key);
    // 缺失 = 未填写；只接受字符串，其他类型视为缺失而不是乱码展示
    if (typeof raw === "string") profile[key] = raw;
  }
  return profile;
}

function readTechStack(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

/** 响应 → 目录行；结构异常抛错，不静默丢弃产品 */
export function parseProfileDirectory(body: unknown): ProductProfileDirectoryEntry[] {
  if (!Array.isArray(body))
    throw new ProductDirectoryError("产品目录响应格式异常：应为数组", "malformed_response");
  return body.map((raw) => {
    const id = readString(raw, "id");
    if (!id) throw new ProductDirectoryError("产品目录响应格式异常：缺少产品 ID", "malformed_response");
    return {
      id,
      name: readString(raw, "name"),
      description: readString(raw, "description"),
      profile: readProfile(fieldOf(raw, "profile")),
      tech_stack: readTechStack(fieldOf(raw, "tech_stack")),
    };
  });
}

export function useProductDirectory() {
  const scope = useQueryScope();
  return useQuery({
    queryKey: productDirectoryKeys.all(scope),
    enabled: Boolean(scope.workspaceId),
    queryFn: async () => {
      const res = await api.api.products["profile-directory"].$get();
      if (!res.ok) throw await toApiError(res, "产品目录读取失败");
      return parseProfileDirectory(await res.json());
    },
    // 目录含 ADR 聚合结果，切回时重新读取，避免长期显示过期技术栈
    staleTime: 0,
  });
}
