// @vitest-environment jsdom
/**
 * 归档空间 = 整域只读（US-479 AC5）。
 *
 * 这是一致性回归：横幅声明「所有写操作已停用」，那么**每一个**写入口都必须真的停用。
 * 此前页头「新建产品」与空态 CTA 没接 readOnly，用户能一路填表、提交才被 403——
 * 服务端虽然挡住了（不是泄漏），但这不是可用行为。
 *
 * 断言的是**用户路径**：按钮可点性 + 对话框是否出现 + 是否发起 mutate。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const useProducts = vi.fn();
const useProductDirectory = vi.fn();
const useWorkspaceReadOnly = vi.fn();
const createProject = vi.fn();

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...rest }: { children: React.ReactNode } & Record<string, unknown>) => (
    <a {...rest}>{children}</a>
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
  useUpdateProductProfile: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

vi.mock("@/features/projects/hooks", () => ({
  useProjectActions: () => ({
    deleteProject: vi.fn(),
    createProject,
  }),
}));

vi.mock("@/features/projects/stores", () => {
  const state = {
    searchQuery: "",
    activeProjectId: null as string | null,
    setActiveProjectId: vi.fn(),
    setSearchQuery: vi.fn(),
    clearSearchQuery: vi.fn(),
  };
  const hook = Object.assign(
    (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state),
    { getState: () => state },
  );
  return {
    useProjectStore: hook,
    selectSearchQuery: (s: { searchQuery: string }) => s.searchQuery,
  };
});

vi.mock("@/features/workspaces/lib/use-workspaces", () => ({
  useWorkspaceReadOnly: () => useWorkspaceReadOnly(),
}));

vi.mock("@/features/workspaces/lib/use-families", () => ({
  useFamilies: () => ({ data: [], isLoading: false, error: null }),
}));

vi.mock("@/lib/api/workspace-scope", () => ({
  useWorkspaceScope: (selector?: (state: Record<string, unknown>) => unknown) => {
    const state = { workspaceId: "WS-ARCH", server: "same-origin" };
    return selector ? selector(state) : state;
  },
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import ProjectListPage, { ProjectList } from "../project-list";
import { ProjectCreateDialog } from "../project-create-dialog";

function archivedReadOnly() {
  return {
    readOnly: true,
    isLoading: false,
    workspace: {
      id: "WS-ARCH",
      name: "TMP-probe-B",
      note: "",
      status: "archived",
      archivedAt: "2026-11-09T00:00:00.000Z",
      productCount: 0,
      familyCount: 0,
      createdAt: "",
      updatedAt: "",
    },
  };
}

beforeEach(() => {
  useProducts.mockReturnValue({ data: [], isLoading: false, error: null, refetch: vi.fn() });
  useProductDirectory.mockReturnValue({
    data: [],
    isLoading: false,
    error: null,
    isRefetching: false,
    refetch: vi.fn(),
  });
  useWorkspaceReadOnly.mockReturnValue(archivedReadOnly());
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/** 页头（页面的第一个 button）与空态 CTA 同名，必须分别取，不能靠 getAll 顺序猜 */
function headerCreateButton(): HTMLButtonElement {
  const header = document.querySelector("header");
  expect(header).toBeTruthy();
  return within(header as HTMLElement).getByRole("button", {
    name: /新建产品/,
  }) as HTMLButtonElement;
}

describe("归档空间：新建入口全部停用", () => {
  it("页头「新建产品」disabled，并说明原因", () => {
    render(<ProjectListPage />);
    const button = headerCreateButton();
    expect(button.disabled).toBe(true);
    expect(button.title).toContain("已归档");
  });

  it("点击页头按钮不会打开创建对话框", async () => {
    render(<ProjectListPage />);
    fireEvent.click(headerCreateButton());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("空态 CTA 同样 disabled（同一个动作不能有两种可写性）", () => {
    render(<ProjectList onCreateClick={() => {}} />);
    // 空态 CTA 是卡片内那个按钮（页头不在本组件里）
    const cta = screen
      .getAllByRole("button", { name: /新建产品/ })
      .find((b) => b.closest("header") === null) as HTMLButtonElement;
    expect(cta.disabled).toBe(true);
    expect(screen.getByText(/这个工作空间已归档，当前为只读/)).toBeTruthy();
  });

  it("只读横幅与禁用状态同时存在，文案不矛盾", () => {
    render(<ProjectList onCreateClick={() => {}} />);
    expect(screen.getByRole("status").textContent).toContain("所有写操作已停用");
    const cta = screen
      .getAllByRole("button", { name: /新建产品/ })
      .find((b) => b.closest("header") === null) as HTMLButtonElement;
    expect(cta.disabled).toBe(true);
  });
});

describe("创建对话框自身的只读防御", () => {
  it("被程序化打开时：提交禁用 + 可读原因，且不发起创建", async () => {
    render(<ProjectCreateDialog open onOpenChange={() => {}} onSuccess={() => {}} />);

    const create = screen.getByRole("button", { name: "创建" }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    expect(screen.getAllByRole("alert")[0].textContent).toContain("已归档");

    fireEvent.click(create);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(createProject).not.toHaveBeenCalled();
  });
});

describe("可写空间不受影响", () => {
  it("active 空间下页头按钮可用且能打开对话框", async () => {
    useWorkspaceReadOnly.mockReturnValue({
      readOnly: false,
      isLoading: false,
      workspace: { ...archivedReadOnly().workspace, status: "active" },
    });
    render(<ProjectListPage />);
    const button = headerCreateButton();
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());
  });
});
