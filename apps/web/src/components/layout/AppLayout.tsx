"use client";

import { useState, useEffect } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { Header } from "./Header";
import { Sidebar, MobileSidebarOverlay } from "./Sidebar";
import { cn } from "@/lib/utils";
import { mainNavItems } from "./navigation";
import { useProjectStore, selectActiveProjectId } from "@/features/projects/stores";
import { useProduct } from "@/lib/api/hooks";
import { AppLayoutProps } from "./types";
import { OnboardingGate } from "@/features/onboarding";
import { WorkspaceScopeGate } from "@/features/workspaces/components/workspace-scope-gate";

/**
 * AppLayout - 全局应用布局组件
 *
 * 包含：
 * - 顶部栏 (Header)
 * - 侧边栏 (Sidebar)
 * - 移动端适配
 * - 内容区域
 */
export function AppLayout({
  children,
  navItems,
  showSidebar = true,
  sidebarCollapsed: controlledCollapsed,
  mobileSidebarOpen: controlledMobileOpen,
  onMobileSidebarToggle,
}: AppLayoutProps) {
  // 使用默认导航项，避免从 Server Component 传递函数
  const navigationItems = navItems || mainNavItems;
  const pathname = useLocation().pathname;

  // 侧边栏折叠状态
  const [sidebarCollapsed, setSidebarCollapsed] = useState(controlledCollapsed ?? false);

  // 移动端侧边栏打开状态
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(controlledMobileOpen ?? false);

  // 同步受控状态
  useEffect(() => {
    if (controlledCollapsed !== undefined) {
      setSidebarCollapsed(controlledCollapsed);
    }
  }, [controlledCollapsed]);

  useEffect(() => {
    if (controlledMobileOpen !== undefined) {
      setMobileSidebarOpen(controlledMobileOpen);
    }
  }, [controlledMobileOpen]);

  // 移动端侧边栏切换
  const toggleMobileSidebar = (open?: boolean) => {
    const newOpen = open ?? !mobileSidebarOpen;
    setMobileSidebarOpen(newOpen);
    onMobileSidebarToggle?.(newOpen);
  };

  // 活动产品：侧边栏显示"当前产品"分组
  const activeProjectId = useProjectStore(selectActiveProjectId);
  const setActiveProjectId = useProjectStore((s) => s.setActiveProjectId);
  const navigate = useNavigate();
  const { data: activeProject } = useProduct(activeProjectId ?? undefined);

  // 检查是否是产品详情页面
  const isProjectPage = pathname?.startsWith("/products/");

  return (
    <div className="min-h-screen bg-canvas">
      {/* 顶部栏 */}
      <Header onMenuClick={() => toggleMobileSidebar()} />

      {/*
        Workspace 门：无 scope 时只渲染「发现/选择/创建」界面，业务页面不挂载，
        因此不可能出现「先发一次无 scope 业务请求」的路径。
        它放在 Layout 而不是每个页面：隔离是所有页面共享的前提，逐页守卫必然漏。
      */}

      <div className="flex">
        {/* 侧边栏 - 桌面端 */}
        {showSidebar && !isProjectPage && (
          <Sidebar
            items={navigationItems}
            currentProject={
              activeProjectId && activeProject
                ? { id: activeProjectId, name: activeProject.name }
                : null
            }
            onSwitchProduct={(id) => {
              setActiveProjectId(id);
              void navigate({ to: "/products/$productId", params: { productId: id } });
            }}
            collapsed={sidebarCollapsed}
            onCollapsedChange={setSidebarCollapsed}
          />
        )}

        {/* 移动端侧边栏覆盖层 */}
        {showSidebar && !isProjectPage && (
          <MobileSidebarOverlay
            items={navigationItems}
            open={mobileSidebarOpen}
            onClose={() => toggleMobileSidebar(false)}
            currentPath={pathname || ""}
          />
        )}

        {/* 主内容区 */}
        <main
          className={cn(
            "flex-1 min-w-0 min-h-[calc(100vh-3.5rem)] transition-all duration-300",
            showSidebar && !isProjectPage
              ? sidebarCollapsed
                ? "md:ml-[70px]"
                : "md:ml-[240px]"
              : "ml-0",
          )}
        >
          <div className="container mx-auto p-4 md:p-6">
            <WorkspaceScopeGate>{children}</WorkspaceScopeGate>
          </div>
        </main>
        <OnboardingGate />
      </div>
    </div>
  );
}

/**
 * 纯内容布局（无侧边栏）
 */
export function ContentLayout({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("min-h-screen bg-canvas", className)}>
      <Header />
      <main className="pt-14">
        <div className="container mx-auto p-4 md:p-6">{children}</div>
      </main>
    </div>
  );
}

/**
 * 仪表板布局（左侧边栏 + 右侧内容）
 */
export function DashboardLayout({
  children,
  navItems,
  sidebarCollapsed,
}: {
  children: React.ReactNode;
  navItems?: AppLayoutProps["navItems"];
  sidebarCollapsed?: boolean;
  onSidebarCollapsedChange?: (collapsed: boolean) => void;
}) {
  return (
    <AppLayout
      navItems={navItems}
      sidebarCollapsed={sidebarCollapsed}
      onMobileSidebarToggle={() => {}}
      showSidebar
    >
      {children}
    </AppLayout>
  );
}
