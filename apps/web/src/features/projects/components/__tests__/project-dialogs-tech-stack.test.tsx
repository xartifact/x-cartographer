// @vitest-environment jsdom
/**
 * 产品创建/编辑对话框：技术栈收口（US-457 主协调授权的最小修）
 *
 * 背景：两个对话框此前把「技术栈标签」写进已废弃的 `metadata.tech_stack` /
 * `tech_stack`，与本次设计「技术栈统一读 ADR current」冲突，形成第二个事实源。
 *
 * 这里钉住的是**发出去的请求体**，不是渲染：
 * - 创建 / 编辑都不携带技术栈字段；
 * - 编辑不携带 `metadata`，因此不会顺手覆盖 profile 三键或 tags；
 * - 名称 / 描述 / 工作空间路径的既有编辑流程不变。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Product } from "@x-cartographer/shared";

const createProject = vi.fn().mockResolvedValue({ id: "PROD-NEW" });
const updateProject = vi.fn().mockResolvedValue(undefined);

vi.mock("../../hooks", () => ({
  useProjectActions: () => ({ createProject, updateProject, deleteProject: vi.fn() }),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

/**
 * 创建/编辑对话框现在从当前空间读只读状态（归档 = 整域只读）。
 * 本套用例验证请求体字段，给可写空间；归档禁用行为见
 * projects/components/__tests__/project-list-readonly.test.tsx。
 */
vi.mock("@/features/workspaces/lib/use-workspaces", () => ({
  useWorkspaces: () => ({ data: [], isLoading: false, error: null }),
  useWorkspaceReadOnly: () => ({ readOnly: false, workspace: null, isLoading: false }),
}));

import { ProjectCreateDialog } from "../project-create-dialog";
import { ProjectEditDialog } from "../project-edit-dialog";

function product(overrides: Partial<Product> = {}): Product {
  return {
    id: "PROD-1",
    name: "x-courier",
    description: "实时消息服务",
    metadata: { tech_stack: ["Legacy"], tags: ["keep-me"], profile: { english_name: "x-courier" } },
    settings: { auto_save: true, display_preferences: { show_priority_colors: true, show_estimation: true, default_view: "map" }, workspace_dir: "/tmp/x" },
    provenance: "human_asserted",
    created_at: "2026-11-01T00:00:00.000Z",
    updated_at: "2026-11-01T00:00:00.000Z",
    user_activities: [],
    ...overrides,
  } as Product;
}

afterEach(() => {
  cleanup();
  createProject.mockClear();
  updateProject.mockClear();
});

describe("创建对话框", () => {
  it("不再有技术栈输入，且请求体不含 tech_stack", async () => {
    render(<ProjectCreateDialog open onOpenChange={() => {}} onSuccess={() => {}} />);
    expect(screen.queryByLabelText("技术栈标签")).toBeNull();
    expect(screen.getByText(/技术栈在架构页维护/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("产品名称 *"), { target: { value: "new-product" } });
    fireEvent.click(screen.getByRole("button", { name: /创建/ }));
    await waitFor(() => expect(createProject).toHaveBeenCalledTimes(1));

    const dto = createProject.mock.calls[0][0];
    expect(dto).not.toHaveProperty("tech_stack");
    expect(JSON.stringify(dto)).not.toContain("tech_stack");
    expect(dto.name).toBe("new-product");
  });

  it("名称与描述仍正常提交", async () => {
    render(<ProjectCreateDialog open onOpenChange={() => {}} onSuccess={() => {}} />);
    fireEvent.change(screen.getByLabelText("产品名称 *"), { target: { value: "x-wand" } });
    fireEvent.change(screen.getByLabelText("产品描述"), { target: { value: "本质定位" } });
    fireEvent.click(screen.getByRole("button", { name: /创建/ }));
    await waitFor(() => expect(createProject).toHaveBeenCalledTimes(1));
    expect(createProject.mock.calls[0][0]).toMatchObject({ name: "x-wand", description: "本质定位" });
  });
});

describe("编辑对话框", () => {
  it("不再有技术栈输入，且请求体不含 metadata（不覆盖 profile / tags）", async () => {
    render(<ProjectEditDialog project={product()} open onOpenChange={() => {}} />);
    expect(screen.queryByLabelText("技术栈标签")).toBeNull();
    // 旧值来自废弃的 metadata.tech_stack，不得再被预填成输入
    expect(screen.queryByDisplayValue("Legacy")).toBeNull();

    fireEvent.change(screen.getByLabelText("产品名称 *"), { target: { value: "x-courier-v2" } });
    fireEvent.click(screen.getByRole("button", { name: /保存/ }));
    await waitFor(() => expect(updateProject).toHaveBeenCalledTimes(1));

    const [id, dto] = updateProject.mock.calls[0];
    expect(id).toBe("PROD-1");
    expect(dto).not.toHaveProperty("metadata");
    expect(JSON.stringify(dto)).not.toContain("tech_stack");
    expect(JSON.stringify(dto)).not.toContain("profile");
    expect(JSON.stringify(dto)).not.toContain("keep-me");
    expect(dto.name).toBe("x-courier-v2");
  });

  it("描述与工作空间路径仍在同一请求中提交", async () => {
    render(<ProjectEditDialog project={product()} open onOpenChange={() => {}} />);
    fireEvent.change(screen.getByLabelText("产品描述"), { target: { value: "新的本质" } });
    fireEvent.change(screen.getByLabelText("源代码工作空间"), { target: { value: "/tmp/new" } });
    fireEvent.click(screen.getByRole("button", { name: /保存/ }));
    await waitFor(() => expect(updateProject).toHaveBeenCalledTimes(1));
    const dto = updateProject.mock.calls[0][1];
    expect(dto.description).toBe("新的本质");
    expect(dto.settings).toEqual({ workspace_dir: "/tmp/new" });
  });
});
