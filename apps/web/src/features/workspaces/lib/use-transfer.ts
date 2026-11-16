/**
 * 跨空间迁移预检/提交（spec §5.3，契约 §3「迁移预检 / 迁移提交」）。
 *
 * 硬约束：
 * - 预检覆盖**所有状态**的关系（active/planned/retired）与**正反向全状态**任务依赖；
 * - 任一关系的对端留在原空间 → 阻断（不提供改端点、不提供例外白名单）；
 * - 唯一可选路径是一次性原子迁移整个引用闭包；提交时 `productIds` 必须显式等于完整闭包，
 *   **前端不替用户自动补**（替用户扩大范围等于替用户做决定）；
 * - 提交后服务端在事务内复检，失败全量回滚（响应里 blockers 仍是同一形状）。
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { scopedKey } from '@/lib/api/query-keys';
import { type MigrationBlocker } from '@/lib/api/workspace-errors';
import { transferRest } from '@/lib/api/workspace-rest';
import { useWorkspaceScope } from '@/lib/api/workspace-scope';

export type RelationshipStatus = 'active' | 'planned' | 'retired';

export interface InternalRelationship {
  id: string;
  kind: string;
  status: RelationshipStatus;
  consumerProductId: string;
  providerProductId: string;
}

export interface CrossWorkspaceRelationship {
  id: string;
  kind: string;
  status: RelationshipStatus;
  counterpartProductId: string;
}

export interface DependencyEdge {
  taskId: string;
  productId: string;
  status: string;
}

export interface CrossWorkspaceDependency {
  taskId: string;
  counterpartTaskId: string;
  direction: 'upstream' | 'downstream';
  counterpartProductId: string;
}

export interface TransferPreflight {
  productId: string;
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  allowed: boolean;
  blockers: MigrationBlocker[];
  closureProductIds: string[];
  closureComplete: boolean;
  relationships: {
    total: number;
    byStatus: Record<RelationshipStatus, number>;
    internal: InternalRelationship[];
    crossWorkspace: CrossWorkspaceRelationship[];
  };
  dependencies: {
    upstream: DependencyEdge[];
    downstream: DependencyEdge[];
    crossWorkspace: CrossWorkspaceDependency[];
  };
  counts: {
    userActivities: number;
    userTasks: number;
    stories: number;
    devTasks: number;
    milestones: number;
    adrs: number;
    systemModules: number;
    statusChanges: number;
  };
  profile: {
    englishName: string;
    chineseName: string;
    namingRationale: string;
    techStack: string[];
  };
  generatedAt: string;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function readRelationshipStatus(value: unknown): RelationshipStatus {
  return value === 'planned' || value === 'retired' ? value : 'active';
}

export function parseTransferPreflight(raw: unknown): TransferPreflight {
  const root = obj(raw);
  const relationships = obj(root.relationships);
  const byStatus = obj(relationships.by_status);
  const dependencies = obj(root.dependencies);
  const counts = obj(root.counts);
  const profile = obj(root.profile);
  const closure = obj(root.closure);

  const blockers: MigrationBlocker[] = arr(root.blockers).map((entry) => {
    const record = obj(entry);
    return {
      code: str(record.code),
      message: str(record.message),
      entityType: str(record.entity_type),
      entityId: str(record.entity_id),
    };
  });

  return {
    productId: str(root.product_id),
    sourceWorkspaceId: str(root.source_workspace_id),
    targetWorkspaceId: str(root.target_workspace_id),
    allowed: root.allowed === true,
    blockers,
    closureProductIds: arr(closure.product_ids).map(str).filter(Boolean),
    closureComplete: closure.complete === true,
    relationships: {
      total: num(relationships.total),
      byStatus: {
        active: num(byStatus.active),
        planned: num(byStatus.planned),
        retired: num(byStatus.retired),
      },
      internal: arr(relationships.internal).map((entry) => {
        const record = obj(entry);
        return {
          id: str(record.id),
          kind: str(record.kind),
          status: readRelationshipStatus(record.status),
          consumerProductId: str(record.consumer_product_id),
          providerProductId: str(record.provider_product_id),
        };
      }),
      crossWorkspace: arr(relationships.cross_workspace).map((entry) => {
        const record = obj(entry);
        return {
          id: str(record.id),
          kind: str(record.kind),
          status: readRelationshipStatus(record.status),
          counterpartProductId: str(record.counterpart_product_id),
        };
      }),
    },
    dependencies: {
      upstream: arr(dependencies.upstream).map((entry) => {
        const record = obj(entry);
        return {
          taskId: str(record.task_id),
          productId: str(record.product_id),
          status: str(record.status),
        };
      }),
      downstream: arr(dependencies.downstream).map((entry) => {
        const record = obj(entry);
        return {
          taskId: str(record.task_id),
          productId: str(record.product_id),
          status: str(record.status),
        };
      }),
      crossWorkspace: arr(dependencies.cross_workspace).map((entry) => {
        const record = obj(entry);
        return {
          taskId: str(record.task_id),
          counterpartTaskId: str(record.counter_task_id),
          direction: record.direction === 'upstream' ? 'upstream' : 'downstream',
          counterpartProductId: str(record.counterpart_product_id),
        };
      }),
    },
    counts: {
      userActivities: num(counts.user_activities),
      userTasks: num(counts.user_tasks),
      stories: num(counts.stories),
      devTasks: num(counts.dev_tasks),
      milestones: num(counts.milestones),
      adrs: num(counts.adrs),
      systemModules: num(counts.system_modules),
      statusChanges: num(counts.status_changes),
    },
    profile: {
      englishName: str(profile.english_name),
      chineseName: str(profile.chinese_name),
      namingRationale: str(profile.naming_rationale),
      techStack: arr(profile.tech_stack).map(str).filter(Boolean),
    },
    generatedAt: str(root.generated_at),
  };
}

export const transferKeys = {
  preflight: (
    scope: { server: string; workspaceId: string | null },
    productId: string,
    targetWorkspaceId: string,
  ) => scopedKey(scope, 'transfer-preflight', productId, targetWorkspaceId),
};

/**
 * 预检只在用户选定目标空间后才拉取：目标未选时不猜（不默认第一个空间）。
 */
export function useTransferPreflight(
  productId: string | null | undefined,
  targetWorkspaceId: string | null | undefined,
) {
  const server = useWorkspaceScope((s) => s.server);
  const workspaceId = useWorkspaceScope((s) => s.workspaceId);
  const scope = { server, workspaceId };

  return useQuery({
    queryKey: transferKeys.preflight(scope, productId ?? '', targetWorkspaceId ?? ''),
    queryFn: async (): Promise<TransferPreflight> => {
      const res = await transferRest.preflight(productId!, targetWorkspaceId!);
      if (!res.ok) throw res.error;
      return parseTransferPreflight(res.body);
    },
    enabled: Boolean(productId && targetWorkspaceId && workspaceId),
    // 预检反映当前关系/依赖快照，切回时必须重读
    staleTime: 0,
  });
}

export interface TransferInput {
  productIds: string[];
  targetWorkspaceId: string;
  familyId: string | null;
}

export interface TransferResult {
  success: boolean;
  movedProductIds: string[];
  targetWorkspaceId: string;
}

export function useSubmitTransfer() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: TransferInput): Promise<TransferResult> => {
      const res = await transferRest.submit(input);
      if (!res.ok) throw res.error;
      const body = obj(res.body);
      return {
        success: body.success === true,
        movedProductIds: arr(body.moved_product_ids).map(str).filter(Boolean),
        targetWorkspaceId: str(body.target_workspace_id),
      };
    },
    onSuccess: () => {
      // 迁移改变归属、关系端点可见性与证据 scope 投影：整棵业务缓存重取
      void queryClient.invalidateQueries({ queryKey: ['w'] });
      void queryClient.invalidateQueries({ queryKey: ['s'] });
    },
  });
}
