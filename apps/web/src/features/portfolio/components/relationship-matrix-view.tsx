"use client";

/**
 * 关系矩阵视图（列表 / 矩阵 是同一集合的两个投影）。
 *
 * 交互约定来自设计 §5.1：
 * - 行 = 使用方，列 = 提供方，轴标题固定可见（sticky）；
 * - 单元格显示类型与数量，planned / retired 与 active 分开标注；
 * - 空白格 = **未登记**，不是「没有依赖」；对角线禁建（内部协作看模块目录）；
 * - 点格子 → 列出该对上的全部命中关系 → 复用既有 Sheet 查看/维护；
 * - 空白格 → 提供双方预填的登记入口（仍然只写同一个关系存储）。
 *
 * 窄屏：矩阵在自身容器内横向滚动，不撑破文档宽度。
 */

import { useEffect, useMemo, useRef } from "react";
import { Info } from "lucide-react";
import {
  Badge,
  Button,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@x-cartographer/ui";
import type { Product, ProductRelationshipView } from "@x-cartographer/shared";
import {
  KIND_OPTIONS,
  PROVENANCE_LABEL,
  STATUS_LABEL,
} from "../lib/relationship-form";
import {
  buildRelationshipMatrix,
  cellState,
  cellStatusLabel,
  isDiagonalCell,
  type MatrixCell,
  type MatrixCellState,
} from "../lib/relationship-matrix";
import { statusBadgeClass } from "./relationship-sheet";

/** 集合 Sheet 关闭后要接续执行的模态动作（避免两个 Sheet 同时打开争焦点） */
type PendingAction =
  | { type: "open"; relationship: ProductRelationshipView }
  | { type: "create"; consumerId: string; providerId: string };

export interface RelationshipMatrixViewProps {
  /** 已筛选后的关系集合（与列表同一份） */
  relationships: readonly ProductRelationshipView[];
  /**
   * 全量关系集合（筛选前）。只用于判断空白格是「未登记」还是「当前筛选无匹配」，
   * 不参与计数展示——否则默认 active 筛选下，仅有 planned 的关系会被说成「未登记」。
   */
  allRelationships: readonly ProductRelationshipView[];
  products: readonly Product[];
  onOpenRelationship: (relationship: ProductRelationshipView) => void;
  /** 空白格登记：双方预填 */
  onCreateBetween: (consumerId: string, providerId: string) => void;
  /** 当前展开的单元格（受控，便于切换视图时保持） */
  focus?: { consumerId: string; providerId: string } | null;
  onFocusChange: (next: { consumerId: string; providerId: string } | null) => void;
}

export function RelationshipMatrixView({
  relationships,
  allRelationships,
  products,
  onOpenRelationship,
  onCreateBetween,
  focus,
  onFocusChange,
}: RelationshipMatrixViewProps) {
  const matrix = useMemo(
    () => buildRelationshipMatrix(relationships, products, allRelationships),
    [relationships, products, allRelationships],
  );

  const focused = useMemo(() => {
    if (!focus) return null;
    const summary = matrix.cells.get(`${focus.consumerId}\u0000${focus.providerId}`);
    return { focus, summary, state: cellState(matrix, focus.consumerId, focus.providerId) };
  }, [focus, matrix]);

  /**
   * 从集合 Sheet 里继续打开另一个模态（关系详情 / 登记表单）时的交接动作。
   *
   * 直接同时打开会让两个 Sheet 争焦点，所以顺序固定：先关闭集合 Sheet，
   * 待其关闭提交后再执行待办动作。待办只存一次，执行后清空。
   */
  const pending = useRef<PendingAction | null>(null);
  useEffect(() => {
    if (focus || !pending.current) return;
    const action = pending.current;
    pending.current = null;
    if (action.type === "open") onOpenRelationship(action.relationship);
    else onCreateBetween(action.consumerId, action.providerId);
  }, [focus, onOpenRelationship, onCreateBetween]);

  const handOff = (action: PendingAction) => {
    pending.current = action;
    onFocusChange(null);
  };

  return (
    <div className="space-y-3">
      <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>
          行 = 使用方，列 = 提供方。空白格表示<strong className="font-medium">未登记</strong>，不等于没有依赖；
          对角线不建关系（同一产品内部的协作看模块目录）。
        </span>
      </p>

      <p className="text-xs text-muted-foreground sm:hidden">横向滑动表格可查看其余提供方（行标题保持可见）。</p>

      {matrix.consumers.length === 0 ? (
        <p className="px-3 py-8 text-center text-[13px] text-muted-foreground">还没有产品，无法绘制矩阵。</p>
      ) : (
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="border-collapse text-[13px]">
            <thead>
              <tr>
                <th
                  scope="col"
                  className="sticky left-0 top-0 z-30 min-w-[150px] border-b border-r border-border bg-[var(--xa-subtle)] px-3 py-2 text-left text-xs font-medium text-muted-foreground"
                >
                  使用方 ＼ 提供方
                </th>
                {matrix.providers.map((provider) => (
                  <th
                    key={provider.id}
                    scope="col"
                    className="sticky top-0 z-20 min-w-[120px] border-b border-border bg-[var(--xa-subtle)] px-3 py-2 text-left text-xs font-medium"
                  >
                    <span className="block max-w-[160px] truncate" title={`${provider.name}（${provider.id}）`}>
                      {provider.name}
                    </span>
                    <span className="block font-mono text-[10px] text-muted-foreground">{provider.id}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {matrix.consumers.map((consumer) => (
                <tr key={consumer.id}>
                  <th
                    scope="row"
                    className="sticky left-0 z-10 min-w-[150px] border-b border-r border-border bg-[var(--xa-surface)] px-3 py-2 text-left text-[13px] font-medium"
                  >
                    <span className="block max-w-[180px] truncate" title={`${consumer.name}（${consumer.id}）`}>
                      {consumer.name}
                    </span>
                    <span className="block font-mono text-[10px] text-muted-foreground">{consumer.id}</span>
                  </th>
                  {matrix.providers.map((provider) => (
                    <MatrixCell
                      key={provider.id}
                      consumer={consumer}
                      provider={provider}
                      summary={matrix.cells.get(`${consumer.id}\u0000${provider.id}`)}
                      state={cellState(matrix, consumer.id, provider.id)}
                      onCreateBetween={onCreateBetween}
                      onFocusChange={onFocusChange}
                      focused={
                        focus?.consumerId === consumer.id && focus?.providerId === provider.id
                      }
                    />
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* 集合详情用 Sheet（AGENTS「详情统一用 Sheet」+ 设计 §5.1「选择单元格打开 Sheet」） */}
      <Sheet
        open={Boolean(focused)}
        onOpenChange={(open) => {
          if (!open) onFocusChange(null);
        }}
      >
        <SheetContent
          side="right"
          className="flex h-full max-h-[100dvh] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
        >
          {focused && (
            <CellDetailSheet
              consumerName={nameOf(matrix.consumers, focused.focus.consumerId)}
              providerName={nameOf(matrix.providers, focused.focus.providerId)}
              summary={focused.summary}
              state={focused.state}
              onOpenRelationship={(relationship) => handOff({ type: "open", relationship })}
              onCreateBetween={() =>
                handOff({
                  type: "create",
                  consumerId: focused.focus.consumerId,
                  providerId: focused.focus.providerId,
                })
              }
              onClose={() => onFocusChange(null)}
            />
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}

function MatrixCell({
  consumer,
  provider,
  summary,
  state,
  focused,
  onCreateBetween,
  onFocusChange,
}: {
  consumer: { id: string; name: string };
  provider: { id: string; name: string };
  summary: MatrixCell | undefined;
  state: MatrixCellState;
  focused: boolean;
  onCreateBetween: (consumerId: string, providerId: string) => void;
  onFocusChange: (next: { consumerId: string; providerId: string } | null) => void;
}) {
  const diagonal = isDiagonalCell(consumer.id, provider.id);

  if (diagonal) {
    // 对角线：不提供登记入口，说明去看模块目录
    return (
      <td className="border-b border-border bg-[var(--xa-subtle)] px-2 py-2 text-center align-middle">
        <span className="text-[11px] text-muted-foreground" title="同一产品内部协作看模块目录">
          — 内部
        </span>
      </td>
    );
  }
  if (!summary) {
    /**
     * 空白格有两种事实，不能一律说「未登记」（那会是错误结论）：
     * - 全量集合里有该对记录、被当前筛选隐藏 → 「筛选无匹配」
     * - 全量集合里也没有 → 「未登记」
     * 两者都可从这里预填双方登记；都不代表「没有依赖」。
     */
    const filteredOut = state === "filtered-out";
    return (
      <td className="border-b border-border px-1 py-1 text-center align-middle">
        <button
          type="button"
          className={`w-full rounded px-2 py-1.5 text-[11px] hover:bg-[var(--xa-hover)] ${
            filteredOut ? "text-[var(--xa-warning)]" : "text-muted-foreground"
          } hover:text-foreground`}
          aria-label={
            filteredOut
              ? `${consumer.name} → ${provider.name} 当前筛选无匹配，查看原因`
              : `${consumer.name} → ${provider.name} 未登记，登记关系`
          }
          /**
           * 两种空态行为不同：
           * - 筛选无匹配：**有**登记关系只是被筛掉 → 打开集合 Sheet 说明原因（不能直接进登记，
           *   那会诱导重复创建）；
           * - 未登记：直接预填双方进入登记。
           */
          onClick={() =>
            filteredOut
              ? onFocusChange({ consumerId: consumer.id, providerId: provider.id })
              : onCreateBetween(consumer.id, provider.id)
          }
        >
          {filteredOut ? "筛选无匹配" : "未登记"}
        </button>
      </td>
    );
  }
  return (
    <td className="border-b border-border px-1 py-1 align-middle">
      <button
        type="button"
        className={`w-full rounded px-2 py-1.5 text-left hover:bg-[var(--xa-hover)] ${
          focused ? "ring-1 ring-[var(--xa-brand-border)]" : ""
        }`}
        aria-label={`${consumer.name} → ${provider.name}：${summary.total} 条关系`}
        onClick={() => onFocusChange({ consumerId: consumer.id, providerId: provider.id })}
      >
        <span className="block text-[12px] font-medium">{summary.byKind.map(kindLabel).join(" / ")}</span>
        {/* 状态必须显式区分：计划/已撤销不能看起来像当前使用 */}
        <span className="mt-0.5 block text-[10px] text-muted-foreground">{cellStatusLabel(summary)}</span>
      </button>
    </td>
  );
}

/**
 * 单元格详情 Sheet：列出该对产品在当前筛选下的全部命中关系。
 *
 * 结构与关系 Sheet 一致：标题与底部操作固定，正文单独滚动——窄屏长列表时
 * 关闭/登记入口不会滚出视口。
 */
function CellDetailSheet({
  consumerName,
  providerName,
  summary,
  state,
  onOpenRelationship,
  onCreateBetween,
  onClose,
}: {
  consumerName: string;
  providerName: string;
  summary: MatrixCell | undefined;
  state: MatrixCellState;
  onOpenRelationship: (relationship: ProductRelationshipView) => void;
  onCreateBetween: () => void;
  onClose: () => void;
}) {
  return (
    <>
      <SheetHeader className="shrink-0 border-b border-border px-5 py-4">
        <SheetTitle className="text-base">
          {consumerName} → {providerName}
        </SheetTitle>
        <SheetDescription className="text-[13px] text-muted-foreground">
          {summary
            ? `这一对产品当前筛选下有 ${summary.total} 条关系；选择一条查看或维护。`
            : state === "filtered-out"
              ? "有已登记关系，但当前筛选没有命中。"
              : "当前没有已登记关系（未登记不等于没有依赖）。"}
        </SheetDescription>
      </SheetHeader>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {summary ? (
          <ul className="space-y-1.5">
            {summary.relationships.map((relationship) => (
              <li key={relationship.id}>
                <button
                  type="button"
                  className="flex w-full flex-wrap items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] hover:bg-[var(--xa-hover)]"
                  onClick={() => onOpenRelationship(relationship)}
                >
                  <span className="font-medium">{relationship.name}</span>
                  <Badge variant="outline">
                    {KIND_OPTIONS.find((k) => k.value === relationship.kind)?.label}
                  </Badge>
                  {/* 计划/已撤销与当前使用分开呈现 */}
                  <Badge variant="outline" className={statusBadgeClass(relationship.status)}>
                    {STATUS_LABEL[relationship.status]}
                  </Badge>
                  <span className="text-xs text-muted-foreground">
                    {PROVENANCE_LABEL[relationship.provenance]} · 修订 {relationship.revision} ·{" "}
                    {relationship.id}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[13px] text-muted-foreground">
            {state === "filtered-out"
              ? "这一对产品有已登记关系，但当前筛选没有命中；这对产品并非未登记。"
              : "这一对产品当前没有已登记关系（未登记），但未登记不等于没有依赖。"}
          </p>
        )}
      </div>

      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
        <Button size="sm" variant="ghost" onClick={onClose}>
          关闭
        </Button>
        <Button size="sm" variant="outline" onClick={onCreateBetween}>
          登记关系
        </Button>
      </div>
    </>
  );
}

function kindLabel(entry: { kind: ProductRelationshipView["kind"]; count: number }): string {
  const label = KIND_OPTIONS.find((k) => k.value === entry.kind)?.label ?? entry.kind;
  return entry.count > 1 ? `${label} ×${entry.count}` : label;
}

function nameOf(axis: readonly { id: string; name: string }[], id: string): string {
  return axis.find((p) => p.id === id)?.name ?? id;
}
