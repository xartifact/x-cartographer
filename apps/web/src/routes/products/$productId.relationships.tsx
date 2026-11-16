import { useParams, useSearch } from "@tanstack/react-router";
import { PortfolioPageContainer } from "@/features/portfolio";

/**
 * 单产品双向入口（/products/$productId/relationships）
 *
 * 「使用的能力」与「提供给其他产品」是同一关系集合的两个视角，
 * 复用产品组合的列表与 Sheet（不做第二套 UI）。
 * 视角用 query 参数 `side=consuming|providing` 表达，可直接分享链接。
 */
export function ProductRelationshipsRoutePage() {
  const { productId } = useParams({ strict: false });
  const search = useSearch({ strict: false }) as { side?: string };
  const side = search.side === "providing" ? "providing" : search.side === "consuming" ? "consuming" : "all";
  return <PortfolioPageContainer scopeProductId={productId} scopeSide={side} />;
}
