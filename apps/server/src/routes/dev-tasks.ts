// DevTasks REST routes —— 原 tasks 正名（执行域：AI/人执行的研发任务）
// docs/design/story-map-redesign.md §3.3；type 字段已废除

import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { generateShortId } from "@x-cartographer/db";
import { findDanglingModuleRefs, productIdOfActivity } from "../lib/module-refs";
import { StoryRepository } from "@x-cartographer/db";
import {
  DevTaskRepository,
  StatusChangeRepository,
  getProductRepository,
} from "@x-cartographer/db";
import { TaskStatus, TaskPriority } from "@x-cartographer/shared";
import { validateDependencies, dependencyViolationResponse } from "../lib/dependency-graph";
import { requireWorkspace, scopeOf, workspaceError, type ScopeEnv } from "../middleware/workspace-scope";
import {
  productIdOfStory,
  resolveTaskProduct,
  workspaceOfProduct,
  workspaceOfTask,
} from "@x-cartographer/db";
import { ensureDb, rowsOf } from "@x-cartographer/db";
import { sql } from "drizzle-orm";
import { WORKSPACE_ERROR_CODES } from "@x-cartographer/shared";

const createDevTaskSchema = z.object({
  storyId: z.string().optional(),
  /** 工程治理类工作项的产品归属（不挂 story 时必填——派生链在 story 为空时断裂） */
  productId: z.string().optional(),
  /** 模块锚定：工程治理类工作的主锚（domain-model §2.5） */
  moduleId: z.string().optional(),
  title: z.string(),
  description: z.string(),
  priority: z.nativeEnum(TaskPriority),
  estimation: z.number(),
  dependencies: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
});

const updateDevTaskSchema = z
  .object({
    title: z.string().optional(),
    description: z.string().optional(),
    priority: z.nativeEnum(TaskPriority).optional(),
    estimation: z.number().optional(),
    dependencies: z.array(z.string()).optional(),
    tags: z.array(z.string()).optional(),
    assignee: z.string().optional(),
    storyId: z.string().nullable().optional(),
    productId: z.string().optional(),
    moduleId: z.string().optional(),
    affectedModules: z.array(z.string()).optional(),
  })
  .strict();

const updateStatusSchema = z.object({
  status: z.nativeEnum(TaskStatus),
  /** 乐观锁：期望的当前状态；提供时以 CAS 原子流转，冲突返回 409 */
  expected_status: z.nativeEnum(TaskStatus).optional(),
  reason: z.string().optional(),
});

const claimDevTaskSchema = z
  .object({
    reason: z.string().trim().min(1),
    agentId: z.string().trim().min(1).optional(),
    sessionId: z.string().trim().min(1).optional(),
  })
  .strict()
  .refine((input) => (input.agentId === undefined) === (input.sessionId === undefined), {
    message: "agentId and sessionId must be supplied together",
  });

const allTasksQuerySchema = z.object({
  status: z.nativeEnum(TaskStatus).optional(),
  priority: z.nativeEnum(TaskPriority).optional(),
  /** 按模块锚定过滤（§6.7 方案 B：工程治理任务的主锚） */
  moduleId: z.string().optional(),
  /** 按产品过滤：任务的产品归属取自带 product_id，缺失时经 story→activity 反查 */
  productId: z.string().optional(),
});

const nextQuerySchema = z.object({
  productId: z.string(),
  /** 只看指派给某人的任务；缺省不按 assignee 过滤 */
  assignee: z.string().optional(),
});

const taskRepo = new DevTaskRepository();
const storyRepo = new StoryRepository();
const statusChangeRepo = new StatusChangeRepository();

/**
 * 统一 REST 输出形状（snake_case）——与 products/milestones/stories 一致。
 * 此前 /:id 与 / 直接返回 drizzle 行（camelCase），与全站其余端点不一致；
 * 调用方（CLI/web）不得不同时处理两种键名。
 */
function toJson(t: {
  id: string;
  storyId: string | null;
  productId: string | null;
  moduleId: string | null;
  title: string;
  description: string;
  priority: string;
  estimation: number;
  status: string;
  dependencies: string[] | null;
  tags: string[] | null;
  affectedModules: string[] | null;
  assignee: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  claimAgentId?: string | null;
  claimSessionId?: string | null;
  claimedAt?: Date | null;
}) {
  return {
    id: t.id,
    story_id: t.storyId,
    product_id: t.productId,
    module_id: t.moduleId,
    title: t.title,
    description: t.description,
    priority: t.priority,
    estimation: t.estimation,
    status: t.status,
    dependencies: t.dependencies ?? [],
    tags: t.tags ?? [],
    affected_modules: t.affectedModules ?? [],
    assignee: t.assignee ?? undefined,
    claim_agent_id: t.claimAgentId ?? undefined,
    claim_session_id: t.claimSessionId ?? undefined,
    claimed_at: t.claimedAt?.toISOString(),
    started_at: t.startedAt?.toISOString(),
    completed_at: t.completedAt?.toISOString(),
    created_at: t.createdAt.toISOString(),
    updated_at: t.updatedAt.toISOString(),
  };
}

/**
 * 校验一组任务 id 都在当前空间（依赖/批量写的前置判定）。
 *
 * 依赖跨空间 = scope 越界（403 `workspace_mismatch`），与「悬空引用」（400
 * dangling_dependency，id 根本不存在）是两件事——合并成一个码会让调用方
 * 无法区分「写错 id」与「试图连别的空间」。
 */
async function crossScopeTaskIds(taskIds: string[], workspaceId: string): Promise<string[]> {
  const db = await ensureDb();
  const out: string[] = [];
  for (const id of taskIds) {
    const [row] = rowsOf(
      await db.execute(sql`SELECT product_id, story_id FROM dev_tasks WHERE id = ${id} LIMIT 1`),
    );
    if (!row) continue; // 悬空交给 dependency-graph 报 dangling_dependency
    const { productId, conflict } = await resolveTaskProduct(id);
    if (conflict) {
      out.push(id);
      continue;
    }
    const ws = await workspaceOfProduct(productId);
    if (!ws || ws !== workspaceId) out.push(id);
  }
  return out;
}

/**
 * 任务是否属于当前空间（写路径前置判定）。
 *
 * 返回 `exists:false` 让调用方保持「不存在的 id 幂等 200」的既有语义，
 * 与「存在但跨空间」（403）区分开。
 */
async function taskInWorkspace(
  taskId: string,
  workspaceId: string,
): Promise<{ ok: true } | { ok: false; exists: boolean }> {
  const task = await taskRepo.findById(taskId);
  if (!task) return { ok: false, exists: false };
  const scope = await workspaceOfTask(taskId);
  return scope.workspaceId === workspaceId && !scope.conflict
    ? { ok: true }
    : { ok: false, exists: true };
}

/**
 * 双锚定的空间解析（story 父链 vs product_id）。
 *
 * 两者都解析出产品且空间不同 → `conflict`，由调用方报 409 `workspace_anchor_conflict`。
 * 绝不静默选一条：那会让「任务属于哪个空间」取决于实现顺序。
 */
async function resolveAnchorScope(
  storyId: string | null | undefined,
  productId: string | null | undefined,
): Promise<{ workspaceId: string | null; conflict: boolean }> {
  const viaStory = storyId ? await productIdOfStory(storyId) : null;
  const storyWs = viaStory ? await workspaceOfProduct(viaStory) : null;
  const directWs = productId ? await workspaceOfProduct(productId) : null;
  if (storyWs && directWs && storyWs !== directWs) {
    return { workspaceId: null, conflict: true };
  }
  return { workspaceId: storyWs ?? directWs ?? null, conflict: false };
}

export const devTasksRoutes = new Hono<ScopeEnv>()
  .use("*", requireWorkspace())
  // GET /api/dev-tasks?storyId=
  .get("/", async (c) => {
    const workspaceId = scopeOf(c);
    const storyId = c.req.query("storyId");
    if (!storyId) return c.json({ error: "storyId required" }, 400);
    const storyProductId = await productIdOfStory(storyId);
    if (!storyProductId) return c.json([]);
    if ((await workspaceOfProduct(storyProductId)) !== workspaceId) return c.json([]);
    return c.json((await taskRepo.findByStoryId(storyId)).map(toJson));
  })
  // GET /api/dev-tasks/next?productId= (拓扑规则)
  //
  // 两种锚定都要参与（domain-model §2.5）：① 故事锚定（深树可达）② 模块锚定
  // （story_id=null，只能经 product_id 定位）。此前只遍历深树，模块锚定任务
  // **永远不出队**——todo 也拿不到，工程治理分支闭环断裂（生产实证 39 条）。
  //
  // 顺序：先深树（活动→故事→任务，保持既有推荐次序），再模块锚定（按创建序），
  // 保证同一状态下结果稳定可复现。
  .get("/next", zValidator("query", nextQuerySchema), async (c) => {
    const workspaceId = scopeOf(c);
    const { productId, assignee } = c.req.valid("query");
    const productRepo = getProductRepository();
    // 跨空间时产品读不到（findById 带 scope）→ 200 + null，不泄露存在性
    const product = await productRepo.findById(productId, workspaceId);
    if (!product) return c.json(null);

    // 全量任务行是唯一数据源：深树看不到模块锚定任务，混用两种形状还会让
    // toJson 的入参类型对不上。深树只用来定**顺序**。
    const allTasks = await taskRepo.findAllTasks();
    const rowById = new Map(allTasks.map((t) => [t.id, t]));
    // ① 故事锚定：保持既有深树推荐次序（活动→故事→任务）
    const treeOrdered: typeof allTasks = [];
    for (const activity of product.user_activities) {
      for (const story of activity.stories || []) {
        for (const t of story.dev_tasks || []) {
          const row = rowById.get(t.id);
          if (row) treeOrdered.push(row);
        }
      }
    }
    // ② 模块锚定：不挂 story，产品归属只能靠 product_id（§2.5 恢复该列的原因），
    //    按创建序排列，保证同一状态下推荐结果稳定可复现
    const moduleAnchored = allTasks
      .filter((t) => t.storyId === null && t.productId === productId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

    const candidates = [...treeOrdered, ...moduleAnchored];
    const completedIds = new Set(
      candidates
        .filter((t) => t.status === TaskStatus.DONE || t.status === TaskStatus.CANCELLED)
        .map((t) => t.id),
    );

    for (const task of candidates) {
      if (task.status !== TaskStatus.TODO) continue;
      if (assignee !== undefined && task.assignee !== assignee) continue;
      // 依赖判定跨两种锚定：只需被依赖任务已完成，不要求与本任务同锚定方式
      const deps = task.dependencies ?? [];
      if (deps.length === 0 || deps.every((depId) => completedIds.has(depId))) {
        return c.json(toJson(task));
      }
    }
    return c.json(null);
  })

  // GET /api/dev-tasks/all (跨产品任务聚合)
  // 以 repo 全量为权威：深树（product.user_activities.stories.dev_tasks）看不到
  // 脱离 story 的工程治理任务（§6.7 方案 B 迁锚后 story_id=null），曾致它们从
  // 本视图消失。product 优先取任务自带的 product_id，否则经 story→activity 反查。
  .get("/all", zValidator("query", allTasksQuerySchema), async (c) => {
    const workspaceId = scopeOf(c);
    const { status, priority, moduleId, productId } = c.req.valid("query");
    const tasks = await taskRepo.findAllTasks();
    // 只聚合本空间：产品集本身已按 scope 取，任务再按解析后归属过滤
    const products = await getProductRepository().findAll(workspaceId);
    const scopeProductIds = new Set(products.map((p) => p.id));
    const productById = new Map(products.map((p) => [p.id, p]));
    // story 上下文两张表：story 本体（标题）与 story→productId（经 activity 归属）
    const storyById = new Map<string, { id: string; title: string }>();
    const productIdByStory = new Map<string, string>();
    for (const p of products) {
      for (const a of p.user_activities ?? []) {
        for (const s of a.stories ?? []) {
          storyById.set(s.id, { id: s.id, title: s.title });
          productIdByStory.set(s.id, p.id);
        }
      }
    }
    const result: Array<
      ReturnType<typeof toJson> & {
        product: { id: string; name: string };
        story: { id: string; title: string } | null;
      }
    > = [];
    for (const t of tasks) {
      if (status && t.status !== status) continue;
      if (priority && t.priority !== priority) continue;
      if (moduleId && t.moduleId !== moduleId) continue;
      const row = toJson(t as never);
      const pid = t.productId ?? (t.storyId ? productIdByStory.get(t.storyId) : undefined) ?? "";
      // scope 过滤：解析不出归属或落在别的空间 → 不参与本空间的聚合
      if (!pid || !scopeProductIds.has(pid)) continue;
      // 产品过滤按**解析后**的归属判定：模块锚定任务只有 product_id，
      // 故事锚定任务可能两者皆备，故不能用 t.productId 直接比。
      if (productId && pid !== productId) continue;
      const story = t.storyId ? storyById.get(t.storyId) : undefined;
      result.push({
        ...row,
        product: { id: pid, name: productById.get(pid)?.name ?? "" },
        story: story ?? null,
      });
    }
    return c.json(result);
  })

  // Active Agent claims only; one collection query for both task anchors.
  .get("/active", async (c) => {
    const workspaceId = scopeOf(c);
    const rows = await taskRepo.findActiveAgentTasks();
    // 并行板只聚合本空间：产品归属已在查询里带出，直接按产品空间过滤
    const scopeProducts = await getProductRepository().findAll(workspaceId);
    const allowed = new Set(scopeProducts.map((p) => p.id));
    return c.json(
      rows
        .filter(({ product }) => allowed.has(product.id))
        .map(({ task, product, storyId, storyTitle }) => ({
          ...toJson(task),
          product_id: product.id,
          product,
          story: storyId ? { id: storyId, title: storyTitle! } : null,
        })),
    );
  })
  // GET /api/dev-tasks/:id
  .get("/:id", async (c) => {
    const workspaceId = scopeOf(c);
    const task = await taskRepo.findById(c.req.param("id"));
    if (!task) return c.json(null);
    const story =
      !task.productId && task.storyId ? await storyRepo.findById(task.storyId) : undefined;
    const productId =
      task.productId ??
      (story?.activityId ? await productIdOfActivity(story.activityId) : undefined);
    // 跨空间 → 200 + null（与全站 GET /:id 一致）
    if (!productId || (await workspaceOfProduct(productId)) !== workspaceId) return c.json(null);
    return c.json({ ...toJson(task), product_id: productId ?? undefined });
  })
  // POST /api/dev-tasks
  .post("/", zValidator("json", createDevTaskSchema), async (c) => {
    const workspaceId = scopeOf(c);
    const input = c.req.valid("json");
    // 依赖图校验（§2.4 必须无环 / §5 无悬空）：新建任务尚不被依赖，无环可成，
    // 但仍须拒绝悬空引用——悬空依赖会让它永久不出队
    const violation = dependencyViolationResponse(
      await validateDependencies(null, input.dependencies),
    );
    if (violation) return c.json(violation, 400);
    // 跨空间依赖：越界而非悬空，单独错误码（见 crossScopeTaskIds）
    const crossDeps = await crossScopeTaskIds(input.dependencies, workspaceId);
    if (crossDeps.length) {
      return workspaceError(
        c,
        WORKSPACE_ERROR_CODES.MISMATCH,
        `依赖任务不属于当前工作空间：${crossDeps.join(", ")}`,
        403,
      );
    }
    // 双锚定 scope 校验：story 父链与 product_id 必须落在同一空间（否则 409）
    const anchor = await resolveAnchorScope(input.storyId, input.productId);
    if (anchor.conflict) {
      return workspaceError(
        c,
        WORKSPACE_ERROR_CODES.ANCHOR_CONFLICT,
        "story 归属与 productId 指向不同工作空间（双锚定冲突）",
        409,
      );
    }
    if (anchor.workspaceId !== null && anchor.workspaceId !== workspaceId) {
      return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, "任务锚定的产品不在当前工作空间", 403);
    }
    const id = await generateShortId("devTask");
    await taskRepo.create(id, {
      // 声明 scope：仓储在闭包锁内重验依赖归属（路由层校验可能已陈旧）
      workspace_id: workspaceId,
      story_id: input.storyId,
      product_id: input.productId,
      module_id: input.moduleId,
      title: input.title,
      description: input.description,
      priority: input.priority,
      estimation: input.estimation,
      dependencies: input.dependencies,
      tags: input.tags,
    });
    return c.json({ success: true, id }, 201);
  })
  // PATCH /api/dev-tasks/:id
  // 显式映射 camelCase → snake_case DTO：仓库层按 `dto.affected_modules` 等读取，
  // 直接透传 input 会让 affectedModules/productId/storyId 被静默丢弃（曾实测复现）。
  // 范式与 stories.ts 的 PATCH 一致。
  .patch("/:id", zValidator("json", updateDevTaskSchema), async (c) => {
    const workspaceId = scopeOf(c);
    const input = c.req.valid("json");
    const taskId = c.req.param("id");
    const current = await taskRepo.findById(taskId);
    if (current) {
      const currentScope = await taskInWorkspace(taskId, workspaceId);
      if (!currentScope.ok) {
        return workspaceError(
          c,
          WORKSPACE_ERROR_CODES.MISMATCH,
          "目标任务不在当前工作空间",
          403,
        );
      }
    }
    const dto: Record<string, unknown> = { workspace_id: workspaceId };
    if (input.title !== undefined) dto.title = input.title;
    if (input.description !== undefined) dto.description = input.description;
    if (input.priority !== undefined) dto.priority = input.priority;
    if (input.estimation !== undefined) dto.estimation = input.estimation;
    if (input.dependencies !== undefined) dto.dependencies = input.dependencies;
    if (input.tags !== undefined) dto.tags = input.tags;
    if (input.assignee !== undefined) dto.assignee = input.assignee;
    if (input.affectedModules !== undefined) dto.affected_modules = input.affectedModules;
    if (input.storyId !== undefined) dto.story_id = input.storyId;
    if (input.productId !== undefined) dto.product_id = input.productId;
    if (input.moduleId !== undefined) dto.module_id = input.moduleId;
    // 依赖图校验（§2.4/§5）：悬空 → 永久阻塞；自环/成环 → 破坏 DAG
    if (input.dependencies !== undefined) {
      const violation = dependencyViolationResponse(
        await validateDependencies(c.req.param("id"), input.dependencies),
      );
      if (violation) return c.json(violation, 400);
      const crossDeps = await crossScopeTaskIds(input.dependencies, workspaceId);
      if (crossDeps.length) {
        return workspaceError(
          c,
          WORKSPACE_ERROR_CODES.MISMATCH,
          `依赖任务不属于当前工作空间：${crossDeps.join(", ")}`,
          403,
        );
      }
    }
    // 改锚定也要校验：新锚定必须落回当前空间，且两锚不冲突
    if (input.storyId !== undefined || input.productId !== undefined) {
      const anchor = await resolveAnchorScope(
        input.storyId ?? (current?.storyId as string | undefined),
        input.productId ?? (current?.productId as string | undefined),
      );
      if (anchor.conflict) {
        return workspaceError(
          c,
          WORKSPACE_ERROR_CODES.ANCHOR_CONFLICT,
          "story 归属与 productId 指向不同工作空间（双锚定冲突）",
          409,
        );
      }
      if (anchor.workspaceId !== null && anchor.workspaceId !== workspaceId) {
        return workspaceError(
          c,
          WORKSPACE_ERROR_CODES.MISMATCH,
          "任务锚定的产品不在当前工作空间",
          403,
        );
      }
    }
    // 模块引用存在性校验（告警不阻断；产品上下文经 story→activity 解析）
    let moduleWarning: string[] = [];
    if (input.affectedModules !== undefined) {
      const task = await taskRepo.findById(c.req.param("id"));
      const storyId = input.storyId ?? (task?.storyId as string | undefined);
      const story = storyId ? await storyRepo.findById(storyId) : undefined;
      const activityId = story?.activityId as string | undefined;
      const productId = activityId ? await productIdOfActivity(activityId) : null;
      moduleWarning = await findDanglingModuleRefs(productId, input.affectedModules);
    }
    await taskRepo.update(c.req.param("id"), dto);
    return c.json({
      success: true,
      ...(moduleWarning.length ? { warnings: { unknown_modules: moduleWarning } } : {}),
    });
  })
  // DELETE /api/dev-tasks/:id
  .delete("/:id", async (c) => {
    const workspaceId = scopeOf(c);
    const taskId = c.req.param("id");
    const scope = await taskInWorkspace(taskId, workspaceId);
    if (!scope.ok) {
      if (!scope.exists) return c.json({ success: true }); // 幂等：不存在同样 200
      return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, "目标任务不在当前工作空间", 403);
    }
    await taskRepo.delete(taskId);
    return c.json({ success: true });
  })
  // POST /api/dev-tasks/:id/status (状态流转 + 账本)
  .post("/:id/status", zValidator("json", updateStatusSchema), async (c) => {
    const workspaceId = scopeOf(c);
    const id = c.req.param("id");
    const input = c.req.valid("json");
    const existing = await taskRepo.findById(id);

    if (!existing) {
      return c.json({ error: `DevTask ${id} not found` }, 404);
    }
    const scope = await taskInWorkspace(id, workspaceId);
    if (!scope.ok) {
      return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, "目标任务不在当前工作空间", 403);
    }
    if (input.status === "cancelled" && !input.reason?.trim()) {
      return c.json({ error: "Cancellation reason is required" }, 400);
    }

    // 乐观锁 CAS：条件下推 WHERE，冲突（expected_status 不匹配）返回 409
    const moved = await taskRepo.compareAndSetStatus(id, input.status, input.expected_status);
    if (!moved) {
      return c.json(
        {
          error: "status conflict",
          detail: `expected_status=${input.expected_status} 与当前状态不一致，任务已被并发修改`,
          current_status: (await taskRepo.findById(id))?.status,
        },
        409,
      );
    }

    await statusChangeRepo.create({
      id: "",
      entity_id: id,
      entity_type: "task",
      previous_status: existing.status,
      new_status: input.status,
      reason: input.reason,
      changed_at: new Date().toISOString(),
    });

    return c.json({ success: true });
  })
  // POST /api/dev-tasks/:id/claim（原子认领：todo + 已满足依赖 → in_progress）
  .post("/:id/claim", zValidator("json", claimDevTaskSchema), async (c) => {
    const workspaceId = scopeOf(c);
    const id = c.req.param("id");
    const input = c.req.valid("json");
    const existing = await taskRepo.findById(id);
    if (!existing) return c.json({ error: `DevTask ${id} not found` }, 404);
    const scope = await taskInWorkspace(id, workspaceId);
    if (!scope.ok) {
      return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, "目标任务不在当前工作空间", 403);
    }

    // claim() 将 todo 状态与依赖完成条件一并下推到同一条 UPDATE，避免 /next
    // 读取后、认领前被并发调用方或上游状态变化穿透。
    if (
      !(await taskRepo.claim(
        id,
        input.reason,
        input.agentId && input.sessionId
          ? { agentId: input.agentId, sessionId: input.sessionId }
          : undefined,
      ))
    ) {
      return c.json(
        {
          error: "claim conflict",
          detail: "任务不是 todo，或仍有未完成依赖，无法认领",
          current_status: (await taskRepo.findById(id))?.status,
        },
        409,
      );
    }

    return c.json({ success: true });
  });
