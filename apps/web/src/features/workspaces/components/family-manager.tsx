"use client";

/**
 * 产品族管理（CRUD + 归档/解归档/删除）。
 *
 * 语义（spec §3.3，contract §3）：
 * - 族名在**空间内**唯一；族不可嵌套、只属一个空间（空间取自 header，不带 ?workspaceId=）；
 * - 归档族：保留成员 `family_id` 与历史，**禁止新增成员**，允许显式移出；成员产品仍可正常编辑；
 * - 删除只在「族内没有成员」时允许（服务端 409 family_not_empty）；
 * - 列表默认只含 active 族，勾选后才含归档族（所以归档族不会从 UI 里消失）。
 *
 * 错误处理：按 code 分支展示（family_name_taken / family_archived / family_not_empty），
 * 保存失败保留输入，不关闭表单。
 */

import { useState } from 'react';
import { Archive, ArchiveRestore, Loader2, Pencil, Plus, Trash2, Users } from 'lucide-react';
import {
  Badge,
  Button,
  Input,
  Label,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@x-cartographer/ui';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { WorkspaceApiError } from '@/lib/api/workspace-errors';
import { useQueryScope } from '@/lib/api/query-keys';
import { useWorkspaceReadOnly } from '../lib/use-workspaces';
import {
  useCreateFamily,
  useDeleteFamily,
  useFamilies,
  useSetFamilyArchived,
  useUpdateFamily,
} from '../lib/use-families';
import type { ProductFamily } from '../lib/model';

/** 错误 → 可读文案（code 优先；未知 code 用服务端 message） */
export function familyErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof WorkspaceApiError) {
    switch (error.code) {
      case 'family_name_taken':
        return '本工作空间已有同名产品族';
      case 'family_archived':
        return '该产品族已归档，不能新增成员';
      case 'family_not_empty':
        return '族内仍有产品，先移出所有成员再删除';
      case 'family_workspace_mismatch':
        return '目标产品族不属于当前工作空间';
      case 'workspace_archived':
        return '当前工作空间已归档，为只读状态';
      case 'workspace_required':
        return '请先选择工作空间';
      default:
        return error.message || fallback;
    }
  }
  return error instanceof Error ? error.message : fallback;
}

function FamilyRow({
  family,
  editing,
  onStartEdit,
  onCancelEdit,
  onSaved,
}: {
  family: ProductFamily;
  editing: boolean;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(family.name);
  const [error, setError] = useState<string | null>(null);
  const update = useUpdateFamily();
  const setArchived = useSetFamilyArchived();
  const remove = useDeleteFamily();
  // 归档空间整域只读：族改名/归档/删除都在写范围内（服务端也会 403 workspace_archived）
  const { readOnly } = useWorkspaceReadOnly();

  const save = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError('族名称不能为空');
      return;
    }
    setError(null);
    try {
      await update.mutateAsync({ id: family.id, name: trimmed });
      toast.success('产品族已改名');
      onSaved();
    } catch (err) {
      setError(familyErrorMessage(err, '保存产品族失败'));
    }
  };

  const toggleArchive = async () => {
    const archiving = family.status !== 'archived';
    try {
      await setArchived.mutateAsync({ id: family.id, archived: archiving });
      toast.success(archiving ? '产品族已归档' : '产品族已解归档', {
        description: archiving
          ? '成员归属保留，不能再新增成员，成员可显式移出。'
          : '现在可以继续为这个族新增成员。',
      });
    } catch (err) {
      toast.error(familyErrorMessage(err, archiving ? '归档产品族失败' : '解归档产品族失败'));
    }
  };

  const removeFamily = async () => {
    try {
      await remove.mutateAsync(family.id);
      toast.success('产品族已删除');
    } catch (err) {
      toast.error(familyErrorMessage(err, '删除产品族失败'));
    }
  };

  const archived = family.status === 'archived';

  return (
    <li className="border-b border-border/60 py-2 last:border-0">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          {editing ? (
            <div className="space-y-1">
              <Input
                value={name}
                aria-label="新的族名称"
                onChange={(event) => setName(event.target.value)}
                autoFocus
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void save();
                  if (event.key === 'Escape') onCancelEdit();
                }}
              />
              {error && (
                <p role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <span
                className={cn(
                  'truncate text-sm font-semibold',
                  archived && 'text-muted-foreground line-through',
                )}
                title={family.name}
              >
                {family.name}
              </span>
              {archived && (
                <Badge variant="outline" className="gap-1 font-normal">
                  <Archive className="h-3 w-3" aria-hidden />
                  已归档
                </Badge>
              )}
            </div>
          )}
          <p className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
            <Users className="h-3 w-3" aria-hidden />
            {family.productCount} 个产品
            {archived && ' · 保留归属，禁止新增成员'}
          </p>
          {family.note && !editing && (
            <p className="mt-0.5 truncate text-xs text-muted-foreground" title={family.note}>
              {family.note}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {editing ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void save()}
                disabled={update.isPending || readOnly}
              >
                {update.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : '保存'}
              </Button>
              <Button size="sm" variant="ghost" onClick={onCancelEdit}>
                取消
              </Button>
            </>
          ) : (
            <>
              <Button
                size="icon"
                variant="ghost"
                className="h-7 w-7"
                aria-label={`给「${family.name}」改名`}
                title="改名"
                onClick={onStartEdit}
                disabled={readOnly}
              >
                <Pencil className="h-3.5 w-3.5" />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                className="h-7 w-7"
                aria-label={archived ? `解归档「${family.name}」` : `归档「${family.name}」`}
                title={archived ? '解除归档' : '归档'}
                onClick={() => void toggleArchive()}
                disabled={setArchived.isPending || readOnly}
              >
                {archived ? (
                  <ArchiveRestore className="h-3.5 w-3.5" />
                ) : (
                  <Archive className="h-3.5 w-3.5" />
                )}
              </Button>
              <Button
                size="icon"
                variant="ghost"
                className="h-7 w-7 text-destructive"
                aria-label={`删除「${family.name}」`}
                title={family.productCount > 0 ? '族内有产品，不能删除' : '删除（仅空族）'}
                onClick={() => void removeFamily()}
                disabled={family.productCount > 0 || remove.isPending || readOnly}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </>
          )}
        </div>
      </div>
    </li>
  );
}

/**
 * 族管理主体（不含 Sheet 外壳，便于嵌入产品页与独立 Sheet 共用）。
 */
export function FamilyManager({ onBusyChange }: { onBusyChange?: (busy: boolean) => void }) {
  void onBusyChange;
  const scope = useQueryScope();
  const [includeArchived, setIncludeArchived] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const { data: families = [], isLoading, error } = useFamilies({ includeArchived });
  const create = useCreateFamily();
  const { readOnly } = useWorkspaceReadOnly();

  const submitCreate = async () => {
    const trimmed = newName.trim();
    if (!trimmed) {
      setCreateError('族名称不能为空');
      return;
    }
    setCreateError(null);
    try {
      await create.mutateAsync({ name: trimmed });
      setNewName('');
      toast.success('产品族已创建');
    } catch (err) {
      setCreateError(familyErrorMessage(err, '创建产品族失败'));
    }
  };

  if (!scope.workspaceId) {
    return (
      <p className="rounded-md border border-dashed px-3 py-4 text-sm text-muted-foreground">
        产品族按工作空间隔离。先选择一个工作空间，再管理它的产品族。
      </p>
    );
  }

  return (
    <div className="space-y-3">
      {readOnly && (
        <p role="status" className="rounded-md border border-[var(--xa-warning)]/40 bg-[var(--xa-warning-soft)] px-3 py-2 text-xs">
          当前工作空间已归档：产品族只能查看，改名/归档/删除/新建都已停用（先在「工作空间」页解除归档）。
        </p>
      )}
      <div className="flex items-center justify-between gap-2">
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={includeArchived}
            onChange={(event) => setIncludeArchived(event.target.checked)}
          />
          包含已归档族
        </label>
        <span className="text-xs text-muted-foreground">{families.length} 个族</span>
      </div>

      {isLoading && <p className="text-sm text-muted-foreground">加载产品族…</p>}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          产品族读取失败：{error instanceof Error ? error.message : '未知错误'}
        </p>
      )}
      {!isLoading && !error && families.length === 0 && (
        <p className="rounded-md border border-dashed px-3 py-4 text-sm text-muted-foreground">
          还没有产品族。产品可以保持「未归族」，这是合法状态。
        </p>
      )}

      <ul className="rounded-md border px-3">
        {families.map((family) => (
          <FamilyRow
            key={family.id}
            family={family}
            editing={editingId === family.id}
            onStartEdit={() => setEditingId(family.id)}
            onCancelEdit={() => setEditingId(null)}
            onSaved={() => setEditingId(null)}
          />
        ))}
      </ul>

      <div className="space-y-1.5">
        <Label htmlFor="new-family-name">新建产品族</Label>
        <div className="flex gap-2">
          <Input
            id="new-family-name"
            value={newName}
            placeholder="例如：X-Artifact 生态"
            onChange={(event) => setNewName(event.target.value)}
            disabled={readOnly}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void submitCreate();
            }}
          />
          <Button onClick={() => void submitCreate()} disabled={create.isPending || readOnly}>
            <Plus className="mr-1 h-3.5 w-3.5" />
            创建
          </Button>
        </div>
        {createError && (
          <p role="alert" className="text-xs text-destructive">
            {createError}
          </p>
        )}
      </div>
    </div>
  );
}

/** 独立 Sheet 版本（产品页「管理产品族」入口） */
export function FamilyManagerSheet({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>管理产品族</SheetTitle>
          <SheetDescription>
            族只属于当前工作空间，扁平不嵌套。一个产品最多属于一个族，也可以未归族。
          </SheetDescription>
        </SheetHeader>
        <div className="mt-4">
          <FamilyManager />
        </div>
      </SheetContent>
    </Sheet>
  );
}
