"use client";

/**
 * 工作空间切换与发现的共享 UI 部件。
 *
 * 三条交互约束（spec §5.1）：
 * 1. **选择器在任何页面都可见**，包括一个产品都没有的新空间——所以它挂在 Header/Sidebar，
 *    不是挂在产品列表里；
 * 2. 切换前若存在未保存草稿 → 阻断并说明原因，用户确认后才丢弃（不静默丢数据）；
 * 3. 「待归类」是系统兜底空间（WS-000），只额外给一个归类入口的提示，不改变普通空间语义。
 */

import { useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { Archive, Check, ChevronRight, ChevronsUpDown, Plus, Settings2 } from 'lucide-react';
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  Label,
} from '@x-cartographer/ui';
import { cn } from '@/lib/utils';
import {
  describeSwitchBlockers,
  notifyWorkspaceSwitched,
  useWorkspaceSwitch,
} from '../lib/use-workspace-switch';
import { useCreateWorkspace, useWorkspaces } from '../lib/use-workspaces';
import { isPendingWorkspace, type Workspace } from '../lib/model';
import { FamilyManagerSheet } from './family-manager';

/** 切换失败（有草稿）时的确认对话框 */
export function WorkspaceSwitchConfirm({
  blockers,
  target,
  onCancel,
  onConfirm,
}: {
  blockers: string[];
  target: Workspace | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>切换前请先处理未保存的修改</DialogTitle>
          <DialogDescription>
            切到{target ? `「${target.name}」` : '其他工作空间'}会清空当前产品上下文。
            以下内容尚未保存，切换后会丢失：
          </DialogDescription>
        </DialogHeader>
        <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          {blockers.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
        <DialogFooter className="gap-2">
          <Button variant="ghost" onClick={onCancel}>
            继续编辑
          </Button>
          <Button variant="destructive" onClick={onConfirm}>
            丢弃修改并切换
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 新建工作空间对话框（名称可自定义，系统不按名称推断用途） */
function CreateWorkspaceDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (workspace: { id: string; name: string }) => void;
}) {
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
      onOpenChange(false);
      onCreated({ id: result.id, name: trimmed });
    } catch (err) {
      // 失败保留输入：用户可直接改名重试
      setError(err instanceof Error ? err.message : '创建工作空间失败');
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>新建工作空间</DialogTitle>
          <DialogDescription>
            名称由你决定（例如「工作」「个人」「试验场」），系统不会按名称推断用途。
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="workspace-name">名称</Label>
            <Input
              id="workspace-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="工作空间名称"
              autoFocus
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="workspace-note">一句话说明（可选）</Label>
            <Input
              id="workspace-note"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="例如：客户项目与公司事务"
            />
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button onClick={() => void submit()} disabled={create.isPending}>
            {create.isPending ? '创建中…' : '创建'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 空间徽标：归档态用中性徽章，不用红色（归档不是错误） */
function WorkspaceStatusBadge({ workspace }: { workspace: Workspace }) {
  if (workspace.status !== 'archived') return null;
  return (
    <Badge variant="outline" className="gap-1 font-normal">
      <Archive className="h-3 w-3" aria-hidden />
      已归档
    </Badge>
  );
}

export interface WorkspaceSwitcherProps {
  /** 侧栏模式：纵向列表（含计数与新建按钮）；否则为顶栏下拉 */
  variant?: 'header' | 'sidebar';
  className?: string;
}

/**
 * 工作空间选择器。顶栏与侧栏共用同一状态与切换流程。
 */
export function WorkspaceSwitcher({ variant = 'header', className }: WorkspaceSwitcherProps) {
  const navigate = useNavigate();
  const { data: workspaces = [], isLoading, error } = useWorkspaces();
  const { switchWorkspace, currentWorkspaceId } = useWorkspaceSwitch();
  const [createOpen, setCreateOpen] = useState(false);
  const [familyOpen, setFamilyOpen] = useState(false);
  const [blocked, setBlocked] = useState<{ reasons: string[]; target: Workspace | null } | null>(
    null,
  );
  /**
   * 归档空间默认不出现在主列表里，但**不隐藏能力**：它们收进「已归档 N」分组，
   * 展开即可进入（只读）。分区依据是 `status`，不是名称——系统不按名字推断用途。
   * 当前空间若已归档，它仍在列表顶部显示，否则用户会看不到自己正处在哪个空间。
   */
  const [showArchived, setShowArchived] = useState(false);
  const activeWorkspaces = workspaces.filter(
    (workspace) => workspace.status !== 'archived' || workspace.id === currentWorkspaceId,
  );
  const archivedWorkspaces = workspaces.filter(
    (workspace) => workspace.status === 'archived' && workspace.id !== currentWorkspaceId,
  );

  const current = workspaces.find((w) => w.id === currentWorkspaceId) ?? null;

  const doSwitch = async (workspace: Workspace, discardDrafts = false) => {
    const result = await switchWorkspace({ workspaceId: workspace.id, discardDrafts });
    if (!result.ok) {
      setBlocked({ reasons: result.blockedBy ?? [], target: workspace });
      return;
    }
    setBlocked(null);
    notifyWorkspaceSwitched(workspace.name);
  };

  const statusLine = (workspace: Workspace) =>
    `${workspace.productCount} 个产品 · ${workspace.familyCount} 个族`;

  if (variant === 'sidebar') {
    return (
      <div className={cn('space-y-1', className)}>
        <div className="flex items-center justify-between px-2 pb-1">
          <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            工作空间
          </span>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            aria-label="管理产品族"
            title="管理产品族"
            onClick={() => setFamilyOpen(true)}
            disabled={!currentWorkspaceId}
          >
            <Settings2 className="h-3.5 w-3.5" />
          </Button>
        </div>

        {isLoading && <p className="px-2 py-1 text-xs text-muted-foreground">加载工作空间…</p>}
        {error && (
          <p role="alert" className="px-2 py-1 text-xs text-destructive">
            工作空间读取失败：{error.message}
          </p>
        )}
        {!isLoading && !error && workspaces.length === 0 && (
          <p className="px-2 py-1 text-xs text-muted-foreground">还没有工作空间。</p>
        )}

        <ul role="list" className="space-y-0.5">
          {activeWorkspaces.map((workspace) => {
            const active = workspace.id === currentWorkspaceId;
            return (
              <li key={workspace.id}>
                <button
                  type="button"
                  aria-current={active}
                  onClick={() => void doSwitch(workspace)}
                  className={cn(
                    'flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm',
                    active
                      ? 'bg-[var(--xa-brand-soft)] font-semibold text-[var(--xa-brand)]'
                      : 'hover:bg-muted',
                  )}
                >
                  <span className="min-w-0 flex-1 truncate" title={workspace.name}>
                    {workspace.name}
                  </span>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                    {workspace.productCount}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>

        {archivedWorkspaces.length > 0 && (
          <div className="pt-1">
            <button
              type="button"
              onClick={() => setShowArchived((value) => !value)}
              aria-expanded={showArchived}
              className="flex w-full items-center gap-1 rounded-md px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted"
            >
              <Archive className="h-3 w-3 shrink-0" aria-hidden />
              已归档 {archivedWorkspaces.length}
              <ChevronRight
                className={cn('ml-auto h-3 w-3 transition-transform', showArchived && 'rotate-90')}
                aria-hidden
              />
            </button>
            {showArchived && (
              <ul role="list" className="mt-0.5 space-y-0.5">
                {archivedWorkspaces.map((workspace) => (
                  <li key={workspace.id}>
                    <button
                      type="button"
                      aria-current={workspace.id === currentWorkspaceId}
                      onClick={() => void doSwitch(workspace)}
                      className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted"
                    >
                      <span className="min-w-0 flex-1 truncate" title={workspace.name}>
                        {workspace.name}
                      </span>
                      <span className="shrink-0 font-mono tabular-nums">
                        {workspace.productCount}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <Button
          variant="outline"
          size="sm"
          className="w-full border-dashed text-muted-foreground"
          onClick={() => setCreateOpen(true)}
        >
          <Plus className="mr-1 h-3.5 w-3.5" />
          新建工作空间
        </Button>

        {current && isPendingWorkspace(current) && (
          <p className="px-2 pt-1 text-xs text-muted-foreground">
            「{current.name}」是存量迁移的兜底空间，产品还没有归类。
          </p>
        )}

        <CreateWorkspaceDialog
          open={createOpen}
          onOpenChange={setCreateOpen}
          onCreated={(created) => {
            void doSwitch(
              {
                id: created.id,
                name: created.name,
                note: '',
                status: 'active',
                archivedAt: null,
                productCount: 0,
                familyCount: 0,
                createdAt: '',
                updatedAt: '',
              },
              true,
            );
          }}
        />
        <FamilyManagerSheet open={familyOpen} onOpenChange={setFamilyOpen} />
        {blocked && (
          <WorkspaceSwitchConfirm
            blockers={blocked.reasons}
            target={blocked.target}
            onCancel={() => setBlocked(null)}
            onConfirm={() => {
              const target = blocked.target;
              setBlocked(null);
              if (target) void doSwitch(target, true);
            }}
          />
        )}
      </div>
    );
  }

  // 顶栏：始终渲染（无产品也要能切空间/建空间）
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            className={cn('h-8 max-w-[240px] gap-1 px-2 text-xs font-medium', className)}
            title="切换工作空间"
          >
            <span className="min-w-0 truncate">
              {current ? current.name : isLoading ? '加载中…' : '未选择工作空间'}
            </span>
            <ChevronsUpDown className="h-3 w-3 shrink-0 text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[280px]">
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
            工作空间
          </DropdownMenuLabel>
          {activeWorkspaces.map((workspace) => (
            <DropdownMenuItem
              key={workspace.id}
              onSelect={() => void doSwitch(workspace)}
              className="flex items-start gap-2"
            >
              <Check
                className={cn(
                  'mt-0.5 h-3.5 w-3.5 shrink-0',
                  workspace.id === currentWorkspaceId ? 'opacity-100' : 'opacity-0',
                )}
                aria-hidden
              />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="truncate font-medium">{workspace.name}</span>
                  <WorkspaceStatusBadge workspace={workspace} />
                </span>
                <span className="block text-xs text-muted-foreground">
                  {statusLine(workspace)}
                </span>
              </span>
            </DropdownMenuItem>
          ))}
          {archivedWorkspaces.length > 0 && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                已归档（只读）
              </DropdownMenuLabel>
              {archivedWorkspaces.map((workspace) => (
                <DropdownMenuItem
                  key={workspace.id}
                  onSelect={() => void doSwitch(workspace)}
                  className="flex items-start gap-2"
                >
                  <span className="mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center text-muted-foreground">
                    <Archive className="h-3 w-3" aria-hidden />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{workspace.name}</span>
                    <span className="block text-xs text-muted-foreground">
                      {statusLine(workspace)}
                    </span>
                  </span>
                </DropdownMenuItem>
              ))}
            </>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setCreateOpen(true)}>
            <Plus className="mr-2 h-4 w-4" />
            新建工作空间
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => setFamilyOpen(true)}
            disabled={!currentWorkspaceId}
          >
            <Settings2 className="mr-2 h-4 w-4" />
            管理产品族
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => void navigate({ to: '/workspaces' })}>
            工作空间设置…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <CreateWorkspaceDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(created) => {
          void doSwitch(
            {
              id: created.id,
              name: created.name,
              note: '',
              status: 'active',
              archivedAt: null,
              productCount: 0,
              familyCount: 0,
              createdAt: '',
              updatedAt: '',
            },
            true,
          );
        }}
      />
      <FamilyManagerSheet open={familyOpen} onOpenChange={setFamilyOpen} />
      {blocked && (
        <WorkspaceSwitchConfirm
          blockers={blocked.reasons}
          target={blocked.target}
          onCancel={() => setBlocked(null)}
          onConfirm={() => {
            const target = blocked.target;
            setBlocked(null);
            if (target) void doSwitch(target, true);
          }}
        />
      )}
    </>
  );
}

export { describeSwitchBlockers };
