import { eq, and, sql, isNotNull } from "drizzle-orm";
import { ensureDb, rowsOf } from "../db/client";
import {
  indexStatusChangeScope,
  lockClosureWrites,
  productsOutsideScope,
} from "../lib/scope";

/**
 * 任务自身锚定的锁内重验：`story_id` 父链与 `product_id` 都必须落在声明 scope。
 *
 * 只校验依赖端是不够的：迁移先提交后，依赖可能仍在原空间（校验通过），
 * 而本任务的父产品已被迁走 —— 这样仍会写出一条跨空间边。
 * 双锚同时校验：两者解析出的归属不同（`workspace_anchor_conflict`）也在此拒绝。
 */
async function assertTaskAnchorsInScope(
  db: unknown,
  storyId: string | null | undefined,
  productId: string | null | undefined,
  workspaceId: string | undefined,
): Promise<void> {
  if (!workspaceId) return;
  const { rowsOf } = await import("../db/client");
  const { sql } = await import("drizzle-orm");
  const conn = db as { execute: (q: unknown) => Promise<unknown> };

  const storyWs = storyId
    ? (rowsOf(
        await conn.execute(sql`
          SELECT p.workspace_id AS workspace_id
          FROM user_stories s
          JOIN user_activities a ON a.id = s.activity_id
          JOIN products p ON p.id = a.product_id
          WHERE s.id = ${storyId} LIMIT 1`),
      )[0]?.workspace_id as string | undefined)
    : undefined;
  const productWs = productId
    ? (rowsOf(
        await conn.execute(sql`SELECT workspace_id FROM products WHERE id = ${productId} LIMIT 1`),
      )[0]?.workspace_id as string | undefined)
    : undefined;

  const { WorkspaceError } = await import("./workspace-error");
  if (storyWs && productWs && storyWs !== productWs) {
    throw new WorkspaceError(
      "workspace_anchor_conflict",
      "story 归属与 productId 指向不同工作空间（双锚定冲突）",
      409,
    );
  }
  const resolved = storyWs ?? productWs;
  if (resolved && resolved !== workspaceId) {
    throw new WorkspaceError(
      "workspace_mismatch",
      "任务锚定的实体不在当前工作空间",
      403,
    );
  }
}

/**
 * 依赖边锁内重验：两端任务的产品归属都必须等于声明 scope。
 *
 * 任务的产品归属取双锚定（`product_id` 或 story→activity→product）。
 * 解析不出归属（已删/无锚定）时不在此阻断——那属于悬空或既有的宽松语义，
 * 由路由层的 dependency-graph 判定；此处只拦「明确落在别的空间」。
 */
async function assertDependenciesInScope(
  db: unknown,
  dependencyIds: string[],
  workspaceId: string | undefined,
): Promise<void> {
  if (!workspaceId || dependencyIds.length === 0) return;
  const { rowsOf } = await import("../db/client");
  const { sql } = await import("drizzle-orm");
  const conn = db as { execute: (q: unknown) => Promise<unknown> };
  const list = sql.raw(
    `ARRAY[${dependencyIds.map((i) => `'${i.replace(/'/g, "''")}'`).join(",")}]::text[]`,
  );
  const rows = rowsOf(
    await conn.execute(sql`
      SELECT t.id,
             COALESCE(t.product_id, (
               SELECT a.product_id FROM user_stories s
                 JOIN user_activities a ON a.id = s.activity_id
                WHERE s.id = t.story_id LIMIT 1)) AS resolved_product,
             (SELECT p.workspace_id FROM products p
               WHERE p.id = COALESCE(t.product_id, (
                 SELECT a.product_id FROM user_stories s
                   JOIN user_activities a ON a.id = s.activity_id
                  WHERE s.id = t.story_id LIMIT 1))) AS workspace_id
      FROM dev_tasks t WHERE t.id = ANY(${list})`),
  );
  const outside = rows
    .filter((r) => typeof r.workspace_id === "string" && r.workspace_id !== workspaceId)
    .map((r) => String(r.id));
  if (outside.length) {
    const { WorkspaceError } = await import("./workspace-error");
    throw new WorkspaceError(
      "workspace_mismatch",
      `依赖任务不在当前工作空间：${outside.join(", ")}`,
      403,
    );
  }
}
import { devTasks } from "../db/schema/dev-tasks";
import { products } from "../db/schema/products";
import { userStories } from "../db/schema/user-stories";
import { userActivities } from "../db/schema/user-activities";
import { statusChanges } from "../db/schema/status-changes";
import { generateShortId } from "../lib/short-id";
import type { AgentClaimIdentity } from "@x-cartographer/shared";
import type { CreateDevTaskDTO, UpdateDevTaskDTO } from "@x-cartographer/shared";

/**
 * 状态流转要维护的 started_at / completed_at（由新状态派生 + COALESCE 保序，
 * 单语句完成，不破坏 CAS 原子性——故无需先读旧行）。
 *
 * 两列此前无任何写入路径：唯一写它们的是 `PUT /api/products/full`（CLI 无命令，
 * P5 下 agent 不可达），故生产 593 条任务、472 条 done 全部为空——UI「完成时间」
 * 分支是死代码。语义：
 * - 进入「进行中」组（in_progress / in_review / testing）→ startedAt 首次置位
 *   （COALESCE 保留更早的开始时间：重开不清，活确实开始过）
 * - 进入 done → completedAt = now()
 * - 其余（backlog / todo / cancelled，含从 done 退回）→ completedAt 清空
 *   （不是"已完成"）
 *
 * 直接 backlog→done 只记完成时间、不伪造开始时间（没有证据表明开始过，不猜）。
 */
function statusTimestamps(newStatus: string): {
  startedAt?: Date | null | ReturnType<typeof sql>;
  completedAt?: Date | null;
} {
  if (newStatus === "done") return { completedAt: new Date() };
  if (newStatus === "in_progress" || newStatus === "in_review" || newStatus === "testing") {
    return { startedAt: sql`coalesce(${devTasks.startedAt}, now())`, completedAt: null };
  }
  // backlog / todo / cancelled：不是"已完成"
  return { completedAt: null };
}

/**
 * 研发任务（DevTask）repository —— 原 TaskRepository 正名。
 */
export class DevTaskRepository {
  async findById(id: string) {
    const db = await ensureDb();
    return db.query.devTasks.findFirst({ where: eq(devTasks.id, id) });
  }

  async findByStoryId(storyId: string) {
    const db = await ensureDb();
    return db.query.devTasks.findMany({
      where: eq(devTasks.storyId, storyId),
    });
  }

  /** 按模块锚定查询（§6.7 方案 B：工程治理类任务脱离 story 后的唯一检索路径） */
  async findByModuleId(moduleId: string) {
    const db = await ensureDb();
    return db.query.devTasks.findMany({
      where: eq(devTasks.moduleId, moduleId),
    });
  }

  /** 全量（跨产品聚合视图用；深树路径看不到脱离 story 的任务，此处是权威） */
  async findAllTasks() {
    const db = await ensureDb();
    return db.query.devTasks.findMany();
  }

  async findActiveAgentTasks() {
    const db = await ensureDb();
    return db
      .select({
        task: devTasks,
        product: { id: products.id, name: products.name },
        storyId: userStories.id,
        storyTitle: userStories.title,
      })
      .from(devTasks)
      .leftJoin(userStories, eq(devTasks.storyId, userStories.id))
      .leftJoin(userActivities, eq(userStories.activityId, userActivities.id))
      .innerJoin(
        products,
        eq(products.id, sql`coalesce(${devTasks.productId}, ${userActivities.productId})`),
      )
      .where(
        and(
          eq(devTasks.status, "in_progress"),
          isNotNull(devTasks.claimedAt),
          isNotNull(devTasks.claimAgentId),
          isNotNull(devTasks.claimSessionId),
          sql`length(trim(${devTasks.claimAgentId})) > 0`,
          sql`length(trim(${devTasks.claimSessionId})) > 0`,
        ),
      );
  }

  async create(id: string, dto: CreateDevTaskDTO): Promise<void> {
    const db = await ensureDb();
    const now = new Date();
    const values = {
      id,
      storyId: dto.story_id ?? null,
      productId: dto.product_id ?? null,
      moduleId: dto.module_id ?? null,
      title: dto.title,
      description: dto.description,
      priority: dto.priority,
      estimation: dto.estimation,
      status: "backlog",
      dependencies: dto.dependencies ?? [],
      tags: dto.tags ?? [],
      createdAt: now,
      updatedAt: now,
    };
    /**
     * 依赖是跨产品引用：与迁移提交互斥（同一把 advisory lock），否则
     * 「迁移事务重算闭包之后、提交之前」新建的跨空间依赖会让闭包校验失效。
     * 无依赖时不存在边写入，不必取锁。
     */
    if ((dto.dependencies ?? []).length) {
      await db.transaction(async (tx) => {
        await lockClosureWrites(tx as never);
        // 锁内重验（两侧都要查，只查依赖端会漏）：
        //   ① 本任务自己的锚定（product_id / story→activity→product）必须仍在声明 scope；
        //   ② 依赖的另一端也必须在声明 scope。
        // 场景：迁移先提交 → 依赖仍在原空间通过，而本任务父产品已迁走，
        // 于是写出一条跨空间边。只校验 ① 或只校验 ② 都挡不住它。
        await assertTaskAnchorsInScope(tx as never, dto.story_id, dto.product_id, dto.workspace_id);
        await assertDependenciesInScope(tx as never, dto.dependencies!, dto.workspace_id);
        await tx.insert(devTasks).values(values);
      });
      return;
    }
    await db.insert(devTasks).values(values);
  }

  async update(id: string, dto: UpdateDevTaskDTO): Promise<void> {
    const db = await ensureDb();
    const updateData: Record<string, unknown> = { updatedAt: new Date() };
    if (dto.title !== undefined) updateData.title = dto.title;
    if (dto.description !== undefined) updateData.description = dto.description;
    // priority 曾漏在这一链里：route 映射了 dto.priority，但仓库层无对应分支，
    // 于是 PATCH {"priority":"P0"} 返回 200 success 而库里值不变（静默丢弃）。
    if (dto.priority !== undefined) updateData.priority = dto.priority;
    if (dto.estimation !== undefined) updateData.estimation = dto.estimation;
    if (dto.dependencies !== undefined) updateData.dependencies = dto.dependencies;
    if (dto.tags !== undefined) updateData.tags = dto.tags;
    if (dto.affected_modules !== undefined) updateData.affectedModules = dto.affected_modules;
    if (dto.assignee !== undefined) updateData.assignee = dto.assignee;
    if (dto.story_id !== undefined) updateData.storyId = dto.story_id;
    if (dto.product_id !== undefined) updateData.productId = dto.product_id;
    if (dto.module_id !== undefined) updateData.moduleId = dto.module_id;

    if (dto.dependencies !== undefined) {
      // 同 create：依赖边写入与迁移提交互斥，且锁内重验依赖/本任务归属
      await db.transaction(async (tx) => {
        await lockClosureWrites(tx as never);
        await assertDependenciesInScope(
          tx as never,
          dto.dependencies as string[],
          dto.workspace_id,
        );
        if (dto.workspace_id) {
          // 库内既有锚定 + 本次要写成的新锚定，都要在锁内重查
          const [row] = rowsOf(
            await (tx as never as { execute: (q: unknown) => Promise<unknown> }).execute(sql`
              SELECT story_id, product_id FROM dev_tasks WHERE id = ${id}`),
          );
          await assertTaskAnchorsInScope(
            tx as never,
            (dto.story_id !== undefined ? dto.story_id : (row?.story_id as string | null)) ?? null,
            (dto.product_id !== undefined ? dto.product_id : (row?.product_id as string | null)) ?? null,
            dto.workspace_id,
          );
        }
        await tx.update(devTasks).set(updateData).where(eq(devTasks.id, id));
      });
      return;
    }
    await db.update(devTasks).set(updateData).where(eq(devTasks.id, id));
  }

  /**
   * 乐观锁状态流转（compare-and-set）：expectedStatus 存在时条件下推至 WHERE，
   * 保证「读-判-写」原子性（并发认领场景，docs/design/task-claim-concurrency.md §2）。
   * @returns 是否确实发生了流转（受影响行数 > 0）
   */
  async compareAndSetStatus(
    id: string,
    newStatus: string,
    expectedStatus?: string,
  ): Promise<boolean> {
    const db = await ensureDb();
    const condition =
      expectedStatus !== undefined
        ? and(eq(devTasks.id, id), eq(devTasks.status, expectedStatus))
        : eq(devTasks.id, id);
    const moved = await db
      .update(devTasks)
      .set({
        status: newStatus,
        ...statusTimestamps(newStatus),
        ...(newStatus !== "in_progress"
          ? { claimAgentId: null, claimSessionId: null, claimedAt: null }
          : {}),
        updatedAt: new Date(),
      })
      .where(condition)
      .returning({ id: devTasks.id });
    return moved.length > 0;
  }

  /**
   * 原子认领：只有 todo 且全部依赖已结束的任务才能进入 in_progress。
   *
   * 依赖检查与状态转换必须在同一条 UPDATE 的 WHERE 内完成，不能先读后写；
   * 否则并发 Agent 可在两步之间绕过就绪条件。与 /next 一致，done / cancelled
   * 都满足依赖；LEFT JOIN 的空行也会阻止存量悬空依赖被认领。
   */
  async claim(id: string, reason: string, identity?: AgentClaimIdentity): Promise<boolean> {
    const db = await ensureDb();
    const dependenciesFinished = sql`not exists (
      select 1
      from jsonb_array_elements_text(${devTasks.dependencies}) as dependency(id)
      left join dev_tasks as dependency_task on dependency_task.id = dependency.id
      where dependency_task.id is null or dependency_task.status not in ('done', 'cancelled')
    )`;
    const eventId = await generateShortId("statusChange");
    return db.transaction(async (tx) => {
      const now = new Date();
      const moved = await tx
        .update(devTasks)
        .set({
          status: "in_progress",
          ...statusTimestamps("in_progress"),
          updatedAt: now,
          claimAgentId: identity?.agentId ?? null,
          claimSessionId: identity?.sessionId ?? null,
          claimedAt: identity ? now : null,
        })
        .where(and(eq(devTasks.id, id), eq(devTasks.status, "todo"), dependenciesFinished))
        .returning({ id: devTasks.id });
      if (!moved.length) return false;
      await tx.insert(statusChanges).values({
        id: eventId,
        entityId: id,
        entityType: "task",
        previousStatus: "todo",
        newStatus: "in_progress",
        reason,
        changedBy: identity
          ? JSON.stringify({ agent_id: identity.agentId, session_id: identity.sessionId })
          : null,
        changedAt: now,
      });
      // 证据 scope 投影（同事务）：claim 直接写 status_changes，绕过了
      // StatusChangeRepository.create 的索引逻辑，故在此补齐——
      // 漏写会让这条状态证据在按空间的历史查询里不可见（fail-closed 但属意外丢失）。
      await indexStatusChangeScope(tx as never, eventId, "task", id);
      return true;
    });
  }

  async delete(id: string): Promise<void> {
    const db = await ensureDb();
    await db.delete(devTasks).where(eq(devTasks.id, id));
  }
}
