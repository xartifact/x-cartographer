import { PortfolioPageContainer } from "@/features/portfolio";

/**
 * 产品组合（全局入口，/portfolio）
 *
 * 刻意**不**挂在 /products/$productId 之下：产品组合是跨产品的比较视图，
 * 不属于任一产品的模块或故事地图；且不能依赖「当前产品」——
 * 未选择产品时也必须能进入（ProductSwitcher 在无产品时返回 null）。
 */
export function PortfolioRoutePage() {
  return <PortfolioPageContainer />;
}
