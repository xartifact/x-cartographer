// AdrRecords REST routes —— 技术宪法账本（ADR，append-only）
// docs/design/technical-constitution.md §3；镜像 milestones.ts 的 zod+Hono 写法。
// 约束写入协议（高影响非人主张落 proposed）见 docs/design/domain-model.md §4.1/§4.4。

import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import {
  AdrRepository,
  AdrReviewError,
  createLogger,
  productIdOfAdr,
  productIdOfMilestone,
  workspaceOfProduct,
} from "@x-cartographer/db";
import { WORKSPACE_ERROR_CODES } from "@x-cartographer/shared";
import { resolveAdrCreateStatus } from "../lib/constraint-impact";
import {
  requireWorkspace,
  scopeOf,
  workspaceError,
  type ScopeEnv,
} from "../middleware/workspace-scope";

// §3.1 状态机：proposed → accepted | rejected；accepted → deprecated | superseded。
// `rejected`（评估过、决定不做）必须可写入——否则该状态在 shared 类型/db schema/repo 里
// 都是死的，设计文档里"记录被否决的决策"这条能力实际不可达。
const adrStatusSchema = z.enum(["proposed", "accepted", "rejected", "superseded", "deprecated"]);

/** changes 结构校验（§3.2）：按类分组（tech_stack/architecture_principles/modules），各类内 upsert/remove 的 id 集合不得相交 */
/** 单类变更集校验：upsert/remove 的 id 集合不得相交（§3.2） */
const noOverlap = (ups: Array<{ id: string }>, rems: string[]) => {
  const ids = new Set(ups.map((u) => u.id));
  return !rems.some((rm) => ids.has(rm));
};

const techStackEntry = z.object({
  id: z.string().min(1),
  layer: z.string(),
  choice: z.string(),
  version: z.string().optional(),
  rationale: z.string().optional(),
});
const principleEntry = z.object({
  rationale: z.string().optional(),
  id: z.string().min(1),
  strength: z.enum(["MUST", "SHOULD", "MAY", "MUST_NOT"]),
  statement: z.string(),
  module_ids: z.array(z.string()).optional(),
});
const moduleEntry = z.object({
  id: z.string().min(1),
  name: z.string(),
  path: z.string(),
  responsibility: z.string(),
  depends_on: z.array(z.string()).default([]),
});

const changesSchema = z.object({
  tech_stack: z
    .object({ upsert: z.array(techStackEntry).optional(), remove: z.array(z.string()).optional() })
    .refine(
      (c) => noOverlap(c.upsert ?? [], c.remove ?? []),
      "tech_stack: 同一 id 不能同时出现在 upsert 与 remove",
    )
    .optional(),
  architecture_principles: z
    .object({ upsert: z.array(principleEntry).optional(), remove: z.array(z.string()).optional() })
    .refine(
      (c) => noOverlap(c.upsert ?? [], c.remove ?? []),
      "architecture_principles: 同一 id 不能同时出现在 upsert 与 remove",
    )
    .optional(),
  modules: z
    .object({ upsert: z.array(moduleEntry).optional(), remove: z.array(z.string()).optional() })
    .refine(
      (c) => noOverlap(c.upsert ?? [], c.remove ?? []),
      "modules: 同一 id 不能同时出现在 upsert 与 remove",
    )
    .optional(),
});

const createAdrSchema = z.object({
  product_id: z.string(),
  title: z.string().min(1),
  status: adrStatusSchema.optional(),
  context: z.string(),
  decision: z.string(),
  consequences: z.string().nullable().optional(),
  alternatives_considered: z.string().nullable().optional(),
  supersedes: z.string().nullable().optional(),
  revises: z.string().optional(),
  milestone_id: z.string().nullable().optional(),
  module_ids: z.array(z.string()).optional(),
  changes: changesSchema.nullable().optional(),
  provenance: z.enum(["human_asserted", "agent_inferred", "imported"]).optional(),
});

const transitionStatusSchema = z.object({
  status: adrStatusSchema,
  reason: z.string().optional(),
  reviewToken: z.string().optional(),
  expectedStatus: adrStatusSchema.optional(),
});

const log = createLogger("adr-records");
const adrRepo = new AdrRepository();

/**
 * ADR body 里的 productId 归属校验（写路径前置）。
 * 返回 null 表示可继续；否则给出应返回的响应。
 */
async function requireProductInScope(
  c: Context<ScopeEnv>,
  productId: string,
): Promise<Response | null> {
  const workspaceId = scopeOf(c);
  if ((await workspaceOfProduct(productId)) !== workspaceId) {
    return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, "目标产品不在当前工作空间", 403);
  }
  return null;
}

/** ADR id → 本空间校验；`null` 表示 ADR 不存在或跨空间（调用方按场景处理） */
async function adrInScope(c: Context<ScopeEnv>, adrId: string): Promise<boolean> {
  const productId = await productIdOfAdr(adrId);
  if (!productId) return false;
  return (await workspaceOfProduct(productId)) === scopeOf(c);
}

export const adrRecordsRoutes = new Hono<ScopeEnv>()
  .use("*", requireWorkspace())
  .onError((error, c) => {
    if (error instanceof AdrReviewError)
      return c.json({ error: error.code, detail: error.message }, error.status);
    throw error;
  })
  // GET /api/adr-records/:id/review —— 跨空间 200 + null（评审属于该决策，不跨域暴露）
  .get("/:id/review", async (c) => {
    if (!(await adrInScope(c, c.req.param("id")))) return c.json(null);
    return c.json(await adrRepo.getReview(c.req.param("id")));
  })
  .post(
    "/:id/review",
    zValidator(
      "json",
      z.object({
        kind: z.enum(["comment", "reply", "resolve"]),
        body: z.string().trim().min(1).max(20000),
        commentId: z.string().optional(),
        target: z.string().optional(),
        blocking: z.boolean().optional(),
      }),
    ),
    async (c) => {
      const id = c.req.param("id");
      if (!(await adrInScope(c, id))) {
        return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, "目标 ADR 不在当前工作空间", 403);
      }
      return c.json(await adrRepo.addReviewEvent(id, c.req.valid("json")), 201);
    },
  )
  // GET /api/adr-records?productId=（其余路由统一用 productId，勿再用旧名 projectId）
  .get("/", async (c) => {
    const productId = c.req.query("productId");
    if (!productId) return c.json({ error: "productId required" }, 400);
    if ((await workspaceOfProduct(productId)) !== scopeOf(c)) return c.json([]);
    return c.json(await adrRepo.listByProject(productId));
  })
  // GET /api/adr-records/current?productId=（折叠后的当前宪法）
  .get("/current", async (c) => {
    const productId = c.req.query("productId");
    if (!productId) return c.json({ error: "productId required" }, 400);
    if ((await workspaceOfProduct(productId)) !== scopeOf(c)) return c.json(null);
    return c.json(await adrRepo.getCurrentConstitution(productId));
  })
  // GET /api/adr-records/as-of-milestone?milestoneId=（历史架构快照）
  .get("/as-of-milestone", async (c) => {
    const milestoneId = c.req.query("milestoneId");
    if (!milestoneId) return c.json({ error: "milestoneId required" }, 400);
    const milestoneProduct = await productIdOfMilestone(milestoneId);
    if (!milestoneProduct || (await workspaceOfProduct(milestoneProduct)) !== scopeOf(c)) {
      return c.json(null);
    }
    try {
      return c.json(await adrRepo.getConstitutionAsOfMilestone(milestoneId));
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 404);
    }
  })
  // GET /api/adr-records/:id
  .get("/:id", async (c) => {
    if (!(await adrInScope(c, c.req.param("id")))) return c.json({ error: "ADR not found" }, 404);
    const rec = await adrRepo.findById(c.req.param("id"));
    if (!rec) return c.json({ error: "ADR not found" }, 404);
    return c.json(rec);
  })
  // POST /api/adr-records（仅追加；supersedes 联动在 repo 内）
  //
  // 约束写入协议（§4.1）：建 ADR 是「一次决策」，属高影响写入。非人主张
  // （agent_inferred / imported）的落点由 resolveAdrCreateStatus 判定——
  // 未显式指定 status 时**强制 proposed**，不自动 accepted（升格须显式且带理由，§4.4）。
  // human_asserted 维持现状：可传 status，缺省仍是 proposed。
  .post("/", zValidator("json", createAdrSchema), async (c) => {
    const input = c.req.valid("json");
    const violated = await requireProductInScope(c, input.product_id);
    if (violated) return violated;
    const landing = resolveAdrCreateStatus({
      provenance: input.provenance,
      status: input.status,
    });
    if (landing.warnings) {
      // 不静默改用户意图，但也不静默放过：调用方显式要跳过 proposed，
      // 此处沿用其值并留痕（响应 + 日志双写）。
      log.warn("adr.create.status_without_human_assertion", {
        provenance: input.provenance ?? "agent_inferred",
        status: landing.status,
        title: input.title,
      });
    }
    const rec = await adrRepo.create({
      product_id: input.product_id,
      title: input.title,
      status: landing.status,
      context: input.context,
      decision: input.decision,
      consequences: input.consequences ?? undefined,
      alternatives_considered: input.alternatives_considered ?? undefined,
      supersedes: input.supersedes ?? undefined,
      revises: input.revises,
      milestone_id: input.milestone_id ?? undefined,
      module_ids: input.module_ids,
      changes: input.changes ?? undefined,
      provenance: input.provenance,
    });
    return c.json(
      {
        success: true,
        id: rec.id,
        status: rec.status,
        ...(landing.warnings ? { warnings: landing.warnings } : {}),
      },
      201,
    );
  })
  // POST /api/adr-records/:id/status（状态流转 + 账本）
  // §4.4 核心约束：`proposed → accepted` 必须带 reason——状态机即权限模型，
  // 「提议生效必须留痕且显式，无法静默自我许可」。无理由升格会让 changes 进入
  // 生效折叠（§3.3）而账本无法审计，正是该条要防的情形。
  // 所有决定均须提供理由；评审界面与 CLI 采纳还传入 reviewToken 核对已读快照。
  .post("/:id/status", zValidator("json", transitionStatusSchema), async (c) => {
    const id = c.req.param("id");
    const input = c.req.valid("json");
    if (!(await adrInScope(c, id))) {
      return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, "目标 ADR 不在当前工作空间", 403);
    }
    if (input.status === "accepted" && !input.reason?.trim()) {
      return c.json(
        {
          error: "reason_required",
          detail:
            "升格为 accepted 必须提供 reason（domain-model §4.4：状态机即权限模型，" +
            '提议生效必须留痕且显式）。用法：xcart adr status <id> accepted --reason "<依据>"',
        },
        400,
      );
    }
    try {
      await adrRepo.transitionStatus(
        id,
        input.status,
        input.reason,
        input.reviewToken,
        input.expectedStatus,
      );
      return c.json({ success: true });
    } catch (e) {
      if (e instanceof AdrReviewError)
        return c.json({ error: e.code, detail: e.message }, e.status);
      return c.json(
        { error: "transition failed", detail: e instanceof Error ? e.message : String(e) },
        400,
      );
    }
  });
