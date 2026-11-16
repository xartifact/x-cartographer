"use client";

/**
 * 产品组合（/portfolio）—— 切片 B 的关系列表。
 *
 * 为什么是独立全局页：产品组合是跨产品的比较视图，不属于任一产品的模块或故事地图
 * （设计 §5.1）。因此它不依赖「当前产品」，未选择产品时也能访问——
 * 藏在 ProductSwitcher 后面（会返回 null）会让入口在无产品上下文时消失。
 *
 * 三个视图共用同一筛选与产品集合：
 * - **产品目录**（默认）：五列固定资料表，点行打开资料 Sheet（US-456）；
 * - **关系列表**：已筛选关系集合；
 * - **关系矩阵**：同一集合的行列投影。
 * 切换视图只是渲染开关，不卸载筛选状态（filters/search 都在本组件里）。
 *
 * 「变更前复核」是单产品页的独立入口（/products/:id/consumers），不在本工作区。
 */

import { useMemo, useState } from "react";
import { ArrowDownLeft, ArrowUpRight, Plus, RefreshCw, Search } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Input,
  Label,
} from "@x-cartographer/ui";
import type {
  Product,
  ProductProfileDirectoryEntry,
  ProductRelationshipView,
} from "@x-cartographer/shared";
import { useProducts } from "@/lib/api/hooks";
import {
  EMPTY_FILTERS,
  KIND_OPTIONS,
  PROVENANCE_LABEL,
  STATUS_LABEL,
  filterRelationships,
  hasActiveFilters,
  type RelationshipFilters,
} from "../lib/relationship-form";
import { useAllRelationships } from "../lib/use-relationships";
import { ProductDirectoryView } from "./product-directory-view";
import { RelationshipMatrixView } from "./relationship-matrix-view";
// 状态徽章样式与详情 Sheet 共用一处定义
import { statusBadgeClass } from "./relationship-sheet";

export interface PortfolioPageProps {
  /** 单产品入口：限制到该产品视角（使用的能力 / 提供给其他产品） */
  scopeProductId?: string;
  scopeSide?: "all" | "consuming" | "providing";
  onOpenDetail: (relationship: ProductRelationshipView) => void;
  onCreate: () => void;
  /** 矩阵空白格：按该对产品预填登记 */
  onCreateBetween?: (consumerId: string, providerId: string) => void;
  /** 产品目录：点行打开资料 Sheet（US-456）；缺省时不响应点击，页面仍可独立渲染 */
  onOpenProfile?: (entry: ProductProfileDirectoryEntry) => void;
  /** 产品目录数据与状态；由容器注入 */
  directory?: {
    entries: ProductProfileDirectoryEntry[] | undefined;
    isLoading: boolean;
    error: Error | null;
    isRefetching: boolean;
    onRetry: () => void;
  };
}

export function PortfolioPage({
  scopeProductId,
  scopeSide = "all",
  onOpenDetail,
  onCreate,
  onCreateBetween,
  onOpenProfile,
  directory,
}: PortfolioPageProps) {
  const { data: products = [] } = useProducts();
  const { data: relationships, isLoading, error, refetch, isRefetching } = useAllRelationships();
  const [filters, setFilters] = useState<RelationshipFilters>({
    ...EMPTY_FILTERS,
    productId: scopeProductId ?? "",
    // 设计要求：默认只看「当前使用」。用户可显式切到「全部」或计划/已撤销。
    status: "active",
  });
  const [search, setSearch] = useState("");
  /**
   * 三个视图共用同一份筛选与搜索：view 只是渲染开关，切换时不重置
   * filters/search（它们都是本组件状态，视图分支不卸载它们）。
   *
   * 产品目录是默认视图（US-456：组合预览先看「有哪些产品、各自定位」，
   * 再看关系）。它消费独立聚合端点，与关系集合互不依赖。
   */
  const [view, setView] = useState<"directory" | "list" | "matrix">("directory");
  const [matrixFocus, setMatrixFocus] = useState<{ consumerId: string; providerId: string } | null>(null);

  const rows = useMemo(() => relationships ?? [], [relationships]);
  const productList = products as Product[];

  const visible = useMemo(() => {
    const scoped = filterRelationships(rows, filters);
    // 单产品入口的「使用的能力 / 提供给其他产品」是同一集合的两个视角
    const sided =
      scopeSide === "consuming"
        ? scoped.filter((r) => r.consumer_product_id === (scopeProductId ?? filters.productId))
        : scopeSide === "providing"
          ? scoped.filter((r) => r.provider_product_id === (scopeProductId ?? filters.productId))
          : scoped;
    const q = search.trim().toLowerCase();
    if (!q) return sided;
    return sided.filter((r) =>
      [r.name, r.basis, r.description, nameOf(productList, r.consumer_product_id), nameOf(productList, r.provider_product_id)]
        .join(" ")
        .toLowerCase()
        .includes(q),
    );
  }, [rows, filters, search, scopeSide, scopeProductId, productList]);

  /**
   * 「空」与「筛选后为空」必须区分。默认 status=active 是初始视图而非用户筛选，
   * 故只统计：偏离默认状态、其他筛选生效、或有关键词。
   */
  const anyFilter =
    filters.status !== "active" || hasActiveFilters({ ...filters, status: "" }) || search.trim().length > 0;

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">产品组合</h1>
          <p className="mt-1 max-w-2xl text-[13px] text-muted-foreground">
            产品目录按五列比较定位与命名；关系列表/矩阵看能力供需（使用方 → 提供方）。
            仅覆盖已登记资料与关系，「未登记」「未填写」都不等于没有。
          </p>
        </div>
        {/* 窄屏必须换行：这一行含三个视图切换 + 刷新 + 登记，390px 下不换行会撑破文档 */}
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="视图" className="flex flex-wrap rounded-md border border-border p-0.5">
            <Button
              size="sm"
              variant={view === "directory" ? "secondary" : "ghost"}
              aria-pressed={view === "directory"}
              onClick={() => setView("directory")}
            >
              产品目录
            </Button>
            <Button
              size="sm"
              variant={view === "list" ? "secondary" : "ghost"}
              aria-pressed={view === "list"}
              onClick={() => setView("list")}
            >
              关系列表
            </Button>
            <Button
              size="sm"
              variant={view === "matrix" ? "secondary" : "ghost"}
              aria-pressed={view === "matrix"}
              onClick={() => setView("matrix")}
            >
              关系矩阵
            </Button>
          </div>
          <Button variant="outline" size="sm" onClick={() => void refetch()} disabled={isLoading || isRefetching}>
            <RefreshCw className={isRefetching ? "h-4 w-4 animate-spin" : "h-4 w-4"} />
            刷新
          </Button>
          <Button size="sm" onClick={onCreate}>
            <Plus className="h-4 w-4" />
            登记关系
          </Button>
        </div>
      </header>

      <div className="mt-5 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1">
          {/* 与右侧 SelectField 的 label 行对齐：搜索框也占一行 label 高度 */}
          <Label htmlFor="filter-search" className="text-xs text-muted-foreground">
            搜索
          </Label>
          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              id="filter-search"
              aria-label="搜索关系"
              className="h-9 pl-8"
              placeholder="搜索名称 / 依据 / 产品"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>
        <SelectField label="产品" htmlFor="filter-product">
          <select
            id="filter-product"
            className={SELECT_CLASS}
            value={filters.productId}
            onChange={(e) => setFilters({ ...filters, productId: e.target.value })}
          >
            <option value="">全部产品</option>
            {productList.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </SelectField>
        <SelectField label="能力类型" htmlFor="filter-kind">
          <select
            id="filter-kind"
            className={SELECT_CLASS}
            value={filters.kind}
            onChange={(e) => setFilters({ ...filters, kind: e.target.value as RelationshipFilters["kind"] })}
          >
            <option value="">全部类型</option>
            {KIND_OPTIONS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </select>
        </SelectField>
        <div className="grid grid-cols-2 gap-2">
          <SelectField label="状态" htmlFor="filter-status">
            <select
              id="filter-status"
              className={SELECT_CLASS}
              value={filters.status}
              onChange={(e) => setFilters({ ...filters, status: e.target.value as RelationshipFilters["status"] })}
            >
              <option value="">全部状态</option>
              <option value="active">当前使用</option>
              <option value="planned">计划</option>
              <option value="retired">已撤销</option>
            </select>
          </SelectField>
          <SelectField label="来源" htmlFor="filter-provenance">
            <select
              id="filter-provenance"
              className={SELECT_CLASS}
              value={filters.provenance}
              onChange={(e) =>
                setFilters({ ...filters, provenance: e.target.value as RelationshipFilters["provenance"] })
              }
            >
              <option value="">全部来源</option>
              {Object.entries(PROVENANCE_LABEL).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </SelectField>
        </div>
      </div>

      <Card className="mt-4">
        <CardContent className="p-0">
          {view === "directory" ? (
            /**
             * 产品目录走独立聚合端点，与关系读取互不依赖：关系加载中/失败都不该
             * 让目录变空或报错（反之亦然）。因此它在最前面单独分流。
             */
            <ProductDirectoryView
              entries={directory?.entries}
              isLoading={directory?.isLoading ?? true}
              error={directory?.error ?? null}
              isRefetching={directory?.isRefetching ?? false}
              onRetry={() => directory?.onRetry()}
              onOpenProfile={(entry) => onOpenProfile?.(entry)}
            />
          ) : isLoading ? (
            <StateBlock title="正在读取关系…" detail="首次加载会拉取全部已登记关系。" />
          ) : error ? (
            <StateBlock
              tone="error"
              title="关系读取失败"
              detail={`${error instanceof Error ? error.message : "请求失败"}。失败不等于「没有依赖」。`}
              action={
                <Button size="sm" variant="outline" onClick={() => void refetch()}>
                  重试
                </Button>
              }
            />
          ) : view === "matrix" ? (
            /**
             * 矩阵用**同一份已筛选集合**绘制：无关系产品也要出现（空白格＝未登记），
             * 因此这里不套用「没有关系」空态——那会把「未登记」误讲成「无依赖」。
             */
            <div className="space-y-2 p-3">
              {visible.length === 0 && (
                <p className="text-xs text-muted-foreground">
                  {anyFilter
                    ? "当前筛选没有匹配关系；格中标「筛选无匹配」的表示有登记但被筛掉，其余表示未登记——两者都不代表没有依赖。"
                    : "还没有登记任何关系；下方空白格表示未登记，不代表没有依赖。"}
                </p>
              )}
              <RelationshipMatrixView
                relationships={visible}
                // 全量集合（筛选前）用于区分「未登记」与「当前筛选无匹配」；
                // 列表分支不消费它，列表过滤逻辑保持不变。
                allRelationships={rows}
                products={productList}
                onOpenRelationship={onOpenDetail}
                // 空格登记直接交接给上层打开登记 Sheet：
                // 不在这里额外置 matrixFocus，否则集合 Sheet 与登记 Sheet 会同时打开
                onCreateBetween={(consumerId, providerId) => {
                  setMatrixFocus(null);
                  onCreateBetween?.(consumerId, providerId);
                }}
                focus={matrixFocus}
                onFocusChange={setMatrixFocus}
              />
            </div>
          ) : visible.length === 0 ? (
            anyFilter ? (
              <StateBlock
                title="当前筛选没有匹配关系"
                detail="这是筛选结果为空，不代表产品之间没有依赖。"
                action={
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setFilters({ ...EMPTY_FILTERS, productId: scopeProductId ?? "", status: "active" });
                      setSearch("");
                    }}
                  >
                    清除筛选
                  </Button>
                }
              />
            ) : (
              <StateBlock
                title="还没有登记任何关系"
                detail="空白表示「未登记」，不等于没有依赖。登记第一条关系后即可在此审阅。"
                action={
                  <Button size="sm" onClick={onCreate}>
                    登记关系
                  </Button>
                }
              />
            )
          ) : (
            <div className="overflow-x-auto">
              <table aria-label="关系列表" className="w-full min-w-[720px] text-[13px]">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted-foreground">
                    <th className="px-3 py-2 font-medium">使用方 → 提供方</th>
                    <th className="px-3 py-2 font-medium">协作</th>
                    <th className="px-3 py-2 font-medium">状态</th>
                    <th className="px-3 py-2 font-medium">来源</th>
                    <th className="px-3 py-2 font-medium">修订</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((row) => (
                    <tr
                      key={row.id}
                      className="cursor-pointer border-b border-border/60 last:border-0 hover:bg-[var(--xa-hover)]"
                      onClick={() => onOpenDetail(row)}
                    >
                      <td className="px-3 py-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium">{nameOf(productList, row.consumer_product_id)}</span>
                          <ArrowRightMark />
                          <span className="font-medium">{nameOf(productList, row.provider_product_id)}</span>
                        </div>
                        <p className="mt-0.5 font-mono text-xs text-muted-foreground">{row.id}</p>
                      </td>
                      <td className="px-3 py-2">
                        <p>{row.name}</p>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {KIND_OPTIONS.find((k) => k.value === row.kind)?.label}
                        </p>
                      </td>
                      <td className="px-3 py-2">
                        {/* 状态是运营信息，不是操作入口：用安静语义色，
                            品牌色（Badge default）只留给主操作与选中导航 */}
                        <Badge variant="outline" className={statusBadgeClass(row.status)}>
                          {STATUS_LABEL[row.status]}
                        </Badge>
                      </td>
                      <td className="px-3 py-2 text-muted-foreground">{PROVENANCE_LABEL[row.provenance]}</td>
                      <td className="px-3 py-2 font-mono text-xs">{row.revision}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {scopeProductId && (
        <p className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
          {scopeSide === "consuming" ? (
            <>
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden /> 本产品作为使用方（使用的能力）
            </>
          ) : scopeSide === "providing" ? (
            <>
              <ArrowDownLeft className="h-3.5 w-3.5" aria-hidden /> 本产品作为提供方（提供给其他产品）
            </>
          ) : (
            <>本产品相关的全部已登记关系</>
          )}
        </p>
      )}
    </div>
  );
}

const SELECT_CLASS =
  "h-9 w-full rounded-md border border-[var(--xa-control-border)] bg-background px-2 text-[13px]";

function SelectField({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={htmlFor} className="text-xs text-muted-foreground">
        {label}
      </Label>
      {children}
    </div>
  );
}

function ArrowRightMark() {
  return <span aria-hidden className="text-muted-foreground">→</span>;
}

/**
 * 状态块：加载 / 空 / 筛选空 / 失败必须**可区分**。
 * 复用同一组件的不同 tone 与文案，避免"失败"被渲染成"无依赖"。
 */
function StateBlock({
  title,
  detail,
  action,
  tone = "muted",
}: {
  title: string;
  detail: string;
  action?: React.ReactNode;
  tone?: "muted" | "error";
}) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
      <p className={tone === "error" ? "text-[13px] font-medium text-destructive" : "text-[13px] font-medium"}>
        {title}
      </p>
      <p className="max-w-md text-xs text-muted-foreground">{detail}</p>
      {action}
    </div>
  );
}

function nameOf(products: readonly Product[], id: string): string {
  return products.find((p) => p.id === id)?.name ?? id;
}
