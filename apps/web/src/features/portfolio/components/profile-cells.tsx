"use client";

/**
 * 五项资料的最小共享呈现单元 — US-456 追加需求（TASK-1336）。
 *
 * 为什么抽出来：产品组合的目录表与产品管理页的卡片都要展示同一组五项
 * （英文名 | 中文名 | 命名思路 | 本质 | 技术栈），且必须**语义一致**。
 * 复制一份字段映射会出现两套「未填写 / 未登记」措辞与两处英文名冒充风险，
 * 所以这里只保留一份单元格级渲染，两页各自决定布局（表格 vs 卡片）。
 *
 * 三条不可漂移的语义：
 * 1. 英文名缺失 → 「未填写」，绝不拿 `name` 充当英文名；
 * 2. 本质 = `description`（唯一来源）；空 → 「未填写」；
 * 3. 技术栈只读、来自 ADR current 聚合；空 → 「未登记」并给出架构页入口，
 *    绝不回读已弃用的 `metadata.tech_stack`。
 */

import { Link } from "@tanstack/react-router";
import { ExternalLink } from "lucide-react";
import { Badge } from "@x-cartographer/ui";
import type { ProductProfileDirectoryEntry } from "@x-cartographer/shared";
import { displayOrEmpty, techStackDisplay } from "../lib/product-profile-form";

/** 固定五列的顺序与标题（产品需求，勿调整） */
export const PROFILE_COLUMNS = ["英文名", "中文名", "命名思路", "本质", "技术栈"] as const;
export type ProfileColumn = (typeof PROFILE_COLUMNS)[number];

/**
 * 英文名格。
 *
 * 缺失时主行「未填写」，次行以链接给出**现有产品名**并显式标注「产品名」——
 * 既能识别产品，也不会让读者误以为英文名已填。
 * `showProductLink` 为 false 时**不渲染产品名次行**：卡片标题已是产品名，
 * 再重复一次既是冗余也会让人误以为该行是英文名的一部分。
 */
export function EnglishNameCell({
  entry,
  showProductLink = true,
}: {
  entry: ProductProfileDirectoryEntry;
  showProductLink?: boolean;
}) {
  const english = displayOrEmpty(entry.profile?.english_name);
  const productLabel = entry.name || entry.id;
  return (
    <div className="space-y-0.5">
      {english.empty ? (
        <span className="text-muted-foreground">{english.text}</span>
      ) : (
        <span className="break-words font-medium">{english.text}</span>
      )}
      {showProductLink ? (
        <Link
          to="/products/$productId"
          params={{ productId: entry.id }}
          onClick={(event) => event.stopPropagation()}
          className="block max-w-[200px] truncate text-xs text-muted-foreground underline-offset-4 hover:underline"
          title={`产品名：${productLabel}（${entry.id}）`}
        >
          产品名：{productLabel}
        </Link>
      ) : null}
    </div>
  );
}

/** 普通文本格：空 → 「未填写」 */
export function ProfileTextCell({ value, clamp }: { value: string | undefined; clamp?: boolean }) {
  const shown = displayOrEmpty(value);
  if (shown.empty) return <span className="text-muted-foreground">{shown.text}</span>;
  return (
    <p className={clamp ? "line-clamp-3 whitespace-pre-wrap break-words" : "whitespace-pre-wrap break-words"}>
      {shown.text}
    </p>
  );
}

/** 技术栈格：只读聚合；空 → 「未登记」+ 架构页入口（目录与卡片都不写架构） */
export function TechStackCell({ entry, showGuide = true }: { entry: ProductProfileDirectoryEntry; showGuide?: boolean }) {
  const stack = techStackDisplay(entry.tech_stack);
  if (!stack.empty) {
    return (
      <div className="flex flex-wrap gap-1">
        {(entry.tech_stack ?? []).map((tech) => (
          <Badge key={tech} variant="outline" className="font-normal">
            {tech}
          </Badge>
        ))}
      </div>
    );
  }
  return (
    <div className="space-y-1">
      <span className="text-muted-foreground">{stack.text}</span>
      {showGuide && (
        <Link
          to="/products/$productId/constitution"
          params={{ productId: entry.id }}
          onClick={(event) => event.stopPropagation()}
          className="flex items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:underline"
        >
          去架构页登记
          <ExternalLink className="h-3 w-3" aria-hidden />
        </Link>
      )}
    </div>
  );
}
