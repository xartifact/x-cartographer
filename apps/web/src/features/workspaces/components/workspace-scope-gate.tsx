"use client";

/**
 * 工作空间门（ScopeGate）—— 无 scope 时的「发现 / 选择 / 创建」入口。
 *
 * 核心约束（spec §4.3、contract §1）：
 * - 初始进入时**只允许**发发现类请求（GET /api/workspaces，免 scope），
 *   绝不发无 scope 业务请求（列表/统计/搜索都不发）；
 * - 先做能力握手：旧网关没有工作空间接口 → 显示「网关版本不支持」并禁用业务入口，
 *   不降级、不重试无 scope 请求；
 * - 一个空间都没有时提供创建入口（不自动造一个「默认」空间冒充用户选择）。
 *
 * 为什么挂在 AppLayout 而不是每个页面：隔离是所有页面共享的前提，
 * 逐页加守卫必然漏（漏一页就等于漏一页数据）。
 */

import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Loader2, Plus, RefreshCw } from 'lucide-react';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
} from '@x-cartographer/ui';
import { cn } from '@/lib/utils';
import { apiBaseUrl } from '@/lib/api/client';
import {
  ensureWorkspaceCapability,
  resetCapabilityCache,
  type CapabilityState,
} from '@/lib/api/workspace-capability';
import { useWorkspaceScope } from '@/lib/api/workspace-scope';
import { toast } from 'sonner';
import { useCreateWorkspace, useWorkspaces } from '../lib/use-workspaces';
import { isPendingWorkspace, type Workspace } from '../lib/model';

function WorkspaceCard({
  workspace,
  onSelect,
}: {
  workspace: Workspace;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className="flex w-full flex-col items-start gap-1 rounded-lg border bg-card p-3 text-left transition-colors hover:border-[var(--xa-brand-border)] hover:bg-[var(--xa-hover)]"
    >
      <span className="flex w-full items-center justify-between gap-2">
        <span className="min-w-0 truncate text-sm font-semibold" title={workspace.name}>
          {workspace.name}
        </span>
        {workspace.status === 'archived' && (
          <span className="shrink-0 rounded-full border px-1.5 py-0.5 text-[11px] text-muted-foreground">
            已归档（只读）
          </span>
        )}
      </span>
      <span className="text-xs text-muted-foreground">
        {workspace.productCount} 个产品 · {workspace.familyCount} 个族
      </span>
      {workspace.note && (
        <span className="line-clamp-2 text-xs text-muted-foreground">{workspace.note}</span>
      )}
    </button>
  );
}

function CreateWorkspaceInline({ onCreated }: { onCreated: (workspace: Workspace) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const create = useCreateWorkspace();

  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError('工作空间名称不能为空');
      return;
    }
    setError(null);
    try {
      const result = await create.mutateAsync({ name: trimmed, note: note.trim() || undefined });
      setName('');
      setNote('');
      setOpen(false);
      toast.success('工作空间已创建');
      onCreated({
        id: result.id,
        name: trimmed,
        note: note.trim(),
        status: 'active',
        archivedAt: null,
        productCount: 0,
        familyCount: 0,
        createdAt: '',
        updatedAt: '',
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建工作空间失败');
    }
  };

  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <Plus className="mr-2 h-4 w-4" />
        新建工作空间
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>新建工作空间</DialogTitle>
            <DialogDescription>
              名称自定义；系统不按名称推断用途，也不会自动把产品分到某个空间。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="gate-workspace-name">名称</Label>
              <Input
                id="gate-workspace-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                autoFocus
                placeholder="例如：工作"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="gate-workspace-note">一句话说明（可选）</Label>
              <Input
                id="gate-workspace-note"
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder="例如：客户与公司事务"
              />
            </div>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              取消
            </Button>
            <Button onClick={() => void submit()} disabled={create.isPending}>
              {create.isPending ? '创建中…' : '创建'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * 顶层门：有 scope 时直接渲染 children；无 scope 时只显示发现/选择/创建。
 */
export function WorkspaceScopeGate({ children }: { children: React.ReactNode }) {
  const workspaceId = useWorkspaceScope((state) => state.workspaceId);
  const setWorkspaceId = useWorkspaceScope((state) => state.setWorkspaceId);
  const [capability, setCapability] = useState<CapabilityState>('unknown');
  const [capabilityError, setCapabilityError] = useState<string | null>(null);
  const baseUrl = useMemo(() => apiBaseUrl, []);

  // 握手：无 scope 也允许（这是唯一允许的启动请求）
  useEffect(() => {
    let cancelled = false;
    setCapability('checking');
    void ensureWorkspaceCapability(baseUrl).then((result) => {
      if (cancelled) return;
      if (result.supported) {
        setCapability('supported');
        setCapabilityError(null);
      } else {
        setCapability('unsupported');
        setCapabilityError(result.reason ?? null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [baseUrl]);

  // 已选空间：直接进入业务界面
  if (workspaceId) return <>{children}</>;

  // 握手完成前不渲染业务入口（避免「先发业务请求，再看能不能发」）
  if (capability === 'checking' || capability === 'unknown') {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          正在确认网关是否支持工作空间…
        </p>
      </div>
    );
  }

  if (capability === 'unsupported') {
    return (
      <div className="mx-auto max-w-xl px-4 py-16">
        <div className="rounded-lg border border-[var(--xa-warning)]/40 bg-[var(--xa-warning-soft)] p-4">
          <h1 className="flex items-center gap-2 text-base font-semibold">
            <AlertTriangle className="h-4 w-4" aria-hidden />
            当前网关不支持工作空间
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">
            这个网关没有工作空间接口，因此无法保证内容按空间隔离。为免误用其他空间的数据，
            业务入口已停用——不会退回「无工作空间」的读取方式。
          </p>
          {capabilityError && (
            <p className="mt-2 text-xs text-muted-foreground">检测结果：{capabilityError}</p>
          )}
          <div className="mt-4 flex gap-2">
            <Button
              variant="outline"
              onClick={() => {
                resetCapabilityCache();
                setCapability('unknown');
                void ensureWorkspaceCapability(baseUrl, { force: true }).then((result) => {
                  setCapability(result.supported ? 'supported' : 'unsupported');
                  setCapabilityError(result.reason ?? null);
                });
              }}
            >
              <RefreshCw className="mr-2 h-4 w-4" />
              重新检测
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return <WorkspacePicker onSelect={(workspace) => setWorkspaceId(workspace.id)} />;
}

/** 选择/创建：无产品时也必须可达（这是它不挂在产品页的原因） */
function WorkspacePicker({ onSelect }: { onSelect: (workspace: Workspace) => void }) {
  const { data: workspaces = [], isLoading, error, refetch } = useWorkspaces();
  const active = workspaces.filter((workspace) => workspace.status === 'active');
  const archived = workspaces.filter((workspace) => workspace.status !== 'active');

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-10">
      <header className="mb-6">
        <h1 className="text-xl font-semibold tracking-tight">选择工作空间</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          产品、故事、任务与证据都归属于某个工作空间。切换空间不会把内容混在一起。
        </p>
      </header>

      {isLoading && <p className="text-sm text-muted-foreground">加载工作空间…</p>}

      {error && (
        <div role="alert" className="rounded-md border border-destructive/40 p-3">
          <p className="text-sm font-medium text-destructive">工作空间读取失败</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {error instanceof Error ? error.message : '未知错误'}。读取失败不等于「没有工作空间」。
          </p>
          <Button variant="outline" size="sm" className="mt-2" onClick={() => void refetch()}>
            重试
          </Button>
        </div>
      )}

      {!isLoading && !error && workspaces.length === 0 && (
        <div className="rounded-lg border border-dashed p-6 text-center">
          <p className="text-sm font-medium">还没有工作空间</p>
          <p className="mt-1 text-xs text-muted-foreground">
            先创建一个（例如「工作」「个人」「试验场」），再在里面建产品或迁移产品。
          </p>
          <div className="mt-4 flex justify-center">
            <CreateWorkspaceInline onCreated={onSelect} />
          </div>
        </div>
      )}

      {active.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            可用空间
          </h2>
          <div className="grid gap-2 sm:grid-cols-2">
            {active.map((workspace) => (
              <div key={workspace.id} className="relative">
                <WorkspaceCard workspace={workspace} onSelect={() => onSelect(workspace)} />
                {isPendingWorkspace(workspace) && (
                  <span className="pointer-events-none absolute right-2 top-2 rounded-full border bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground">
                    存量待归类
                  </span>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {archived.length > 0 && (
        <section className="mt-6 space-y-2">
          <h2 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            已归档（只读）
          </h2>
          <div className="grid gap-2 sm:grid-cols-2">
            {archived.map((workspace) => (
              <WorkspaceCard
                key={workspace.id}
                workspace={workspace}
                onSelect={() => onSelect(workspace)}
              />
            ))}
          </div>
        </section>
      )}

      {workspaces.length > 0 && (
        <div className="mt-6">
          <CreateWorkspaceInline onCreated={onSelect} />
        </div>
      )}

      <p className={cn('mt-8 text-xs text-muted-foreground')}>
        工作空间是内容与上下文边界，用于避免误读与误操作；首期为单用户使用，不构成访问控制。
      </p>
    </div>
  );
}
