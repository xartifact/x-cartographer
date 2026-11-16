// 手写路由树（替代 file-based 自动生成）
// 原因：@tanstack/router-plugin 1.168 不自动嵌套 $projectId._layout，
// 导致项目子页（data/requirements/story-map/tasks/index）无法共享 ProjectNav。
// 这里显式构造嵌套关系，稳定不被插件覆盖。

import { createRootRoute, createRoute } from '@tanstack/react-router';
import type { QueryClient } from '@tanstack/react-query';

// ─── 根路由 ───────────────────────────────────────────────
import { RootComponent } from './routes/__root';
import { HomePage } from './routes/index';
import { ActiveRoutePage } from './routes/active';
import { SettingsPage } from './routes/settings';
import { ProjectsPage } from './routes/products/index';
import { ProjectDetailLayout } from './routes/products/$productId._layout';
import { ProjectOverviewPage } from './routes/products/$productId.index';
import { StoryMapRoutePage } from './routes/products/$productId.story-map';
import { TasksRoutePage } from './routes/products/$productId.tasks';
import { RoadmapRoutePage } from './routes/products/$productId.roadmap';
import { DataRoutePage } from './routes/products/$productId.data';
import { JourneysRoutePage } from './routes/products/$productId.journeys';
import { StoriesRoutePage } from './routes/products/$productId.stories';
import { UserTasksRoutePage } from './routes/products/$productId.user-tasks';
import { SystemModulesRoutePage } from './routes/products/$productId.modules';
import { ConstitutionRoutePage } from './routes/products/$productId.constitution';
import { PortfolioRoutePage } from './routes/portfolio';
import { ProductRelationshipsRoutePage } from './routes/products/$productId.relationships';
import { ProductConsumersRoutePage } from './routes/products/$productId.consumers';
import { WorkspacesPage } from './routes/workspaces';
export interface RouterContext {
  queryClient: QueryClient;
}

const rootRoute = createRootRoute<RouterContext>({
  component: RootComponent,
});

// ─── 静态路由 ─────────────────────────────────────────────
const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: HomePage,
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings',
  component: SettingsPage,
});

/** 工作空间设置：创建/改名/归档/解归档/删除（无产品也可进入） */
const workspacesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/workspaces',
  component: WorkspacesPage,
});

const activeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/active',
  component: ActiveRoutePage,
});

const projectsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/products',
  component: ProjectsPage,
});

/**
 * 产品组合：全局入口，必须挂在 root 下（不依赖当前产品）。
 * 放在 /products/$productId 之下会让未选择产品时无法进入。
 */
const portfolioRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/portfolio',
  component: PortfolioRoutePage,
});

// ─── 项目嵌套路由（layout + 子页）────────────────────────
const projectLayoutRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/products/$productId',
  component: ProjectDetailLayout,
});

const projectOverviewRoute = createRoute({
  getParentRoute: () => projectLayoutRoute,
  path: '/',
  component: ProjectOverviewPage,
});


const projectStoryMapRoute = createRoute({
  getParentRoute: () => projectLayoutRoute,
  path: '/story-map',
  component: StoryMapRoutePage,
});

const projectTasksRoute = createRoute({
  getParentRoute: () => projectLayoutRoute,
  path: '/tasks',
  component: TasksRoutePage,
});

const projectRoadmapRoute = createRoute({
  getParentRoute: () => projectLayoutRoute,
  path: '/roadmap',
  component: RoadmapRoutePage,
});
const projectDataRoute = createRoute({
  getParentRoute: () => projectLayoutRoute,
  path: '/data',
  component: DataRoutePage,
});

const projectJourneysRoute = createRoute({
  getParentRoute: () => projectLayoutRoute,
  path: '/journeys',
  component: JourneysRoutePage,
});

const projectUserTasksRoute = createRoute({
  getParentRoute: () => projectLayoutRoute,
  path: '/user-tasks',
  component: UserTasksRoutePage,
});

const projectStoriesRoute = createRoute({
  getParentRoute: () => projectLayoutRoute,
  path: '/stories',
  component: StoriesRoutePage,
});

const projectModulesRoute = createRoute({
  getParentRoute: () => projectLayoutRoute,
  path: '/modules',
  component: SystemModulesRoutePage,
});

const projectConstitutionRoute = createRoute({
  getParentRoute: () => projectLayoutRoute,
  path: '/constitution',
  component: ConstitutionRoutePage,
});

/** 单产品双向入口：使用的能力 / 提供给其他产品（复用同一列表与 Sheet） */
const projectRelationshipsRoute = createRoute({
  getParentRoute: () => projectLayoutRoute,
  path: '/relationships',
  component: ProductRelationshipsRoutePage,
});

/** 变更前复核：从提供方视角查直接使用方（只读，TASK-1224） */
const projectConsumersRoute = createRoute({
  getParentRoute: () => projectLayoutRoute,
  path: '/consumers',
  component: ProductConsumersRoutePage,
});


// ─── 路由树 ──────────────────────────────────────────────
const routeTree = rootRoute.addChildren([
  indexRoute,
  settingsRoute,
  activeRoute,
  workspacesRoute,
  projectsRoute,
  portfolioRoute,
  projectLayoutRoute.addChildren([
    projectOverviewRoute,
    projectStoryMapRoute,
    projectTasksRoute,
    projectRoadmapRoute,
    projectDataRoute,
    projectJourneysRoute,
    projectStoriesRoute,
    projectUserTasksRoute,
    projectModulesRoute,
    projectConstitutionRoute,
    projectRelationshipsRoute,
    projectConsumersRoute,
  ]),
]);

export { routeTree };
