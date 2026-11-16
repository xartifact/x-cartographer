"use client";

/**
 * 工作空间设置页 —— 创建 / 改名 / 归档 / 解归档 / 删除当前空间。
 *
 * 归档语义（spec §3.3）：整空间只读、可解归档、非空不可删、至少保留一个 active 空间。
 * 这里只调用端点并把服务端的拒绝原样展示（workspace_last_active / workspace_not_empty
 * 都是**合法拒绝**，不是故障，所以用可读提示而不是红屏错误）。
 */

import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { Archive, ArchiveRestore, Loader2, Trash2 } from 'lucide-react';
import {
  Button,
  Card,
  Input,
  Label,
  Badge,
} from '@x-cartographer/ui';
import { toast } from 'sonner';
import { WorkspaceApiError } from '@/lib/api/workspace-errors';
import { useWorkspaceScope } from '@/lib/api/workspace-scope';
import { useWorkspaces, useRenameWorkspace, useSetWorkspaceArchived, useDeleteWorkspace } from '@/features/workspaces/lib/use-workspaces';
import { useWorkspaceSwitch } from '@/features/workspaces/lib/use-workspace-switch';
import { isPendingWorkspace } from '@/features/workspaces/lib/model';

function workspaceErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof WorkspaceApiError) {
    switch (err.code) {
      case 'workspace_name_taken':
        return '已有同名工作空间，请换一个名称';
      case 'workspace_last_active':
        return '至少要保留一个可用（未归档）的工作空间';
      case 'workspace_not_empty':
        return '空间里还有产品族或产品，先迁移或删除它们';
      case 'workspace_archived':
        return '该工作空间已归档，写操作被拒绝';
      default:
        return err.message || fallback;
    }
  }
  return err instanceof Error ? err.message : fallback;
}

export function WorkspacesPage() {
  const { data: workspaces = [], isLoading, error, refetch } = useWorkspaces();
  const workspaceId = useWorkspaceScope((state) => state.workspaceId);
  const { switchWorkspace } = useWorkspaceSwitch();
  const rename = useRenameWorkspace();
  const setArchived = useSetWorkspaceArchived();
  const removeSpace = useDeleteWorkspace();

  const current = workspaces.find((workspace) => workspace.id === workspaceId) ?? null;
  const [name, setName] = useState(current?.name ?? '');
  const [note, setNote] = useState(current?.note ?? '');
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  if (!workspaceId || !current) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-8">
        <h1 className="text-xl font-semibold">工作空间设置</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          还没有选择工作空间。先在顶部选择器中选一个，或
          <Link to="/" className="mx-1 underline">
            回到入口
          </Link>
          创建。
        </p>
      </main>
    );
  }

  const saveName = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setFormError('工作空间名称不能为空');
      return;
    }
    setFormError(null);
    try {
      await rename.mutateAsync({ id: current.id, name: trimmed, note: note.trim() });
      toast.success('工作空间已更新');
    } catch (err) {
      setFormError(workspaceErrorMessage(err, '保存工作空间失败'));
    }
  };

  const toggleArchive = async () => {
    const archiving = current.status !== 'archived';
    try {
      await setArchived.mutateAsync({ id: current.id, archived: archiving });
      toast.success(archiving ? '工作空间已归档（只读）' : '工作空间已解归档');
    } catch (err) {
      toast.error(workspaceErrorMessage(err, archiving ? '归档失败' : '解归档失败'));
    }
  };

  const deleteSpace = async () => {
    try {
      await removeSpace.mutateAsync(current.id);
      toast.success('工作空间已删除');
      setConfirmDelete(false);
      // 删掉的正是当前空间：回到入口重新选择
      await switchWorkspace({ workspaceId: '', discardDrafts: true });
    } catch (err) {
      toast.error(workspaceErrorMessage(err, '删除工作空间失败'));
    }
  };

  return (
    <main className="mx-auto w-full max-w-3xl space-y-4 px-4 py-6">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">工作空间设置</h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            当前：{current.name}
            {isPendingWorkspace(current) && '（存量迁移的兜底空间）'}
          </p>
        </div>
        {current.status === 'archived' && (
          <Badge variant="outline" className="gap-1 font-normal">
            <Archive className="h-3 w-3" aria-hidden />
            已归档 · 整空间只读
          </Badge>
        )}
      </header>

      {error && (
        <div role="alert" className="rounded-md border border-destructive/40 p-3 text-sm">
          工作空间读取失败：{error instanceof Error ? error.message : '未知错误'}
          <Button variant="outline" size="sm" className="ml-2" onClick={() => void refetch()}>
            重试
          </Button>
        </div>
      )}

      <Card className="space-y-3 p-4">
        <h2 className="text-sm font-semibold">名称与说明</h2>
        <div className="space-y-1.5">
          <Label htmlFor="ws-name">名称</Label>
          <Input
            id="ws-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            disabled={current.status === 'archived'}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="ws-note">一句话说明</Label>
          <Input
            id="ws-note"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            disabled={current.status === 'archived'}
          />
        </div>
        {formError && (
          <p role="alert" className="text-sm text-destructive">
            {formError}
          </p>
        )}
        <div className="flex gap-2">
          <Button onClick={() => void saveName()} disabled={rename.isPending || current.status === 'archived'}>
            {rename.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : '保存'}
          </Button>
        </div>
      </Card>

      <Card className="space-y-3 p-4">
        <h2 className="text-sm font-semibold">归档</h2>
        <p className="text-xs text-muted-foreground">
          归档后整个空间变为只读：可以继续查看与查询，所有写入都会被拒绝；可随时解除归档。
          系统至少保留一个未归档空间。
        </p>
        <Button variant="outline" onClick={() => void toggleArchive()} disabled={setArchived.isPending}>
          {current.status === 'archived' ? (
            <>
              <ArchiveRestore className="mr-2 h-4 w-4" />
              解除归档
            </>
          ) : (
            <>
              <Archive className="mr-2 h-4 w-4" />
              归档此空间
            </>
          )}
        </Button>
      </Card>

      <Card className="space-y-3 p-4">
        <h2 className="text-sm font-semibold">删除</h2>
        <p className="text-xs text-muted-foreground">
          只有「没有产品族、也没有产品」的空间可以删除；非空空间请先迁移内容。
        </p>
        {confirmDelete ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm">确定删除「{current.name}」？此操作不可撤销。</span>
            <Button variant="destructive" onClick={() => void deleteSpace()} disabled={removeSpace.isPending}>
              确认删除
            </Button>
            <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
              取消
            </Button>
          </div>
        ) : (
          <Button variant="outline" className="text-destructive" onClick={() => setConfirmDelete(true)}>
            <Trash2 className="mr-2 h-4 w-4" />
            删除此空间
          </Button>
        )}
      </Card>

      <Card className="space-y-2 p-4">
        <h2 className="text-sm font-semibold">全部空间</h2>
        <ul className="divide-y">
          {workspaces.map((workspace) => (
            <li key={workspace.id} className="flex items-center justify-between gap-2 py-1.5">
              <span className="flex min-w-0 items-center gap-2">
                <button
                  type="button"
                  className="min-w-0 truncate text-sm underline-offset-2 hover:underline"
                  onClick={() => void switchWorkspace({ workspaceId: workspace.id })}
                  disabled={workspace.id === workspaceId}
                >
                  {workspace.name}
                </button>
                {workspace.status === 'archived' && (
                  <Badge variant="outline" className="font-normal">
                    已归档
                  </Badge>
                )}
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {workspace.productCount} 产品 · {workspace.familyCount} 族
              </span>
            </li>
          ))}
        </ul>
        {isLoading && <p className="text-xs text-muted-foreground">加载中…</p>}
      </Card>
    </main>
  );
}
