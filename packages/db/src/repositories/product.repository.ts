import { eq, desc, or, sql, and, inArray } from "drizzle-orm";
import { ensureDb } from "../db/client";
import { products } from "../db/schema/products";
import { userActivities } from "../db/schema/user-activities";
import { userStories } from "../db/schema/user-stories";
import { devTasks } from "../db/schema/dev-tasks";
import { userTasks } from "../db/schema/user-tasks";
import { productRelationships } from "../db/schema/product-relationships";
import { productFamilies } from "../db/schema/product-families";
import {
  FOREIGN_KEY_VIOLATION,
  RESTRICT_VIOLATION,
  pgErrorCode,
} from "../lib/pg-errors";
import type {
  Product,
  ProductMetadata,
  ProductProfile,
  CreateProductDTO,
  UpdateProductDTO,
  ProductSettings,
  UserActivity,
  UserStory,
  DevTask,
  UserTask,
} from "@x-cartographer/shared";

/**
 * 产品仍被产品关系引用（任意状态，含 retired）时的删除冲突。
 * 关系是历史端点：撤销不等于删除授权，故任何引用都阻止物理删除。
 */
export class ProductReferencedError extends Error {
  constructor(public relationshipIds: string[]) {
    super(
      `产品仍被 ${relationshipIds.length} 条产品关系引用（含已撤销）：${relationshipIds.join(", ")}`,
    );
  }
}

/**
 * 清理 profile：只保留三个已知字段，去掉 undefined。
 *
 * 未知键不透传——`metadata` 是自由 jsonb，静默接受任意键会让「API 收了但没人读」
 * 的假象再次出现。空串是合法值（表示显式清空）。
 */
function cleanProfile(profile: ProductProfile | undefined): ProductProfile | undefined {
  if (!profile) return undefined;
  const out: ProductProfile = {};
  if (profile.english_name !== undefined) out.english_name = profile.english_name;
  if (profile.chinese_name !== undefined) out.chinese_name = profile.chinese_name;
  if (profile.naming_rationale !== undefined) out.naming_rationale = profile.naming_rationale;
  return out;
}

/** 读 metadata 内的 profile（jsonb 无形状保证，逐字段窄化） */
function profileOf(metadata: unknown): ProductProfile {
  if (!metadata || typeof metadata !== "object") return {};
  const record: Record<string, unknown> = { ...metadata };
  const raw = record.profile;
  if (!raw || typeof raw !== "object") return {};
  const profile: Record<string, unknown> = { ...raw };
  const out: ProductProfile = {};
  for (const key of ["english_name", "chinese_name", "naming_rationale"] as const) {
    const value = profile[key];
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/**
 * metadata 更新时的 profile 合并结果。
 *
 * 返回 `{ profile }`（已与库中现值合并）或空对象（本次没提交 profile，不动它）。
 * 语义：提交哪个子键就更新哪个，未提交的兄弟键保留；显式空串表示清空该子键的值。
 */
function mergeMetadataProfile(
  existingMetadata: unknown,
  incomingMetadata: Partial<ProductMetadata>,
): { profile?: ProductProfile } {
  if (incomingMetadata.profile === undefined) return {};
  const merged: ProductProfile = { ...profileOf(existingMetadata), ...cleanProfile(incomingMetadata.profile) };
  return { profile: merged };
}

function getDefaultSettings(): ProductSettings {
  return {
    auto_save: true,
    display_preferences: {
      show_priority_colors: true,
      show_estimation: true,
      default_view: "map",
    },
  };
}

function dbRowToProduct(
  row: typeof products.$inferSelect,
  familyName: string | null = null,
): Omit<Product, "user_activities"> {
  return {
    id: row.id,
    provenance: row.provenance,
    name: row.name,
    description: row.description ?? undefined,
    metadata: row.metadata as Product["metadata"],
    settings: row.settings as Product["settings"],
    // scope：产品是既有子树里唯一的 scope 根（其余实体经父链继承）
    workspace_id: row.workspaceId ?? null,
    family_id: row.familyId ?? null,
    family_name: familyName,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

/**
 * 族名批量解析（读路径给 `family_name`）。
 *
 * 不做 join：`products.family_id` 无外键（族可被删除前必先移空成员），
 * 用一次批量查询代替 N 次单查，且不会因为悬空 id 抛错——悬空时族名就是 null。
 */
async function familyNamesOf(
  db: Awaited<ReturnType<typeof ensureDb>>,
  familyIds: Array<string | null>,
): Promise<Map<string, string>> {
  const ids = [...new Set(familyIds.filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: productFamilies.id, name: productFamilies.name })
    .from(productFamilies)
    .where(inArray(productFamilies.id, ids));
  return new Map(rows.map((r) => [r.id, r.name]));
}

function dbRowToDevTask(row: typeof devTasks.$inferSelect): DevTask {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    priority: row.priority as DevTask["priority"],
    estimation: row.estimation,
    status: row.status as DevTask["status"],
    dependencies: (row.dependencies ?? []) as string[],
    story_id: row.storyId,
    product_id: row.productId ?? undefined,
    module_id: row.moduleId ?? undefined,
    tags: (row.tags ?? []) as string[],
    affected_modules: (row.affectedModules ?? []) as string[],
    assignee: row.assignee ?? undefined,
    claim_agent_id: row.claimAgentId ?? undefined,
    claim_session_id: row.claimSessionId ?? undefined,
    claimed_at: row.claimedAt?.toISOString(),
    started_at: row.startedAt?.toISOString(),
    completed_at: row.completedAt?.toISOString(),
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

function dbRowToStory(row: typeof userStories.$inferSelect, storyTasks: DevTask[]): UserStory {
  return {
    id: row.id,
    provenance: row.provenance,
    title: row.title,
    description: row.description,
    priority: row.priority as UserStory["priority"],
    estimation: row.estimation,
    acceptance_criteria: (row.acceptanceCriteria ?? []) as string[],
    tags: (row.tags ?? []) as string[],
    activity_id: row.activityId ?? "",
    journey_id: row.legacyJourneyId ?? undefined,
    dev_tasks: storyTasks,
    order: row.order,
    status: (row.status ?? "backlog") as UserStory["status"],
    position: row.position as UserStory["position"],
    milestone_id: row.milestoneId ?? undefined,
    user_task_id: row.userTaskId ?? undefined,
    affected_modules: (row.affectedModules ?? []) as string[],
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

function dbRowToActivity(
  row: typeof userActivities.$inferSelect & {
    userTasks?: Array<typeof userTasks.$inferSelect>;
  },
  activityStories: UserStory[],
): UserActivity {
  const tasks: UserTask[] = (row.userTasks ?? [])
    .slice()
    .sort((a, b) => a.order - b.order)
    .map((t) => ({
      id: t.id,
      provenance: t.provenance,
      activity_id: t.activityId,
      name: t.name,
      description: t.description,
      order: t.order,
      created_at: t.createdAt.toISOString(),
      updated_at: t.updatedAt.toISOString(),
    }));
  return {
    id: row.id,
    provenance: row.provenance,
    name: row.name,
    description: row.description,
    product_id: row.productId,
    stories: activityStories,
    user_tasks: tasks,
    order: row.order,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

export class ProductRepository {
  /**
   * 产品目录（五列资料）用的轻量投影。
   *
   * 只取五列真正需要的列，**不做深树联查**：`findAll()` 会带出
   * user_activities → stories → dev_tasks 整棵树，产品数量一多就是几十倍的无用
   * 读取；目录只关心 id / name / description / metadata.profile。
   * 调用方需要树时仍应用 `findAll()`。
   */
  async findDirectoryRows(workspaceId: string): Promise<
    Array<{
      id: string;
      name: string;
      description: string;
      profile: ProductProfile;
      workspace_id: string | null;
      family_id: string | null;
    }>
  > {
    const db = await ensureDb();
    const rows = await db
      .select({
        id: products.id,
        name: products.name,
        description: products.description,
        metadata: products.metadata,
        workspaceId: products.workspaceId,
        familyId: products.familyId,
      })
      .from(products)
      .where(eq(products.workspaceId, workspaceId))
      .orderBy(desc(products.createdAt));
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description ?? "",
      profile: profileOf(row.metadata),
      workspace_id: row.workspaceId ?? null,
      family_id: row.familyId ?? null,
    }));
  }

  /**
   * 空间内的产品深树。
   *
   * **必须带 scope**：不存在「全量产品」路径——缺 scope 由路由层直接 400，
   * 仓储层也不提供无参重载，避免调用方顺手退化成全局查询。
   */
  async findAll(workspaceId: string): Promise<Product[]> {
    const db = await ensureDb();
    const result = await db.query.products.findMany({
      where: eq(products.workspaceId, workspaceId),
      orderBy: [desc(products.createdAt)],
      with: {
        userActivities: {
          orderBy: [userActivities.order],
          with: {
            userTasks: { orderBy: [userTasks.order] },
            stories: {
              orderBy: [userStories.order],
              with: {
                devTasks: true,
              },
            },
          },
        },
      },
    });

    const familyNames = await familyNamesOf(db, result.map((r) => r.familyId));
    return result.map((row) => {
      const base = dbRowToProduct(row, row.familyId ? familyNames.get(row.familyId) ?? null : null);
      const activities = row.userActivities.map((a) => {
        const stories = a.stories.map((s) => {
          const sTasks = s.devTasks.map(dbRowToDevTask);
          return dbRowToStory(s, sTasks);
        });
        return dbRowToActivity(a, stories);
      });
      return { ...base, user_activities: activities } as Product;
    });
  }

  /**
   * 空间内单产品深树。
   *
   * 跨空间/未知一律返回 null（沿用全站 `GET /:id` 的 `200 + null` 语义）：
   * 不泄露「这个 id 在别的空间存在」。
   */
  async findById(id: string, workspaceId: string): Promise<Product | null> {
    const db = await ensureDb();
    const row = await db.query.products.findFirst({
      where: and(eq(products.id, id), eq(products.workspaceId, workspaceId)),
      with: {
        userActivities: {
          orderBy: [userActivities.order],
          with: {
            userTasks: { orderBy: [userTasks.order] },
            stories: {
              orderBy: [userStories.order],
              with: {
                devTasks: true,
              },
            },
          },
        },
      },
    });

    if (!row) return null;

    const familyNames = await familyNamesOf(db, [row.familyId]);
    const base = dbRowToProduct(row, row.familyId ? familyNames.get(row.familyId) ?? null : null);
    const activities = row.userActivities.map((a) => {
      const stories = a.stories.map((s) => {
        const sTasks = s.devTasks.map(dbRowToDevTask);
        return dbRowToStory(s, sTasks);
      });
      return dbRowToActivity(a, stories);
    });
    return { ...base, user_activities: activities } as Product;
  }

  /**
   * 产品是否存在（不论空间）。
   *
   * 用途只有一个：区分「跨空间」与「不存在」，以给出正确状态码——
   * 存在但在别的空间 → 403 `workspace_mismatch`；不存在 → 幂等成功。
   * **不返回任何字段**，因此即使跨空间也不泄露内容（只有布尔事实）。
   * 严格说布尔本身也是信息，但契约已明确 GET /:id 用 200+null 隐藏存在性，
   * 而写路径若对两者都回 200 会让调用方误以为写成功。
   */
  async existsAnywhere(id: string): Promise<boolean> {
    const db = await ensureDb();
    const [row] = await db.select({ id: products.id }).from(products).where(eq(products.id, id)).limit(1);
    return Boolean(row);
  }

  async create(id: string, dto: CreateProductDTO): Promise<void> {
    const db = await ensureDb();
    const now = new Date();
    await db.insert(products).values({
      id,
      name: dto.name,
      description: dto.description,
      metadata: {
        tech_stack: dto.tech_stack || [],
        version: "1.0.0",
        tags: [],
        ...(dto.profile ? { profile: cleanProfile(dto.profile) } : {}),
      },
      // workspace_dir 此前被丢弃：DTO/路由都收它，仓库却没有落列，
      // 前端「新建产品」填的路径静默消失（settings 只剩默认值）。
      settings: {
        ...getDefaultSettings(),
        ...(dto.workspace_dir !== undefined ? { workspace_dir: dto.workspace_dir } : {}),
      },
      provenance: dto.provenance ?? "agent_inferred",
      // scope 根：产品归属由请求 header 决定（路由层已校验与 body 一致）
      workspaceId: dto.workspace_id ?? null,
      familyId: dto.family_id ?? null,
      createdAt: now,
      updatedAt: now,
    });
  }

  /**
   * 空间内更新产品。
   *
   * `where` 同时带 id 与 workspace：跨空间 PATCH 直接 0 行受影响（路由层已先判定为
   * 403，这里是纵深防御——即使某条调用路径漏了校验，也不会改写外域数据）。
   * **不接受 workspace 变更**：换空间只走迁移（`transfer`），否则会绕过闭包校验。
   */
  async update(id: string, workspaceId: string, dto: UpdateProductDTO): Promise<void> {
    const db = await ensureDb();
    const updateData: Record<string, unknown> = {
      updatedAt: new Date(),
    };
    if (dto.name !== undefined) updateData.name = dto.name;
    if (dto.description !== undefined) updateData.description = dto.description;
    // family_id：null 是合法值（显式移出族），故用 `!== undefined` 而非真值判断
    if (dto.family_id !== undefined) updateData.familyId = dto.family_id;

    // settings / metadata 都是 jsonb 部分更新：各自与库中现值合并。
    // 合并基准取自同一次读取——只传其中一个不得清空另一个（两者是独立列）。
    // metadata 此前被整个丢弃：产品编辑对话框改技术栈后 toast 报成功、库里无变化。
    if (dto.settings !== undefined || dto.metadata !== undefined) {
      const existing = await db.query.products.findFirst({
        where: and(eq(products.id, id), eq(products.workspaceId, workspaceId)),
      });
      if (existing) {
        if (dto.settings !== undefined) {
          updateData.settings = {
            ...(existing.settings as object),
            ...dto.settings,
          };
        }
        if (dto.metadata !== undefined) {
          updateData.metadata = {
            ...(existing.metadata as object),
            ...dto.metadata,
            // profile 是嵌套对象：只提交一个子键时不得擦掉兄弟键（与 settings/metadata
            // 的「各自合并」同一原则，但要多下探一层）。
            ...mergeMetadataProfile(existing.metadata, dto.metadata),
          };
        }
      }
    }

    await db
      .update(products)
      .set(updateData)
      .where(and(eq(products.id, id), eq(products.workspaceId, workspaceId)));
  }

  /**
   * 删除产品。被关系引用（任何状态，含 retired）时抛出 ProductReferencedError → 409。
   *
   * 不做先查后删：引用校验本身就是 `ON DELETE RESTRICT` 外键（0005/0012 惯例：
   * 约束是权威，应用层不复制一份可能漂移的预检）。删除失败后回读引用关系 ID，
   * 把外键拒绝变成可读冲突。关系只增不物理删除，故回读到的集合足以解释本次拒绝；
   * 并发插入/删除可能让回读集合与触发回滚的那一行不同，但引用存在这一结论不变。
   *
   * **两种拒绝码都必须接**：显式 `ON DELETE RESTRICT` 在 PostgreSQL 报 23001
   * （restrict_violation，立即校验），PGlite 报 23503；只认一个会在另一环境 500。
   * 是否为关系引用由回读判定——回读为空说明拒绝来自其他约束，原样抛错。
   */
  async delete(id: string, workspaceId: string): Promise<void> {
    const db = await ensureDb();
    try {
      await db
        .delete(products)
        .where(and(eq(products.id, id), eq(products.workspaceId, workspaceId)));
    } catch (err) {
      const code = pgErrorCode(err);
      if (code !== FOREIGN_KEY_VIOLATION && code !== RESTRICT_VIOLATION) throw err;
      const referencing = await db
        .select({ id: productRelationships.id })
        .from(productRelationships)
        .where(
          or(
            eq(productRelationships.consumerProductId, id),
            eq(productRelationships.providerProductId, id),
          ),
        );
      if (!referencing.length) throw err;
      throw new ProductReferencedError(referencing.map((r) => r.id).sort());
    }
  }

  /** 空间内搜索：**不存在** `scope=all` 的默认值（设计 §4.1）。 */
  async search(query: string, workspaceId: string): Promise<Product[]> {
    const db = await ensureDb();
    const lowerQuery = `%${query.toLowerCase()}%`;
    const rows = await db.query.products.findMany({
      where: and(
        eq(products.workspaceId, workspaceId),
        or(
          sql`lower(${products.name}) like ${lowerQuery}`,
          sql`lower(${products.description}) like ${lowerQuery}`,
        ),
      ),
      orderBy: [desc(products.createdAt)],
      with: {
        userActivities: {
          orderBy: [userActivities.order],
          with: {
            stories: {
              orderBy: [userStories.order],
              with: {
                devTasks: true,
              },
            },
          },
        },
      },
    });

    const familyNames = await familyNamesOf(db, rows.map((r) => r.familyId));
    return rows.map((row) => {
      const base = dbRowToProduct(row, row.familyId ? familyNames.get(row.familyId) ?? null : null);
      const activities = row.userActivities.map((a) => {
        const stories = a.stories.map((s) => {
          const sTasks = s.devTasks.map(dbRowToDevTask);
          return dbRowToStory(s, sTasks);
        });
        return dbRowToActivity(a, stories);
      });
      return { ...base, user_activities: activities } as Product;
    });
  }
}
