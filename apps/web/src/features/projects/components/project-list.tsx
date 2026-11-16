"use client";
/**
 * 产品列表组件 —— 紧凑对齐表格（US-476）
 *
 * 为什么从三列卡片改成表格：管理页的任务是**横向比较**产品定位与命名资料。
 * 卡片把五项纵向堆在各自容器里，同名字段在不同卡片高度不同，视线无法成列扫读；
 * 标签与值各占一行还把密度砍半。表格让五列共享同一基线，行高稳定在 ~68px，
 * 一屏能看十几条，长文截断到两行、全文进 Sheet。
 *
 * 布局约束（主协调批准的规格）：
 * - 列宽 20% / 11% / 23% / 27% / 15% + 44px 操作列（table-fixed，避免内容撑歪）；
 * - 身份只出现一次：英文名格为主标识，缺失时「未填写」+ 次级 name 作识别；
 * - 行内产品名是明确的进入链接；整行不劫持点击（原先整张卡片是 Link）；
 * - 末端「资料」是轻文本按钮（常用），⋯ 收纳低频的编辑/删除；
 * - 390 窄屏切紧凑行：身份 + 中文名/本质摘要 + 技术栈一行，五项详情走 Sheet。
 */

import { useMemo, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { Plus, Search, FolderOpen, MoreHorizontal, Trash2, Edit2, FolderTree, Settings2 } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
} from "@x-cartographer/ui";
import { useProjectStore, selectSearchQuery } from "@/features/projects/stores";
import { useProjectActions } from "../hooks";
import { useProducts } from "@/lib/api/hooks";
import { toast } from "sonner";
import { ProjectCreateDialog } from "./project-create-dialog";
import { ProjectEditDialog } from "./project-edit-dialog";
import type { Product, ProductProfileDirectoryEntry } from "@x-cartographer/shared";
import { ProductProfileSheet } from "@/features/portfolio/components/product-profile-sheet";
import { useProductDirectory } from "@/features/portfolio/lib/use-product-directory";
import { useUpdateProductProfile } from "@/features/portfolio/lib/use-update-product-profile";
import { displayOrEmpty, techStackDisplay } from "@/features/portfolio/lib/product-profile-form";
import { useFamilies } from "@/features/workspaces/lib/use-families";
import { useWorkspaceReadOnly } from "@/features/workspaces/lib/use-workspaces";
import { useWorkspaceScope } from "@/lib/api/workspace-scope";
import { readProductScope, roleLabel } from "@/features/workspaces/lib/product-scope";
import { FamilyManagerSheet } from "@/features/workspaces/components/family-manager";
import { TransferWizard } from "@/features/workspaces/components/transfer-wizard";
import { FamilyAssignmentDialog } from "@/features/workspaces/components/family-assignment-dialog";
import {
  ALL_FAMILIES,
  NO_FAMILY,
  FamilySummary,
  FamilyTabs,
  buildFamilyTabs,
  filterByFamily,
  latestChange,
  roleDistribution,
} from "@/features/workspaces/components/family-scope-bar";

/** 表格五列表头（顺序即产品需求，勿调整） */
const COLUMNS = ["英文名", "中文名", "命名思路", "本质", "技术栈", "生态角色"] as const;

/**
 * 技术栈最多显示几项徽章，其余折成「+N」。
 *
 * 取 2 而不是 3：真实数据里单个 choice 可能很长（生产快照 PROD-012 最长 63 字符），
 * 三个长徽章即使各自单行也会占满整列宽度。两项 + 余量在任何列宽下都稳。
 */
const MAX_STACK_ITEMS = 2;

/**
 * 格式化产品统计信息（保留：被概览等处复用）。
 *
 * 故事/任务数从产品树实时统计（API 返回的 Product.user_activities 已展开），
 * 不依赖 metadata.total_stories/total_tasks —— 该字段服务端从未写入，恒为 undefined。
 */
export function formatProjectStats(project: {
  user_activities?: Array<{
    id: string;
    stories?: Array<{ id: string; dev_tasks?: Array<{ id: string }> }>;
  }>;
  metadata?: { total_stories?: number; total_tasks?: number };
}): { activityCount: number; storyCount: number; taskCount: number } {
  const activities = project.user_activities ?? [];
  const storyCount = activities.reduce((acc, a) => acc + (a.stories?.length ?? 0), 0);
  const taskCount = activities.reduce(
    (acc, a) => acc + (a.stories ?? []).reduce((s, st) => s + (st.dev_tasks?.length ?? 0), 0),
    0,
  );
  return {
    activityCount: activities.length,
    storyCount: storyCount || project.metadata?.total_stories || 0,
    taskCount: taskCount || project.metadata?.total_tasks || 0,
  };
}

/** 缺失值统一用低强调的「未填写」；技术栈用「未登记」区分语义 */
function Muted({ children }: { children: React.ReactNode }) {
  return <span className="text-xs text-muted-foreground">{children}</span>;
}

/** 两行截断的正文格 */
function Clamped({ text }: { text: string }) {
  return <span className="line-clamp-2 break-words">{text}</span>;
}

/**
 * 技术栈徽章组：最多 2 项 + 余量计数。
 *
 * 关键约束（回归修复）：徽章**不换行堆叠**。真实 choice 文本可达 60+ 字符，
 * 允许徽章自身换行会把单元格撑到 180px+，破坏整张表的行高节奏。这里：
 * - 容器 `flex-nowrap`；
 * - 每个徽章 `min-w-0 shrink truncate whitespace-nowrap`，超长即省略，不占第二行；
 * - 「+N」`shrink-0 whitespace-nowrap`，始终可见；
 * - 完整文本由每个徽章的 `title` 与资料 Sheet 提供，不丢数据、不写回。
 */
function StackBadges({ stack }: { stack: readonly string[] }) {
  const shown = stack.slice(0, MAX_STACK_ITEMS);
  const rest = stack.length - shown.length;
  return (
    <div className="flex flex-nowrap items-center gap-1 overflow-hidden">
      {shown.map((tech) => (
        <Badge
          key={tech}
          variant="outline"
          title={tech}
          className="min-w-0 shrink truncate whitespace-nowrap font-normal"
        >
          {tech}
        </Badge>
      ))}
      {rest > 0 && (
        <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground" title={stack.slice(MAX_STACK_ITEMS).join("、")}>
          +{rest}
        </span>
      )}
    </div>
  );
}

/** 行尾 ⋯ 菜单：只放低频动作（编辑 / 删除） */
function RowMenu({
  name,
  onEdit,
  onDelete,
  onMigrate,
  onAssignFamily,
  readOnly = false,
}: {
  name: string;
  onEdit: () => void;
  onDelete: (e: React.MouseEvent) => void;
  onMigrate: () => void;
  onAssignFamily: () => void;
  readOnly?: boolean;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="h-8 w-8" aria-label={`${name} 的更多操作`}>
          <MoreHorizontal className="h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={onEdit} disabled={readOnly}>
          <Edit2 className="mr-2 h-4 w-4" />
          编辑
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onAssignFamily} disabled={readOnly}>
          <FolderTree className="mr-2 h-4 w-4" />
          产品族归属…
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onMigrate} disabled={readOnly}>
          <FolderTree className="mr-2 h-4 w-4" />
          迁移到其他空间…
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onClick={onDelete}
          disabled={readOnly}
          className="text-destructive focus:text-destructive"
        >
          <Trash2 className="mr-2 h-4 w-4" />
          删除
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * 桌面表格行（≥1024）。
 *
 * 每格内容单行或两行封顶，整行高度稳定；产品身份只在英文名格出现一次。
 */
function ProjectRow({
  project,
  entry,
  isActive,
  onSelect,
  onDelete,
  onEdit,
  onOpenProfile,
  onAssignFamily,
  onMigrate,
  readOnly,
}: {
  project: Product;
  entry?: ProductProfileDirectoryEntry;
  isActive: boolean;
  onSelect: () => void;
  onDelete: () => void;
  onEdit: () => void;
  onOpenProfile: () => void;
  onAssignFamily: () => void;
  onMigrate: () => void;
  /** 空间已归档：整域只读，写入口禁用（服务端也会 403） */
  readOnly: boolean;
}) {
  const english = displayOrEmpty(entry?.profile?.english_name);
  const chinese = displayOrEmpty(entry?.profile?.chinese_name);
  const rationale = displayOrEmpty(entry?.profile?.naming_rationale);
  const essence = displayOrEmpty(entry?.description);
  const stack = techStackDisplay(entry?.tech_stack);
  const stackItems = (entry?.tech_stack ?? []).filter((t) => t.trim());
  const productLabel = project.name || project.id;
  /** 英文名与产品名相同：身份只出现一次（US-476 AC2），避免「x-heraldx-herald」 */
  const sameIdentity = !english.empty && english.text.trim() === productLabel.trim();
  const scopeInfo = readProductScope(project);

  return (
    <tr className={isActive ? "border-b border-border/60 bg-[var(--xa-hover)]" : "border-b border-border/60 last:border-0 hover:bg-[var(--xa-hover)]"}>
      {/* 英文名：主标识；缺失时给「未填写」+ 次级产品名（不冒充英文名） */}
      <td className="px-3 py-3 align-top">
        <div className="space-y-0.5">
          {entry ? (
            english.empty ? (
              <Muted>{english.text}</Muted>
            ) : sameIdentity ? (
              /* 与产品名相同：只显示这一次，且它本身就是进入产品的链接 */
              <Link
                to="/products/$productId"
                params={{ productId: project.id }}
                onClick={onSelect}
                className="line-clamp-2 break-words font-medium underline-offset-4 hover:underline"
                title={`进入产品：${productLabel}（${project.id}）`}
              >
                {english.text}
              </Link>
            ) : (
              /* 长英文名最多两行：不靠拆字撑行，全文见 title 与资料 Sheet */
              <span className="line-clamp-2 break-words font-medium" title={english.text}>
                {english.text}
              </span>
            )
          ) : (
            <Muted>资料读取中…</Muted>
          )}
          {!sameIdentity && (
            <Link
              to="/products/$productId"
              params={{ productId: project.id }}
              onClick={onSelect}
              className="block truncate text-xs text-muted-foreground underline-offset-4 hover:underline"
              title={`产品名：${productLabel}（${project.id}）`}
            >
              {productLabel}
            </Link>
          )}
        </div>
      </td>
      <td className="px-3 py-3 align-top">
        {chinese.empty ? <Muted>{chinese.text}</Muted> : <Clamped text={chinese.text} />}
      </td>
      <td className="px-3 py-3 align-top">
        {rationale.empty ? <Muted>{rationale.text}</Muted> : <Clamped text={rationale.text} />}
      </td>
      <td className="px-3 py-3 align-top">
        {essence.empty ? <Muted>{essence.text}</Muted> : <Clamped text={essence.text} />}
      </td>
      <td className="px-3 py-3 align-top">
        {stack.empty ? <Muted>{stack.text}</Muted> : <StackBadges stack={stackItems} />}
      </td>
      {/* 生态角色 + 族归属：角色是多维标签（metadata.tags），族是可点击的归属入口 */}
      <td className="px-3 py-3 align-top">
        <div className="space-y-1">
          <span
            className={
              scopeInfo.roles.length > 0
                ? "inline-block max-w-full truncate rounded-full border border-[var(--xa-brand-border)] bg-[var(--xa-brand-soft)] px-1.5 py-0.5 text-[11px] text-[var(--xa-brand)]"
                : "text-xs text-muted-foreground"
            }
            title={roleLabel(scopeInfo.roles)}
          >
            {roleLabel(scopeInfo.roles)}
          </span>
          <button
            type="button"
            onClick={onAssignFamily}
            disabled={readOnly}
            className="flex max-w-full items-center gap-1 truncate text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline disabled:opacity-40"
            title={readOnly ? "当前工作空间已归档，不能修改归属" : "调整产品族归属"}
          >
            <FolderTree className="h-3 w-3 shrink-0" aria-hidden />
            <span className="truncate">{scopeInfo.familyName ?? "未归族"}</span>
          </button>
        </div>
      </td>
      {/* 操作：资料 = 常用轻文本按钮；⋯ = 低频编辑/删除 */}
      <td className="px-2 py-3 align-top">
        <div className="flex shrink-0 items-center justify-end gap-1.5">
          <button
            type="button"
            onClick={onOpenProfile}
            disabled={!entry}
            className="inline-flex shrink-0 items-center whitespace-nowrap rounded px-1.5 py-1 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline disabled:opacity-40"
          >
            资料
          </button>
          <RowMenu
            name={productLabel}
            onEdit={onEdit}
            onMigrate={onMigrate}
            onAssignFamily={onAssignFamily}
            onDelete={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onDelete();
            }}
            readOnly={readOnly}
          />
        </div>
      </td>
    </tr>
  );
}

/**
 * 窄屏紧凑行（<1024）。
 *
 * 不把五列压碎，也不回到巨型卡片：一行身份（英文名 + 产品名链接）、一行中文名与
 * 本质摘要（两行封顶）、一行技术栈，末端「资料」入口去看完整五项。
 */
function ProjectCompactRow({
  project,
  entry,
  isActive,
  onSelect,
  onDelete,
  onEdit,
  onOpenProfile,
  onAssignFamily,
  onMigrate,
  readOnly,
}: {
  project: Product;
  entry?: ProductProfileDirectoryEntry;
  isActive: boolean;
  onSelect: () => void;
  onDelete: () => void;
  onEdit: () => void;
  onOpenProfile: () => void;
  onAssignFamily: () => void;
  onMigrate: () => void;
  readOnly: boolean;
}) {
  const english = displayOrEmpty(entry?.profile?.english_name);
  const chinese = displayOrEmpty(entry?.profile?.chinese_name);
  const essence = displayOrEmpty(entry?.description);
  const stack = techStackDisplay(entry?.tech_stack);
  const stackItems = (entry?.tech_stack ?? []).filter((t) => t.trim());
  const productLabel = project.name || project.id;
  /** 与桌面同一规则：英文名等于产品名时身份只出现一次（US-476 AC2） */
  const sameIdentity = !english.empty && english.text.trim() === productLabel.trim();
  const scopeInfo = readProductScope(project);

  return (
    <div
      className={
        isActive
          ? "space-y-1 border-b border-border/60 bg-[var(--xa-hover)] px-3 py-3"
          : "space-y-1 border-b border-border/60 px-3 py-3 last:border-0"
      }
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          {entry ? (
            english.empty ? (
              <Muted>{english.text}</Muted>
            ) : sameIdentity ? (
              <Link
                to="/products/$productId"
                params={{ productId: project.id }}
                onClick={onSelect}
                className="block truncate text-sm font-medium underline-offset-4 hover:underline"
                title={`进入产品：${productLabel}（${project.id}）`}
              >
                {english.text}
              </Link>
            ) : (
              <span className="text-sm font-medium">{english.text}</span>
            )
          ) : (
            <Muted>资料读取中…</Muted>
          )}
          {!sameIdentity && (
            <Link
              to="/products/$productId"
              params={{ productId: project.id }}
              onClick={onSelect}
              className="block truncate text-xs text-muted-foreground underline-offset-4 hover:underline"
            >
              {productLabel}
            </Link>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={onOpenProfile}
            disabled={!entry}
            className="rounded px-1.5 py-1 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline disabled:opacity-40"
          >
            资料
          </button>
          <RowMenu
            name={productLabel}
            onEdit={onEdit}
            onMigrate={onMigrate}
            onAssignFamily={onAssignFamily}
            onDelete={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onDelete();
            }}
            readOnly={readOnly}
          />
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        {chinese.empty ? "未填写" : chinese.text}
        <span className="px-1">·</span>
        <span className="line-clamp-2 align-middle">{essence.empty ? "尚未填写本质" : essence.text}</span>
      </p>
      <div className="text-xs">
        {stack.empty ? <Muted>{stack.text}</Muted> : <StackBadges stack={stackItems} />}
      </div>
      {/*
        窄屏只显示文本：族归属动作在 ⋯ 菜单里（「产品族归属…」）。
        内联按钮会继承全局 Button 的 44px 触达高度，把整行从 ~150px 撑到 ~190px——
        触达尺寸放到菜单项里同样满足 44px，且不为一个低频动作占掉一行高度。
      */}
      <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <span className="truncate" title={roleLabel(scopeInfo.roles)}>
          {roleLabel(scopeInfo.roles)}
        </span>
        <span aria-hidden className="shrink-0 opacity-50">·</span>
        <span className="truncate" title={scopeInfo.familyName ?? "未归族"}>
          {scopeInfo.familyName ?? "未归族"}
        </span>
      </div>
    </div>
  );
}

/**
 * 加载状态：表格骨架（不是卡片骨架，避免布局跳动）
 */
function LoadingState() {
  return (
    <div className="divide-y divide-border/60">
      {[1, 2, 3, 4, 5, 6].map((i) => (
        <div key={i} className="flex animate-pulse items-center gap-4 px-3 py-4">
          <div className="h-4 w-40 rounded bg-muted" />
          <div className="h-4 w-24 rounded bg-muted" />
          <div className="h-4 flex-1 rounded bg-muted" />
          <div className="h-4 w-20 rounded bg-muted" />
        </div>
      ))}
    </div>
  );
}

/**
 * 空状态：创建 CTA（无产品时才有；与「搜索无匹配」文案区分）
 */
function EmptyState({ onCreate, readOnly }: { onCreate: () => void; readOnly: boolean }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
      <FolderOpen className="mb-3 h-8 w-8 text-muted-foreground" aria-hidden />
      <h3 className="text-[15px] font-semibold">还没有产品</h3>
      <p className="mt-1 mb-4 max-w-sm text-[13px] text-muted-foreground">
        {readOnly
          ? "这个工作空间已归档，当前为只读。解除归档后才能新建产品。"
          : "创建第一个产品后，可在此比较命名资料与定位。"}
      </p>
      <Button
        onClick={onCreate}
        disabled={readOnly}
        title={readOnly ? "当前工作空间已归档，不能新建产品" : undefined}
      >
        <Plus className="mr-2 h-4 w-4" />
        新建产品
      </Button>
    </div>
  );
}

export function ProjectList({ onCreateClick }: { onCreateClick: () => void }) {
  const { data: products = [], isLoading, error, refetch } = useProducts();
  const searchQuery = useProjectStore(selectSearchQuery);
  const { setActiveProjectId, clearSearchQuery, activeProjectId } = useProjectStore();
  const { deleteProject } = useProjectActions();
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  // 五项资料与 /portfolio 同源：同一个只读聚合端点，不另取一套字段
  const directory = useProductDirectory();
  const updateProfile = useUpdateProductProfile();
  const [profileEntry, setProfileEntry] = useState<ProductProfileDirectoryEntry | null>(null);
  const profileById = new Map((directory.data ?? []).map((entry) => [entry.id, entry]));

  // ── 工作空间与产品族（P2）────────────────────────────────────
  const workspaceId = useWorkspaceScope((state) => state.workspaceId);
  /** 空间归档 = 整域只读：写入口提前禁用，服务端仍会 403（双层，不做「先成功后失败」） */
  const { readOnly, workspace: currentWorkspace } = useWorkspaceReadOnly();
  const families = useFamilies({ includeArchived: true });
  const familyList = useMemo(() => families.data ?? [], [families.data]);
  const [familyFilter, setFamilyFilter] = useState<string>(ALL_FAMILIES);
  const [familyManagerOpen, setFamilyManagerOpen] = useState(false);
  const [assignTarget, setAssignTarget] = useState<Product | null>(null);
  const [migrateTarget, setMigrateTarget] = useState<Product | null>(null);

  const scopeRows = useMemo(
    () => products.map((product) => ({ product, scope: readProductScope(product) })),
    [products],
  );
  const familyTabs = useMemo(
    () => buildFamilyTabs(familyList, scopeRows.map((row) => row.scope)),
    [familyList, scopeRows],
  );
  // 选中族被删除/归档改名后仍保持有效：找不到就回落到「全部」，不静默显示空表
  const activeFamily = familyTabs.some((tab) => tab.id === familyFilter)
    ? familyFilter
    : ALL_FAMILIES;

  const filteredProducts = useMemo(() => {
    const byFamily = filterByFamily(
      scopeRows.map((row) => ({ ...row.product, familyId: row.scope.familyId })),
      activeFamily,
    );
    const needle = searchQuery.trim().toLowerCase();
    if (!needle) return byFamily;
    return byFamily.filter((product) => {
      const row = scopeRows.find((entry) => entry.product.id === product.id);
      const roleText = row ? row.scope.roles.join(' ') : '';
      return (
        product.name.toLowerCase().includes(needle) ||
        product.id.toLowerCase().includes(needle) ||
        (product.description ?? '').toLowerCase().includes(needle) ||
        roleText.toLowerCase().includes(needle)
      );
    });
  }, [activeFamily, scopeRows, searchQuery]);

  const shownScopes = filteredProducts.map((product) => readProductScope(product));
  const roles = roleDistribution(shownScopes);
  const activeFamilyTab = familyTabs.find((tab) => tab.id === activeFamily);
  /**
   * 最近变更（spec §5.2）：选中具体族时取该族自身 updated_at（改名/归档也会刷新它）；
   * 「全部」/「未归族」取筛选后成员的 updated_at 最大值。没有可信时间就不显示。
   */
  const changedAt = latestChange({
    familyUpdatedAt:
      activeFamily !== ALL_FAMILIES && activeFamily !== NO_FAMILY
        ? (familyList.find((family) => family.id === activeFamily)?.updatedAt ?? null)
        : null,
    productUpdatedAts: filteredProducts.map((product) => product.updated_at ?? ''),
  });

  const openProfile = (productId: string) => {
    const entry = profileById.get(productId);
    if (entry) setProfileEntry(entry);
  };

  const renderRow = (product: Product) => {
    const shared = {
      project: product,
      entry: profileById.get(product.id),
      isActive: activeProjectId === product.id,
      onSelect: () => setActiveProjectId(product.id),
      onEdit: () => setEditingProduct(product),
      onDelete: () => deleteProject(product.id),
      onOpenProfile: () => openProfile(product.id),
      onAssignFamily: () => setAssignTarget(product),
      onMigrate: () => setMigrateTarget(product),
      readOnly,
    };
    return { shared };
  };

  return (
    <div className="space-y-2">
      {/* 族筛选 + 族管理入口：族是筛选维度，不是页面层级 */}
      <div className="flex flex-wrap items-center gap-2">
        <FamilyTabs tabs={familyTabs} selected={activeFamily} onSelect={setFamilyFilter} />
        <button
          type="button"
          onClick={() => setFamilyManagerOpen(true)}
          className="ml-auto inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          <Settings2 className="h-3.5 w-3.5" aria-hidden />
          管理产品族
        </button>
      </div>

      {readOnly && (
        <p
          role="status"
          className="rounded-md border border-[var(--xa-warning)]/40 bg-[var(--xa-warning-soft)] px-3 py-2 text-xs"
        >
          当前工作空间已归档：内容可查看，所有写操作已停用（可在「工作空间」页解除归档）。
        </p>
      )}

      {/* 工具栏：搜索 + 计数同一行；主按钮只在页头出现一次 */}
      <div className="flex items-center gap-3">
        <ProjectSearch />
        <p className="shrink-0 text-xs text-muted-foreground">
          共 {filteredProducts.length} 个产品
          {filteredProducts.length !== products.length && (
            <span>（已筛选 {products.length - filteredProducts.length} 个）</span>
          )}
        </p>
      </div>

      <Card className="overflow-hidden">
        <FamilySummary
          familyLabel={activeFamilyTab?.label ?? "全部"}
          shownCount={filteredProducts.length}
          totalCount={products.length}
          roles={roles}
          familyCount={familyList.length}
          workspaceName={currentWorkspace?.name ?? "未选择"}
          archived={activeFamilyTab?.archived}
          changedAt={changedAt}
        />
        {isLoading ? (
          <LoadingState />
        ) : error ? (
          <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
            <p className="text-[13px] font-medium text-destructive">产品读取失败</p>
            <p className="max-w-md text-xs text-muted-foreground">
              {error.message}。读取失败不等于「没有产品」。
            </p>
            <Button variant="outline" size="sm" onClick={() => refetch()}>
              重试
            </Button>
          </div>
        ) : products.length === 0 ? (
          <EmptyState onCreate={onCreateClick} readOnly={readOnly} />
        ) : filteredProducts.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
            <p className="text-[13px] font-medium">没有匹配的产品</p>
            <p className="text-xs text-muted-foreground">
              这是筛选/搜索结果为空的，不代表没有产品。
            </p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setFamilyFilter(ALL_FAMILIES);
                clearSearchQuery();
              }}
            >
              清除筛选
            </Button>
          </div>
        ) : (
          <>
            {/* 桌面：紧凑表格（≥1280 显示）。
                1024 起六列（含生态角色）会挤到表头断词——那时改走紧凑行，
                而不是把标签缩到读不清；列数增加了，断点必须跟着走。 */}
            <table className="hidden w-full table-fixed text-[13px] xl:table">
              <colgroup>
                <col className="w-[17%]" />
                <col className="w-[9%]" />
                <col className="w-[19%]" />
                <col className="w-[22%]" />
                <col className="w-[13%]" />
                <col className="w-[12%]" />
                {/* 操作列必须容得下「资料」单行 + ⋯，44px 会把两字挤成上下堆叠 */}
                <col className="w-[96px]" />
              </colgroup>
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted-foreground">
                  {COLUMNS.map((column) => (
                    <th
                      key={column}
                      scope="col"
                      className="whitespace-nowrap px-3 py-1.5 font-medium"
                    >
                      {column}
                    </th>
                  ))}
                  <th scope="col" className="px-2 py-2">
                    <span className="sr-only">操作</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {filteredProducts.map((product) => (
                  <ProjectRow key={product.id} {...renderRow(product).shared} />
                ))}
              </tbody>
            </table>

            {/* 窄屏：紧凑行（<1280 显示），不压碎六列也不回退巨型卡片 */}
            <div className="xl:hidden">
              {filteredProducts.map((product) => (
                <ProjectCompactRow key={product.id} {...renderRow(product).shared} />
              ))}
            </div>
          </>
        )}
      </Card>

      {/* 产品资料 Sheet（复用 /portfolio 的同一 Sheet） */}
      <ProductProfileSheet
        open={Boolean(profileEntry)}
        onOpenChange={(open) => {
          if (!open) setProfileEntry(null);
        }}
        entry={profileEntry}
        saving={updateProfile.isPending}
        onSave={async ({ id, patch }) => {
          try {
            await updateProfile.mutateAsync({ id, patch });
            // 保存后刷新本页目录，保持与 /portfolio 一致
            void directory.refetch();
            toast.success("产品资料已保存");
            return null;
          } catch (err) {
            return err instanceof Error ? err.message : "保存失败，请重试";
          }
        }}
      />

      {/* 族归属：真实写入 PATCH /api/products/:id {familyId} */}
      {assignTarget && (
        <FamilyAssignmentDialog
          open
          onOpenChange={(open) => {
            if (!open) setAssignTarget(null);
          }}
          productId={assignTarget.id}
          productName={assignTarget.name}
          scope={readProductScope(assignTarget)}
        />
      )}

      {/* 跨空间迁移：预检覆盖全状态关系与正反向依赖，闭包必须显式全选 */}
      {migrateTarget && workspaceId && (
        <TransferWizard
          open
          onOpenChange={(open) => {
            if (!open) setMigrateTarget(null);
          }}
          productId={migrateTarget.id}
          productName={migrateTarget.name}
          sourceWorkspaceId={workspaceId}
        />
      )}

      {/* 族管理：创建/改名/归档/解归档/删除（归档保成员、禁新增、可移出） */}
      <FamilyManagerSheet open={familyManagerOpen} onOpenChange={setFamilyManagerOpen} />

      {/* 产品编辑对话框 */}
      {editingProduct && (
        <ProjectEditDialog
          project={editingProduct}
          open={!!editingProduct}
          onOpenChange={(open) => {
            if (!open) setEditingProduct(null);
          }}
        />
      )}
    </div>
  );
}

/**
 * 产品搜索组件（工具栏内，与计数同行）
 */
function ProjectSearch() {
  const { searchQuery, setSearchQuery } = useProjectStore();

  return (
    <div className="relative min-w-0 flex-1">
      <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        placeholder="搜索产品名…"
        aria-label="搜索产品"
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        className="h-9 pl-9"
      />
    </div>
  );
}

/**
 * 产品列表页面组件（页头压缩：标题 / 总数 / 新建）
 */
export default function ProjectListPage() {
  const navigate = useNavigate();
  const [showCreateDialog, setShowCreateDialog] = useState(false);
  /**
   * 页头主按钮与空状态 CTA 是同一个动作，必须共享同一判定。
   * 归档空间下整域只读（横幅已声明），这里不禁用就会出现「能填表、提交才 403」。
   */
  const { readOnly, workspace } = useWorkspaceReadOnly();

  const handleCreateClick = () => {
    if (readOnly) return;
    setShowCreateDialog(true);
  };

  const handleCreateSuccess = (productId: string) => {
    setShowCreateDialog(false);
    navigate({ to: `/products/$productId`, params: { productId } });
  };

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-3 sm:px-6">
      {/* 页头只留标题 + 唯一主按钮：标题保持层级（20px），不靠整体缩小换密度 */}
      <header className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold tracking-tight">产品管理</h1>
        <Button
          onClick={handleCreateClick}
          disabled={readOnly}
          title={
            readOnly
              ? `「${workspace?.name ?? "当前工作空间"}」已归档，不能新建产品；先在「工作空间」页解除归档`
              : undefined
          }
        >
          <Plus className="mr-2 h-4 w-4" />
          新建产品
        </Button>
      </header>

      <ProjectList onCreateClick={handleCreateClick} />

      {/* 双保险：即使对话框被程序化打开，归档空间下也不挂载它（服务端仍会 403） */}
      {showCreateDialog && !readOnly && (
        <ProjectCreateDialog
          open={showCreateDialog}
          onOpenChange={setShowCreateDialog}
          onSuccess={handleCreateSuccess}
        />
      )}
    </div>
  );
}
