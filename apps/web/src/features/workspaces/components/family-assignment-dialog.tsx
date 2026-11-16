"use client";

/**
 * 产品族归属对话框 —— 加入 / 更换 / 移出（真实写入 `PATCH /api/products/:id {familyId}`）。
 *
 * 语义（contract §3）：
 * - `familyId: null` = 移出族（始终允许，包括族已归档时）；
 * - 只能选**当前空间**的族；归档族不出现在可选列表里（服务端会 409 family_archived）；
 * - 已属于某族且该族已归档时：保持原值幂等（不因归档禁用整个产品编辑），
 *   同时提供「移出族」与「移到未归档族」两条出路；
 * - 归属写入**不带 workspaceId**（带它会被 400 workspace_immutable，换空间只能走迁移）。
 */

import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
} from '@x-cartographer/ui';
import { toast } from 'sonner';
import { WorkspaceApiError } from '@/lib/api/workspace-errors';
import { useFamilies } from '../lib/use-families';
import { useWorkspaceReadOnly } from '../lib/use-workspaces';
import { useUpdateProduct } from '@/lib/api/hooks';
import type { ProductScopeInfo } from '../lib/product-scope';

const NONE = '__none__';

function assignmentError(error: unknown): string {
  if (error instanceof WorkspaceApiError) {
    switch (error.code) {
      case 'family_archived':
        return '目标产品族已归档，不能新增成员。请选择其他族，或先解除归档。';
      case 'family_workspace_mismatch':
        return '目标产品族不在当前工作空间';
      case 'workspace_archived':
        return '当前工作空间已归档，写操作被拒绝';
      case 'workspace_immutable':
        return '归属空间只能通过迁移流程变更，不能直接修改';
      default:
        return error.message;
    }
  }
  return error instanceof Error ? error.message : '保存产品族归属失败';
}

export function FamilyAssignmentDialog({
  open,
  onOpenChange,
  productId,
  productName,
  scope,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  productId: string;
  productName: string;
  scope: ProductScopeInfo;
}) {
  const { data: families = [], isLoading } = useFamilies({ includeArchived: true });
  const { readOnly } = useWorkspaceReadOnly();
  const update = useUpdateProduct();
  const [selected, setSelected] = useState<string>(scope.familyId ?? NONE);
  const [error, setError] = useState<string | null>(null);

  // 每次打开按当前归属重建选择：不携带上一次的残留
  useEffect(() => {
    if (open) {
      setSelected(scope.familyId ?? NONE);
      setError(null);
    }
  }, [open, scope.familyId]);

  const currentFamily = families.find((family) => family.id === scope.familyId) ?? null;
  const currentArchived = currentFamily?.status === 'archived';
  const selectable = families.filter((family) => family.status !== 'archived');
  const unchanged = (scope.familyId ?? NONE) === selected;

  const submit = async () => {
    setError(null);
    const familyId = selected === NONE ? null : selected;
    try {
      await update.mutateAsync({ id: productId, familyId });
      toast.success(familyId ? '已更新产品族归属' : '已移出产品族', {
        description: familyId ? undefined : '产品保持未归族，这是合法状态。',
      });
      onOpenChange(false);
    } catch (err) {
      setError(assignmentError(err));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>产品族归属</DialogTitle>
          <DialogDescription>
            「{productName}」在当前工作空间内最多属于一个族，也可以保持未归族。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-2">
          <Label htmlFor="family-select">归属产品族</Label>
          {isLoading ? (
            <p className="text-sm text-muted-foreground">加载产品族…</p>
          ) : (
            <select
              id="family-select"
              className="h-9 w-full rounded-md border bg-background px-2 text-sm"
              value={selected}
              onChange={(event) => setSelected(event.target.value)}
            >
              {scope.familyId && currentArchived && (
                <option value={scope.familyId}>{currentFamily?.name}（已归档，当前归属）</option>
              )}
              <option value={NONE}>未归族</option>
              {selectable
                .filter((family) => family.id !== scope.familyId)
                .map((family) => (
                  <option key={family.id} value={family.id}>
                    {family.name}（{family.productCount} 个产品）
                  </option>
                ))}
            </select>
          )}
          {currentArchived && (
            <p className="text-xs text-muted-foreground">
              当前族已归档：归属标签保留，但不能再新增成员；可移到其他族或显式移出。
            </p>
          )}
          {!isLoading && selectable.length === 0 && !scope.familyId && (
            <p className="text-xs text-muted-foreground">
              当前空间还没有可加入的产品族。先在「管理产品族」里创建。
            </p>
          )}
          {readOnly && (
            <p role="status" className="text-xs text-muted-foreground">
              当前工作空间已归档，不能修改产品族归属（服务端同样只读）。
            </p>
          )}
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
          <Button onClick={() => void submit()} disabled={update.isPending || unchanged || readOnly}>
            {update.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : '保存归属'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
