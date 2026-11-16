// @vitest-environment jsdom
/**
 * 族归属对话框（P2 / US-479 AC5）。
 *
 * 契约 §3 的四个分支都要覆盖：
 * 1. `null` = 移出族（始终允许，归档族也一样）；
 * 2. 归档族不出现在可加入列表（服务端也会 409 family_archived）；
 * 3. 当前族已归档：归属保留、仍可移出、可选其他族，产品其余编辑不受影响；
 * 4. 归属写入只发 `familyId`（不带 workspaceId —— 带它会被 400 workspace_immutable）。
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProductFamily } from "../../lib/model";

const useFamilies = vi.fn();
const mutateAsync = vi.fn();

vi.mock("../../lib/use-families", () => ({
  useFamilies: () => useFamilies(),
}));

vi.mock("../../lib/use-workspaces", () => ({
  useWorkspaces: () => ({ data: [], isLoading: false, error: null }),
  useWorkspaceReadOnly: () => ({ readOnly: false, workspace: null, isLoading: false }),
}));

vi.mock("@/lib/api/hooks", () => ({
  useUpdateProduct: () => ({ mutateAsync, isPending: false }),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { FamilyAssignmentDialog } from "../family-assignment-dialog";
import { WorkspaceApiError } from "@/lib/api/workspace-errors";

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

const baseScope = {
  workspaceId: "WS-001",
  familyId: null as string | null,
  familyName: null as string | null,
  roles: [] as string[],
};

beforeEach(() => {
  mutateAsync.mockResolvedValue({ success: true });
  useFamilies.mockReturnValue({
    data: [family(), family({ id: "FAM-ARCH", name: "旧族", status: "archived" })],
    isLoading: false,
  });
});

afterEach(() => {
  cleanup();
  useFamilies.mockReset();
  mutateAsync.mockReset();
});

describe("可加入列表", () => {
  it("归档族不作为可加入选项（避免先发请求再被 409）", () => {
    render(
      <FamilyAssignmentDialog
        open
        onOpenChange={() => {}}
        productId="PROD-1"
        productName="x-courier"
        scope={baseScope}
      />,
    );
    const options = [...document.querySelectorAll("option")].map((option) => option.textContent);
    expect(options.some((text) => text?.includes("旧族"))).toBe(false);
    expect(options.some((text) => text?.includes("X-Artifact 生态"))).toBe(true);
  });

  it("无族可选且当前无族时给出创建指引", () => {
    useFamilies.mockReturnValue({ data: [family({ status: "archived" })], isLoading: false });
    render(
      <FamilyAssignmentDialog
        open
        onOpenChange={() => {}}
        productId="PROD-1"
        productName="x-courier"
        scope={baseScope}
      />,
    );
    expect(screen.getByText(/先在「管理产品族」里创建/)).toBeTruthy();
  });
});

describe("归档族的当前成员", () => {
  it("保留归属标签并说明「可移到其他族或显式移出」", () => {
    render(
      <FamilyAssignmentDialog
        open
        onOpenChange={() => {}}
        productId="PROD-1"
        productName="x-courier"
        scope={{ ...baseScope, familyId: "FAM-ARCH", familyName: "旧族" }}
      />,
    );
    expect(screen.getByText(/当前族已归档/)).toBeTruthy();
    // 当前归属作为选项存在（不是被静默清空）
    expect(document.querySelector('option[value="FAM-ARCH"]')).toBeTruthy();
  });
});

describe("写入", () => {
  it("移出族发送 familyId: null", async () => {
    const user = userEvent.setup();
    render(
      <FamilyAssignmentDialog
        open
        onOpenChange={() => {}}
        productId="PROD-1"
        productName="x-courier"
        scope={{ ...baseScope, familyId: "FAM-001", familyName: "X-Artifact 生态" }}
      />,
    );
    await user.selectOptions(screen.getByLabelText("归属产品族"), "__none__");
    await user.click(screen.getByRole("button", { name: "保存归属" }));
    await waitFor(() =>
      expect(mutateAsync).toHaveBeenCalledWith({ id: "PROD-1", familyId: null }),
    );
    // 不带 workspaceId：换空间只能走迁移
    expect(mutateAsync.mock.calls[0][0]).not.toHaveProperty("workspaceId");
  });

  it("加入某族发送目标族 id", async () => {
    const user = userEvent.setup();
    render(
      <FamilyAssignmentDialog
        open
        onOpenChange={() => {}}
        productId="PROD-1"
        productName="x-courier"
        scope={baseScope}
      />,
    );
    await user.selectOptions(screen.getByLabelText("归属产品族"), "FAM-001");
    await user.click(screen.getByRole("button", { name: "保存归属" }));
    await waitFor(() =>
      expect(mutateAsync).toHaveBeenCalledWith({ id: "PROD-1", familyId: "FAM-001" }),
    );
  });

  it("无改动时保存禁用（不发空写）", () => {
    render(
      <FamilyAssignmentDialog
        open
        onOpenChange={() => {}}
        productId="PROD-1"
        productName="x-courier"
        scope={baseScope}
      />,
    );
    expect((screen.getByRole("button", { name: "保存归属" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("服务端 409 family_archived 显示可读原因且不关闭", async () => {
    mutateAsync.mockRejectedValueOnce(new WorkspaceApiError("family_archived", "family archived"));
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    render(
      <FamilyAssignmentDialog
        open
        onOpenChange={onOpenChange}
        productId="PROD-1"
        productName="x-courier"
        scope={baseScope}
      />,
    );
    await user.selectOptions(screen.getByLabelText("归属产品族"), "FAM-001");
    await user.click(screen.getByRole("button", { name: "保存归属" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("已归档，不能新增成员"),
    );
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });
});
