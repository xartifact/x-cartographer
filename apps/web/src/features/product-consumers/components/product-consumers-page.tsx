"use client";

/**
 * 变更前复核页 — TASK-1224（US-435 人类侧），设计 §5.3。
 *
 * 布局选择：这是「一次查询 → 审阅若干候选使用方」的只读任务，不是反复编辑的工作台，
 * 因此用页面内分组列表而不是 Sheet/表格：每组的解释（因哪条关系被列入）必须与产品
 * 名称同时可见，塞进抽屉会让复核者反复开关。
 *
 * 三条不可越界的产品纪律（对应 US-435 验收标准）：
 * 1. **只一跳**：不推导传递影响，页面不提供「继续查下游」的暗示；
 * 2. **只覆盖已登记关系**：空结果写成「登记范围内无匹配」，绝不写「无影响」；
 * 3. **候选而非结论**：服务端只做确定性筛选，语义裁决需人或外部 Agent 核对。
 *
 * active 与 planned 是两组独立信息：同一产品可以两组都出现（它当前在用，同时还有
 * 另一条计划采用的关系）。因此两组分别计数，**不加总成唯一产品数**——相加会把
 * 同一产品算两次，读者会误以为登记了重复数据。
 */

import { Link } from "@tanstack/react-router";
import { AlertTriangle, Info, RefreshCw } from "lucide-react";
import { Badge, Button, Card, CardContent } from "@x-cartographer/ui";
import { KIND_LABEL, PROVENANCE_LABEL, STATUS_LABEL } from "../lib/labels";
import type { ConsumerGroup, ConsumerRelationship, ProductConsumersView } from "../lib/use-product-consumers";

export interface ProductConsumersPageProps {
  productId: string;
  productName?: string;
  data: ProductConsumersView | undefined;
  isLoading: boolean;
  /** 读取失败：与「空结果」必须分流 */
  error: Error | null;
  isRefetching: boolean;
  onRetry: () => void;
}

export function ProductConsumersPage({
  productId,
  productName,
  data,
  isLoading,
  error,
  isRefetching,
  onRetry,
}: ProductConsumersPageProps) {
  const activeGroups = data?.consumers ?? [];
  const plannedGroups = data?.plannedConsumers ?? [];
  const label = productName || productId;

  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6 sm:px-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight">变更前复核</h1>
          <p className="mt-1 max-w-2xl text-[13px] text-muted-foreground">
            在改动 <span className="font-medium text-foreground">{label}</span> 提供的能力前，
            先看谁登记了使用它。结果只是<strong className="font-medium text-foreground">候选复核对象</strong>，
            不是影响结论。
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={onRetry} disabled={isLoading || isRefetching}>
          <RefreshCw className={isRefetching ? "h-4 w-4 animate-spin" : "h-4 w-4"} />
          刷新
        </Button>
        {/* 关系阅读出口：合法既有路由（?side=providing），本页不改旧页行为 */}
        <Link
          to="/products/$productId/relationships"
          params={{ productId }}
          search={{ side: "providing" }}
          className="text-xs text-muted-foreground underline-offset-4 hover:underline"
        >
          查看提供给其他产品的关系
        </Link>
      </header>

      <ScopeNotice depth={data?.depth ?? 1} note={data?.note} />

      {isLoading ? (
        <StateBlock title="正在读取直接使用方…" detail="只查一跳已登记关系，不会递归推导传递影响。" />
      ) : error ? (
        <StateBlock
          tone="error"
          title="直接使用方读取失败"
          detail={`${error.message}。读取失败不等于「没有使用方」。`}
          action={
            <Button size="sm" variant="outline" onClick={onRetry} disabled={isRefetching}>
              重试
            </Button>
          }
        />
      ) : (
        <div className="mt-4 space-y-4">
          <GroupSection
            title="当前使用方（候选受影响产品）"
            count={activeGroups.length}
            groups={activeGroups}
            emptyHint="登记范围内没有声明当前使用本产品的产品。这不代表无影响：未登记的协作不在这套数据里。"
          />
          <GroupSection
            title="计划采用方"
            count={plannedGroups.length}
            groups={plannedGroups}
            tone="planned"
            emptyHint="登记范围内没有计划采用本产品能力的记录。计划记录不代表当前已采用。"
          />
        </div>
      )}

      <footer className="mt-6 space-y-2 rounded-lg border border-border bg-[var(--xa-subtle)] p-3 text-xs text-muted-foreground">
        <p>
          <strong className="font-medium text-foreground">只查一跳</strong>：不含间接依赖；本页不会修改任何产品关系、
          不会通知使用方、不会创建任务或改其他产品故事与版本。
        </p>
        <p>
          同一产品可以同时出现在两组：它当前在使用本产品，另有一条计划采用的关系。两组分别计数，
          <strong className="font-medium text-foreground">不要相加当作唯一产品数</strong>。
        </p>
        {data?.queriedAt && <p>查询时间：{formatTime(data.queriedAt)}</p>}
      </footer>
    </div>
  );
}

/** 覆盖边界：始终显示，空结果时它承担「不是无影响」的解释责任 */
function ScopeNotice({ depth, note }: { depth: number; note?: string }) {
  return (
    <div
      role="note"
      className="mt-4 flex items-start gap-2 rounded-lg border border-border bg-[var(--xa-subtle)] p-3 text-xs text-muted-foreground"
    >
      <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <p>
        <span className="font-medium text-foreground">范围：一跳（depth={depth}）、仅已登记关系。</span>{' '}
        {note ?? "仅覆盖已登记关系；未登记不等于不存在依赖，空结果不代表无影响。"}
      </p>
    </div>
  );
}

interface GroupSectionProps {
  title: string;
  count: number;
  groups: ConsumerGroup[];
  emptyHint: string;
  tone?: "active" | "planned";
}

function GroupSection({ title, count, groups, emptyHint, tone = "active" }: GroupSectionProps) {
  return (
    <Card>
      <CardContent className="p-0">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <h2 className="text-sm font-medium">{title}</h2>
          {/* 计数按组：两组分别统计，不做唯一产品合计 */}
          <Badge variant="outline" className="font-mono text-xs">
            {count} 个使用方
          </Badge>
        </div>
        {groups.length === 0 ? (
          <p className="px-4 py-8 text-center text-xs text-muted-foreground">{emptyHint}</p>
        ) : (
          <ul className="divide-y divide-border/60">
            {groups.map((group) => (
              <li key={group.product.id} className="px-4 py-3">
                <GroupHeader group={group} tone={tone} />
                <ul className="mt-2 space-y-2">
                  {group.relationships.map((relationship) => (
                    <li key={relationship.id}>
                      <RelationshipRow relationship={relationship} />
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function GroupHeader({ group, tone }: { group: ConsumerGroup; tone: "active" | "planned" }) {
  const count = group.relationships.length;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-2">
        {/* 产品名导航到该使用方产品页（US-435 AC：可从候选项导航到原产品） */}
        <Link
          to="/products/$productId"
          params={{ productId: group.product.id }}
          className="truncate text-sm font-medium underline-offset-4 hover:underline"
        >
          {group.product.name}
        </Link>
        <span className="font-mono text-xs text-muted-foreground">{group.product.id}</span>
        {tone === "planned" && (
          // 限定到「本组关系」而不是给产品下事实判断：同一产品可能同时有 active 关系，
          // 写成「不属于当前使用方」会与该事实冲突（产品级断言 ≠ 关系级状态）。
          <Badge variant="outline" className="border-[var(--xa-border)] bg-[var(--xa-subtle)] text-xs">
            本组为计划采用关系
          </Badge>
        )}
      </div>
      <span className="text-xs text-muted-foreground">
        {count} 条登记关系 · 因以下关系被列入
      </span>
    </div>
  );
}

/** 单条命中关系：ID、类型、协作名称、依据、来源都必须可见 */
function RelationshipRow({ relationship }: { relationship: ConsumerRelationship }) {
  return (
    <div className="rounded-md border border-border/70 bg-background px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline" className="text-xs">
          {KIND_LABEL[relationship.kind]}
        </Badge>
        <span className="text-[13px]">{relationship.name}</span>
        <span className="font-mono text-xs text-muted-foreground">{relationship.id}</span>
        <Badge variant="outline" className={statusBadgeClass(relationship.status)}>
          {STATUS_LABEL[relationship.status]}
        </Badge>
      </div>
      <p className="mt-1 break-words text-xs text-muted-foreground">依据：{relationship.basis || "（未填写）"}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">
        来源：{PROVENANCE_LABEL[relationship.provenance] ?? relationship.provenance} · 修订{' '}
        <span className="font-mono">{relationship.revision}</span>
      </p>
    </div>
  );
}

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
    <div className="mt-4 flex flex-col items-center gap-2 rounded-lg border border-border px-6 py-12 text-center">
      {tone === "error" && <AlertTriangle className="h-5 w-5 text-destructive" aria-hidden />}
      <p className={tone === "error" ? "text-[13px] font-medium text-destructive" : "text-[13px] font-medium"}>
        {title}
      </p>
      <p className="max-w-md text-xs text-muted-foreground">{detail}</p>
      {action}
    </div>
  );
}

/** 状态徽章：与产品组合列表同一语义配色，避免两处漂移 */
function statusBadgeClass(status: ConsumerRelationship["status"]): string {
  if (status === "active")
    return "border-[var(--xa-success)]/40 bg-[var(--xa-success-soft)] text-[var(--xa-success)]";
  if (status === "planned") return "border-[var(--xa-border)] bg-[var(--xa-subtle)] text-[var(--xa-secondary)]";
  return "border-[var(--xa-border)] text-[var(--xa-muted)]";
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

/** 供测试与外部复用：只读页面不修改任何实体 */
export const PRODUCT_CONSUMERS_READ_ONLY = true;
