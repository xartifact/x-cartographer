import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { ensureDb, type DbInstance } from "../db/client";
import { products } from "../db/schema/products";
import {
  productRelationshipEvents,
  productRelationshipRequests,
  productRelationships,
} from "../db/schema/product-relationships";
import { generateShortId } from "../lib/short-id";
import { lockClosureWrites, productsOutsideScope } from "../lib/scope";
import { pgErrorCode } from "../lib/pg-errors";
import type {
  CreateProductRelationshipDTO,
  ProductConsumerGroup,
  ProductRelationship,
  ProductRelationshipEvent,
  ProductRelationshipHistoryEntry,
  ProductRelationshipKind,
  ProductRelationshipListQuery,
  ProductRelationshipStatus,
  ProductRelationshipView,
  ProductRelationshipWriteResult,
  RetireProductRelationshipDTO,
  UpdateProductRelationshipDTO,
} from "@x-cartographer/shared";

/** 关系写失败：status 直接映射 HTTP 码，code 供调用方/CLI 判断 */
export class ProductRelationshipError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: 400 | 403 | 404 | 409 = 400,
    /** 409 冲突时回显的可读上下文（当前关系、引用关系 ID 等） */
    public detail?: Record<string, unknown>,
  ) {
    super(message);
  }
}

type Row = typeof productRelationships.$inferSelect;
type Tx = Parameters<Parameters<DbInstance["transaction"]>[0]>[0];

/** 幂等占位需等待持有者完成时的轮询上限（10ms × 100 ≈ 1s） */
const IN_FLIGHT_POLL_LIMIT = 100;
const IN_FLIGHT_POLL_INTERVAL_MS = 10;

/** 幂等指纹：只对语义字段取稳定串，不含幂等键本身 */
function fingerprintOf(action: string, payload: Record<string, unknown>): string {
  const stable = JSON.stringify(
    Object.keys(payload)
      .sort()
      .map((key) => [key, payload[key]]),
  );
  return `${action}:${stable}`;
}

const sleep = (ms: number) => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

export class ProductRelationshipRepository {
  private toRelationship(row: Row): ProductRelationship {
    return {
      id: row.id,
      consumer_product_id: row.consumerProductId,
      provider_product_id: row.providerProductId,
      kind: row.kind,
      name: row.name,
      description: row.description,
      status: row.status,
      provenance: row.provenance,
      basis: row.basis,
      revision: row.revision,
      created_at: row.createdAt.toISOString(),
      updated_at: row.updatedAt.toISOString(),
    };
  }

  /**
   * 单关系详情。找不到返回 null（与全站 GET /:id「200 + null」一致），
   * CLI 侧负责把 null 变成可读错误。
   */
  /**
   * 关系是否属某空间：两端产品必须同空间（跨空间关系不允许存在，但历史脏数据可能存在）。
   * 两端不同空间 → false（不猜哪端算归属）。
   */
  async belongsToWorkspace(id: string, workspaceId: string): Promise<boolean> {
    const db = await ensureDb();
    const [row] = await db
      .select({
        consumer: productRelationships.consumerProductId,
        provider: productRelationships.providerProductId,
      })
      .from(productRelationships)
      .where(eq(productRelationships.id, id));
    if (!row) return false;
    const parties = await db
      .select({ id: products.id, workspaceId: products.workspaceId })
      .from(products)
      .where(inArray(products.id, [row.consumer, row.provider]));
    const byId = new Map(parties.map((p) => [p.id, p.workspaceId]));
    const consumerWs = byId.get(row.consumer);
    const providerWs = byId.get(row.provider);
    return Boolean(consumerWs && providerWs && consumerWs === providerWs && consumerWs === workspaceId);
  }

  async findById(id: string): Promise<ProductRelationship | null> {
    const db = await ensureDb();
    const [row] = await db
      .select()
      .from(productRelationships)
      .where(eq(productRelationships.id, id));
    return row ? this.toRelationship(row) : null;
  }

  /** 批量读视图：关系 + 对端产品摘要（一次查询，不拉故事树） */
  private async withParties(rows: Row[]): Promise<ProductRelationshipView[]> {
    if (!rows.length) return [];
    const db = await ensureDb();
    const ids = [...new Set(rows.flatMap((r) => [r.consumerProductId, r.providerProductId]))];
    const parties = await db
      .select({ id: products.id, name: products.name })
      .from(products)
      .where(inArray(products.id, ids));
    const byId = new Map(parties.map((p) => [p.id, { id: p.id, name: p.name }]));
    return rows.map((row) => ({
      ...this.toRelationship(row),
      consumer: byId.get(row.consumerProductId) ?? {
        id: row.consumerProductId,
        name: "",
      },
      provider: byId.get(row.providerProductId) ?? {
        id: row.providerProductId,
        name: "",
      },
    }));
  }

  /**
   * 列表：缺省只返回 active（与设计 5.1「默认只展示 active」一致），
   * `status: 'all'` 时不过滤。productId + direction 决定行/列视角。
   */
  async list(
    query: ProductRelationshipListQuery,
    workspaceId?: string,
  ): Promise<ProductRelationshipView[]> {
    const db = await ensureDb();
    const filters = [];
    if (workspaceId) {
      // 只返回本空间关系：两端都必须落在该空间（关系不允许跨空间，这里是读侧确认）
      const inScopeProducts = db
        .select({ id: products.id })
        .from(products)
        .where(eq(products.workspaceId, workspaceId));
      filters.push(
        and(
          inArray(productRelationships.consumerProductId, inScopeProducts),
          inArray(productRelationships.providerProductId, inScopeProducts),
        ),
      );
    }
    const status = query.status ?? "active";
    if (status !== "all") filters.push(eq(productRelationships.status, status));
    if (query.kind) filters.push(eq(productRelationships.kind, query.kind));
    if (query.productId) {
      const direction = query.direction ?? "both";
      const ends =
        direction === "outgoing"
          ? eq(productRelationships.consumerProductId, query.productId)
          : direction === "incoming"
            ? eq(productRelationships.providerProductId, query.productId)
            : or(
                eq(productRelationships.consumerProductId, query.productId),
                eq(productRelationships.providerProductId, query.productId),
              );
      filters.push(ends);
    }
    const rows = await db
      .select()
      .from(productRelationships)
      .where(filters.length ? and(...filters) : undefined)
      .orderBy(asc(productRelationships.createdAt), asc(productRelationships.id));
    return this.withParties(rows);
  }

  /**
   * 直接使用方复核查询（docs/design/product-portfolio.md §5.3，切片 C）。
   *
   * provider → consumer 的一跳 incoming 关系，只取 active/planned：`retired` 已撤销，
   * 既不属当前使用也不是未来计划，必须排除。
   *
   * 归并在仓储内完成（不放进 shared 契约包）：同一使用方的多条关系合并为一条，
   * 但保留全部命中关系——「因哪条登记关系被列入」本身就是复核理由。
   * 输入已按 (created_at, id) 稳定排序，分组按首次出现顺序输出，结果确定。
   *
   * 未知产品返回 null（与全站 `GET /:id` 的「200 + null」一致），CLI 负责变成可读错误。
   * 成本：3 条查询（存在性 + 关系 + 对端摘要），与关系条数无关，**不**拉任何故事树。
   */
  async findDirectConsumers(providerProductId: string): Promise<{
    consumers: ProductConsumerGroup[];
    planned_consumers: ProductConsumerGroup[];
  } | null> {
    const db = await ensureDb();
    const [product] = await db
      .select({ id: products.id })
      .from(products)
      .where(eq(products.id, providerProductId));
    if (!product) return null;
    const rows = await db
      .select()
      .from(productRelationships)
      .where(
        and(
          eq(productRelationships.providerProductId, providerProductId),
          inArray(productRelationships.status, ["active", "planned"]),
        ),
      )
      .orderBy(asc(productRelationships.createdAt), asc(productRelationships.id));
    const views = await this.withParties(rows);
    return {
      consumers: groupByConsumer(views.filter((r) => r.status === "active")),
      planned_consumers: groupByConsumer(views.filter((r) => r.status === "planned")),
    };
  }

  /**
   * 统一历史入口的投影源：按关系 ID 读出全部事件，映射为保留
   * StatusChangeRecord 字段形状 + 前后快照的条目。
   *
   * 关系事件**只**存在于专用表；POST /api/status-changes 的 entity_type
   * 枚举不含 product_relationship，无法伪造。
   */
  async historyFor(entityId: string): Promise<ProductRelationshipHistoryEntry[]> {
    const db = await ensureDb();
    const rows = await db
      .select()
      .from(productRelationshipEvents)
      .where(eq(productRelationshipEvents.relationshipId, entityId))
      // 与 StatusChangeRepository 一致：最新在前（历史入口的既有语义）
      .orderBy(desc(productRelationshipEvents.seq));
    return rows.map((row) => this.toHistoryEntry(row));
  }

  private toHistoryEntry(
    row: typeof productRelationshipEvents.$inferSelect,
  ): ProductRelationshipHistoryEntry {
    return {
      id: row.id,
      entity_id: row.relationshipId,
      entity_type: "product_relationship",
      // 状态轴沿用既有证据字段：created 时前态为空占位
      previous_status: row.previous?.status ?? "(none)",
      new_status: row.current.status,
      reason: row.reason,
      changed_by: row.changedBy ?? undefined,
      changed_at: row.changedAt.toISOString(),
      action: row.action,
      revision: row.revision,
      previous: row.previous ?? null,
      current: row.current,
    };
  }

  /**
   * 关系事件的 scope 投影（同事务写入）。
   *
   * 证据正文（product_relationship_events）append-only；归属放独立索引表。
   * 归属取关系**两端产品**所在的同一空间；两端不同空间（历史脏数据）→ 不写 scope
   * （fail-closed，不猜哪端算归属）。
   */
  private async indexEventScope(
    tx: Tx,
    evidenceId: string,
    consumerProductId: string,
    providerProductId: string,
  ): Promise<void> {
    const { workspaceOfProduct } = await import("../lib/scope");
    const consumerWs = await workspaceOfProduct(consumerProductId, tx as never);
    const providerWs = await workspaceOfProduct(providerProductId, tx as never);
    if (!consumerWs || consumerWs !== providerWs) return;
    await tx.execute(sql`
      INSERT INTO evidence_scope_index (ledger_kind, evidence_id, workspace_id)
      VALUES ('relationship_event', ${evidenceId}, ${consumerWs})
      ON CONFLICT (ledger_kind, evidence_id) DO NOTHING`);
  }

  private async event(
    id: string,
    payload: Omit<ProductRelationshipEvent, "id" | "seq" | "changed_at">,
  ) {
    return {
      id,
      relationshipId: payload.relationship_id,
      action: payload.action,
      previous: payload.previous,
      current: payload.current,
      revision: payload.revision,
      provenance: payload.provenance,
      reason: payload.reason,
      changedBy: payload.changed_by ?? null,
      changedAt: new Date(),
    };
  }

  /**
   * 幂等写入门禁（**数据库内**，无进程内锁）。
   *
   * 语义：先在同一事务里 `INSERT ... ON CONFLICT DO NOTHING` 占位——
   * 抢到行 = 本次请求获得该键的唯一写入资格；抢不到 = 另一请求已持有：
   *   · 指纹不同 → 409 `idempotency_key_reused`（同键不同请求只允许一个成功）
   *   · 指纹相同且已记录结果 → 原样重放，不再写业务表、不再追加事件
   *   · 指纹相同但结果尚未写回（持有者仍在同一事务内工作）→ 轮询读取到结果；
   *     超过上限返回 409 `idempotency_in_flight`，绝不复写业务
   *   · 占位行消失（持有者回滚）→ 重新抢占，失败后同键可重试
   *
   * 占位与业务写、事件、结果写回同事务提交：业务失败即整体回滚（键可重用）。
   * Postgres 下后到者会被唯一索引阻塞到先到者提交/回滚；PGlite 单连接下
   * 语句交错执行，由轮询补齐同样的语义。
   */
  private async withIdempotency(
    key: string,
    fingerprint: string,
    work: (tx: Tx) => Promise<ProductRelationshipWriteResult>,
  ): Promise<ProductRelationshipWriteResult> {
    const db = await ensureDb();
    return db.transaction(async (tx) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const claimed = await tx
          .insert(productRelationshipRequests)
          .values({ key, fingerprint, response: null, createdAt: new Date() })
          .onConflictDoNothing()
          .returning({ key: productRelationshipRequests.key });

        if (claimed.length) {
          const result = await work(tx);
          const stored = await tx
            .update(productRelationshipRequests)
            .set({ response: result })
            .where(
              and(
                eq(productRelationshipRequests.key, key),
                isNull(productRelationshipRequests.response),
              ),
            )
            .returning({ key: productRelationshipRequests.key });
          if (!stored.length)
            throw new ProductRelationshipError(
              "idempotency_conflict",
              "幂等键的结果已被并发写入，请重新读取该请求结果",
              409,
            );
          return result;
        }

        const settled = await this.settledResult(tx, key, fingerprint);
        if (settled !== null) return settled;
        // 占位行已被持有者回滚（业务失败）：重新抢占，允许同键成功重试
      }
      throw new ProductRelationshipError(
        "idempotency_in_flight",
        "同一幂等键的请求仍在处理中，请稍后重试",
        409,
      );
    });
  }

  /**
   * 读取已存在占位行的结果。
   *
   * 返回 null 表示占位行已不存在（持有者回滚），调用方应重新抢占；
   * 返回结果表示重放；指纹不同直接 409。
   */
  private async settledResult(
    tx: Tx,
    key: string,
    fingerprint: string,
  ): Promise<ProductRelationshipWriteResult | null> {
    for (let poll = 0; poll < IN_FLIGHT_POLL_LIMIT; poll++) {
      const [row] = await tx
        .select()
        .from(productRelationshipRequests)
        .where(eq(productRelationshipRequests.key, key));
      if (!row) return null;
      if (row.fingerprint !== fingerprint)
        throw new ProductRelationshipError(
          "idempotency_key_reused",
          "该幂等键已用于另一请求；请换新键或原样重放",
          409,
        );
      if (row.response) return row.response as ProductRelationshipWriteResult;
      await sleep(IN_FLIGHT_POLL_INTERVAL_MS);
    }
    throw new ProductRelationshipError(
      "idempotency_in_flight",
      "同一幂等键的请求仍在处理中，请稍后重试",
      409,
    );
  }

  /**
   * 创建关系。
   *
   * - 关系 ID / 事件 ID **在事务外**预分配（generateShortId 内含 CREATE SEQUENCE，
   *   在事务内调用会与连接初始化重入）。
   * - 重复（同双方+kind+trim 名称且未撤销）返回已有关系 + 提示，不新增记录/事件。
   * - 幂等占位、业务写、事件与结果写回同一事务。
   */
  async create(dto: CreateProductRelationshipDTO): Promise<ProductRelationshipWriteResult> {
    if (dto.consumer_product_id === dto.provider_product_id)
      throw new ProductRelationshipError("self_relationship", "产品不能与自己建立关系");
    const name = dto.name.trim();
    if (!name) throw new ProductRelationshipError("name_required", "协作名称不能为空");
    if (!dto.reason.trim()) throw new ProductRelationshipError("reason_required", "请填写变更理由");
    const status: ProductRelationshipStatus = dto.status ?? "planned";
    if (status === "retired")
      throw new ProductRelationshipError("invalid_status", "新建关系不能直接是已撤销状态");
    if (!dto.basis.trim())
      throw new ProductRelationshipError(
        "basis_required",
        status === "active" ? "声明当前使用（active）时必须提供依据" : "依据不能为空",
      );

    const fingerprint = fingerprintOf("create", {
      consumer: dto.consumer_product_id,
      provider: dto.provider_product_id,
      kind: dto.kind,
      name,
      description: dto.description ?? "",
      status,
      basis: dto.basis.trim(),
      provenance: dto.provenance ?? "agent_inferred",
      reason: dto.reason.trim(),
    });
    const identity = {
      consumer_product_id: dto.consumer_product_id,
      provider_product_id: dto.provider_product_id,
      kind: dto.kind,
      name,
    };

    // 预分配：事务外完成序列分配，事务内只做受控写入。
    const relationshipId = await generateShortId("productRelationship");
    const eventId = await generateShortId("productRelationshipEvent");

    try {
      return await this.withIdempotency(dto.idempotency_key, fingerprint, async (tx) => {
        // 闭包写锁：与迁移提交互斥。迁移会在事务内重算「是否存在跨空间边」，
        // 若关系写入不参与同一把锁，提交后仍可能冒出一条跨空间边。
        await lockClosureWrites(tx as never);
        /**
         * **锁内重验归属**：路由层在等锁前校验过两端同空间，但那可能是陈旧状态
         * （迁移在两者之间提交了）。这里用声明 scope 在同一事务、同一锁下重读，
         * 不一致即拒绝——绝不把「等锁前通过」当作结论。
         */
        if (dto.workspace_id) {
          const outside = await productsOutsideScope(
            tx as never,
            [dto.consumer_product_id, dto.provider_product_id],
            dto.workspace_id,
          );
          if (outside.length) {
            throw new ProductRelationshipError(
              "workspace_mismatch",
              `关系两端必须都在当前工作空间：${outside.join(", ")}`,
              403,
            );
          }
        }
        const existing = await findByIdentity(tx, identity);
        if (existing) return duplicateResult(this.toRelationship(existing));

        const [row] = await tx
          .insert(productRelationships)
          .values({
            id: relationshipId,
            consumerProductId: dto.consumer_product_id,
            providerProductId: dto.provider_product_id,
            kind: dto.kind,
            name,
            description: dto.description ?? "",
            status,
            provenance: dto.provenance ?? "agent_inferred",
            basis: dto.basis.trim(),
            revision: 1,
            createdAt: new Date(),
            updatedAt: new Date(),
          })
          .returning();
        const relationship = this.toRelationship(row!);
        await tx.insert(productRelationshipEvents).values(
          await this.event(eventId, {
            relationship_id: relationship.id,
            action: "created",
            previous: null,
            current: relationship,
            revision: relationship.revision,
            provenance: relationship.provenance,
            reason: dto.reason.trim(),
            changed_by: dto.changed_by,
          }),
        );
        await this.indexEventScope(
          tx,
          eventId,
          relationship.consumer_product_id,
          relationship.provider_product_id,
        );
        return { relationship, duplicate: false };
      });
    } catch (err) {
      /**
       * 并发创建同一关系身份（不同幂等键）：部分唯一索引判定先到者胜。
       * 事务已整体回滚（占位也回滚），这里再做一次完整的幂等写：
       * 重新抢占键 → 读回已存在的关系 → 记录「重复命中」结果并提交。
       * 不重放业务写，也不吞掉真实错误。
       */
      if (pgErrorCode(err) !== "23505") throw err;
      return this.withIdempotency(dto.idempotency_key, fingerprint, async (tx) => {
        const concurrent = await findByIdentity(tx, identity);
        if (!concurrent) throw err;
        return duplicateResult(this.toRelationship(concurrent));
      });
    }
  }

  /**
   * 更新：仅描述 / 依据 / planned→active。身份字段固定，撤销走 retire。
   * CAS 用 `revision` 条件更新；零行受影响 = 冲突（409 + 当前快照）。
   */
  async update(
    id: string,
    dto: UpdateProductRelationshipDTO,
  ): Promise<ProductRelationshipWriteResult> {
    if (!dto.reason.trim()) throw new ProductRelationshipError("reason_required", "请填写变更理由");
    const fingerprint = fingerprintOf("update", {
      id,
      description: dto.description ?? null,
      basis: dto.basis ?? null,
      status: dto.status ?? null,
      expected_revision: dto.expected_revision,
      provenance: dto.provenance ?? null,
      reason: dto.reason.trim(),
    });
    const current = await this.findById(id);
    if (!current) throw new ProductRelationshipError("relationship_not_found", "关系不存在", 404);
    const eventId = await generateShortId("productRelationshipEvent");

    return this.withIdempotency(dto.idempotency_key, fingerprint, async (tx) => {
      const [before] = await tx
        .select()
        .from(productRelationships)
        .where(eq(productRelationships.id, id))
        .for("update");
      if (!before) throw new ProductRelationshipError("relationship_not_found", "关系不存在", 404);
      const previous = this.toRelationship(before);
      if (previous.status === "retired")
        throw new ProductRelationshipError(
          "relationship_retired",
          "已撤销关系只读，请重建新关系",
          409,
        );
      if (previous.revision !== dto.expected_revision)
        throw new ProductRelationshipError(
          "revision_conflict",
          `关系已更新到 revision ${previous.revision}；请读回对照后再提交`,
          409,
          { current: previous },
        );
      if (dto.basis !== undefined && !dto.basis.trim())
        throw new ProductRelationshipError("basis_required", "依据不能为空");
      if (dto.status === "active") {
        if (!(dto.basis ?? previous.basis).trim())
          throw new ProductRelationshipError("basis_required", "声明 active 时必须提供依据");
        if (previous.status !== "planned")
          throw new ProductRelationshipError(
            "invalid_transition",
            `不允许 ${previous.status} → active`,
            409,
          );
      }

      const [row] = await tx
        .update(productRelationships)
        .set({
          description: dto.description ?? previous.description,
          basis: dto.basis?.trim() ?? previous.basis,
          status: dto.status ?? previous.status,
          provenance: dto.provenance ?? previous.provenance,
          revision: previous.revision + 1,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(productRelationships.id, id),
            eq(productRelationships.revision, dto.expected_revision),
          ),
        )
        .returning();
      if (!row)
        throw new ProductRelationshipError(
          "revision_conflict",
          "关系已被并发修改，请读回对照后重试",
          409,
          { current: previous },
        );

      const relationship = this.toRelationship(row);
      await tx.insert(productRelationshipEvents).values(
        await this.event(eventId, {
          relationship_id: relationship.id,
          action: "updated",
          previous,
          current: relationship,
          revision: relationship.revision,
          provenance: relationship.provenance,
          reason: dto.reason.trim(),
          changed_by: dto.changed_by,
        }),
      );
      await this.indexEventScope(
        tx,
        eventId,
        relationship.consumer_product_id,
        relationship.provider_product_id,
      );
      return { relationship, duplicate: false };
    });
  }

  /**
   * 撤销（retired）：无物理删除。撤销后只读，再次采用需新建关系。
   * 端点仍然被引用，产品删除继续 409——撤销不是删除授权。
   */
  async retire(
    id: string,
    dto: RetireProductRelationshipDTO,
  ): Promise<ProductRelationshipWriteResult> {
    if (!dto.reason.trim()) throw new ProductRelationshipError("reason_required", "请填写撤销理由");
    const fingerprint = fingerprintOf("retire", {
      id,
      expected_revision: dto.expected_revision,
      reason: dto.reason.trim(),
    });
    const current = await this.findById(id);
    if (!current) throw new ProductRelationshipError("relationship_not_found", "关系不存在", 404);
    const eventId = await generateShortId("productRelationshipEvent");

    return this.withIdempotency(dto.idempotency_key, fingerprint, async (tx) => {
      const [before] = await tx
        .select()
        .from(productRelationships)
        .where(eq(productRelationships.id, id))
        .for("update");
      if (!before) throw new ProductRelationshipError("relationship_not_found", "关系不存在", 404);
      const previous = this.toRelationship(before);
      if (previous.status === "retired")
        throw new ProductRelationshipError("already_retired", "该关系已撤销", 409, {
          current: previous,
        });
      if (previous.revision !== dto.expected_revision)
        throw new ProductRelationshipError(
          "revision_conflict",
          `关系已更新到 revision ${previous.revision}；请读回对照后再撤销`,
          409,
          { current: previous },
        );

      const [row] = await tx
        .update(productRelationships)
        .set({
          status: "retired",
          revision: previous.revision + 1,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(productRelationships.id, id),
            eq(productRelationships.revision, dto.expected_revision),
          ),
        )
        .returning();
      if (!row)
        throw new ProductRelationshipError(
          "revision_conflict",
          "关系已被并发修改，请读回对照后重试",
          409,
          { current: previous },
        );
      const relationship = this.toRelationship(row);
      await tx.insert(productRelationshipEvents).values(
        await this.event(eventId, {
          relationship_id: relationship.id,
          action: "retired",
          previous,
          current: relationship,
          revision: relationship.revision,
          provenance: relationship.provenance,
          reason: dto.reason.trim(),
          changed_by: dto.changed_by,
        }),
      );
      await this.indexEventScope(
        tx,
        eventId,
        relationship.consumer_product_id,
        relationship.provider_product_id,
      );
      return { relationship, duplicate: false };
    });
  }
}

/**
 * 按使用方归并同状态的关系（直接使用方复核查询的输出形状）。
 *
 * 输入顺序即输出顺序：先出现的使用方先列出，同一使用方的关系保持原序，
 * 因此结果对同一数据集是确定的（不依赖 Map 迭代细节或额外排序）。
 */
function groupByConsumer(views: ProductRelationshipView[]): ProductConsumerGroup[] {
  const groups: ProductConsumerGroup[] = [];
  const byConsumer = new Map<string, ProductConsumerGroup>();
  for (const relationship of views) {
    const consumerId = relationship.consumer_product_id;
    let group = byConsumer.get(consumerId);
    if (!group) {
      group = { product: relationship.consumer, relationships: [] };
      byConsumer.set(consumerId, group);
      groups.push(group);
    }
    group.relationships.push(relationship);
  }
  return groups;
}

function duplicateResult(relationship: ProductRelationship): ProductRelationshipWriteResult {
  return {
    relationship,
    duplicate: true,
    hint: `已存在未撤销的同类关系（${relationship.id}），未新增记录；如需调整请更新或撤销后重建`,
  };
}

/**
 * 未撤销关系的重复查找：谓词与部分唯一索引
 * `(consumer, provider, kind, btrim(name)) WHERE status <> 'retired'` 同构。
 */
async function findByIdentity(
  reader: Pick<DbInstance, "select">,
  identity: {
    consumer_product_id: string;
    provider_product_id: string;
    kind: ProductRelationshipKind;
    name: string;
  },
): Promise<Row | undefined> {
  const [row] = await reader
    .select()
    .from(productRelationships)
    .where(
      and(
        eq(productRelationships.consumerProductId, identity.consumer_product_id),
        eq(productRelationships.providerProductId, identity.provider_product_id),
        eq(productRelationships.kind, identity.kind),
        sql`btrim(${productRelationships.name}) = ${identity.name.trim()}`,
        sql`${productRelationships.status} <> 'retired'`,
      ),
    );
  return row;
}

export const productRelationshipRepository = new ProductRelationshipRepository();

/** 供路由层复用：把仓库错误转成 HTTP 响应体 */
export function relationshipErrorBody(error: ProductRelationshipError): {
  error: string;
  detail: string;
  [key: string]: unknown;
} {
  return {
    error: error.code,
    detail: error.message,
    ...(error.detail ?? {}),
  };
}
