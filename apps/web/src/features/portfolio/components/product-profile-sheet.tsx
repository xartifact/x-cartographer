"use client";

/**
 * 产品资料 Sheet — US-456 / TASK-1332。
 *
 * 与关系 Sheet 的关系：二者都是「点一行 → 抽屉里维护」，但对象和写入面不同。
 * 这里只写 `metadata.profile` 三项与 `description`，绝不触碰关系、名称与 ID。
 *
 * 四条必须成立的交互：
 * 1. **失败保留输入**：保存失败时不重置草稿，错误就地显示，用户可直接改后重试；
 * 2. **切换产品不串写**：草稿以「打开的那个产品 id」为键重建——切换目标时丢弃
 *    上一产品的未保存草稿，避免把 A 的输入写进 B；
 * 3. **空串 = 显式清空**：清空输入框后保存即发出空串（服务端语义为清空）；
 * 4. **无改动不发请求**：`buildProfilePatch` 返回 null 时直接关闭，不产生空写。
 *
 * 技术栈只读展示并给架构页入口：目录不写架构，空值时引导去补。
 */

import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, ExternalLink, Loader2 } from "lucide-react";
import {
  Button,
  Input,
  Label,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Textarea,
} from "@x-cartographer/ui";
import { useWorkspaceDraftGuard } from "@/features/workspaces/lib/use-workspace-switch";
import { useWorkspaceReadOnly } from "@/features/workspaces/lib/use-workspaces";
import type { ProductProfileDirectoryEntry } from "@x-cartographer/shared";
import {
  buildProfilePatch,
  draftFromEntry,
  techStackDisplay,
  validateProfileDraft,
  type ProfileDraft,
} from "../lib/product-profile-form";

export interface ProductProfileSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  entry: ProductProfileDirectoryEntry | null;
  /** 保存：返回可读错误信息（null = 成功） */
  onSave: (input: {
    id: string;
    patch: Record<string, unknown>;
  }) => Promise<string | null>;
  saving: boolean;
}

export function ProductProfileSheet({ open, onOpenChange, entry, onSave, saving }: ProductProfileSheetProps) {
  /**
   * 归档空间整域只读：资料的保存按钮停用并说明原因。
   * 该 Sheet 同时被产品管理页与组合页使用，判定放在组件内才不会漏掉任一入口。
   */
  const { readOnly } = useWorkspaceReadOnly();
  const [draft, setDraft] = useState<ProfileDraft>(() =>
    entry ? draftFromEntry(entry) : { english_name: "", chinese_name: "", naming_rationale: "", description: "" },
  );
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<{ english_name?: string }>({});
  /** 草稿归属的产品：与当前 entry 不一致时说明是上一产品的残留，必须重建 */
  const [draftOwner, setDraftOwner] = useState<string | null>(entry?.id ?? null);

  // 切换产品（或首次打开）时按新条目重建草稿：绝不把上一个产品的输入写进这个产品
  useEffect(() => {
    if (!entry) return;
    if (draftOwner === entry.id) return;
    setDraft(draftFromEntry(entry));
    setDraftOwner(entry.id);
    setError(null);
    setFieldError({});
  }, [entry, draftOwner]);

  const patch = useMemo(() => (entry ? buildProfilePatch(draft, entry) : null), [draft, entry]);
  const stack = useMemo(() => techStackDisplay(entry?.tech_stack), [entry]);

  /** 未保存的资料改动阻断空间切换（产品属于空间，切走后草稿的目标已不可达） */
  useWorkspaceDraftGuard(`product-profile:${entry?.id ?? "none"}`, () =>
    open && Boolean(patch) ? "产品资料的修改尚未保存" : null,
  );

  const disabled = saving || !entry || readOnly;

  const handleSave = async () => {
    if (!entry) return;
    const nextFieldError = validateProfileDraft(draft);
    setFieldError(nextFieldError);
    if (Object.keys(nextFieldError).length > 0) return;
    if (!patch) {
      // 没有改动：不发空写
      onOpenChange(false);
      return;
    }
    setError(null);
    const failure = await onSave({ id: entry.id, patch });
    if (failure) {
      // 失败保留草稿：用户不必重输，直接改后重试
      setError(failure);
      return;
    }
    onOpenChange(false);
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>产品资料</SheetTitle>
          <SheetDescription>
            {entry ? `产品名：${entry.name || entry.id}（${entry.id}）` : "未选择产品"}
          </SheetDescription>
        </SheetHeader>

        {entry && (
          <div className="mt-4 space-y-5 pb-6">
            <p className="rounded-md border border-border bg-[var(--xa-subtle)] px-3 py-2 text-xs text-muted-foreground">
              这里只维护命名资料与本质。产品名与 ID 不变；技术栈只读，来自该产品 ADR 生效折叠。
            </p>

            <Field
              id="profile-english-name"
              label="英文名"
              hint="用于英文展示。留空保存即清空。"
              error={fieldError.english_name}
            >
              <Input
                id="profile-english-name"
                value={draft.english_name}
                placeholder="例如 x-wand"
                onChange={(e) => setDraft({ ...draft, english_name: e.target.value })}
              />
            </Field>

            <Field id="profile-chinese-name" label="中文名" hint="留空保存即清空。">
              <Input
                id="profile-chinese-name"
                value={draft.chinese_name}
                placeholder="例如 万得"
                onChange={(e) => setDraft({ ...draft, chinese_name: e.target.value })}
              />
            </Field>

            <Field
              id="profile-naming-rationale"
              label="命名思路"
              hint="为什么叫这个名字；写清取舍与出处，便于他人复核。"
            >
              <Textarea
                id="profile-naming-rationale"
                rows={3}
                value={draft.naming_rationale}
                onChange={(e) => setDraft({ ...draft, naming_rationale: e.target.value })}
              />
            </Field>

            <Field
              id="profile-description"
              label="本质"
              hint="产品定位本身（与目录「本质」列同源，即现有产品描述）。"
            >
              <Textarea
                id="profile-description"
                rows={3}
                value={draft.description}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              />
            </Field>

            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">技术栈（只读，来自 ADR current）</Label>
              <p className="text-[13px]">{stack.text}</p>
              <Link
                to="/products/$productId/constitution"
                params={{ productId: entry.id }}
                className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:underline"
              >
                到该产品架构页维护
                <ExternalLink className="h-3 w-3" aria-hidden />
              </Link>
            </div>

            {error && (
              <div role="alert" className="flex items-start gap-2 rounded-md border border-destructive/40 px-3 py-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
                <div className="space-y-0.5">
                  <p className="text-[13px] font-medium text-destructive">保存失败</p>
                  <p className="text-xs text-muted-foreground">{error}</p>
                  <p className="text-xs text-muted-foreground">你的输入已保留，可直接改后重试。</p>
                </div>
              </div>
            )}

            <div className="flex items-center justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)} disabled={saving}>
                取消
              </Button>
              <Button
                size="sm"
                onClick={() => void handleSave()}
                disabled={disabled}
                title={readOnly ? "当前工作空间已归档（只读），不能保存" : undefined}
              >
                {saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
                保存
              </Button>
            </div>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

function Field({
  id,
  label,
  hint,
  error,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : (
        hint && <p className="text-xs text-muted-foreground">{hint}</p>
      )}
    </div>
  );
}
