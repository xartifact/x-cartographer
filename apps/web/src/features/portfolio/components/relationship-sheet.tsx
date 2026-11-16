"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowRight, Loader2 } from "lucide-react";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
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
import type {
  Product,
  ProductRelationshipKind,
  ProductRelationshipView,
  Provenance,
} from "@x-cartographer/shared";
import {
  EMPTY_RELATIONSHIP_DRAFT,
  KIND_OPTIONS,
  PROVENANCE_LABEL,
  STATUS_LABEL,
  describeRelationship,
  draftFromRelationship,
  productName,
  resolvePendingOperation,
  settlePendingOperation,
  toRelationshipPayload,
  toRelationshipUpdatePayload,
  validateRelationshipDraft,
  type PendingOperation,
  type RelationshipDraft,
  type RelationshipFailure,
  type RelationshipFormErrors,
} from "../lib/relationship-form";

interface RelationshipSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  products: readonly Product[];
  /** 详情/编辑目标；null = 新建 */
  editing: ProductRelationshipView | null;
  /** 预填使用方（从单产品入口进入时） */
  defaultConsumerId?: string;
  /** 预填提供方（从「提供给其他产品」入口进入时） */
  defaultProviderId?: string;
  /** 创建：返回失败信息（null = 成功） */
  onCreate: (input: { payload: Record<string, unknown>; idempotencyKey: string }) => Promise<RelationshipFailure | null>;
  /** 更新：身份字段不可改，只能改描述/依据/状态 */
  onUpdate: (input: {
    id: string;
    expectedRevision: number;
    payload: Record<string, unknown>;
    idempotencyKey: string;
  }) => Promise<RelationshipFailure | null>;
  /** 撤销：无物理删除 */
  onRetire: (input: {
    id: string;
    expectedRevision: number;
    reason: string;
    idempotencyKey: string;
  }) => Promise<RelationshipFailure | null>;
}

/** 身份字段创建后固定，编辑态只改这四列 + 理由（见 toRelationshipUpdatePayload） */
/**
 * 关系 Sheet：登记 / 详情 / 修改 / 撤销。
 *
 * 关键交互约束（设计 §5.2 与已验收后端契约）：
 * - 方向用完整句子预览校验，避免「谁依赖谁」写反；
 * - status 与 provenance 独立；新登记缺省 planned，不因填写依据自动变 active；
 * - 编辑必须带原 revision（CAS）；冲突时**展示服务端当前内容并保留本地输入**，
 *   不自动覆盖、不自动重试；
 * - 结果未知（响应丢失）时保留同一幂等键与同一 payload；用户改内容即视为新操作；
 * - 保存中防重复提交；失败保留输入；脏表单关闭需确认；撤销必须填理由，无物理删除。
 */
export function RelationshipSheet({
  open,
  onOpenChange,
  products,
  editing,
  defaultConsumerId,
  defaultProviderId,
  onCreate,
  onUpdate,
  onRetire,
}: RelationshipSheetProps) {
  const isEdit = Boolean(editing);
  const isRetired = editing?.status === "retired";

  const [draft, setDraft] = useState<RelationshipDraft>(EMPTY_RELATIONSHIP_DRAFT);
  const [errors, setErrors] = useState<RelationshipFormErrors>({});
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<RelationshipFailure | null>(null);
  const [retireReason, setRetireReason] = useState("");
  const [retireError, setRetireError] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  /** 上一次提交的幂等键与 payload（未知结果重试必须原样复用） */
  const pending = useRef<PendingOperation | null>(null);
  const pendingKind = useRef<RelationshipFailure["kind"] | null>(null);

  // 打开时按模式重置：新建用预填，编辑反填服务端当前内容
  useEffect(() => {
    if (!open) return;
    pending.current = null;
    pendingKind.current = null;
    setFailure(null);
    setErrors({});
    setRetireReason("");
    setRetireError("");
    setConfirmDiscard(false);
    if (editing) {
      setDraft({ ...draftFromRelationship(editing), reason: "" });
    } else {
      setDraft({
        ...EMPTY_RELATIONSHIP_DRAFT,
        consumerProductId: defaultConsumerId ?? "",
        providerProductId: defaultProviderId ?? "",
      });
    }
  }, [open, editing, defaultConsumerId, defaultProviderId]);

  const editablePayload = useMemo(
    () =>
      JSON.stringify({
        description: draft.description,
        basis: draft.basis,
        status: draft.status,
        provenance: draft.provenance,
      }),
    [draft.description, draft.basis, draft.status, draft.provenance],
  );

  const preview = describeRelationship({
    consumerName: productName(products, draft.consumerProductId),
    providerName: productName(products, draft.providerProductId),
    kind: draft.kind,
    name: draft.name,
  });

  const dirty = isEdit
    ? editablePayload !==
      JSON.stringify({
        description: editing?.description ?? "",
        basis: editing?.basis ?? "",
        status: editing?.status === "active" ? "active" : "planned",
        provenance: editing?.provenance,
      }) ||
      draft.reason.trim().length > 0
    : JSON.stringify(toRelationshipPayload(draft)) !==
      JSON.stringify(
        toRelationshipPayload({
          ...EMPTY_RELATIONSHIP_DRAFT,
          consumerProductId: defaultConsumerId ?? "",
          providerProductId: defaultProviderId ?? "",
        }),
      );

  /**
   * 未保存的关系编辑同样阻断空间切换：关系两端都是本空间产品，
   * 切换后草稿的目标产品在新空间里不存在，写回必然失败或写错对象。
   */
  useWorkspaceDraftGuard("relationship-sheet", () =>
    open && (dirty || retireReason.trim().length > 0)
      ? isEdit
        ? "协作关系的修改尚未保存"
        : "新建协作关系尚未保存"
      : null,
  );

  const requestClose = () => {
    if (saving) return;
    if (dirty || retireReason.trim()) setConfirmDiscard(true);
    else onOpenChange(false);
  };

  const applyFailure = (result: RelationshipFailure) => {
    setFailure(result);
    pendingKind.current = result.kind;
  };

  const handleCreate = async () => {
    const nextErrors = validateRelationshipDraft(draft);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length) return;
    const payload = toRelationshipPayload(draft);
    const operation = resolvePendingOperation({
      payload: JSON.stringify(payload),
      previous: pending.current,
      previousKind: pendingKind.current,
    });
    pending.current = operation;
    setSaving(true);
    setFailure(null);
    try {
      const result = await onCreate({
        payload: { ...payload },
        idempotencyKey: operation.key,
      });
      if (result) {
        applyFailure(result);
        return;
      }
      pending.current = settlePendingOperation(pending.current, "success");
      pendingKind.current = null;
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  };

  const handleUpdate = async () => {
    if (!editing) return;
    if (!draft.basis.trim()) {
      setErrors({ basis: "请填写依据" });
      return;
    }
    if (!draft.reason.trim()) {
      setErrors({ reason: "请填写变更理由" });
      return;
    }
    // 编辑路径必须显式提交 description（含空串）：把描述删空要真的清掉旧内容，
    // 不能沿用 create 的「非空才带字段」——否则库里会留着被删掉的文本。
    const payload = toRelationshipUpdatePayload(draft, editing);
    const operation = resolvePendingOperation({
      payload: JSON.stringify(payload),
      previous: pending.current,
      previousKind: pendingKind.current,
    });
    pending.current = operation;
    setSaving(true);
    setFailure(null);
    try {
      const result = await onUpdate({
        id: editing.id,
        expectedRevision: editing.revision,
        payload,
        idempotencyKey: operation.key,
      });
      if (result) {
        applyFailure(result);
        return;
      }
      pending.current = settlePendingOperation(pending.current, "success");
      pendingKind.current = null;
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  };

  const handleRetire = async () => {
    if (!editing) return;
    if (!retireReason.trim()) {
      setRetireError("请填写撤销理由");
      return;
    }
    setRetireError("");
    const payload = { expectedRevision: editing.revision, reason: retireReason.trim() };
    const operation = resolvePendingOperation({
      payload: JSON.stringify(payload),
      previous: pending.current,
      previousKind: pendingKind.current,
    });
    pending.current = operation;
    setSaving(true);
    setFailure(null);
    try {
      const result = await onRetire({
        id: editing.id,
        expectedRevision: editing.revision,
        reason: retireReason.trim(),
        idempotencyKey: operation.key,
      });
      if (result) {
        applyFailure(result);
        return;
      }
      pending.current = settlePendingOperation(pending.current, "success");
      pendingKind.current = null;
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  };

  const title = isEdit ? `关系详情 · ${editing?.name ?? ""}` : "登记产品关系";

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) requestClose();
      }}
    >
      <SheetContent
        side="right"
        // 复杂编辑：heading / action footer 固定可见，只有正文滚动。
        // 整层 overflow-y-auto 会让长表单把保存按钮滚出视口（窄屏实测踩过）。
        className="flex h-full max-h-[100dvh] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-xl"
        onInteractOutside={(event) => {
          // 脏表单：点击遮罩不直接丢弃
          if (dirty || retireReason.trim()) {
            event.preventDefault();
            setConfirmDiscard(true);
          }
        }}
      >
        <SheetHeader className="shrink-0 border-b border-border px-5 py-4">
          <SheetTitle className="text-base">{title}</SheetTitle>
          <SheetDescription className="text-[13px] text-muted-foreground">
            {isEdit
              ? "身份字段（使用方 / 提供方 / 类型 / 名称）创建后不可修改；改错请撤销后重建。"
              : "方向为「使用方 → 提供方」，表示能力依赖；数据或消息流向请写进用途说明。"}
          </SheetDescription>
        </SheetHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {/* 句子预览：登记前唯一的人眼校对手段 */}
          <div className="rounded-md border border-border bg-[var(--xa-subtle)] px-3 py-2 text-[13px]">
            <span className="text-muted-foreground">登记为：</span>{" "}
            <span className="font-medium">{preview}</span>
          </div>

          {isEdit ? (
            <IdentityBlock relationship={editing!} products={products} />
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="使用方（能力依赖方）" error={errors.consumer} htmlFor="rel-consumer">
                <select
                  id="rel-consumer"
                  className="h-9 w-full rounded-md border border-[var(--xa-control-border)] bg-background px-2 text-sm"
                  value={draft.consumerProductId}
                  disabled={saving}
                  onChange={(e) => setDraft({ ...draft, consumerProductId: e.target.value })}
                >
                  <option value="">选择使用方</option>
                  {products.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}（{p.id}）
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="提供方（能力提供方）" error={errors.provider} htmlFor="rel-provider">
                <select
                  id="rel-provider"
                  className="h-9 w-full rounded-md border border-[var(--xa-control-border)] bg-background px-2 text-sm"
                  value={draft.providerProductId}
                  disabled={saving}
                  onChange={(e) => setDraft({ ...draft, providerProductId: e.target.value })}
                >
                  <option value="">选择提供方</option>
                  {products.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}（{p.id}）
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="能力类型" htmlFor="rel-kind">
                <select
                  id="rel-kind"
                  className="h-9 w-full rounded-md border border-[var(--xa-control-border)] bg-background px-2 text-sm"
                  value={draft.kind}
                  disabled={saving}
                  onChange={(e) =>
                    setDraft({ ...draft, kind: e.target.value as ProductRelationshipKind })
                  }
                >
                  {KIND_OPTIONS.map((k) => (
                    <option key={k.value} value={k.value}>
                      {k.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="协作名称" error={errors.name} htmlFor="rel-name">
                <Input
                  id="rel-name"
                  value={draft.name}
                  disabled={saving}
                  placeholder="如：频道实时消息"
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              </Field>
            </div>
          )}

          <Field label="用途说明（数据/消息流向、已知边界）" htmlFor="rel-description">
            <Textarea
              id="rel-description"
              rows={2}
              value={draft.description}
              disabled={saving || isRetired}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })}
            />
          </Field>

          <Field label="依据（必填：文档路径、代码位置或确认来源）" error={errors.basis} htmlFor="rel-basis">
            <Textarea
              id="rel-basis"
              rows={2}
              value={draft.basis}
              disabled={saving || isRetired}
              onChange={(e) => setDraft({ ...draft, basis: e.target.value })}
            />
          </Field>

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="关系状态" htmlFor="rel-status">
              <select
                id="rel-status"
                className="h-9 w-full rounded-md border border-[var(--xa-control-border)] bg-background px-2 text-sm"
                value={isEdit && editing?.status === "active" ? "active" : draft.status}
                disabled={saving || isRetired || (isEdit && editing?.status === "active")}
                onChange={(e) =>
                  setDraft({ ...draft, status: e.target.value as "planned" | "active" })
                }
              >
                {/* active 只能撤销、不能降回 planned：非法选项根本不出现 */}
                {isEdit && editing?.status !== "active" && (
                  <option value="planned">计划（尚未确认在用）</option>
                )}
                <option value="active">当前使用（维护者声明在用）</option>
              </select>
            </Field>
            <Field label="来源（与状态相互独立）" htmlFor="rel-provenance">
              <select
                id="rel-provenance"
                className="h-9 w-full rounded-md border border-[var(--xa-control-border)] bg-background px-2 text-sm"
                value={draft.provenance}
                disabled={saving || isRetired}
                onChange={(e) => setDraft({ ...draft, provenance: e.target.value as Provenance })}
              >
                {Object.entries(PROVENANCE_LABEL).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <p className="text-xs text-muted-foreground">
            「当前使用」表示维护者声明当前在用，不证明运行环境已验证；来源不是审批状态。
          </p>

          {!isRetired && (
            <Field label="变更理由（必填）" error={errors.reason} htmlFor="rel-reason">
              <Input
                id="rel-reason"
                value={draft.reason}
                disabled={saving}
                placeholder="如：确认已在生产调用"
                onChange={(e) => setDraft({ ...draft, reason: e.target.value })}
              />
            </Field>
          )}

          {failure && <FailureNotice failure={failure} />}

          {isEdit && !isRetired && (
            <div className="rounded-md border border-[var(--xa-border)] p-3">
              <p className="text-[13px] font-medium">撤销这条关系</p>
              <p className="mt-1 text-xs text-muted-foreground">
                撤销后只读，历史与端点保留；再次采用请新建关系。关系不会被物理删除。
              </p>
              <div className="mt-2 flex flex-col gap-2 sm:flex-row">
                <Input
                  aria-label="撤销理由"
                  value={retireReason}
                  disabled={saving}
                  placeholder="撤销理由（必填）"
                  onChange={(e) => setRetireReason(e.target.value)}
                />
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={saving}
                  onClick={() => void handleRetire()}
                >
                  {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : "撤销关系"}
                </Button>
              </div>
              {retireError && (
                <p role="alert" className="mt-2 text-xs text-destructive">
                  {retireError}
                </p>
              )}
            </div>
          )}

          {isRetired && (
            <p className="rounded-md border border-border px-3 py-2 text-[13px] text-muted-foreground">
              该关系已撤销，只读。历史仍可在关系历史中查看。
            </p>
          )}

        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
          <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={requestClose}>
            关闭
          </Button>
          {!isEdit && (
            <Button type="button" size="sm" disabled={saving} onClick={() => void handleCreate()}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : "登记关系"}
            </Button>
          )}
          {isEdit && !isRetired && (
            <Button type="button" size="sm" disabled={saving} onClick={() => void handleUpdate()}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : "保存修改"}
            </Button>
          )}
        </div>

        {/* 脏表单确认：用独立 Dialog 置顶展示。inline 在正文里会随滚动移出视口，
            点顶部 X 或遮罩时用户看不到提示、以为无响应。 */}
        <Dialog open={confirmDiscard} onOpenChange={setConfirmDiscard}>
          <DialogContent className="max-w-sm">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-base">
                <AlertTriangle className="h-4 w-4 text-[var(--xa-warning)]" />
                有未保存的修改
              </DialogTitle>
            </DialogHeader>
            <p className="text-[13px] text-muted-foreground">
              关闭会丢弃本次输入。也可以继续编辑后保存。
            </p>
            <DialogFooter className="gap-2">
              <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmDiscard(false)}>
                继续编辑
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setConfirmDiscard(false);
                  onOpenChange(false);
                }}
              >
                放弃修改
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </SheetContent>
    </Sheet>
  );
}

/** 状态徽章的安静语义配色（与产品组合列表同一定义，避免两处漂移） */
export function statusBadgeClass(status: ProductRelationshipView["status"]): string {
  if (status === "active")
    return "border-[var(--xa-success)]/40 bg-[var(--xa-success-soft)] text-[var(--xa-success)]";
  if (status === "planned") return "border-[var(--xa-border)] bg-[var(--xa-subtle)] text-[var(--xa-secondary)]";
  return "border-[var(--xa-border)] text-[var(--xa-muted)]";
}

function Field({
  label,
  htmlFor,
  error,
  children,
}: {
  label: string;
  htmlFor: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={htmlFor} className="text-[13px]">
        {label}
      </Label>
      {children}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

function IdentityBlock({
  relationship,
  products,
}: {
  relationship: ProductRelationshipView;
  products: readonly Product[];
}) {
  const consumer = productName(products, relationship.consumer_product_id) ?? relationship.consumer_product_id;
  const provider = productName(products, relationship.provider_product_id) ?? relationship.provider_product_id;
  return (
    <div className="space-y-2 rounded-md border border-border p-3 text-[13px]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{consumer}</span>
        <ArrowRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
        <span className="font-medium">{provider}</span>
        <Badge variant="outline">{KIND_OPTIONS.find((k) => k.value === relationship.kind)?.label}</Badge>
        {/* 与列表一致：状态用安静语义色，品牌色只给主操作/选中导航 */}
        <Badge variant="outline" className={statusBadgeClass(relationship.status)}>
          {STATUS_LABEL[relationship.status]}
        </Badge>
      </div>
      <p className="text-muted-foreground">
        {relationship.name} · 修订 {relationship.revision} · 来源 {PROVENANCE_LABEL[relationship.provenance]}
      </p>
    </div>
  );
}

/**
 * 失败提示。三类后果文案必须不同：
 * - 冲突：服务端内容已变化，展示现状并保留本地输入（不自动覆盖、不自动重试）；
 * - 拒绝：内容未写入，修正后重提；
 * - 未知：**不能宣称失败并已回滚**——提示将用同一幂等键重试。
 */
function FailureNotice({ failure }: { failure: RelationshipFailure }) {
  const tone =
    failure.kind === "unknown"
      ? "border-[var(--xa-warning)] text-[var(--xa-warning)]"
      : "border-destructive text-destructive";
  return (
    <div role="alert" className={`space-y-2 rounded-md border px-3 py-2 text-[13px] ${tone}`}>
      <p className="font-medium">
        {failure.kind === "unknown"
          ? "请求结果未知（响应丢失）"
          : failure.kind === "conflict"
            ? "与服务端当前内容冲突"
            : "保存被拒绝"}
      </p>
      <p>{failure.message}</p>
      {failure.kind === "unknown" && (
        <p>
          可能已写入。再次点击提交会用**同一幂等键与同一请求内容**重试，不会产生第二条关系；
          若修改了任何字段，则属于新操作。
        </p>
      )}
      {failure.kind === "conflict" && failure.current && (
        <div className="rounded border border-[var(--xa-border)] bg-[var(--xa-subtle)] p-2 text-muted-foreground">
          <p className="font-medium text-foreground">服务端当前内容（修订 {failure.current.revision}）</p>
          <p>状态：{STATUS_LABEL[failure.current.status]}</p>
          <p>依据：{failure.current.basis || "（空）"}</p>
          <p>用途：{failure.current.description || "（空）"}</p>
          {failure.currentRevision !== undefined && failure.currentRevision !== failure.current.revision && (
            <p>服务端修订号：{failure.currentRevision}</p>
          )}
        </div>
      )}
      {failure.kind === "unknown" && <span className="sr-only">retry-with-same-idempotency-key</span>}
    </div>
  );
}
