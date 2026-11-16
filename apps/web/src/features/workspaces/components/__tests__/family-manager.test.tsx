// @vitest-environment jsdom
/**
 * 产品族管理交互（P2 / US-479 AC5）。
 *
 * 三条最容易写错的语义在这里被锁死：
 * 1. 归档族仍列在清单里（否则成员归属看不见），并标记「已归档」；
 * 2. 归档族的「新增成员」不可用，但「移出」仍可用；
 * 3. 族内有产品时「删除」禁用（服务端 409 family_not_empty，前端提前拦）。
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProductFamily } from "../../lib/model";

const useFamilies = vi.fn();
const createMutate = vi.fn();
const updateMutate = vi.fn();
const archiveMutate = vi.fn();
const deleteMutate = vi.fn();

vi.mock("../../lib/use-workspaces", () => ({
  useWorkspaces: () => ({ data: [], isLoading: false, error: null }),
  // 本套用例关注族语义；空间只读的行为断言在 workspace-readonly-writes.test.tsx
  useWorkspaceReadOnly: () => ({ readOnly: false, workspace: null, isLoading: false }),
}));

vi.mock("../../lib/use-families", () => ({
  useFamilies: (options?: { includeArchived?: boolean }) => useFamilies(options),
  useCreateFamily: () => ({ mutateAsync: createMutate, isPending: false }),
  useUpdateFamily: () => ({ mutateAsync: updateMutate, isPending: false }),
  useSetFamilyArchived: () => ({ mutateAsync: archiveMutate, isPending: false }),
  useDeleteFamily: () => ({ mutateAsync: deleteMutate, isPending: false }),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { FamilyManager } from "../family-manager";
import { WorkspaceApiError } from "@/lib/api/workspace-errors";
import { useWorkspaceScope } from "@/lib/api/workspace-scope";

function family(overrides: Partial<ProductFamily> = {}): ProductFamily {
  return {
    id: "FAM-001",
    workspaceId: "WS-001",
    name: "X-Artifact 生态",
    note: "",
    status: "active",
    archivedAt: null,
    productCount: 3,
    createdAt: "",
    updatedAt: "",
    ...overrides,
  };
}

beforeEach(() => {
  // 族始终需要 scope：用真实 store 给出一个空间（不 mock key 工厂，避免掩盖真实的 key 逻辑）
  useWorkspaceScope.getState().setWorkspaceId("WS-001");
  createMutate.mockResolvedValue({ success: true, id: "FAM-009" });
});

afterEach(() => {
  cleanup();
  useFamilies.mockReset();
  createMutate.mockReset();
  updateMutate.mockReset();
  archiveMutate.mockReset();
  deleteMutate.mockReset();
});

describe("族清单", () => {
  it("列表默认请求包含归档族（归档族不能从 UI 消失）", () => {
    useFamilies.mockReturnValue({ data: [], isLoading: false, error: null });
    render(<FamilyManager />);
    expect(useFamilies).toHaveBeenCalledWith({ includeArchived: true });
  });

  it("归档族显示「已归档」与「保留归属，禁止新增成员」", () => {
    useFamilies.mockReturnValue({
      data: [family({ status: "archived", archivedAt: "2026-11-01T00:00:00.000Z" })],
      isLoading: false,
      error: null,
    });
    render(<FamilyManager />);
    expect(screen.getByText("已归档")).toBeTruthy();
    expect(screen.getByText(/保留归属，禁止新增成员/)).toBeTruthy();
  });

  it("空族也可管理：显示 0 个产品", () => {
    useFamilies.mockReturnValue({
      data: [family({ productCount: 0 })],
      isLoading: false,
      error: null,
    });
    render(<FamilyManager />);
    expect(screen.getByText(/0 个产品/)).toBeTruthy();
  });

  it("族内有产品时删除按钮禁用（提前拦 409 family_not_empty）", () => {
    useFamilies.mockReturnValue({ data: [family({ productCount: 2 })], isLoading: false, error: null });
    render(<FamilyManager />);
    expect(
      (screen.getByRole("button", { name: "删除「X-Artifact 生态」" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("空族可以删除", () => {
    useFamilies.mockReturnValue({ data: [family({ productCount: 0 })], isLoading: false, error: null });
    render(<FamilyManager />);
    expect(
      (screen.getByRole("button", { name: "删除「X-Artifact 生态」" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("归档族提供「解归档」而不是「归档」", () => {
    useFamilies.mockReturnValue({
      data: [family({ status: "archived" })],
      isLoading: false,
      error: null,
    });
    render(<FamilyManager />);
    expect(screen.getByRole("button", { name: "解归档「X-Artifact 生态」" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "归档「X-Artifact 生态」" })).toBeNull();
  });
});

describe("写入", () => {
  it("创建失败（同名 409）保留输入并显示可读原因", async () => {
    useFamilies.mockReturnValue({ data: [], isLoading: false, error: null });
    createMutate.mockRejectedValueOnce(
      new WorkspaceApiError("family_name_taken", "family name taken"),
    );
    const user = userEvent.setup();
    render(<FamilyManager />);

    const input = screen.getByLabelText("新建产品族") as HTMLInputElement;
    await user.type(input, "重复族");
    await user.click(screen.getByRole("button", { name: /创建/ }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("已有同名产品族"));
    // 输入不被清空，用户可直接改名重试
    expect(input.value).toBe("重复族");
  });

  it("创建成功清空输入", async () => {
    useFamilies.mockReturnValue({ data: [], isLoading: false, error: null });
    const user = userEvent.setup();
    render(<FamilyManager />);
    const input = screen.getByLabelText("新建产品族") as HTMLInputElement;
    await user.type(input, "新族");
    await user.click(screen.getByRole("button", { name: /创建/ }));
    await waitFor(() => expect(createMutate).toHaveBeenCalledWith({ name: "新族" }));
    await waitFor(() => expect(input.value).toBe(""));
  });

  it("改名走 PATCH 语义（只发 name），失败保留输入并报错", async () => {
    useFamilies.mockReturnValue({ data: [family()], isLoading: false, error: null });
    updateMutate.mockRejectedValueOnce(new WorkspaceApiError("family_name_taken", "dup"));
    const user = userEvent.setup();
    render(<FamilyManager />);

    await user.click(screen.getByRole("button", { name: "给「X-Artifact 生态」改名" }));
    const input = screen.getByLabelText("新的族名称") as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "改名后");
    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(updateMutate).toHaveBeenCalledWith({ id: "FAM-001", name: "改名后" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("已有同名产品族"));
    expect(input.value).toBe("改名后");
  });
});

