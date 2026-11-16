/**
 * 跨空间产品迁移 —— 预检与原子闭包提交（P3）
 *
 * 设计：docs/design/workspaces-and-product-families.md §5.3；
 * 契约：docs/design/workspaces-implementation-contract.md §3.4/§7。
 *
 * 三条不可让步的规则：
 * 1. **预检覆盖全状态**：产品关系的 active/planned/retired 全部计入（退役仍是历史端点，
 *    「撤销」不等于「不存在」）；DevTask 依赖取正向与反向、不限状态。
 * 2. **不提供拆分迁移**：任一关系对端留在源空间 → 阻断。唯一出路是把引用闭包整体迁入。
 * 3. **提交必须原子**：事务内重算闭包、重查阻断、加行锁；与请求不一致即全量回滚。
 *    预检是给用户看的，不是给服务端省事的——服务端只信提交那一刻重算的结果。
 *
 * 闭包是**递归**的：A–B、B–C 时迁 A 要求 B 与 C 一并迁入（否则 B 与 C 的边仍跨空间）。
 */

import { sql } from "drizzle-orm";
import { ensureDb, rowsOf } from "../db/client";
import { WorkspaceError } from "./workspace-error";
import { lockClosureWrites } from "../lib/scope";
import { writeEvidenceScope } from "../lib/scope";
import {
  WORKSPACE_ERROR_CODES,
  type TransferBlocker,
  type TransferCommitResult,
  type TransferCrossDependencyRef,
  type TransferCrossRelationshipRef,
  type TransferDependencyRef,
  type TransferPreflightJson,
  type TransferRelationshipRef,
} from "@x-cartographer/shared";

type Row = Record<string, unknown>;

const PREFLIGHT_SQL = {
  product: (id: string) => sql`
    SELECT id, workspace_id, family_id, metadata, description FROM products WHERE id = ${id} LIMIT 1`,
  /** 从一组产品出发的一跳关系（两端都在这组产品之外 = 跨空间对端） */
  relationships: (ids: string[]) => sql`
    SELECT r.id, r.kind, r.status, r.consumer_product_id, r.provider_product_id,
           p1.workspace_id AS consumer_workspace_id, p2.workspace_id AS provider_workspace_id
    FROM product_relationships r
    LEFT JOIN products p1 ON p1.id = r.consumer_product_id
    LEFT JOIN products p2 ON p2.id = r.provider_product_id
    WHERE r.consumer_product_id = ANY(${arr(ids)}) OR r.provider_product_id = ANY(${arr(ids)})`,
  /** 涉及这组产品的任务（含依赖指向它们的任务） */
  tasks: (ids: string[]) => sql`
    SELECT t.id, t.story_id, t.product_id, t.status, t.dependencies,
           a.product_id AS story_product_id
    FROM dev_tasks t
    LEFT JOIN user_stories s ON s.id = t.story_id
    LEFT JOIN user_activities a ON a.id = s.activity_id
    WHERE t.product_id = ANY(${arr(ids)})
       OR a.product_id = ANY(${arr(ids)})
       OR EXISTS (
         SELECT 1 FROM dev_tasks d
         LEFT JOIN user_stories ds ON ds.id = d.story_id
         LEFT JOIN user_activities da ON da.id = ds.activity_id
         WHERE COALESCE(d.product_id, da.product_id) = ANY(${arr(ids)})
           AND d.dependencies ? t.id
       )`,
  productIdOfTask: (taskId: string) => sql`
    SELECT t.id, t.product_id,
           (SELECT a.product_id FROM user_stories s
              JOIN user_activities a ON a.id = s.activity_id
             WHERE s.id = t.story_id LIMIT 1) AS story_product_id
    FROM dev_tasks t WHERE t.id = ${taskId} LIMIT 1`,
  counts: (ids: string[]) => sql`
    SELECT
      (SELECT count(*)::int FROM user_activities WHERE product_id = ANY(${arr(ids)})) AS user_activities,
      (SELECT count(*)::int FROM user_tasks ut
         JOIN user_activities ua ON ua.id = ut.activity_id
        WHERE ua.product_id = ANY(${arr(ids)})) AS user_tasks,
      (SELECT count(*)::int FROM user_stories s
         JOIN user_activities ua ON ua.id = s.activity_id
        WHERE ua.product_id = ANY(${arr(ids)})) AS stories,
      (SELECT count(*)::int FROM dev_tasks t
        WHERE t.product_id = ANY(${arr(ids)})
           OR t.story_id IN (SELECT s.id FROM user_stories s
                               JOIN user_activities ua ON ua.id = s.activity_id
                              WHERE ua.product_id = ANY(${arr(ids)}))) AS dev_tasks,
      (SELECT count(*)::int FROM milestones WHERE product_id = ANY(${arr(ids)})) AS milestones,
      (SELECT count(*)::int FROM adr_records WHERE product_id = ANY(${arr(ids)})) AS adrs,
      (SELECT count(*)::int FROM system_modules WHERE product_id = ANY(${arr(ids)})) AS system_modules,
      -- 证据计数取 scope 投影（全体所属事件：故事/任务/模块/ADR/里程碑等），
      -- 不是只数 entity_type='product' 的那几条——预检要让用户看到迁移会带走多少历史
      (SELECT count(*)::int FROM evidence_scope_index esi
        WHERE esi.ledger_kind = 'status_change'
          AND esi.owner_product_id = ANY(${arr(ids)})) AS status_changes`,
  workspace: (id: string) => sql`SELECT id, status FROM workspaces WHERE id = ${id} LIMIT 1`,
  family: (id: string) => sql`
    SELECT id, workspace_id, status FROM product_families WHERE id = ${id} LIMIT 1`,
};

/** SQL 数组字面量（组内 id 都是服务端产生的短 ID，仍做单引号转义） */
function arr(ids: string[]) {
  if (ids.length === 0) return sql`ARRAY[]::text[]`;
  return sql.raw(`ARRAY[${ids.map((i) => `'${i.replace(/'/g, "''")}'`).join(",")}]::text[]`);
}

/** 闭环图上每一步允许的最大产品数（防止病态闭包把一次迁移拖成全库搬家） */
const MAX_CLOSURE_SIZE = 500;

type ClosureResult = {
  productIds: string[];
  complete: boolean;
  blockers: TransferBlocker[];
};

/** 任务的产品归属解析表达式：双锚定（product_id 或 story→activity→product） */
const TASK_PRODUCT_SQL = sql`COALESCE(t.product_id, (
  SELECT a.product_id FROM user_stories s
    JOIN user_activities a ON a.id = s.activity_id
   WHERE s.id = t.story_id LIMIT 1))`;

/** 批量解析任务 → 产品归属（一次查询，避免 N+1 与逐条猜测） */
async function resolveTaskProducts(
  taskIds: string[],
  exec: (q: ReturnType<typeof sql>) => Promise<Row[]>,
): Promise<Map<string, string>> {
  if (taskIds.length === 0) return new Map();
  const rows = await exec(sql`
    SELECT t.id AS task_id, ${TASK_PRODUCT_SQL} AS product_id
    FROM dev_tasks t WHERE t.id = ANY(${arr(taskIds)})`);
  return new Map(
    rows
      .filter((r) => typeof r.product_id === "string")
      .map((r) => [String(r.task_id), String(r.product_id)]),
  );
}

type DependencyAnalysis = {
  /** 闭包内任务依赖了闭包内任务（内部边，迁移后仍成立） */
  upstream: TransferDependencyRef[];
  /** 闭包外任务依赖了闭包内任务（内部边，迁移后仍成立） */
  downstream: TransferDependencyRef[];
  /** 跨空间边（阻断） */
  cross: TransferCrossDependencyRef[];
  blockers: TransferBlocker[];
  /** 因同空间依赖边而必须一并迁入的产品 */
  expandProducts: string[];
};

/**
 * 任务依赖分析（**双向**，预检与提交共用同一份实现）。
 *
 * 方向定义（必须写清楚，否则极易写反）：
 * - `t.dependencies` 里存的 id 是 t **依赖的**任务（上游）。
 * - **上游扫描**：对闭包内每个任务 t，看它依赖的 depId → depId 的归属产品。
 * - **下游扫描**：找所有「依赖了闭包内任务」的任务 t（`t.dependencies ? ANY(闭包任务)`），
 *   看 t 自己的归属产品。**不是**再看 t 的 dependencies——那只会再次看到上游，
 *   永远拉不进下游任务所属的产品（曾因此让「预检阻断、提交放行」）。
 *
 * 归属用双锚定 `COALESCE(product_id, story→activity→product)`：只看 `product_id`
 * 会漏掉全部 story 锚定任务。
 */
async function analyzeDependencies(
  closureProducts: string[],
  sourceWorkspaceId: string,
  exec: (q: ReturnType<typeof sql>) => Promise<Row[]>,
): Promise<DependencyAnalysis> {
  const result: DependencyAnalysis = {
    upstream: [],
    downstream: [],
    cross: [],
    blockers: [],
    expandProducts: [],
  };
  if (closureProducts.length === 0) return result;
  const closureSet = new Set(closureProducts);

  // 1) 闭包内任务
  const innerTasks = await exec(sql`
    SELECT t.id, t.status, t.dependencies, ${TASK_PRODUCT_SQL} AS product_id
    FROM dev_tasks t
    WHERE ${TASK_PRODUCT_SQL} = ANY(${arr(closureProducts)})`);
  const innerIds = innerTasks.map((t) => String(t.id));
  const innerById = new Map(innerTasks.map((t) => [String(t.id), t]));

  // 2) 上游：闭包内任务依赖了谁
  const depIds = [
    ...new Set(
      innerTasks.flatMap((t) => ((t.dependencies as string[] | null) ?? []).filter(Boolean)),
    ),
  ];
  const depProducts = await resolveTaskProducts(depIds, exec);
  for (const t of innerTasks) {
    for (const depId of (t.dependencies as string[] | null) ?? []) {
      const depProduct = depProducts.get(depId);
      if (!depProduct) continue; // 悬空依赖：由 dependency-graph 管，不在此阻断
      if (closureSet.has(depProduct)) {
        result.upstream.push({
          task_id: String(t.id),
          product_id: depProduct,
          status: String(innerById.get(depId)?.status ?? ""),
        });
      } else if (await isInSourceWorkspace(depProduct, sourceWorkspaceId, exec)) {
        if (!result.expandProducts.includes(depProduct)) result.expandProducts.push(depProduct);
      } else {
        result.cross.push({
          task_id: String(t.id),
          counter_task_id: depId,
          direction: "upstream",
          counterpart_product_id: depProduct,
        });
        result.blockers.push({
          code: "cross_workspace_dependency",
          message: `任务 ${t.id} 依赖的 ${depId} 属于另一个空间`,
          entity_type: "dev_task",
          entity_id: String(t.id),
        });
      }
    }
  }

  // 3) 下游：谁依赖了闭包内任务（关键是取**依赖者自己**的归属产品）
  if (innerIds.length) {
    const dependents = await exec(sql`
      SELECT t.id, t.status, t.dependencies, ${TASK_PRODUCT_SQL} AS product_id
      FROM dev_tasks t
      WHERE EXISTS (
        SELECT 1 FROM unnest(${arr(innerIds)}) AS dep(id) WHERE t.dependencies ? dep.id)`);
    for (const t of dependents) {
      const dependentProduct = String(t.product_id ?? "");
      const hits = ((t.dependencies as string[] | null) ?? []).filter((id) =>
        innerById.has(id),
      );
      for (const hit of hits) {
        if (!dependentProduct) continue; // 无法解析归属：不猜
        if (closureSet.has(dependentProduct)) {
          result.downstream.push({
            task_id: hit,
            product_id: dependentProduct,
            status: String(t.status ?? ""),
          });
        } else if (await isInSourceWorkspace(dependentProduct, sourceWorkspaceId, exec)) {
          if (!result.expandProducts.includes(dependentProduct)) {
            result.expandProducts.push(dependentProduct);
          }
        } else {
          result.cross.push({
            task_id: String(t.id),
            counter_task_id: hit,
            direction: "downstream",
            counterpart_product_id: dependentProduct,
          });
          result.blockers.push({
            code: "cross_workspace_dependency",
            message: `任务 ${t.id} 依赖闭包内任务 ${hit}，但它属于另一个空间`,
            entity_type: "dev_task",
            entity_id: String(t.id),
          });
        }
      }
    }
  }

  return result;
}

/** 产品是否属于给定空间（一次查询，调用方可复用小缓存） */
async function isInSourceWorkspace(
  productId: string,
  sourceWorkspaceId: string,
  exec: (q: ReturnType<typeof sql>) => Promise<Row[]>,
): Promise<boolean> {
  const [p] = await exec(PREFLIGHT_SQL.product(productId));
  return Boolean(p && String(p.workspace_id ?? "") === sourceWorkspaceId);
}

/**
 * 计算引用闭包（递归）。
 *
 * 从 `seed` 出发，沿两条边扩张，**两端都是同一源空间才纳入**：
 * 1. 产品关系（所有状态）；
 * 2. 任务依赖的**正反双向**（上游=闭包任务依赖谁，下游=谁依赖闭包任务）。
 *
 * 对端落在别的空间 → 记 blocker（不替用户搬别人的产品）。
 */
async function computeClosure(
  seed: string[],
  sourceWorkspaceId: string,
  exec: (q: ReturnType<typeof sql>) => Promise<Row[]>,
): Promise<ClosureResult> {
  const seen = new Map<string, string | null>(seed.map((id) => [id, sourceWorkspaceId]));
  const queue = [...seed];
  const blockers: TransferBlocker[] = [];
  let complete = true;

  while (queue.length) {
    const batch = queue.splice(0, queue.length);

    // 1) 产品关系
    const rels = await exec(PREFLIGHT_SQL.relationships(batch));
    for (const rel of rels) {
      for (const side of ["consumer_product_id", "provider_product_id"] as const) {
        const peer = rel[side];
        if (typeof peer !== "string" || seen.has(peer)) continue;
        // 同侧 workspace：取对侧会把「同空间对端」判成外域、把「外域对端」判成同空间
        const peerWs =
          side === "consumer_product_id" ? rel.consumer_workspace_id : rel.provider_workspace_id;
        if (typeof peerWs === "string" && peerWs === sourceWorkspaceId) {
          seen.set(peer, peerWs);
          queue.push(peer);
        } else {
          seen.set(peer, typeof peerWs === "string" ? peerWs : null);
          blockers.push({
            code: "cross_workspace_relationship",
            message: `关系 ${String(rel.id)} 的对端产品 ${peer} 不在源空间，无法随闭包迁移`,
            entity_type: "product_relationship",
            entity_id: String(rel.id),
          });
        }
      }
    }

    // 2) 任务依赖（双向）：同空间对端产品一并纳入闭包
    const deps = await analyzeDependencies(batch, sourceWorkspaceId, exec);
    blockers.push(...deps.blockers);
    for (const productId of deps.expandProducts) {
      if (seen.has(productId)) continue;
      seen.set(productId, sourceWorkspaceId);
      queue.push(productId);
    }

    if (seen.size > MAX_CLOSURE_SIZE) {
      complete = false;
      break;
    }
  }

  const productIds = [...seen.entries()]
    .filter(([, ws]) => ws === sourceWorkspaceId)
    .map(([id, _ws]) => id)
    .sort();

  return { productIds, complete, blockers: dedupeBlockers(blockers) };
}

/** 预检（只读）：给用户看「迁这个产品会连带什么、会被什么挡住」 */
export async function preflightTransfer(
  productId: string,
  sourceWorkspaceId: string,
  targetWorkspaceId: string,
  options: { familyId?: string | null } = {},
): Promise<TransferPreflightJson> {
  const db = await ensureDb();
  const exec = async (q: ReturnType<typeof sql>): Promise<Row[]> =>
    rowsOf(await db.execute(q)) as Row[];
  const blockers: TransferBlocker[] = [];

  const [product] = await exec(PREFLIGHT_SQL.product(productId));
  if (!product) {
    return emptyPreflight(productId, sourceWorkspaceId, targetWorkspaceId, [
      { code: "product_not_found", message: `产品 ${productId} 不存在`, entity_type: "product", entity_id: productId },
    ]);
  }
  if (String(product.workspace_id ?? "") !== sourceWorkspaceId) {
    // 跨空间：不泄露该产品的任何信息，只报「不在当前空间」
    return emptyPreflight(productId, sourceWorkspaceId, targetWorkspaceId, [
      {
        code: "same_workspace",
        message: `产品 ${productId} 不在当前工作空间`,
        entity_type: "product",
        entity_id: productId,
      },
    ]);
  }
  if (targetWorkspaceId === sourceWorkspaceId) {
    blockers.push({
      code: "same_workspace",
      message: "目标空间与当前空间相同",
      entity_type: "workspace",
      entity_id: targetWorkspaceId,
    });
  }

  const [targetWs] = await exec(PREFLIGHT_SQL.workspace(targetWorkspaceId));
  if (!targetWs) {
    blockers.push({
      code: "target_workspace_not_found",
      message: `目标空间 ${targetWorkspaceId} 不存在`,
      entity_type: "workspace",
      entity_id: targetWorkspaceId,
    });
  } else if (String(targetWs.status) !== "active") {
    blockers.push({
      code: "target_workspace_archived",
      message: "目标空间已归档（只读），不能作为迁移目标",
      entity_type: "workspace",
      entity_id: targetWorkspaceId,
    });
  }
  if (options.familyId) {
    const [family] = await exec(PREFLIGHT_SQL.family(options.familyId));
    if (!family || String(family.workspace_id) !== targetWorkspaceId || String(family.status) !== "active") {
      blockers.push({
        code: "target_family_invalid",
        message: "目标产品族不存在、不属于目标空间或已归档",
        entity_type: "family",
        entity_id: options.familyId,
      });
    }
  }

  const closure = await computeClosure([productId], sourceWorkspaceId, exec);
  blockers.push(...closure.blockers);

  const closureIds = closure.productIds.length ? closure.productIds : [productId];
  const rels = await exec(PREFLIGHT_SQL.relationships(closureIds));
  const internal: TransferRelationshipRef[] = [];
  const cross: TransferCrossRelationshipRef[] = [];
  const byStatus = { active: 0, planned: 0, retired: 0 };
  for (const rel of rels) {
    const status = String(rel.status);
    if (status === "active" || status === "planned" || status === "retired") byStatus[status]++;
    const consumerIn = closureIds.includes(String(rel.consumer_product_id));
    const providerIn = closureIds.includes(String(rel.provider_product_id));
    if (consumerIn && providerIn) {
      internal.push({
        id: String(rel.id),
        kind: String(rel.kind),
        status,
        consumer_product_id: String(rel.consumer_product_id),
        provider_product_id: String(rel.provider_product_id),
      });
    } else {
      const counterpart = consumerIn ? rel.provider_product_id : rel.consumer_product_id;
      cross.push({
        id: String(rel.id),
        kind: String(rel.kind),
        status,
        counterpart_product_id: String(counterpart),
      });
    }
  }

  // 任务依赖：正反双向、全状态 —— **与提交共用同一份实现**（analyzeDependencies）。
  // 此前这段只存在于预检，导致「预检阻断、提交放行」，迁移后留下跨空间依赖边。
  const deps = await analyzeDependencies(closureIds, sourceWorkspaceId, exec);
  blockers.push(...deps.blockers);
  const upstream = deps.upstream;
  const downstream = deps.downstream;
  const crossDeps = deps.cross;

  const [counts] = await exec(PREFLIGHT_SQL.counts(closureIds));
  // 技术栈预览取 ADR 生效折叠（与技术宪法同源），不是 metadata.tech_stack 旧字段，
  // 也不是空数组——用户在迁移前需要看到「这条产品的技术基线会跟着一起走」。
  const { AdrRepository } = await import("./adr.repository");
  const techStacks = await new AdrRepository().getEffectiveTechStacks(closureIds);
  const closureTechStack = [
    ...new Set(closureIds.flatMap((id) => (techStacks.get(id) ?? []).map((e) => e.choice))),
  ].sort();
  const metadata = (product.metadata ?? {}) as { profile?: Record<string, string> };
  const profile = metadata.profile ?? {};

  return {
    product_id: productId,
    source_workspace_id: sourceWorkspaceId,
    target_workspace_id: targetWorkspaceId,
    allowed: blockers.length === 0,
    blockers: dedupeBlockers(blockers),
    closure: { product_ids: closure.productIds, complete: closure.complete },
    relationships: { total: rels.length, by_status: byStatus, internal, cross_workspace: cross },
    dependencies: { upstream, downstream, cross_workspace: crossDeps },
    counts: {
      user_activities: Number(counts?.user_activities ?? 0),
      user_tasks: Number(counts?.user_tasks ?? 0),
      stories: Number(counts?.stories ?? 0),
      dev_tasks: Number(counts?.dev_tasks ?? 0),
      milestones: Number(counts?.milestones ?? 0),
      adrs: Number(counts?.adrs ?? 0),
      system_modules: Number(counts?.system_modules ?? 0),
      status_changes: Number(counts?.status_changes ?? 0),
    },
    profile: {
      english_name: String(profile.english_name ?? ""),
      chinese_name: String(profile.chinese_name ?? ""),
      naming_rationale: String(profile.naming_rationale ?? ""),
      tech_stack: closureTechStack,
    },
    generated_at: new Date().toISOString(),
  };
}

function dedupeBlockers(list: TransferBlocker[]): TransferBlocker[] {
  const seen = new Set<string>();
  return list.filter((b) => {
    const key = `${b.code}:${b.entity_type}:${b.entity_id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function emptyPreflight(
  productId: string,
  source: string,
  target: string,
  blockers: TransferBlocker[],
): TransferPreflightJson {
  return {
    product_id: productId,
    source_workspace_id: source,
    target_workspace_id: target,
    allowed: false,
    blockers,
    closure: { product_ids: [], complete: true },
    relationships: {
      total: 0,
      by_status: { active: 0, planned: 0, retired: 0 },
      internal: [],
      cross_workspace: [],
    },
    dependencies: { upstream: [], downstream: [], cross_workspace: [] },
    counts: {
      user_activities: 0,
      user_tasks: 0,
      stories: 0,
      dev_tasks: 0,
      milestones: 0,
      adrs: 0,
      system_modules: 0,
      status_changes: 0,
    },
    profile: { english_name: "", chinese_name: "", naming_rationale: "", tech_stack: [] },
    generated_at: new Date().toISOString(),
  };
}

/**
 * 原子闭包迁移。
 *
 * - `productIds` 必须**恰好等于**服务端此刻重算的闭包：少 → `incomplete_closure`；
 *   多 → `workspace_migration_scope_error`（不做静默裁剪，误搬无关产品比失败更糟）。
 * - 事务内 `REPEATABLE READ` + 按 id 升序 `FOR UPDATE` 锁闭包产品行：
 *   预检之后新增的跨空间引用会在重算时暴露为 `closure_changed`，全量回滚。
 * - 同一事务内只改 `products.workspace_id/family_id` 与证据投影 `evidence_scope_index`：
 *   活动/故事/任务/版本/ADR/模块经父链继承，不需要改写；ID、profile、证据正文全部不变。
 */
export async function commitTransfer(input: {
  productIds: string[];
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  familyId: string | null;
}): Promise<TransferCommitResult> {
  const db = await ensureDb();
  const requested = [...new Set(input.productIds)].sort();

  return db.transaction(async (tx) => {
    /**
     * **不用 REPEATABLE READ**：RR 的快照在事务第一条语句时建立，而本事务会先等
     * 闭包写锁——等锁期间别的迁移可能已提交，RR 下重算仍是旧快照，phantom 会漏判。
     * 默认 READ COMMITTED 每条语句取新快照，锁内重算才看到最新已提交状态。
     */

    const exec = async (q: ReturnType<typeof sql>): Promise<Row[]> =>
      rowsOf(await tx.execute(q)) as Row[];

    /**
     * 闭包写串行化：关系与任务依赖的**写路径**也取这把锁（见 lib/scope.ts 的
     * lockClosureWrites）。只锁产品行挡不住「提交同时有人新建跨空间边」——
     * 那条边不需要改产品行。取同一把 advisory lock 后，边写入与迁移提交互斥。
     */
    await lockClosureWrites(tx as never);

    // 1) 锁请求里**每一个**产品行（按 id 升序，避免与并发迁移互相死锁）。
    //    必须先锁全部 requested 再谈归属：只锁首个产品会让其余 id 的校验存在窗口。
    const lockedRows = requested.length
      ? (rowsOf(
          await tx.execute(sql`
            SELECT id, workspace_id FROM products WHERE id = ANY(${arr(requested)}) ORDER BY id FOR UPDATE`),
        ) as Row[])
      : [];
    const lockedById = new Map(lockedRows.map((r) => [String(r.id), r]));

    // 1b) 归属 / 存在性 / 源空间状态 / 目标不得等于源——全部在锁内重验。
    //     GET 预检已经查过，但 POST 不能依赖它：预检与提交之间产品可能被移动、
    //     空间可能被归档，攻击面是「用 A 空间的 header 迁 B 空间的产品」。
    const notFound = requested.filter((id) => !lockedById.has(id));
    const outOfScope = requested.filter((id) => {
      const row = lockedById.get(id);
      return row && String(row.workspace_id ?? "") !== input.sourceWorkspaceId;
    });
    if (notFound.length || outOfScope.length) {
      throw new WorkspaceError(
        WORKSPACE_ERROR_CODES.MIGRATION_BLOCKED,
        "请求中的产品不存在或不在当前工作空间",
        409,
        {
          blockers: [
            ...notFound.map<TransferBlocker>((id) => ({
              code: "product_not_found",
              message: `产品 ${id} 不存在`,
              entity_type: "product",
              entity_id: id,
            })),
            ...outOfScope.map<TransferBlocker>((id) => ({
              code: "same_workspace",
              message: `产品 ${id} 不在当前工作空间`,
              entity_type: "product",
              entity_id: id,
            })),
          ],
        },
      );
    }
    if (input.targetWorkspaceId === input.sourceWorkspaceId) {
      throw new WorkspaceError(
        WORKSPACE_ERROR_CODES.MIGRATION_BLOCKED,
        "目标空间与当前空间相同",
        409,
        {
          blockers: [
            {
              code: "same_workspace",
              message: "目标空间与当前空间相同",
              entity_type: "workspace",
              entity_id: input.targetWorkspaceId,
            },
          ],
        },
      );
    }
    const [sourceWs] = await exec(PREFLIGHT_SQL.workspace(input.sourceWorkspaceId));
    if (!sourceWs || String(sourceWs.status) !== "active") {
      throw new WorkspaceError(
        WORKSPACE_ERROR_CODES.MIGRATION_BLOCKED,
        "当前工作空间不存在或已归档（归档空间只读）",
        409,
        {
          blockers: [
            {
              code: "target_workspace_not_found",
              message: "当前工作空间不可写",
              entity_type: "workspace",
              entity_id: input.sourceWorkspaceId,
            },
          ],
        },
      );
    }

    // 2) 重算闭包（以请求的第一个产品为种子）
    const seed = requested[0];
    if (!seed) {
      throw new WorkspaceError(
        WORKSPACE_ERROR_CODES.MIGRATION_BLOCKED,
        "必须显式给出要迁移的产品",
        409,
        { blockers: [] },
      );
    }
    const closure = await computeClosure([seed], input.sourceWorkspaceId, exec);

    // 3) 请求必须是完整闭包（多与少都拒绝）
    const closureSet = new Set(closure.productIds);
    const missing = closure.productIds.filter((id) => !requested.includes(id));
    const extra = requested.filter((id) => !closureSet.has(id));
    if (extra.length) {
      throw new WorkspaceError(
        WORKSPACE_ERROR_CODES.MIGRATION_SCOPE_ERROR,
        `请求包含闭包之外的产品：${extra.join(", ")}`,
        400,
        { unexpected_product_ids: extra },
      );
    }
    const blockers: TransferBlocker[] = [
      ...closure.blockers,
      ...missing.map<TransferBlocker>((id) => ({
        code: "incomplete_closure",
        message: `缺少闭包内产品 ${id}：迁移必须整体进行，不能拆分`,
        entity_type: "product",
        entity_id: id,
      })),
    ];
    if (!closure.complete) {
      blockers.push({
        code: "closure_changed",
        message: "引用闭包无法完整枚举（超出上限或有环异常）",
        entity_type: "product",
        entity_id: seed,
      });
    }

    // 4) 目标空间/族校验（事务内重查：预检后可能刚被归档）
    const [targetWs] = await exec(PREFLIGHT_SQL.workspace(input.targetWorkspaceId));
    if (!targetWs) {
      throw new WorkspaceError(
        WORKSPACE_ERROR_CODES.MIGRATION_BLOCKED,
        `目标空间 ${input.targetWorkspaceId} 不存在`,
        409,
        {
          blockers: [
            ...blockers,
            {
              code: "target_workspace_not_found",
              message: `目标空间 ${input.targetWorkspaceId} 不存在`,
              entity_type: "workspace",
              entity_id: input.targetWorkspaceId,
            },
          ],
        },
      );
    }
    if (String(targetWs.status) !== "active") {
      throw new WorkspaceError(
        WORKSPACE_ERROR_CODES.MIGRATION_BLOCKED,
        "目标空间已归档（只读），不能作为迁移目标",
        409,
        {
          blockers: [
            ...blockers,
            {
              code: "target_workspace_archived",
              message: "目标空间已归档（只读），不能作为迁移目标",
              entity_type: "workspace",
              entity_id: input.targetWorkspaceId,
            },
          ],
        },
      );
    }
    if (input.familyId) {
      const [family] = await exec(PREFLIGHT_SQL.family(input.familyId));
      if (
        !family ||
        String(family.workspace_id) !== input.targetWorkspaceId ||
        String(family.status) !== "active"
      ) {
        throw new WorkspaceError(
          WORKSPACE_ERROR_CODES.MIGRATION_BLOCKED,
          "目标产品族不可用（不存在 / 不属目标空间 / 已归档）",
          409,
          {
            blockers: [
              ...blockers,
              {
                code: "target_family_invalid",
                message: "目标产品族不可用（不存在 / 不属目标空间 / 已归档）",
                entity_type: "family",
                entity_id: input.familyId,
              },
            ],
          },
        );
      }
    }
    if (blockers.length) {
      throw new WorkspaceError(
        WORKSPACE_ERROR_CODES.MIGRATION_BLOCKED,
        `迁移被阻断：${blockers.length} 项`,
        409,
        { blockers: dedupeBlockers(blockers) },
      );
    }

    // 5) 迁移产品（只动 workspace_id / family_id）
    const movedIds = closure.productIds;
    await tx.execute(sql`
      UPDATE products
         SET workspace_id = ${input.targetWorkspaceId},
             family_id = ${input.familyId},
             updated_at = now()
       WHERE id = ANY(${arr(movedIds)})`);

    // 6) 证据投影同事务更新（**不碰**证据表本身：append-only）
    const evidenceRows = rowsOf(
      await tx.execute(sql`
        UPDATE evidence_scope_index
           SET workspace_id = ${input.targetWorkspaceId}, resolved_at = now()
         WHERE workspace_id = ${input.sourceWorkspaceId}
           AND owner_product_id = ANY(${arr(movedIds)})
        RETURNING ledger_kind`),
    ) as Array<{ ledger_kind?: string }>;
    const statusChangeScopes = evidenceRows.filter((r) => r.ledger_kind === "status_change").length;
    const relationEventScopes = evidenceRows.filter(
      (r) => r.ledger_kind === "relationship_event",
    ).length;

    // 7) 关系事件投影按关系两端产品重算（两端都在闭包内 → 随关系一起迁）
    await tx.execute(sql`
      UPDATE evidence_scope_index esi
         SET workspace_id = ${input.targetWorkspaceId}, resolved_at = now()
        FROM product_relationship_events ev
        JOIN product_relationships r ON r.id = ev.relationship_id
       WHERE esi.ledger_kind = 'relationship_event' AND esi.evidence_id = ev.id
         AND esi.workspace_id = ${input.sourceWorkspaceId}
         AND r.consumer_product_id = ANY(${arr(movedIds)})
         AND r.provider_product_id = ANY(${arr(movedIds)})`);

    return {
      success: true as const,
      moved_product_ids: movedIds,
      target_workspace_id: input.targetWorkspaceId,
      updated: {
        products: movedIds.length,
        status_changes: statusChangeScopes,
        relationship_events: relationEventScopes,
      },
    };
  });
}

/**
 * 迁移后补写证据投影（迁移脚本用；新证据走 `writeEvidenceScope`）。
 * 独立函数是为了让「索引回填」与「产品迁移」在代码上也不混在一起。
 */
export async function indexEvidenceScope(
  ledgerKind: "status_change" | "relationship_event",
  evidenceId: string,
  owner: { workspace_id: string; owner_product_id: string | null; owner_module_slug: string | null },
  db?: Parameters<typeof writeEvidenceScope>[3],
): Promise<void> {
  await writeEvidenceScope(ledgerKind, evidenceId, owner, db);
}
