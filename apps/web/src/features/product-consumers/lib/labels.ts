/**
 * 展示文案常量 — TASK-1224。
 *
 * 刻意在本 feature 内自带一份，而不是从 `features/portfolio/lib/relationship-form`
 * 导入：builder 拥有 portfolio 的文件与矩阵，跨 feature 深引会让双方改动互相牵连
 * （那边改一个筛选常量就可能改动我的渲染）。三张表都是稳定枚举映射，重复成本
 * 远低于耦合成本；若日后抽公共层，应由协调者统一决定。
 *
 * 措辞纪律（与设计 §4/§6 一致）：
 * - 来源只表达「谁提出的主张」，不是审批状态；`human_asserted` 译作「人工主张」，
 *   不得写成「已确认/已验证/已审批」；
 * - `active` 是维护者的当前声明，不是运行时已验证。
 */

import type { ProductRelationshipKind, ProductRelationshipStatus } from "@x-cartographer/shared";

export const KIND_LABEL: Record<ProductRelationshipKind, string> = {
  uses_library: "使用共享库",
  calls_service: "调用服务",
  consumes_data: "消费数据",
};

export const STATUS_LABEL: Record<ProductRelationshipStatus, string> = {
  planned: "计划",
  active: "当前使用",
  retired: "已撤销",
};

export const PROVENANCE_LABEL: Record<string, string> = {
  human_asserted: "人工主张",
  agent_inferred: "Agent 推断",
  imported: "导入",
};
