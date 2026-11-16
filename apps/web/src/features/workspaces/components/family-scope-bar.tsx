"use client";

/**
 * 产品族范围条 —— 族 tabs + 族概览（spec §5.2）。
 *
 * 为什么是「概览条 + 紧凑表」而不是族卡片墙：族的作用是**筛选与归属**，
 * 用户真正要横向比较的是产品定位。把族做成大卡片会把产品挤出屏幕。
 * 概览只给四个数字（产品数 / 生态角色分布 / 族数 / 空间），不重复表格内容。
 *
 * 归档族仍然出现在 tabs 里（带「已归档」标记）：归档保留成员的 family_id，
 * 若把它从筛选器移除，这些产品就只能在「全部」里被找到——那是隐藏数据，不是归档语义。
 */

import { Archive } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { ProductFamily } from '../lib/model';

export const ALL_FAMILIES = '__all__';
export const NO_FAMILY = '__none__';

export interface FamilyTab {
  id: string;
  label: string;
  count: number;
  archived?: boolean;
}

/** 由产品归属统计出 tabs：全部 / 每个族（含空族）/ 未归族 */
export function buildFamilyTabs(
  families: ProductFamily[],
  products: ReadonlyArray<{ familyId: string | null }>,
): FamilyTab[] {
  const unfiled = products.filter((product) => !product.familyId).length;
  const counts = new Map<string, number>();
  for (const product of products) {
    if (!product.familyId) continue;
    counts.set(product.familyId, (counts.get(product.familyId) ?? 0) + 1);
  }
  // 族清单是权威来源（含尚无成员的族）；产品上出现的族 id 若清单里没有（旧数据），补一个占位
  const known = new Set(families.map((family) => family.id));
  const orphanTabs: FamilyTab[] = [...counts.keys()]
    .filter((id) => !known.has(id))
    .map((id) => ({ id, label: id, count: counts.get(id) ?? 0 }));

  return [
    { id: ALL_FAMILIES, label: '全部', count: products.length },
    ...families.map((family) => ({
      id: family.id,
      label: family.name,
      count: counts.get(family.id) ?? family.productCount,
      archived: family.status === 'archived',
    })),
    ...orphanTabs,
    ...(unfiled > 0 ? [{ id: NO_FAMILY, label: '未归族', count: unfiled }] : []),
  ];
}

/** 按族过滤（`ALL_FAMILIES` 不过滤；`NO_FAMILY` 只留未归族） */
export function filterByFamily<T extends { familyId: string | null }>(
  products: readonly T[],
  familyId: string,
): T[] {
  if (familyId === ALL_FAMILIES) return [...products];
  if (familyId === NO_FAMILY) return products.filter((product) => !product.familyId);
  return products.filter((product) => product.familyId === familyId);
}

/** 生态角色分布：按出现次数降序，同频按名称排序（顺序稳定，便于扫读与截图比对） */
export function roleDistribution(
  rows: ReadonlyArray<{ roles: string[] }>,
): Array<{ role: string; count: number }> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    for (const role of row.roles) counts.set(role, (counts.get(role) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([role, count]) => ({ role, count }))
    .sort((a, b) => b.count - a.count || a.role.localeCompare(b.role));
}

export function FamilyTabs({
  tabs,
  selected,
  onSelect,
}: {
  tabs: FamilyTab[];
  selected: string;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="按产品族筛选">
      {tabs.map((tab) => {
        const active = tab.id === selected;
        return (
          <button
            key={tab.id}
            type="button"
            aria-pressed={active}
            onClick={() => onSelect(tab.id)}
            className={cn(
              'inline-flex max-w-[220px] items-center gap-1 rounded-full border px-2.5 py-1 text-[13px] transition-colors',
              active
                ? 'border-[var(--xa-brand-border)] bg-[var(--xa-brand-soft)] font-semibold text-[var(--xa-brand)]'
                : 'text-[var(--xa-secondary)] hover:bg-[var(--xa-hover)]',
            )}
            title={tab.label}
          >
            <span className="min-w-0 truncate">{tab.label}</span>
            {tab.archived && <Archive className="h-3 w-3 shrink-0 opacity-70" aria-hidden />}
            <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
              {tab.count}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * 最近变更：只显示真实时间戳，缺数据就不显示（不编造日期）。
 *
 * 取法（spec §5.2「最近变更」）：选中族用族自身的 `updated_at`；「全部」与
 * 「未归族」用成员产品的 `updated_at` 最大值。族改名/归档也会刷新它，所以它表示
 * 「这个分类最近被动过」，而不是「成员最近被编辑」——两个口径不混写。
 */
export function latestChange(
  labels: { familyUpdatedAt?: string | null; productUpdatedAts?: readonly string[] },
): string | null {
  const candidates: string[] = [];
  if (labels.familyUpdatedAt) candidates.push(labels.familyUpdatedAt);
  for (const value of labels.productUpdatedAts ?? []) if (value) candidates.push(value);
  const valid = candidates
    .map((value) => ({ value, time: Date.parse(value) }))
    .filter((entry) => Number.isFinite(entry.time))
    .sort((a, b) => b.time - a.time);
  return valid[0]?.value ?? null;
}

/** 紧凑相对时间：一天内给「N 小时前」，更早给日期（不引入新依赖） */
export function formatChangedAt(iso: string | null, now = Date.now()): string | null {
  if (!iso) return null;
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return null;
  const diff = now - time;
  if (diff < 0) return null;
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < minute) return '刚刚';
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`;
  if (diff < day) return `${Math.floor(diff / hour)} 小时前`;
  if (diff < 7 * day) return `${Math.floor(diff / day)} 天前`;
  const date = new Date(time);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export interface FamilySummaryProps {
  familyLabel: string;
  shownCount: number;
  totalCount: number;
  roles: Array<{ role: string; count: number }>;
  familyCount: number;
  workspaceName: string;
  archived?: boolean;
  /** 最近变更时间（ISO）；null 表示无可信数据，此时不渲染该项 */
  changedAt?: string | null;
}

/** 族概览条：一行数字，不重复表格内容 */
export function FamilySummary({
  familyLabel,
  shownCount,
  totalCount,
  roles,
  familyCount,
  workspaceName,
  archived,
  changedAt,
}: FamilySummaryProps) {
  const topRoles = roles.slice(0, 4);
  const restRoles = roles.length - topRoles.length;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b bg-[var(--xa-subtle)] px-3 py-2 text-xs text-muted-foreground">
      <span className="flex items-center gap-1 font-medium text-foreground">
        {familyLabel}
        {archived && (
          <span className="rounded-full border px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground">
            已归档
          </span>
        )}
      </span>
      <span>
        产品 <b className="font-mono tabular-nums text-foreground">{shownCount}</b>
        {shownCount !== totalCount && <> / 空间内 {totalCount}</>}
      </span>
      <span>
        生态角色{' '}
        <b className="font-mono tabular-nums text-foreground">{roles.length}</b> 类
        {topRoles.length > 0 && (
          <span className="ml-1">
            （{topRoles.map((entry) => `${entry.role} ${entry.count}`).join(' · ')}
            {restRoles > 0 && ` · +${restRoles}`}）
          </span>
        )}
      </span>
      <span>
        族 <b className="font-mono tabular-nums text-foreground">{familyCount}</b> 个
      </span>
      {formatChangedAt(changedAt ?? null) && (
        <span title={changedAt ?? undefined}>
          最近变更 <b className="font-normal text-foreground">{formatChangedAt(changedAt ?? null)}</b>
        </span>
      )}
      <span className="ml-auto">
        工作空间 <b className="font-medium text-foreground">{workspaceName}</b>
      </span>
    </div>
  );
}
