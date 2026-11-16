/**
 * 产品关系（ProductRelationship）表单与失败分类的纯逻辑。
 *
 * 与 UI 分离的理由：这些规则决定「写出去的是什么」和「失败后能不能安全重试」，
 * 必须能被测试逐条钉住，而不是埋在 JSX 里。对应设计：
 * docs/design/product-portfolio.md §3/§4。
 *
 * 三条硬约束（来自设计与已验收的 CLI/服务端契约）：
 * 1. 方向单一权威：使用方 → 提供方，表示能力依赖；
 * 2. `status`（planned/active/retired）与 `provenance` 是**两条独立轴**，不做推断；
 * 3. 幂等键与 payload 绑定：**未知结果**重试必须同 key 同 payload；用户改动内容
 *    后属于新操作 → 新 key。绝不在重试时随机换 key（会绕过服务端幂等门禁）。
 */

import type {
  Product,
  ProductRelationshipKind,
  ProductRelationshipStatus,
  ProductRelationshipView,
  Provenance,
} from "@x-cartographer/shared";

/** 关系写请求体（服务端 REST 契约：camelCase 写入） */
export interface RelationshipPayload {
  consumerProductId: string;
  providerProductId: string;
  kind: ProductRelationshipKind;
  name: string;
  description?: string;
  status?: "planned" | "active";
  basis: string;
  provenance?: Provenance;
  reason: string;
}

/** 表单草稿（包含 UI 需要但请求体不需要的字段） */
export interface RelationshipDraft {
  consumerProductId: string;
  providerProductId: string;
  kind: ProductRelationshipKind;
  name: string;
  description: string;
  status: "planned" | "active";
  basis: string;
  provenance: Provenance;
  reason: string;
}

export const EMPTY_RELATIONSHIP_DRAFT: RelationshipDraft = {
  consumerProductId: "",
  providerProductId: "",
  kind: "consumes_data",
  name: "",
  description: "",
  // 新建缺省 planned：不因描述或依据存在就推断「当前在用」
  status: "planned",
  basis: "",
  provenance: "agent_inferred",
  reason: "",
};

export const KIND_OPTIONS: ReadonlyArray<{ value: ProductRelationshipKind; label: string; verb: string }> = [
  { value: "uses_library", label: "使用共享库", verb: "使用" },
  { value: "calls_service", label: "调用服务", verb: "调用" },
  { value: "consumes_data", label: "消费数据", verb: "消费" },
];

export const STATUS_LABEL: Record<ProductRelationshipStatus, string> = {
  planned: "计划",
  active: "当前使用",
  retired: "已撤销",
};

/**
 * 来源标签。刻意不用「确认/已验证/已审批」一类措辞：
 * provenance 只表达「谁提出的这条主张」，不是审批状态，也不证明运行环境已验证
 * （active 同样只是维护者的当前声明）。见 docs/design/domain-model.md §3.1。
 */
export const PROVENANCE_LABEL: Record<Provenance, string> = {
  human_asserted: "人工主张",
  agent_inferred: "Agent 推断",
  imported: "导入",
};

export interface RelationshipFormErrors {
  consumer?: string;
  provider?: string;
  name?: string;
  basis?: string;
  reason?: string;
}

/**
 * 校验草稿。返回空对象表示可提交。
 *
 * 自关系与缺失端点在这里先拦一次（服务端仍会拒绝，这里只是尽早给出可读提示）。
 */
export function validateRelationshipDraft(draft: RelationshipDraft): RelationshipFormErrors {
  const errors: RelationshipFormErrors = {};
  if (!draft.consumerProductId) errors.consumer = "请选择使用方产品";
  if (!draft.providerProductId) errors.provider = "请选择提供方产品";
  else if (draft.providerProductId === draft.consumerProductId)
    errors.provider = "使用方与提供方不能是同一个产品";
  if (!draft.name.trim()) errors.name = "请填写协作名称（如「频道实时消息」）";
  if (!draft.basis.trim()) errors.basis = "请填写依据（文档路径、代码位置或口头确认来源）";
  if (!draft.reason.trim()) errors.reason = "请填写变更理由";
  return errors;
}

/** 把草稿转成写请求体（只保留非空可选字段，避免把空串写进库） */
export function toRelationshipPayload(draft: RelationshipDraft): RelationshipPayload {
  return {
    consumerProductId: draft.consumerProductId,
    providerProductId: draft.providerProductId,
    kind: draft.kind,
    name: draft.name.trim(),
    basis: draft.basis.trim(),
    reason: draft.reason.trim(),
    status: draft.status,
    provenance: draft.provenance,
    ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
  };
}

/**
 * 编辑态请求体。
 *
 * 三条约束，任何一条违反都会让服务端 400/409（已验收的状态机不放宽）：
 * 1. `status` **只在 planned → active 晋升时发送**。服务端 PATCH schema 只接受
 *    `status: "active"`，且仓库对 `active → active` 明确抛 `invalid_transition`；
 *    unchanged 状态必须完全省略。
 * 2. active 不能降回 planned（撤销走 retire），UI 也不提供该选项。
 * 3. `description` **始终发送**（允许空串）：把描述删空要真的清掉旧内容，
 *    不能沿用 create 的「非空才带字段」。
 */
export function toRelationshipUpdatePayload(
  draft: RelationshipDraft,
  current: Pick<ProductRelationshipView, "status" | "basis">,
): Record<string, unknown> {
  const promoting = current.status === "planned" && draft.status === "active";
  return {
    description: draft.description.trim(),
    basis: draft.basis.trim(),
    provenance: draft.provenance,
    reason: draft.reason.trim(),
    ...(promoting ? { status: "active" as const } : {}),
  };
}

/** 由已存在的关系反填草稿（编辑态：身份字段只读） */
export function draftFromRelationship(relationship: ProductRelationshipView): RelationshipDraft {
  return {
    consumerProductId: relationship.consumer_product_id,
    providerProductId: relationship.provider_product_id,
    kind: relationship.kind,
    name: relationship.name,
    description: relationship.description,
    // 已撤销关系只读，不会进入编辑态；这里保守落在 planned
    status: relationship.status === "active" ? "active" : "planned",
    basis: relationship.basis,
    provenance: relationship.provenance,
    reason: "",
  };
}

/**
 * 完整句子预览：「x-scryer 消费 x-courier 提供的「频道实时消息」」。
 *
 * 方向必须由句子读出来——这是登记前唯一的人眼校对手段（设计 §5.2）。
 */
export function describeRelationship(input: {
  consumerName?: string;
  providerName?: string;
  kind: ProductRelationshipKind;
  name?: string;
}): string {
  const verb = KIND_OPTIONS.find((k) => k.value === input.kind)?.verb ?? "依赖";
  const consumer = input.consumerName?.trim() || "（使用方）";
  const provider = input.providerName?.trim() || "（提供方）";
  const object = input.name?.trim() ? `「${input.name.trim()}」` : "（协作名称）";
  return `${consumer} ${verb} ${provider} 提供的${object}`;
}

export function productName(products: readonly Product[], id: string): string | undefined {
  return products.find((p) => p.id === id)?.name;
}

// ─── 失败分类（决定 UI 能否安全重试）────────────────────────────

/**
 * 写请求失败的三类后果，UI 处理完全不同：
 * - `conflict`  ：服务端明确拒绝（revision 不符 / 已撤销 / 重复关系）→ 内容未变，展示服务端现状；
 * - `rejected`  ：服务端明确拒绝且未写入（校验失败、404）→ 保留输入，提示修正；
 * - `unknown`   ：**响应丢失**（网络中断、超时、5xx）→ 服务端可能已写入。
 *   绝不能显示成「失败、已回滚」；必须保留原 key 与 payload，重试时原样重发。
 */
export type FailureKind = "conflict" | "rejected" | "unknown";

export interface RelationshipFailure {
  kind: FailureKind;
  message: string;
  /** 冲突时服务端当前的完整关系（用于对照，不自动覆盖本地输入） */
  current?: ProductRelationshipView;
  /** 冲突/已撤销等机器可读错误码（服务端 error 字段） */
  code?: string;
  /** 服务端返回的当前 revision（便于用户判断差距） */
  currentRevision?: number;
}

/**
 * 把可能的请求错误归类。约定：
 * - 带 `kind` 的自定义错误直接透传（hooks 里已按 HTTP 状态分好类），
 *   并**保留 `current` 快照与 `currentRevision`**——冲突时 UI 要展示服务端现状；
 * - 其余（fetch 抛错、AbortError、无类型异常）一律按 `unknown` 处理——
 *   「不知道有没有写成功」是安全默认，而不是假设已回滚。
 */
export function classifyFailure(error: unknown): RelationshipFailure {
  const shaped = readFailure(error);
  if (shaped) return shaped;
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "请求结果未知";
  return { kind: "unknown", message };
}

function readFailure(error: unknown): RelationshipFailure | null {
  if (!error || typeof error !== "object") return null;
  if (!("kind" in error) || !("message" in error)) return null;
  const kind = error.kind;
  if (kind !== "conflict" && kind !== "rejected" && kind !== "unknown") return null;
  const message = typeof error.message === "string" ? error.message : "请求失败";
  const current = readConflictSnapshot(error);
  const currentRevision = readNumericField(error, "currentRevision");
  return {
    kind,
    message,
    ...("code" in error && typeof error.code === "string" ? { code: error.code } : {}),
    ...(current ? { current } : {}),
    ...(currentRevision !== undefined ? { currentRevision } : {}),
  };
}

/** 冲突快照只在确有 id 字符串时才当作关系（与 hooks 的判定同构） */
function readConflictSnapshot(error: object): ProductRelationshipView | undefined {
  if (!("current" in error)) return undefined;
  const candidate = error.current;
  if (!candidate || typeof candidate !== "object" || !("id" in candidate)) return undefined;
  return typeof candidate.id === "string" ? (candidate as ProductRelationshipView) : undefined;
}

function readNumericField(error: object, key: string): number | undefined {
  if (!(key in error)) return undefined;
  const record: Record<string, unknown> = { ...error };
  const value = record[key];
  return typeof value === "number" ? value : undefined;
}

// ─── 幂等键与 payload 绑定 ─────────────────────────────────────

export interface PendingOperation {
  /** 幂等键：与 payload 一一绑定，未知结果重试沿用 */
  key: string;
  /** 首次发送时的 payload 快照（重试必须原样重发） */
  payload: string;
}

const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? `web-${crypto.randomUUID()}`
    : `web-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;

/**
 * 为一次提交取得 `{key, payload}`。
 *
 * - 用户**没有改动**内容且上一轮结果是 `unknown`：沿用原 key 与原 payload（安全重试）；
 * - 用户改动了内容 / 换成了另一条关系 / 上一轮已被服务端明确拒绝：生成新 key。
 *
 * 「明确拒绝」不需要新 key 也能重试，但语义上是新操作（服务端已回滚），
 * 新 key 让历史里两次尝试互不混淆。
 */
export function resolvePendingOperation(input: {
  payload: string;
  previous?: PendingOperation | null;
  previousKind?: FailureKind | null;
}): PendingOperation {
  const { payload, previous, previousKind } = input;
  if (previous && previousKind === "unknown" && previous.payload === payload) return previous;
  return { key: newKey(), payload };
}

/** 提交后（无论成败）更新待重试状态；明确成功即清空 */
export function settlePendingOperation(
  pending: PendingOperation | null,
  outcome: "success" | FailureKind,
): PendingOperation | null {
  return outcome === "success" ? null : pending;
}

// ─── 客户端筛选（不伪造服务端能力）──────────────────────────────

export interface RelationshipFilters {
  productId: string;
  direction: "both" | "outgoing" | "incoming";
  kind: "" | ProductRelationshipKind;
  status: "" | ProductRelationshipStatus;
  /** 服务端**不支持**来源过滤：在已批量取得的结果内本地过滤 */
  provenance: "" | Provenance;
}

export const EMPTY_FILTERS: RelationshipFilters = {
  productId: "",
  direction: "both",
  kind: "",
  status: "",
  provenance: "",
};

/**
 * 应用筛选。产品/方向在此重新判定而不是只信服务端：
 * 调用方为了一次拿到完整集合（含来源过滤）往往拉 status=all，
 * 两种来源的数据都要经过同一谓词，结果才一致。
 */
export function filterRelationships(
  rows: readonly ProductRelationshipView[],
  filters: RelationshipFilters,
): ProductRelationshipView[] {
  return rows.filter((row) => {
    if (filters.status && row.status !== filters.status) return false;
    if (filters.kind && row.kind !== filters.kind) return false;
    if (filters.provenance && row.provenance !== filters.provenance) return false;
    if (filters.productId) {
      const isConsumer = row.consumer_product_id === filters.productId;
      const isProvider = row.provider_product_id === filters.productId;
      if (filters.direction === "outgoing" && !isConsumer) return false;
      if (filters.direction === "incoming" && !isProvider) return false;
      if (filters.direction === "both" && !isConsumer && !isProvider) return false;
    }
    return true;
  });
}

/** 是否有任何筛选生效（区分「空」与「筛选后为空」两种空态） */
export function hasActiveFilters(filters: RelationshipFilters): boolean {
  return Boolean(
    filters.productId || filters.kind || filters.status || filters.provenance || filters.direction !== "both",
  );
}

/** 单产品视角：本产品作为使用方（使用的能力）/ 提供方（提供给其他产品） */
export function splitBySide(
  rows: readonly ProductRelationshipView[],
  productId: string,
): {
  consuming: ProductRelationshipView[];
  providing: ProductRelationshipView[];
} {
  return {
    consuming: rows.filter((r) => r.consumer_product_id === productId),
    providing: rows.filter((r) => r.provider_product_id === productId),
  };
}
