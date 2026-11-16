"use client";

/**
 * 变更前复核路由容器 — TASK-1224。
 *
 * 只做「读 hook → 只读页面」的装配：本页没有写操作，因此没有 mutation、没有 Sheet、
 * 没有幂等键状态。把产品名一起取来只为标题可读（取不到时退回产品 ID，不阻塞复核）。
 */

import { useParams } from "@tanstack/react-router";
import { useProduct } from "@/lib/api/hooks";
import { ProductConsumersPage } from "../components/product-consumers-page";
import { useProductConsumers } from "../lib/use-product-consumers";

export function ProductConsumersPageContainer() {
  const { productId } = useParams({ strict: false });
  const id = productId ?? "";
  // 产品名仅用于标题：取不到不影响复核本身
  const { data: product } = useProduct(productId);
  const { data, isLoading, error, refetch, isRefetching } = useProductConsumers(productId);

  const productName = product && "name" in product && typeof product.name === "string" ? product.name : undefined;

  return (
    <ProductConsumersPage
      productId={id}
      productName={productName}
      data={data}
      isLoading={isLoading}
      error={error instanceof Error ? error : null}
      isRefetching={isRefetching}
      onRetry={() => void refetch()}
    />
  );
}
