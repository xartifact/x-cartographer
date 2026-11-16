"use client";

/**
 * 跨工作空间迁移向导（spec §5.3，contract §3「迁移预检 / 迁移提交」）。
 *
 * 这个组件的职责是**把阻断讲清楚**，不是想办法绕过它：
 * - 预检覆盖所有状态的关系（active/planned/retired）与正反向全状态任务依赖；
 *   退役关系仍是历史端点，不能当成不存在；
 * - 任一关系的对端留在原空间 → 阻断；不提供「改端点」，也不提供例外白名单；
 * - 唯一可行路径是原子迁移整个引用闭包：闭包里每个产品都必须由用户**显式勾选**，
 *   需求方不替用户自动追加（那等于替用户扩大影响面）；
 * - 提交后服务端在事务内复检，失败全量回滚；前端如实展示回滚结果，不谎报部分成功。
 *
 * 目标空间的族清单用**一次性显式 scope**读取（familyRest.listInWorkspace），
 * 绝不临时改全局 active workspace —— 那会把源页面自身的缓存与请求一起污染。
 */

import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Loader2,
  ShieldAlert,
} from 'lucide-react';
import {
  Badge,
  Button,
  Checkbox,
  Label,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@x-cartographer/ui';
import { toast } from 'sonner';
import { WorkspaceApiError } from '@/lib/api/workspace-errors';
import { familyRest } from '@/lib/api/workspace-rest';
import { parseFamilies, type ProductFamily } from '../lib/model';
import { useWorkspaceReadOnly, useWorkspaces } from '../lib/use-workspaces';
import { useSubmitTransfer, useTransferPreflight } from '../lib/use-transfer';
import { useProducts } from '@/lib/api/hooks';
import { FAMILY_NONE, safeFamilyId } from '../lib/transfer-selection';

const NONE_FAMILY = FAMILY_NONE;

/** 阻断码 → 可读标题（文案只解释**为什么**，不复述服务端 message 的字段） */
const BLOCKER_TITLE: Record<string, string> = {
  cross_workspace_relationship: '存在跨空间协作关系',
  cross_workspace_dependency: '存在跨空间任务依赖',
  target_workspace_not_found: '目标工作空间不存在',
  target_workspace_archived: '目标工作空间已归档（只读）',
  target_family_invalid: '目标产品族不可用',
  product_not_found: '产品不存在',
  same_workspace: '产品已在该工作空间',
  incomplete_closure: '引用闭包未完整选择',
};

function blockerTitle(code: string): string {
  return BLOCKER_TITLE[code] ?? '存在阻断项';
}

const ENTITY_LABEL: Record<string, string> = {
  product_relationship: '协作关系',
  dev_task: '研发任务',
  product: '产品',
};

function entityLabel(type: string): string {
  return ENTITY_LABEL[type] ?? '实体';
}

function CountRow({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex items-baseline justify-between gap-2 border-b border-border/60 py-1 last:border-0">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="font-mono text-sm tabular-nums">{value}</span>
    </div>
  );
}

export interface TransferWizardProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  productId: string;
  productName: string;
  /** 源空间（当前 active workspace） */
  sourceWorkspaceId: string;
}

export function TransferWizard({
  open,
  onOpenChange,
  productId,
  productName,
  sourceWorkspaceId,
}: TransferWizardProps) {
  const { data: workspaces = [] } = useWorkspaces();
  const { data: products = [] } = useProducts();
  const [targetWorkspaceId, setTargetWorkspaceId] = useState<string>('');
  const [targetFamilies, setTargetFamilies] = useState<ProductFamily[]>([]);
  const [familyLoading, setFamilyLoading] = useState(false);
  const [familyId, setFamilyId] = useState<string>(NONE_FAMILY);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const preflight = useTransferPreflight(open ? productId : null, targetWorkspaceId || null);
  const submit = useSubmitTransfer();
  /**
   * 源空间归档 → 整域只读，迁移（一种写操作）不得发起。
   * 入口菜单已禁用，这里再守一层：向导可由其它入口或状态恢复打开。
   */
  const { readOnly } = useWorkspaceReadOnly();

  const candidates = workspaces.filter(
    (workspace) => workspace.id !== sourceWorkspaceId && workspace.status === 'active',
  );

  // 切目标空间：重置族与勾选（不保留上一个目标的残留选择）
  useEffect(() => {
    setFamilyId(NONE_FAMILY);
    setSubmitError(null);
    if (!targetWorkspaceId) {
      setTargetFamilies([]);
      return;
    }
    let cancelled = false;
    setFamilyLoading(true);
    // 一次性 explicit scope：只读取目标空间的族，不改全局 active workspace
    void familyRest.listInWorkspace(targetWorkspaceId).then((res) => {
      if (cancelled) return;
      setFamilyLoading(false);
      setTargetFamilies(res.ok ? parseFamilies(res.body).filter((f) => f.status !== 'archived') : []);
    });
    return () => {
      cancelled = true;
    };
  }, [targetWorkspaceId]);

  // 预检回来：把闭包默认全选（完整闭包是唯一可提交形态），但仍由用户确认
  useEffect(() => {
    const data = preflight.data;
    if (!data) return;
    setSelectedIds(data.closureProductIds);
  }, [preflight.data]);

  const data = preflight.data;
  const blocking = (data?.blockers.length ?? 0) > 0 || (data ? !data.allowed : false);
  const closureMissing = useMemo(() => {
    if (!data) return [] as string[];
    return data.closureProductIds.filter((id) => !selectedIds.includes(id));
  }, [data, selectedIds]);
  const selectionComplete = closureMissing.length === 0;
  /**
   * 提交前置条件（**UI 自己守，不依赖服务端**）：
   * 预检 `allowed=false` 时一律不发请求。服务端当前存在「预检阻断但提交仍成功」的缺陷，
   * 所以这里不能把服务端的兜底当成保证；即便缺陷修好，UI 也不该把用户送进已知会失败的提交。
   */
  const canSubmit =
    Boolean(data) &&
    !readOnly &&
    data?.allowed === true &&
    !blocking &&
    selectionComplete &&
    selectedIds.length > 0 &&
    !submit.isPending;

  const productNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const product of products) map.set(product.id, product.name || product.id);
    return map;
  }, [products]);

  const toggle = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((entry) => entry !== id) : [...prev, id]));
  };

  const doSubmit = async () => {
    if (!data) return;
    setSubmitError(null);
    try {
      const result = await submit.mutateAsync({
        productIds: selectedIds,
        targetWorkspaceId,
        familyId: safeFamilyId(familyId),
      });
      toast.success(`已迁移 ${result.movedProductIds.length} 个产品`, {
        description: 'ID、故事/任务/版本/ADR、产品资料与证据条目均保持不变。',
      });
      onOpenChange(false);
    } catch (err) {
      if (err instanceof WorkspaceApiError && err.code === 'workspace_migration_blocked') {
        // 事务内复检失败：全量回滚，阻断项来自服务端
        setSubmitError(
          `服务端复核未通过，已整体回滚（没有部分迁移）：${err.blockers
            .map((blocker) => blocker.message)
            .join('；')}`,
        );
        return;
      }
      if (err instanceof WorkspaceApiError && err.code === 'workspace_migration_scope_error') {
        // 400：请求的产品集超过了服务端重算的闭包——不是「被阻断」，是提交内容有问题。
        // 单独分支，否则会被误读成「阻断、可解决」，而实际上没有任何数据被动过。
        setSubmitError(`提交范围与引用闭包不一致（没有迁移任何数据）：${err.message}`);
        return;
      }
      setSubmitError(err instanceof Error ? err.message : '迁移失败');
    }
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle>迁移「{productName}」到其他工作空间</SheetTitle>
          <SheetDescription>
            迁移会连同产品的引用闭包一起原子移动。任一协作关系或任务依赖的对端留在原空间都会被阻断——
            系统不会改写关系端点，也不会只迁一半。
          </SheetDescription>
        </SheetHeader>

        <div className="mt-4 space-y-4">
          {/* 1. 目标空间 + 目标族 */}
          <div className="space-y-2 rounded-md border p-3">
            <div className="space-y-1.5">
              <Label htmlFor="transfer-target">目标工作空间</Label>
              <select
                id="transfer-target"
                className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                value={targetWorkspaceId}
                onChange={(event) => setTargetWorkspaceId(event.target.value)}
              >
                <option value="">选择目标工作空间…</option>
                {candidates.map((workspace) => (
                  <option key={workspace.id} value={workspace.id}>
                    {workspace.name}（{workspace.productCount} 个产品）
                  </option>
                ))}
              </select>
              {candidates.length === 0 && (
                <p className="text-xs text-muted-foreground">
                  没有其他可用的工作空间。先创建一个未归档空间再迁移。
                </p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="transfer-family">目标产品族（可选）</Label>
              <select
                id="transfer-family"
                className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                value={familyId}
                onChange={(event) => setFamilyId(event.target.value)}
                disabled={!targetWorkspaceId || familyLoading}
              >
                <option value={NONE_FAMILY}>未归族（目标空间的族不会被自动沿用）</option>
                {targetFamilies.map((family) => (
                  <option key={family.id} value={family.id}>
                    {family.name}
                  </option>
                ))}
              </select>
              <p className="text-xs text-muted-foreground">
                原族不会随产品迁移：产品在新空间取这里选的族，原族留在原空间。
              </p>
            </div>
          </div>

          {/* 2. 预检 */}
          {!targetWorkspaceId ? (
            <p className="text-sm text-muted-foreground">选择目标工作空间后加载预检。</p>
          ) : preflight.isLoading ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              正在做迁移预检…
            </p>
          ) : preflight.error ? (
            <div role="alert" className="rounded-md border border-destructive/40 p-3 text-sm">
              预检失败：{preflight.error instanceof Error ? preflight.error.message : '未知错误'}
              <Button variant="outline" size="sm" className="ml-2" onClick={() => void preflight.refetch()}>
                重试
              </Button>
            </div>
          ) : data ? (
            <div className="space-y-3">
              {/* 结论条 */}
              <div
                role="status"
                className={
                  blocking
                    ? 'flex items-start gap-2 rounded-md border border-[var(--xa-danger)]/40 bg-[var(--xa-danger-soft)] p-3'
                    : 'flex items-start gap-2 rounded-md border border-[var(--xa-success)]/40 bg-[var(--xa-success-soft)] p-3'
                }
              >
                {blocking ? (
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                ) : (
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                )}
                <div className="min-w-0">
                  <p className="text-sm font-semibold">
                    {blocking ? '预检阻断：不能迁移' : '预检通过：可以迁移'}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {blocking
                      ? '先处理下面的阻断项；系统不会自动改写关系端点，也不会只迁移一部分。'
                      : '提交时服务端会在同一事务内复检，任何新阻断都会整体回滚。'}
                  </p>
                </div>
              </div>

              {/* 阻断项 */}
              {data.blockers.length > 0 && (
                <section className="space-y-1" aria-label="阻断项">
                  {data.blockers.map((blocker) => (
                    <div
                      key={`${blocker.code}-${blocker.entityId}`}
                      className="rounded-md border px-2.5 py-2"
                    >
                      <p className="flex items-center gap-1.5 text-sm font-medium">
                        <AlertTriangle className="h-3.5 w-3.5 text-[var(--xa-warning)]" aria-hidden />
                        {blockerTitle(blocker.code)}
                      </p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {entityLabel(blocker.entityType)} {blocker.entityId}
                        {blocker.message && ` · ${blocker.message}`}
                      </p>
                    </div>
                  ))}
                </section>
              )}

              {/* 关系：全状态 */}
              <section className="rounded-md border p-3" aria-label="协作关系">
                <h3 className="text-sm font-semibold">协作关系（全状态）</h3>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  共 {data.relationships.total} 条 · active {data.relationships.byStatus.active} ·
                  planned {data.relationships.byStatus.planned} · retired{' '}
                  {data.relationships.byStatus.retired}
                  （退役关系仍保留历史端点）
                </p>
                {data.relationships.crossWorkspace.length > 0 && (
                  <ul className="mt-1.5 space-y-0.5">
                    {data.relationships.crossWorkspace.map((relationship) => (
                      <li key={relationship.id} className="text-xs text-[var(--xa-danger)]">
                        跨空间：{relationship.kind} · {relationship.status} · 对端{' '}
                        {relationship.counterpartProductId}
                      </li>
                    ))}
                  </ul>
                )}
                {data.relationships.internal.length > 0 && (
                  <ul className="mt-1.5 space-y-0.5">
                    {data.relationships.internal.map((relationship) => (
                      <li key={relationship.id} className="text-xs text-muted-foreground">
                        内部：{relationship.kind} · {relationship.status}（
                        {relationship.consumerProductId} → {relationship.providerProductId}）
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* 依赖：正反向 */}
              <section className="rounded-md border p-3" aria-label="任务依赖">
                <h3 className="text-sm font-semibold">任务依赖（正反向、全状态）</h3>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  上游 {data.dependencies.upstream.length} · 下游{' '}
                  {data.dependencies.downstream.length}
                </p>
                {data.dependencies.crossWorkspace.length > 0 && (
                  <ul className="mt-1.5 space-y-0.5">
                    {data.dependencies.crossWorkspace.map((dependency) => (
                      <li
                        key={`${dependency.taskId}-${dependency.counterpartTaskId}-${dependency.direction}`}
                        className="text-xs text-[var(--xa-danger)]"
                      >
                        跨空间依赖：{dependency.taskId} {dependency.direction === 'upstream' ? '依赖' : '被依赖'}{' '}
                        {dependency.counterpartTaskId}（对端产品 {dependency.counterpartProductId}）
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* 计数 */}
              <section className="rounded-md border p-3" aria-label="随迁移一起移动的内容">
                <h3 className="text-sm font-semibold">随迁移一起移动（只读展示）</h3>
                <div className="mt-1.5 grid gap-x-4 sm:grid-cols-2">
                  <CountRow label="用户活动" value={data.counts.userActivities} />
                  <CountRow label="用户步骤" value={data.counts.userTasks} />
                  <CountRow label="用户故事" value={data.counts.stories} />
                  <CountRow label="研发任务" value={data.counts.devTasks} />
                  <CountRow label="版本" value={data.counts.milestones} />
                  <CountRow label="架构决策（ADR）" value={data.counts.adrs} />
                  <CountRow label="系统模块" value={data.counts.systemModules} />
                  <CountRow label="状态证据" value={data.counts.statusChanges} />
                </div>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  证据只追加、不改写；迁移只更新归属投影，正文与条数不变。
                </p>
              </section>

              {/* 引用闭包：必须显式全选 */}
              <section className="rounded-md border p-3" aria-label="引用闭包">
                <h3 className="text-sm font-semibold">
                  引用闭包（{selectedIds.length}/{data.closureProductIds.length}）
                  {!data.closureComplete && (
                    <Badge variant="outline" className="ml-2 font-normal">
                      服务端标记闭包不完整
                    </Badge>
                  )}
                </h3>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  闭包内每个产品都必须一起迁移，否则关系会跨空间。取消勾选将无法提交。
                </p>
                <ul className="mt-1.5 space-y-1">
                  {data.closureProductIds.map((id) => (
                    <li key={id} className="flex items-center gap-2">
                      <Checkbox
                        id={`closure-${id}`}
                        checked={selectedIds.includes(id)}
                        onCheckedChange={() => toggle(id)}
                      />
                      <Label htmlFor={`closure-${id}`} className="text-sm font-normal">
                        {productNameById.get(id) ?? id}
                        <span className="ml-1.5 font-mono text-xs text-muted-foreground">{id}</span>
                      </Label>
                    </li>
                  ))}
                </ul>
                {!selectionComplete && (
                  <p className="mt-1.5 text-xs text-[var(--xa-danger)]">
                    未选全：还需选择 {closureMissing.join('、')}。拆分迁移会被服务端拒绝。
                  </p>
                )}
              </section>

              {submitError && (
                <div role="alert" className="rounded-md border border-destructive/40 p-3 text-sm">
                  {submitError}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <Button onClick={() => void doSubmit()} disabled={!canSubmit}>
                  {submit.isPending ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    <ArrowRight className="mr-2 h-4 w-4" />
                  )}
                  迁移 {selectedIds.length} 个产品
                </Button>
                <Button variant="ghost" onClick={() => onOpenChange(false)}>
                  取消
                </Button>
                {readOnly && (
                  <span className="text-xs text-muted-foreground">
                    当前工作空间已归档（只读），不能迁移；请先解除归档。
                  </span>
                )}
                {!readOnly && blocking && (
                  <span className="text-xs text-muted-foreground">
                    有阻断项时不可提交——请先处理阻断项。
                  </span>
                )}
              </div>
            </div>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}
