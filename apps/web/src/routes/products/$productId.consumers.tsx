import { ProductConsumersPageContainer } from "@/features/product-consumers";

/**
 * 变更前复核（/products/$productId/consumers）— TASK-1224，US-435。
 *
 * 只读页：从**提供方**视角列出谁登记了使用本产品。与 /relationships
 * （关系集合的双向维护视图）是不同的页面——这里回答「改这个能力前要复核谁」，
 * 不提供登记/编辑入口，也不复用关系 Sheet。
 */
export function ProductConsumersRoutePage() {
  return <ProductConsumersPageContainer />;
}
