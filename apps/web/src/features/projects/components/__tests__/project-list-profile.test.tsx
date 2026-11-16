// @vitest-environment jsdom
/**
 * 产品管理页表格布局测试（US-476 / TASK-1399）。
 *
 * 覆盖布局与语义契约（不是像素）：
 * - 桌面表格五列固定顺序、表头存在；
 * - 身份只出现一次：英文名格为主标识，缺失时「未填写」+ 次级产品名链接，
 *   不把 name 当英文名；
 * - 长文两行封顶（class 断言）+ 全文走 Sheet；
 * - 技术栈最多 3 项 + 「+N」，空为「未登记」；
 * - 行内产品名是进入链接，行本身不劫持点击；资料是轻文本按钮，⋯ 收纳编辑/删除；
 * - 工具栏搜索 + 计数同行，区域内只有一个「新建产品」主按钮（在页头）；
 * - 四态区分：加载 / 失败可重试 / 无产品 / 搜索无匹配。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProductProfileDirectoryEntry } from "@x-cartographer/shared";

const deleteProject = vi.fn();
const useProducts = vi.fn();
const useProductDirectory = vi.fn();
const mutateAsync = vi.fn().mockResolvedValue({ success: true });
const refetchDirectory = vi.fn();

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children: React.ReactNode;
  } & Record<string, unknown>) => (
    <a href={params ? to.replace("$productId", params.productId) : to} {...rest}>
      {children}
    </a>
  ),
  useNavigate: () => () => {},
}));

vi.mock("@/lib/api/hooks", () => ({
  useProducts: () => useProducts(),
}));

vi.mock("@/features/portfolio/lib/use-product-directory", () => ({
  useProductDirectory: () => useProductDirectory(),
}));

vi.mock("@/features/portfolio/lib/use-update-product-profile", () => ({
  useUpdateProductProfile: () => ({ mutateAsync, isPending: false }),
}));

vi.mock("@/features/projects/hooks", () => ({
  useProjectActions: () => ({ deleteProject }),
}));

/**
 * 工作空间与产品族（US-479）：产品页现在按空间读族、按空间判只读。
 * 这些 mock 只提供「当前空间 = WS-TEST，未归档，没有族」的最小上下文，
 * 让既有五列/身份断言保持成立；族与迁移的独立断言在 workspaces 测试里。
 */
vi.mock("@/lib/api/workspace-scope", () => ({
  useWorkspaceScope: (selector?: (state: { workspaceId: string; server: string }) => unknown) => {
    const state = { workspaceId: "WS-TEST", server: "same-origin" };
    return selector ? selector(state) : state;
  },
}));

const testWorkspace = {
  id: "WS-TEST",
  name: "测试空间",
  note: "",
  status: "active" as const,
  archivedAt: null,
  productCount: 1,
  familyCount: 0,
  createdAt: "",
  updatedAt: "",
};

vi.mock("@/features/workspaces/lib/use-workspaces", () => ({
  useWorkspaces: () => ({ data: [testWorkspace], isLoading: false, error: null }),
  /**
   * 产品页的只读判定来自这个共享 hook（归档 = 整域只读）。
   * 本套用例关注五列/身份布局，给一个可写的 active 空间即可；
   * 归档禁用的行为断言在 project-list-readonly.test.tsx。
   */
  useWorkspaceReadOnly: () => ({ readOnly: false, workspace: testWorkspace, isLoading: false }),
}));

vi.mock("@/features/workspaces/lib/use-families", () => ({
  useFamilies: () => ({ data: [], isLoading: false, error: null }),
}));

vi.mock("@/features/projects/stores", () => {
  // 工厂被提升，不能引用外部变量；桩在工厂内自建，通过 getState 暴露给断言
  const state = {
    searchQuery: "",
    activeProjectId: null as string | null,
    setActiveProjectId: vi.fn(),
    setSearchQuery: (q: string) => {
      state.searchQuery = q;
    },
    clearSearchQuery: vi.fn(),
  };
  const hook = Object.assign(
    (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state),
    { getState: () => state },
  );
  return { useProjectStore: hook, selectSearchQuery: (s: { searchQuery: string }) => s.searchQuery };
});

vi.mock("@/features/projects/components/project-create-dialog", () => ({
  ProjectCreateDialog: () => null,
}));
vi.mock("@/features/projects/components/project-edit-dialog", () => ({
  ProjectEditDialog: () => <div data-testid="edit-dialog" />,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ProjectList } from "../project-list";

function product(id: string, name: string) {
  return {
    id,
    name,
    description: "",
    created_at: "2026-11-01T00:00:00.000Z",
    updated_at: "2026-11-01T00:00:00.000Z",
    user_activities: [],
    metadata: { tags: [] },
  };
}

function entry(overrides: Partial<ProductProfileDirectoryEntry> = {}): ProductProfileDirectoryEntry {
  return {
    id: "PROD-1",
    name: "x-courier",
    description: "实时消息服务",
    profile: { english_name: "x-courier", chinese_name: "快递", naming_rationale: "取传递之意" },
    tech_stack: ["Bun"],
    ...overrides,
  };
}

function setup(
  entries: ProductProfileDirectoryEntry[],
  products = [product("PROD-1", "x-courier")],
  directoryState: Partial<{ isLoading: boolean; error: Error | null }> = {},
) {
  useProducts.mockReturnValue({ data: products, isLoading: false, error: null, refetch: vi.fn() });
  useProductDirectory.mockReturnValue({
    data: entries,
    isLoading: directoryState.isLoading ?? false,
    error: directoryState.error ?? null,
    isRefetching: false,
    refetch: refetchDirectory,
  });
  const view = render(<ProjectList onCreateClick={() => {}} />);
  return view;
}

afterEach(() => {
  cleanup();
  useProducts.mockReset();
  useProductDirectory.mockReset();
  deleteProject.mockReset();
  mutateAsync.mockClear();
  refetchDirectory.mockReset();
});

describe("桌面表格结构", () => {
  it("五列表头顺序固定为 英文名|中文名|命名思路|本质|技术栈", () => {
    setup([entry()]);
    const table = screen.getByRole("table");
    const headers = within(table).getAllByRole("columnheader").map((th) => th.textContent?.trim());
    expect(headers.slice(0, 5)).toEqual(["英文名", "中文名", "命名思路", "本质", "技术栈"]);
  });

  it("有值时各列显示对应资料，技术栈为徽章", () => {
    setup([entry()]);
    const table = screen.getByRole("table");
    // 英文名与产品名相同：身份只出现一次，且这一次本身就是进入链接
    expect(within(table).getByRole("link", { name: "x-courier" })).toBeTruthy();
    expect(within(table).getByText("快递")).toBeTruthy();
    expect(within(table).getByText("取传递之意")).toBeTruthy();
    expect(within(table).getByText("实时消息服务")).toBeTruthy();
    expect(within(table).getByText("Bun")).toBeTruthy();
  });

  it("缺失值：英文名/中文名/命名思路/本质为「未填写」，技术栈为「未登记」", () => {
    setup([entry({ profile: {}, description: "", tech_stack: [] })]);
    const table = screen.getByRole("table");
    expect(within(table).getAllByText("未填写")).toHaveLength(4);
    expect(within(table).getByText("未登记")).toBeTruthy();
  });

  it("长文两行封顶（line-clamp-2），不无限撑高行", () => {
    const long = "很长的命名思路".repeat(30);
    setup([entry({ profile: { naming_rationale: long } })]);
    const table = screen.getByRole("table");
    const cell = within(table).getByText(new RegExp(long.slice(0, 8)));
    expect(cell.className).toContain("line-clamp-2");
  });

  it("技术栈超过 2 项折叠为 +N（上限 2，长标签场景更稳）", () => {
    setup([entry({ tech_stack: ["A", "B", "C", "D", "E"] })]);
    // 桌面表与窄屏行两套 DOM 同时存在：断言限定在表格内
    const table = screen.getByRole("table");
    expect(within(table).getByText("+3")).toBeTruthy();
    expect(within(table).getByText("B")).toBeTruthy();
    expect(within(table).queryByText("C")).toBeNull();
  });
});

describe("产品身份只出现一次（US-476 AC2）", () => {
  /**
   * 回归：补全 profile.english_name 后，english_name 与 name 相同的行
   * （真实数据里占多数）出现「x-courier」重复两次。AC2 要求身份只出现一次，
   * 且必须是进入产品的明确链接——不能既当英文名文本、又当次级产品名链接。
   */
  it("英文名与产品名相同时只显示一次，且该次是进入产品的 Link", () => {
    setup([entry({ name: "x-courier", profile: { english_name: "x-courier" } })]);
    const table = screen.getByRole("table");
    const links = within(table).getAllByRole("link", { name: "x-courier" });
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute("href")).toBe("/products/PROD-1");
    expect(links[0]!.getAttribute("title")).toContain("进入产品");
    // 文本也只剩这一处
    expect(within(table).getAllByText("x-courier")).toHaveLength(1);
  });

  it("英文名与产品名不同时两种名都保留：英文名主标识 + 次级产品名链接", () => {
    setup([
      entry({ name: "X-Cartographer-Dev", profile: { english_name: "x-cartographer" } }),
    ], [product("PROD-1", "X-Cartographer-Dev")]);
    const table = screen.getByRole("table");
    expect(within(table).getByText("x-cartographer")).toBeTruthy();
    const link = within(table).getByRole("link", { name: "X-Cartographer-Dev" });
    expect(link.getAttribute("href")).toBe("/products/PROD-1");
    // 主标识不是链接，次级产品名才是
    expect(within(table).queryByRole("link", { name: "x-cartographer" })).toBeNull();
  });

  it("英文名缺失时显示「未填写」，产品名仍在但标记为产品名而非英文名", () => {
    setup([entry({ profile: {}, name: "x-courier" })]);
    const table = screen.getByRole("table");
    expect(within(table).getAllByText("未填写").length).toBeGreaterThan(0);
    const link = within(table).getByRole("link", { name: "x-courier" });
    expect(link.getAttribute("title")).toContain("产品名");
  });

  it("窄屏紧凑行同一规则：相同只出现一次且可进入产品", () => {
    setup([entry({ name: "x-courier", profile: { english_name: "x-courier" } })]);
    // 桌面表与窄屏行同时渲染；限定在表格之外的非表格容器里找窄屏行
    const compact = document.querySelectorAll('[data-compact-row]');
    const scope = compact.length
      ? compact[0] as HTMLElement
      : (Array.from(document.querySelectorAll("div")).find(
          (d) => d.className.includes("px-3 py-3") && d.textContent?.includes("x-courier"),
        ) as HTMLElement | undefined);
    expect(scope).toBeTruthy();
    const links = scope!.querySelectorAll("a[href='/products/PROD-1']");
    expect(links).toHaveLength(1);
    expect((scope!.textContent ?? "").split("x-courier").length - 1).toBe(1);
  });
});

describe("窄屏紧凑行密度（回归）", () => {
  /**
   * 回归：族归属曾是行内按钮，继承了全局 Button 的 44px 最小触达高度，
   * 使 390 下每条产品行从 ~161px 撑到 ~189px，底部留白明显。
   * 触达尺寸不应由一个低频动作决定行高——族归属改到 ⋯ 菜单。
   */
  it("族归属不再渲染为行内按钮（避免 44px 触达高度撑高整行）", () => {
    setup([entry()], [product("PROD-1", "x-courier")]);
    const compact = document.querySelector('[data-compact-row]') as HTMLElement | null;
    const scope = compact ?? Array.from(document.querySelectorAll("div")).find(
      (d) => d.className.includes("px-3 py-3") && d.textContent?.includes("x-courier"),
    ) as HTMLElement | undefined;
    expect(scope).toBeTruthy();
    // 行内只有「资料」和 ⋯ 两个按钮；族与角色是纯文本
    const buttons = [...scope!.querySelectorAll("button")];
    const labels = buttons.map((b) => b.textContent?.trim() ?? b.getAttribute("aria-label") ?? "");
    expect(labels.some((l) => l === "未归族" || l.includes("产品族归属"))).toBe(false);
    expect(scope!.textContent).toContain("未归族");
  });

  it("⋯ 菜单提供「产品族归属…」——动作仍可达（不是删掉功能）", async () => {
    setup([entry()], [product("PROD-1", "x-courier")]);
    const menuTrigger = screen.getAllByRole("button", { name: /更多操作/ })[0];
    fireEvent.pointerDown(menuTrigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
    await waitFor(() => expect(screen.getByText("产品族归属…")).toBeTruthy());
  });
});

describe("交互分层", () => {
  it("行内产品名是进入链接；行本身不劫持点击", () => {
    const { container } = setup([entry()]);
    const row = container.querySelector("tbody tr")!;
    // 行没有 onClick 语义（不是可点击元素）
    expect(row.getAttribute("role")).toBeNull();
    const link = within(row as HTMLElement).getByRole("link");
    expect(link.getAttribute("href")).toBe("/products/PROD-1");
  });

  it("「资料」是可发现的轻文本按钮，点开 Sheet 显示完整五项", async () => {
    setup([entry()]);
    const table = screen.getByRole("table");
    fireEvent.click(within(table).getByRole("button", { name: "资料" }));
    await waitFor(() => {
      expect(screen.getByText("产品资料")).toBeTruthy();
      expect(screen.getByLabelText("英文名")).toBeTruthy();
      expect(screen.getByLabelText("本质")).toBeTruthy();
    });
  });

  it("⋯ 菜单提供低频的编辑与删除", async () => {
    setup([entry()]);
    const table = screen.getByRole("table");
    fireEvent.pointerDown(within(table).getByRole("button", { name: /更多操作/ }), { button: 0 });
    await waitFor(() => {
      expect(screen.getByRole("menuitem", { name: /编辑/ })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: /删除/ })).toBeTruthy();
    });
  });
});

describe("工具栏与四态", () => {
  it("搜索与计数同一工具栏，计数反映筛选结果", () => {
    setup([entry()], [product("PROD-1", "x-courier"), product("PROD-2", "x-wand")]);
    expect(screen.getByLabelText("搜索产品")).toBeTruthy();
    expect(screen.getByText(/共 2 个产品/)).toBeTruthy();
  });

  it("加载中显示骨架而不是空态", () => {
    useProducts.mockReturnValue({ data: [], isLoading: true, error: null, refetch: vi.fn() });
    useProductDirectory.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
      isRefetching: false,
      refetch: refetchDirectory,
    });
    render(<ProjectList onCreateClick={() => {}} />);
    expect(screen.queryByText("还没有产品")).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("读取失败显示可重试，且不说「没有产品」", () => {
    useProducts.mockReturnValue({
      data: [],
      isLoading: false,
      error: new Error("boom"),
      refetch: vi.fn(),
    });
    useProductDirectory.mockReturnValue({
      data: [],
      isLoading: false,
      error: null,
      isRefetching: false,
      refetch: refetchDirectory,
    });
    render(<ProjectList onCreateClick={() => {}} />);
    expect(screen.getByText("产品读取失败")).toBeTruthy();
    expect(screen.getByRole("button", { name: /重试/ })).toBeTruthy();
    expect(screen.queryByText("还没有产品")).toBeNull();
  });

  it("真的没有产品时才显示创建引导", () => {
    setup([], []);
    expect(screen.getByText("还没有产品")).toBeTruthy();
  });
});

describe("跨页同源与编辑一致", () => {
  it("资料来自同一 profile-directory 查询", () => {
    setup([entry({ id: "PROD-1", profile: { english_name: "from-directory" } })]);
    expect(useProductDirectory).toHaveBeenCalled();
    expect(within(screen.getByRole("table")).getAllByText("from-directory").length).toBeGreaterThan(0);
  });

  it("Sheet 保存只发改动子键，并重取同一目录缓存", async () => {
    setup([entry()]);
    fireEvent.click(within(screen.getByRole("table")).getByRole("button", { name: "资料" }));
    const english = await waitFor(() => screen.getByLabelText("英文名"));
    fireEvent.change(english, { target: { value: "x-courier-v2" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(mutateAsync.mock.calls[0][0]).toEqual({
      id: "PROD-1",
      patch: { metadata: { profile: { english_name: "x-courier-v2" } } },
    });
    await waitFor(() => expect(refetchDirectory).toHaveBeenCalled());
  });

  it("只改本质时不发送 profile（不擦除三键）", async () => {
    setup([entry()]);
    fireEvent.click(within(screen.getByRole("table")).getByRole("button", { name: "资料" }));
    const description = await waitFor(() => screen.getByLabelText("本质"));
    fireEvent.change(description, { target: { value: "新的本质定位" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    const patch = mutateAsync.mock.calls[0][0].patch;
    expect(patch).toEqual({ description: "新的本质定位" });
    expect(JSON.stringify(patch)).not.toContain("profile");
  });
});

describe("技术栈长标签不撑行（真实生产快照回归 TASK-1404）", () => {
  /**
   * 真实形状：生产快照 PROD-012（moying-cloud）有 9 项 choice，最长 63 字符
   * （"Core-service application management layer over pure DES runtime"）。
   * 旧实现让每个徽章可换行，3 项堆叠 + 「+6」把行撑到 183px，破坏紧凑表。
   */
  const LONG_STACK = [
    "Kotlin + Gradle multi-module",
    "单会话单线程离散事件队列",
    "YAML/JSON DeviceType + 编译期运行表",
    "Spring Boot app adapter",
    "React + Vite simulation-console-web",
    "Core-service application management layer over pure DES runtime",
    "three.js（WebGL）作为整厂态势 3D 渲染后端",
    "rxjs 承载实时仿真帧流（合并/节流/重连）",
    "Flux<ServerSentEvent> 单向 SSE 推送帧流",
  ];

  it("最多渲染 2 个徽章，其余折成 +N 且数值正确（9 项 → +7）", () => {
    setup([entry({ tech_stack: LONG_STACK })]);
    const table = screen.getByRole("table");
    expect(within(table).getByText("Kotlin + Gradle multi-module")).toBeTruthy();
    expect(within(table).getByText("单会话单线程离散事件队列")).toBeTruthy();
    expect(within(table).getByText("+7")).toBeTruthy();
    // 第 3 项起不再逐个渲染
    expect(within(table).queryByText("YAML/JSON DeviceType + 编译期运行表")).toBeNull();
  });

  it("徽章与 +N 都不换行、可截断，容器 flex-nowrap 防止堆叠成多行", () => {
    setup([entry({ tech_stack: LONG_STACK })]);
    const table = screen.getByRole("table");
    const badges = within(table).getAllByText(/Kotlin|单会话/);
    for (const badge of badges) {
      expect(badge.className).toContain("truncate");
      expect(badge.className).toContain("whitespace-nowrap");
      expect(badge.className).toContain("min-w-0");
    }
    const container = badges[0].parentElement!;
    expect(container.className).toContain("flex-nowrap");
    const more = within(table).getByText("+7");
    expect(more.className).toContain("whitespace-nowrap");
    expect(more.className).toContain("shrink-0");
  });

  it("完整文本经 title 与资料 Sheet 可读，不丢数据", () => {
    setup([entry({ tech_stack: LONG_STACK })]);
    const table = screen.getByRole("table");
    const firstBadge = within(table).getByText("Kotlin + Gradle multi-module");
    expect(firstBadge.getAttribute("title")).toBe("Kotlin + Gradle multi-module");
    const more = within(table).getByText("+7");
    expect(more.getAttribute("title")).toContain("Core-service application management layer");
  });

  it("长标签不影响其它列：身份、本质仍在同一行结构内声明", () => {
    setup([entry({ tech_stack: LONG_STACK })]);
    const table = screen.getByRole("table");
    // 行结构仍是单行五列（长标签不得触发布局换行）
    expect(table.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(within(table).getByRole("link", { name: "x-courier" })).toBeTruthy();
  });
});
