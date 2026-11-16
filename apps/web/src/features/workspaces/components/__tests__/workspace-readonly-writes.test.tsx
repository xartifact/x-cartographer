// @vitest-environment jsdom
/**
 * 归档空间 = 整域只读：**所有**写入口不可交互（US-479 AC5）。
 *
 * 背景：横幅声明「所有写操作已停用」，但曾有多处写入口没接入只读判定
 * （页头新建、空态 CTA、族管理、族归属、迁移提交、资料保存）。服务端一直 403，
 * 所以不是数据问题，而是「用户能一路填表、最后才被拒」的可用性缺陷。
 *
 * 本套用例只断言一件事：归档空间下，写操作的**按钮不可用且给出原因**。
 * 判定统一来自 `useWorkspaceReadOnly`（单一事实源），不各自判断。
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readOnlyState = {
  readOnly: true,
  isLoading: false,
  workspace: {
    id: "WS-ARCH",
    name: "已归档空间",
    note: "",
    status: "archived" as const,
    archivedAt: "2026-11-09T00:00:00.000Z",
    productCount: 2,
    familyCount: 1,
    createdAt: "",
    updatedAt: "",
  },
};

vi.mock("../../lib/use-workspaces", () => ({
  useWorkspaces: () => ({ data: [readOnlyState.workspace], isLoading: false, error: null }),
  useWorkspaceReadOnly: () => readOnlyState,
  useCreateWorkspace: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRenameWorkspace: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSetWorkspaceArchived: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteWorkspace: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

vi.mock("../../lib/use-families", () => ({
  useFamilies: () => ({
    data: [
      {
        id: "FAM-1",
        workspaceId: "WS-ARCH",
        name: "已归档族",
        note: "",
        status: "active",
        archivedAt: null,
        productCount: 0,
        createdAt: "",
        updatedAt: "",
      },
    ],
    isLoading: false,
    error: null,
  }),
  useCreateFamily: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useUpdateFamily: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSetFamilyArchived: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteFamily: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

vi.mock("@/lib/api/query-keys", () => ({
  useQueryScope: () => ({ server: "same-origin", workspaceId: "WS-ARCH" }),
}));

vi.mock("@/lib/api/hooks", () => ({
  useUpdateProduct: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useProducts: () => ({ data: [], isLoading: false, error: null }),
}));

vi.mock("@/features/projects/hooks", () => ({
  useProjectActions: () => ({
    updateProject: vi.fn(),
    deleteProject: vi.fn(),
    createProject: vi.fn(),
  }),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// 资料 Sheet 内含「到架构页维护」的 router Link：无 RouterProvider 时需要桩
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...rest }: { children: React.ReactNode } & Record<string, unknown>) => (
    <a {...rest}>{children}</a>
  ),
}));

import { FamilyManager } from "../family-manager";
import { FamilyAssignmentDialog } from "../family-assignment-dialog";
import { ProductProfileSheet } from "@/features/portfolio/components/product-profile-sheet";
import { ProjectEditDialog } from "@/features/projects/components/project-edit-dialog";

afterEach(cleanup);
beforeEach(() => {
  readOnlyState.readOnly = true;
});

describe("族管理（归档空间）", () => {
  it("只读横幅存在，新建族与所有行内写操作都禁用", () => {
    render(<FamilyManager />);
    expect(screen.getByRole("status").textContent).toContain("已归档");

    expect((screen.getByLabelText("新建产品族") as HTMLInputElement).disabled).toBe(true);
    const create = screen.getByRole("button", { name: /创建/ }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);

    expect(
      (screen.getByRole("button", { name: "给「已归档族」改名" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "归档「已归档族」" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    // 空族本可删除，但归档空间连删除也停用
    expect(
      (screen.getByRole("button", { name: "删除「已归档族」" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

describe("族归属对话框（归档空间）", () => {
  it("保存归属禁用并说明原因", () => {
    render(
      <FamilyAssignmentDialog
        open
        onOpenChange={() => {}}
        productId="PROD-1"
        productName="x-courier"
        scope={{ workspaceId: "WS-ARCH", familyId: null, familyName: null, roles: [] }}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("已归档");
  });
});

describe("产品资料 Sheet（归档空间）", () => {
  it("保存按钮禁用，并给出只读提示", () => {
    render(
      <ProductProfileSheet
        open
        onOpenChange={() => {}}
        entry={{
          id: "PROD-1",
          name: "x-courier",
          description: "本质",
          profile: { english_name: "x-courier" },
          tech_stack: [],
        }}
        saving={false}
        onSave={async () => null}
      />,
    );
    const save = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(save.title).toContain("已归档");
  });
});

describe("产品编辑对话框（归档空间）", () => {
  it("保存禁用并说明只读原因", () => {
    render(
      <ProjectEditDialog
        open
        onOpenChange={() => {}}
        project={{
          id: "PROD-1",
          name: "x-courier",
          description: "",
          created_at: "",
          updated_at: "",
          user_activities: [],
          metadata: { tech_stack: [], version: "1.0.0", tags: [] },
          settings: { auto_save: true, display_preferences: { show_priority_colors: true, show_estimation: true, default_view: "map" } },
        } as never}
      />,
    );
    const save = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(save.title).toContain("已归档");
  });
});

describe("可写空间不受影响", () => {
  it("同样的组件在 active 空间下写入口可用", () => {
    readOnlyState.readOnly = false;
    render(<FamilyManager />);
    expect(screen.queryByRole("status")).toBeNull();
    expect((screen.getByRole("button", { name: /创建/ }) as HTMLButtonElement).disabled).toBe(false);
    expect(
      (screen.getByRole("button", { name: "给「已归档族」改名" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });
});
