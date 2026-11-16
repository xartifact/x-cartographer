"use client";

/**
 * 产品组合路由容器：把读取/写入 hooks、Sheet 与页面装配在一起。
 *
 * 写失败到 UI 的映射是本文件的核心职责：hooks 抛出带 `kind` 的错误
 * （conflict / rejected / unknown），这里统一转成 `RelationshipFailure` 交给 Sheet。
 * 未知结果不会被伪装成「失败并已回滚」——Sheet 会保留原幂等键与 payload 供安全重试。
 */

import { useState } from "react";
import { toast } from "sonner";
import type { ProductProfileDirectoryEntry, ProductRelationshipView } from "@x-cartographer/shared";
import { useProducts } from "@/lib/api/hooks";
import {
  classifyFailure,
  type RelationshipFailure,
} from "../lib/relationship-form";
import {
  useCreateRelationship,
  useRetireRelationship,
  useUpdateRelationship,
} from "../lib/use-relationships";
import { useProductDirectory } from "../lib/use-product-directory";
import { useUpdateProductProfile } from "../lib/use-update-product-profile";
import { PortfolioPage } from "./portfolio-page";
import { ProductProfileSheet } from "./product-profile-sheet";
import { RelationshipSheet } from "./relationship-sheet";

export interface PortfolioPageContainerProps {
  scopeProductId?: string;
  scopeSide?: "all" | "consuming" | "providing";
}

export function PortfolioPageContainer({ scopeProductId, scopeSide = "all" }: PortfolioPageContainerProps) {
  const { data: products } = useProducts();
  const createRelationship = useCreateRelationship();
  const updateRelationship = useUpdateRelationship();
  const retireRelationship = useRetireRelationship();
  const directory = useProductDirectory();
  const updateProfile = useUpdateProductProfile();

  const [profileEntry, setProfileEntry] = useState<ProductProfileDirectoryEntry | null>(null);
  const [profileSheetOpen, setProfileSheetOpen] = useState(false);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [editing, setEditing] = useState<ProductRelationshipView | null>(null);
  const [defaultConsumerId, setDefaultConsumerId] = useState<string | undefined>(scopeProductId);
  const [defaultProviderId, setDefaultProviderId] = useState<string | undefined>();

  const openCreate = () => {
    setEditing(null);
    // 从「提供给其他产品」入口新建时，本产品更可能是提供方
    setDefaultConsumerId(scopeSide === "providing" ? undefined : scopeProductId);
    setDefaultProviderId(scopeSide === "providing" ? scopeProductId : undefined);
    setSheetOpen(true);
  };

  const openDetail = (relationship: ProductRelationshipView) => {
    setEditing(relationship);
    setSheetOpen(true);
  };

  const notifySuccess = (message: string) => toast.success(message);
  const notifyUnknown = () => toast.warning("请求结果未知：可能已写入，重试会复用同一幂等键");

  return (
    <>
      <PortfolioPage
        scopeProductId={scopeProductId}
        scopeSide={scopeSide}
        onOpenDetail={openDetail}
        onCreate={openCreate}
        // 矩阵空白格：按该对产品预填双方，仍写同一个关系存储（不新增数据源）
        onCreateBetween={(consumerId, providerId) => {
          setEditing(null);
          setDefaultConsumerId(consumerId);
          setDefaultProviderId(providerId);
          setSheetOpen(true);
        }}
        directory={{
          entries: directory.data,
          isLoading: directory.isLoading,
          error: directory.error instanceof Error ? directory.error : null,
          isRefetching: directory.isRefetching,
          onRetry: () => void directory.refetch(),
        }}
        onOpenProfile={(entry) => {
          // 先落定目标再开 Sheet：Sheet 用 entry.id 作草稿归属键，避免串写上一个产品
          setProfileEntry(entry);
          setProfileSheetOpen(true);
        }}
      />
      <RelationshipSheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        products={products ?? []}
        editing={editing}
        defaultConsumerId={defaultConsumerId}
        defaultProviderId={defaultProviderId}
        onCreate={async ({ payload, idempotencyKey }) => {
          try {
            const result = await createRelationship.mutateAsync({ payload, idempotencyKey });
            const duplicate = readDuplicate(result);
            notifySuccess(duplicate ? "已存在同类关系，未新增记录" : "关系已登记");
            return null;
          } catch (err) {
            return handleFailure(err, notifyUnknown);
          }
        }}
        onUpdate={async ({ id, expectedRevision, payload, idempotencyKey }) => {
          try {
            await updateRelationship.mutateAsync({ id, expectedRevision, payload, idempotencyKey });
            notifySuccess("关系已更新");
            return null;
          } catch (err) {
            return handleFailure(err, notifyUnknown);
          }
        }}
        onRetire={async ({ id, expectedRevision, reason, idempotencyKey }) => {
          try {
            await retireRelationship.mutateAsync({ id, expectedRevision, reason, idempotencyKey });
            notifySuccess("关系已撤销（历史保留）");
            return null;
          } catch (err) {
            return handleFailure(err, notifyUnknown);
          }
        }}
      />
      <ProductProfileSheet
        open={profileSheetOpen}
        onOpenChange={setProfileSheetOpen}
        entry={profileEntry}
        saving={updateProfile.isPending}
        onSave={async ({ id, patch }) => {
          try {
            await updateProfile.mutateAsync({ id, patch });
            notifySuccess("产品资料已保存");
            return null;
          } catch (err) {
            // 失败原样回传给 Sheet：它保留草稿，由用户改后重试
            return err instanceof Error ? err.message : "保存失败，请重试";
          }
        }}
      />
    </>
  );
}

function readDuplicate(result: unknown): boolean {
  if (!result || typeof result !== "object" || !("duplicate" in result)) return false;
  const value = result.duplicate;
  return typeof value === "boolean" ? value : false;
}

/** 统一失败映射：分类交给 `classifyFailure`，未知结果单独提示，不宣称已回滚 */
function handleFailure(err: unknown, notifyUnknown: () => void): RelationshipFailure {
  const failure = classifyFailure(err);
  if (failure.kind === "unknown") notifyUnknown();
  return failure;
}
