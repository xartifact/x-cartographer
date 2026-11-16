import { createSampleProduct } from "../lib/create-sample-product";
// Products REST routes —— 原 projects 正名（docs/design/story-map-redesign.md）
//
// **全部端点都需要 X-Workspace-Id**（内容 scope）：
// - 列表 / 搜索 / profile-directory：缺 scope → 400，只返回本空间（不存在全量分支）
// - GET /:id 与 /:id/consumers：跨空间 → 200 + null（不泄露存在性）
// - POST/PATCH/DELETE 与族归属写入：目标必须属请求声明的空间，否则 403（不回显外域字段）
// - PATCH 不接受 workspace 变更：换空间只能走迁移预检/提交，否则会绕过闭包校验

import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import {
  ProductReferencedError,
  ProductFamilyRepository,
  generateShortId,
  getProductRepository,
  preflightTransfer,
  productRelationshipRepository,
} from "@x-cartographer/db";
import type {
  ProductDirectConsumersView,
  ProductProfileDirectoryEntry,
} from "@x-cartographer/shared";
import { WORKSPACE_ERROR_CODES } from "@x-cartographer/shared";
import { getAdrRepository } from "@x-cartographer/db";
import { recordConstraintWrite } from "../lib/constraint-ledger";
import { requireWorkspace, scopeOf, workspaceError, type ScopeEnv } from "../middleware/workspace-scope";

/**
 * 覆盖边界说明（随响应返回，CLI/Web 直接展示，不各自改写）。
 *
 * 空结果必须被读成「登记范围内无匹配」，而不是「无影响」——接口、版本、运行环境
 * 这些信息都不在关系表里，登记范围外的东西无法被这套查询证伪。
 */
const PRODUCT_CONSUMERS_NOTE =
  "仅覆盖已登记关系（提供方 → 使用方，一跳）；未登记关系不在本结果内，空结果表示当前登记范围内无匹配使用方，不代表无影响。结果只是候选复核对象，需人工或外部 Agent 核对接口、版本与环境。";

/**
 * 产品资料（metadata.profile）：三项可选结构化资料。
 *
 * 严格对象：未知键直接 400，而不是被 jsonb 静默吞掉（本项目最高频缺陷类型）。
 * 空串是合法值，表示「显式清空该字段」。
 */
const productProfileSchema = z
  .object({
    english_name: z.string().max(200).optional(),
    chinese_name: z.string().max(200).optional(),
    naming_rationale: z.string().max(2000).optional(),
  })
  .strict();

const createProductSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  tech_stack: z.array(z.string()).optional(),
  workspace_dir: z.string().optional(),
  provenance: z.enum(["human_asserted", "agent_inferred", "imported"]).optional(),
  profile: productProfileSchema.optional(),
  /** 内容 scope：若给出必须与 header 一致（允许但不要求，body 不能扩大 scope） */
  workspaceId: z.string().min(1).optional(),
  /** 主产品族：须属同一空间且 active；未归族则不传 */
  familyId: z.string().min(1).nullable().optional(),
});

const updateProductSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
  metadata: z
    .object({ profile: productProfileSchema.optional() })
    .passthrough()
    .optional(),
  /** `null` = 显式移出族（合法）；指向归档族 → 409 family_archived */
  familyId: z.string().min(1).nullable().optional(),
  /**
   * 只用于给出可辨识错误的 400：**不接受**通过 PATCH 换空间。
   * 换空间必须走 /api/product-transfers（闭包校验 + 单事务）。
   */
  workspaceId: z.string().optional(),
});

const familyRepo = new ProductFamilyRepository();

/**
 * 校验族归属：必须存在、属本空间、且（新增成员时）为 active。
 *
 * 「新增成员」判定：产品的 family_id 原本**不是**这个族才叫新增。已是该族时重复提交
 * 同一 familyId 是幂等成功——否则族归档后会连带锁死成员产品的普通编辑。
 */
async function validateFamilyAssignment(
  familyId: string | null | undefined,
  workspaceId: string,
  currentFamilyId: string | null,
): Promise<{ ok: true } | { ok: false; code: string; message: string; status: 400 | 409 }> {
  if (familyId === undefined || familyId === null) return { ok: true };
  if (currentFamilyId === familyId) return { ok: true }; // 未变化 → 不算新增成员
  const family = await familyRepo.findByIdInWorkspace(familyId, workspaceId);
  if (!family) {
    return {
      ok: false,
      code: WORKSPACE_ERROR_CODES.FAMILY_WORKSPACE_MISMATCH,
      message: `产品族 ${familyId} 不在当前工作空间`,
      status: 400,
    };
  }
  if (family.status === "archived") {
    return {
      ok: false,
      code: WORKSPACE_ERROR_CODES.FAMILY_ARCHIVED,
      message: `产品族 ${familyId} 已归档，不能新增成员（可先解归档）`,
      status: 409,
    };
  }
  return { ok: true };
}

export const productsRoutes = new Hono<ScopeEnv>()
  .use("*", requireWorkspace())
  // GET /api/products —— 只返回本空间
  .get("/", async (c) => {
    const repository = getProductRepository();
    return c.json(await repository.findAll(scopeOf(c)));
  })
  // GET /api/products/search?q=
  .get("/search", async (c) => {
    const query = c.req.query("q") ?? "";
    const repository = getProductRepository();
    return c.json(await repository.search(query, scopeOf(c)));
  })
  /**
   * GET /api/products/profile-directory —— 产品目录五列资料（只读聚合）
   *
   * **必须注册在 `/:id` 之前**：Hono 按注册顺序匹配，若在 `/:id` 之后，
   * `profile-directory` 会被当作产品 ID 取走（返回 200 + null）。
   *
   * 技术栈是权威只读聚合：来自 ADR current 的生效折叠（accepted 且未被
   * superseded/deprecated/rejected 过滤掉），查询次数固定，不随产品数增长。
   */
  .get("/profile-directory", async (c) => {
    const workspaceId = scopeOf(c);
    const repository = getProductRepository();
    // 轻量投影：目录只用四列，不为此加载每个产品的活动/故事/任务整棵树
    const products = await repository.findDirectoryRows(workspaceId);
    const adrRepository = getAdrRepository();
    const techStacks = await adrRepository.getEffectiveTechStacks(products.map((p) => p.id));
    const entries: ProductProfileDirectoryEntry[] = products.map((product) => ({
      id: product.id,
      name: product.name,
      description: product.description,
      profile: product.profile,
      tech_stack: (techStacks.get(product.id) ?? []).map((entry) => entry.choice),
    }));
    return c.json(entries);
  })
  // GET /api/products/:id —— 跨空间 200 + null
  .get("/:id", async (c) => {
    const repository = getProductRepository();
    return c.json(await repository.findById(c.req.param("id"), scopeOf(c)));
  })
  /**
   * GET /api/products/:id/transfer-preflight?targetWorkspaceId=…
   *
   * 只读：列出所有状态的引用与正反向依赖，给出闭包与阻断。
   * 必须注册在 `/:id` 之前（否则被当成产品 id）。
   */
  .get("/:id/transfer-preflight", async (c) => {
    const workspaceId = scopeOf(c);
    const targetWorkspaceId = c.req.query("targetWorkspaceId");
    if (!targetWorkspaceId) {
      return workspaceError(
        c,
        WORKSPACE_ERROR_CODES.REQUIRED,
        "缺少 targetWorkspaceId 查询参数",
        400,
      );
    }
    const familyId = c.req.query("familyId") ?? null;
    return c.json(
      await preflightTransfer(c.req.param("id"), workspaceId, targetWorkspaceId, { familyId }),
    );
  })
  /**
   * GET /api/products/:id/consumers —— 直接使用方复核查询（设计 §5.3，切片 C）
   *
   * 只读：不写关系、不建通知、不建任务、不改其他产品约束。
   * 未知产品或**跨空间**产品返回 200 + null（与 GET /:id 一致），CLI 负责变成可读错误。
   * 响应是「候选复核对象」而不是影响结论：服务端只做已登记关系的确定性筛选与归并，
   * 语义裁决留给外部 Agent / 人。
   */
  .get("/:id/consumers", async (c) => {
    const workspaceId = scopeOf(c);
    const productId = c.req.param("id");
    // 先确认产品在本空间：否则 200 + null（不泄露外域存在性）
    if (!(await getProductRepository().findById(productId, workspaceId))) return c.json(null);
    const query = await productRelationshipRepository.findDirectConsumers(productId);
    if (!query) return c.json(null);
    const view: ProductDirectConsumersView = {
      product_id: productId,
      depth: 1,
      consumers: query.consumers,
      planned_consumers: query.planned_consumers,
      note: PRODUCT_CONSUMERS_NOTE,
      queried_at: new Date().toISOString(),
    };
    return c.json(view);
  })
  .post("/sample", async (c) =>
    c.json({ success: true, id: await createSampleProduct(scopeOf(c)) }, 201),
  )
  // POST /api/products
  .post("/", zValidator("json", createProductSchema), async (c) => {
    const workspaceId = scopeOf(c);
    const input = c.req.valid("json");
    // body 不能扩大 scope：给了就必须与 header 一致
    if (input.workspaceId !== undefined && input.workspaceId !== workspaceId) {
      // 400 而非 403：这是**请求自相矛盾**（body 与 header 打架），不是越界写。
      // 契约 §3.3 明确 400 workspace_mismatch；统一后调用方可按状态码分支。
      return workspaceError(
        c,
        WORKSPACE_ERROR_CODES.MISMATCH,
        "body.workspaceId 与 X-Workspace-Id 不一致（scope 由 header 决定）",
        400,
      );
    }
    const familyCheck = await validateFamilyAssignment(input.familyId, workspaceId, null);
    if (!familyCheck.ok) {
      return c.json({ error: { code: familyCheck.code, message: familyCheck.message } }, familyCheck.status);
    }
    const repository = getProductRepository();
    const id = await generateShortId("product");
    await repository.create(id, {
      name: input.name,
      description: input.description,
      tech_stack: input.tech_stack,
      workspace_dir: input.workspace_dir,
      provenance: input.provenance,
      profile: input.profile,
      workspace_id: workspaceId,
      family_id: input.familyId ?? null,
    });
    // 创建产品 = 约束空间根实体（§4.1 高影响）——直接生效 + 账本留痕（§6.7 方案 B）
    await recordConstraintWrite({
      entityType: "product",
      entityId: id,
      action: `创建产品「${input.name}」（空间 ${workspaceId}）`,
      provenance: input.provenance,
    });
    return c.json({ success: true, id }, 201);
  })
  // PATCH /api/products/:id
  .patch("/:id", zValidator("json", updateProductSchema), async (c) => {
    const workspaceId = scopeOf(c);
    const productId = c.req.param("id");
    const input = c.req.valid("json");
    if (input.workspaceId !== undefined && input.workspaceId !== workspaceId) {
      return workspaceError(
        c,
        WORKSPACE_ERROR_CODES.IMMUTABLE,
        "不能通过 PATCH 改工作空间归属：换空间必须走迁移（/api/product-transfers）",
        400,
      );
    }
    const repository = getProductRepository();
    const existing = await repository.findById(productId, workspaceId);
    if (!existing) {
      // 跨空间 → 403（不回显任何外域字段）；根本不存在 → 幂等成功（与 DELETE 一致）
      return (await repository.existsAnywhere(productId))
        ? workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, "目标产品不在当前工作空间", 403)
        : c.json({ success: true });
    }
    const familyCheck = await validateFamilyAssignment(
      input.familyId,
      workspaceId,
      existing.family_id ?? null,
    );
    if (!familyCheck.ok) {
      return c.json({ error: { code: familyCheck.code, message: familyCheck.message } }, familyCheck.status);
    }
    await repository.update(productId, workspaceId, {
      name: input.name,
      description: input.description,
      settings: input.settings,
      metadata: input.metadata,
      ...(input.familyId !== undefined ? { family_id: input.familyId } : {}),
    });
    return c.json({ success: true });
  })
  // DELETE /api/products/:id
  .delete("/:id", async (c) => {
    const repository = getProductRepository();
    const workspaceId = scopeOf(c);
    const productId = c.req.param("id");
    // 与全站其余 DELETE 统一为 { success: true }：此前返回裸 true，是唯一例外——
    // 调用方按统一约定读 res.success 时，只有 products 拿到 undefined。
    // 保持幂等语义（不存在的 id 同样 200），与其余 6 条 DELETE 路由及 GET /:id
    // 的「查不到返回 200 + null」一致；只有 products 报 404 会是新的不一致。
    //
    // 唯一例外：仍被产品关系引用（含已撤销）的产品返回 409 —— 关系是历史端点，
    // 撤销不是删除授权（docs/design/product-portfolio.md §4）。
    // 区分「不存在」与「跨空间」：前者保持幂等 200，后者必须 403。
    // 合并成同一条 200 会造成**假成功**——调用方在错误空间发删除、拿到 success、
    // 以为删掉了，实际是 no-op（本项目最高频的静默失败模式）。
    if (!(await repository.findById(productId, workspaceId))) {
      return (await repository.existsAnywhere(productId))
        ? workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, "目标产品不在当前工作空间", 403)
        : c.json({ success: true });
    }
    try {
      await repository.delete(productId, workspaceId);
    } catch (err) {
      if (err instanceof ProductReferencedError)
        return c.json(
          {
            error: "product_referenced",
            detail: err.message,
            relationship_ids: err.relationshipIds,
          },
          409,
        );
      throw err;
    }
    return c.json({ success: true });
  });
