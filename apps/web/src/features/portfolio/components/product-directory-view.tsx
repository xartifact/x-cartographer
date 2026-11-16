"use client";

/**
 * 产品目录视图（五列固定顺序）— US-456 / TASK-1332。
 *
 * 列顺序是用户明确要求的产品决策，不随数据或排序变化：
 * 英文名 | 中文名 | 命名思路 | 本质 | 技术栈。
 *
 * 三条展示纪律：
 * 1. **英文名缺失不拿 name 冒充**：该格显示「未填写」，下方以次级样式保留现有
 *    `name` 作为识别链接，并明确标注为「产品名」——产品身份没变，只是英文名没填；
 * 2. **本质 = description**（唯一来源，不自动生成）；空显示「未填写」；
 * 3. **技术栈只读**：来自 ADR current 生效折叠；空显示「未登记」并给出到该产品
 *    架构页的入口，让人去补，而不是在目录里改（目录不写架构）。
 *
 * 窄屏：表格在自身容器内横向滚动（`overflow-x-auto` + 最小宽度），不撑破文档。
 */

import { AlertTriangle, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@x-cartographer/ui";
import type { ProductProfileDirectoryEntry } from "@x-cartographer/shared";
import { EnglishNameCell, PROFILE_COLUMNS, ProfileTextCell, TechStackCell } from "./profile-cells";

export interface ProductDirectoryViewProps {
  entries: ProductProfileDirectoryEntry[] | undefined;
  isLoading: boolean;
  error: Error | null;
  isRefetching: boolean;
  onRetry: () => void;
  onOpenProfile: (entry: ProductProfileDirectoryEntry) => void;
}

/** 五列标题来自共享常量：与产品管理页共用同一顺序，避免两处漂移 */
const COLUMNS = PROFILE_COLUMNS;

export function ProductDirectoryView({
  entries,
  isLoading,
  error,
  isRefetching,
  onRetry,
  onOpenProfile,
}: ProductDirectoryViewProps) {
  if (isLoading) {
    return (
      <div className="flex items-center justify-center gap-2 px-6 py-12 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        正在读取产品目录…
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
        <AlertTriangle className="h-5 w-5 text-destructive" aria-hidden />
        <p className="text-[13px] font-medium text-destructive">产品目录读取失败</p>
        <p className="max-w-md text-xs text-muted-foreground">
          {error.message}。读取失败不等于「没有产品」。
        </p>
        <Button size="sm" variant="outline" onClick={onRetry} disabled={isRefetching}>
          <RefreshCw className={isRefetching ? "h-4 w-4 animate-spin" : "h-4 w-4"} />
          重试
        </Button>
      </div>
    );
  }

  const rows = entries ?? [];

  if (rows.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
        <p className="text-[13px] font-medium">还没有产品</p>
        <p className="max-w-md text-xs text-muted-foreground">
          产品目录为空表示尚未创建产品，不等于资料缺失。
        </p>
      </div>
    );
  }

  return (
    <div className="overflow-x-auto">
      <table aria-label="产品目录" className="w-full min-w-[860px] text-[13px]">
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            {COLUMNS.map((column) => (
              <th key={column} scope="col" className="whitespace-nowrap px-3 py-2 font-medium">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((entry) => (
            <tr
              key={entry.id}
              className="cursor-pointer border-b border-border/60 align-top last:border-0 hover:bg-[var(--xa-hover)]"
              onClick={() => onOpenProfile(entry)}
            >
              <td className="px-3 py-3">
                <EnglishNameCell entry={entry} />
              </td>
              <td className="px-3 py-3">
                <ProfileTextCell value={entry.profile?.chinese_name} />
              </td>
              <td className="max-w-[220px] px-3 py-3">
                <ProfileTextCell value={entry.profile?.naming_rationale} clamp />
              </td>
              <td className="max-w-[240px] px-3 py-3">
                <ProfileTextCell value={entry.description} clamp />
              </td>
              <td className="px-3 py-3">
                <TechStackCell entry={entry} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
