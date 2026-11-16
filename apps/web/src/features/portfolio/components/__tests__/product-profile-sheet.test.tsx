// @vitest-environment jsdom
/**
 * 产品资料 Sheet 行为测试（US-456 / TASK-1332）。
 *
 * 只覆盖只有组件才能保证的语义：
 * - 失败时保留输入（用户不必重输），错误就地显示；
 * - 切换产品时按新条目重建草稿，绝不把上一个产品的输入写进这个产品；
 * - 无改动不发请求；显式清空发空串；
 * - 技术栈只读展示并提供架构页入口。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProductProfileDirectoryEntry } from "@x-cartographer/shared";

const openChange = vi.fn();

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    params,
    children,
  }: {
    to: string;
    params?: Record<string, string>;
    children: React.ReactNode;
  }) => <a href={params ? to.replace("$productId", params.productId) : to}>{children}</a>,
}));

/**
 * 资料 Sheet 现在读「当前空间是否归档」决定保存可用性（归档 = 整域只读）。
 * 本套用例验证资料草稿/载荷语义，给一个可写空间即可；
 * 归档禁用行为在 workspaces/components/__tests__/workspace-readonly-writes.test.tsx。
 */
vi.mock("@/features/workspaces/lib/use-workspaces", () => ({
  useWorkspaces: () => ({ data: [], isLoading: false, error: null }),
  useWorkspaceReadOnly: () => ({ readOnly: false, workspace: null, isLoading: false }),
}));

import { ProductProfileSheet } from "../product-profile-sheet";

function entry(overrides: Partial<ProductProfileDirectoryEntry> = {}): ProductProfileDirectoryEntry {
  return {
    id: "PROD-001",
    name: "x-courier",
    description: "实时消息服务",
    profile: { english_name: "x-courier", chinese_name: "快递", naming_rationale: "取传递之意" },
    tech_stack: ["Bun"],
    ...overrides,
  };
}

function renderSheet(props: Partial<React.ComponentProps<typeof ProductProfileSheet>> = {}) {
  const onSave = vi.fn().mockResolvedValue(null);
  render(
    <ProductProfileSheet
      open
      onOpenChange={openChange}
      entry={entry()}
      saving={false}
      onSave={onSave}
      {...props}
    />,
  );
  return { onSave, onOpenChange: props.onOpenChange ?? openChange };
}

afterEach(() => {
  cleanup();
  openChange.mockReset();
});

describe("初始值", () => {
  it("按目录条目预填四项，并显示只读技术栈与架构页入口", () => {
    renderSheet();
    expect((screen.getByLabelText("英文名") as HTMLInputElement).value).toBe("x-courier");
    expect((screen.getByLabelText("中文名") as HTMLInputElement).value).toBe("快递");
    expect((screen.getByLabelText("命名思路") as HTMLTextAreaElement).value).toBe("取传递之意");
    expect((screen.getByLabelText("本质") as HTMLTextAreaElement).value).toBe("实时消息服务");
    expect(screen.getByText("Bun")).toBeTruthy();
    const archLink = screen.getByRole("link", { name: /到该产品架构页维护/ });
    expect(archLink.getAttribute("href")).toBe("/products/PROD-001/constitution");
  });

  it("缺失资料时输入框为空，不预填产品名冒充英文名", () => {
    renderSheet({ entry: entry({ profile: {} }) });
    expect((screen.getByLabelText("英文名") as HTMLInputElement).value).toBe("");
  });
});

describe("保存载荷", () => {
  it("只改英文名时只发生改动的子键", async () => {
    const { onSave } = renderSheet();
    fireEvent.change(screen.getByLabelText("英文名"), { target: { value: "x-courier-next" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toEqual({
      id: "PROD-001",
      patch: { metadata: { profile: { english_name: "x-courier-next" } } },
    });
  });

  it("清空中文名 → 发空串（显式清空）", async () => {
    const { onSave } = renderSheet();
    fireEvent.change(screen.getByLabelText("中文名"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].patch).toEqual({ metadata: { profile: { chinese_name: "" } } });
  });

  it("无改动时不发请求，直接关闭", async () => {
    const onOpenChange = vi.fn();
    const { onSave } = renderSheet({ onOpenChange });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(onSave).not.toHaveBeenCalled();
  });

  it("英文名填中文时本地拦截，不发请求", async () => {
    const { onSave } = renderSheet();
    fireEvent.change(screen.getByLabelText("英文名"), { target: { value: "万得" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.getByText(/英文名不应包含中文/)).toBeTruthy());
    expect(onSave).not.toHaveBeenCalled();
  });
});

describe("失败保留输入", () => {
  it("保存失败时草稿不被重置，错误就地显示", async () => {
    const onSave = vi.fn().mockResolvedValue("网络错误");
    renderSheet({ onSave });
    fireEvent.change(screen.getByLabelText("中文名"), { target: { value: "快递员" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.getByText("保存失败")).toBeTruthy());
    expect(screen.getByText(/你的输入已保留/)).toBeTruthy();
    // 草稿仍在
    expect((screen.getByLabelText("中文名") as HTMLInputElement).value).toBe("快递员");
  });
});

describe("切换产品不串写", () => {
  it("换成另一个产品后草稿按新条目重建，丢弃上一产品的未保存输入", () => {
    const { rerender } = render(
      <ProductProfileSheet
        open
        onOpenChange={openChange}
        entry={entry()}
        saving={false}
        onSave={vi.fn().mockResolvedValue(null)}
      />,
    );
    fireEvent.change(screen.getByLabelText("中文名"), { target: { value: "临时输入（未保存）" } });
    expect((screen.getByLabelText("中文名") as HTMLInputElement).value).toBe("临时输入（未保存）");

    rerender(
      <ProductProfileSheet
        open
        onOpenChange={openChange}
        entry={entry({ id: "PROD-002", name: "x-wand", profile: { chinese_name: "万得" }, tech_stack: [] })}
        saving={false}
        onSave={vi.fn().mockResolvedValue(null)}
      />,
    );
    expect((screen.getByLabelText("中文名") as HTMLInputElement).value).toBe("万得");
    expect(screen.getByText(/产品名：x-wand（PROD-002）/)).toBeTruthy();
  });
});

describe("只读技术栈", () => {
  it("空技术栈显示「未登记」并引导到架构页，Sheet 内不能编辑技术栈", () => {
    renderSheet({ entry: entry({ tech_stack: [] }) });
    expect(screen.getByText("未登记")).toBeTruthy();
    expect(screen.getByRole("link", { name: /到该产品架构页维护/ })).toBeTruthy();
    // 没有名为「技术栈」的输入控件
    expect(screen.queryByLabelText("技术栈")).toBeNull();
  });
});

describe("真实交互路径不丢兄弟字段（回归）", () => {
  /**
   * 背景：一次浏览器实测中出现「只改中文名，保存后英文名变空」。
   * 根因排查结论是自动化输入方式（直接写 value 未走 React 受控事件）而非组件，
   * 但组件必须自己有护栏——用户逐字符输入只改一个字段时，请求体不得包含其他键。
   * 这里用 fireEvent.change 模拟真实受控输入，逐字段改、逐次断言载荷。
   */
  it("逐字符修改中文名：请求体只含 chinese_name，english_name 不出现在载荷里", async () => {
    const onSave = vi.fn().mockResolvedValue(null);
    renderSheet({ onSave });
    const input = screen.getByLabelText("中文名") as HTMLInputElement;
    // 逐字符输入（与用户键入相同的事件序列：每次 change 都是新值）
    for (const value of ["快", "快递", "快递员"]) {
      fireEvent.change(input, { target: { value } });
    }
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const patch = onSave.mock.calls[0][0].patch as {
      metadata: { profile: Record<string, string> };
    };
    expect(patch.metadata.profile).toEqual({ chinese_name: "快递员" });
    // 明确断言兄弟键不在载荷里（服务端合并，而不是客户端把它们发成空串）
    expect(JSON.stringify(patch)).not.toContain("english_name");
    expect(JSON.stringify(patch)).not.toContain("naming_rationale");
  });

  it("先改一个字段再改另一个：两次改动同时提交，未改的第三个字段不出现", async () => {
    const onSave = vi.fn().mockResolvedValue(null);
    renderSheet({ onSave });
    fireEvent.change(screen.getByLabelText("英文名"), { target: { value: "x-courier-2" } });
    fireEvent.change(screen.getByLabelText("命名思路"), { target: { value: "改成新思路" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const patch = onSave.mock.calls[0][0].patch;
    expect(patch).toEqual({
      metadata: { profile: { english_name: "x-courier-2", naming_rationale: "改成新思路" } },
    });
    expect(JSON.stringify(patch)).not.toContain("chinese_name");
  });

  it("保存成功后关闭；重新打开时按服务端最新值预填（父级重取后不留旧草稿）", async () => {
    const onOpenChange = vi.fn();
    const onSave = vi.fn().mockResolvedValue(null);
    const { rerender } = render(
      <ProductProfileSheet open onOpenChange={onOpenChange} entry={entry()} saving={false} onSave={onSave} />,
    );
    fireEvent.change(screen.getByLabelText("中文名"), { target: { value: "已保存值" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));

    // 模拟父级重取后的新条目（同一产品 id，值已更新）
    rerender(
      <ProductProfileSheet
        open
        onOpenChange={onOpenChange}
        entry={entry({ profile: { chinese_name: "已保存值", english_name: "x-courier" } })}
        saving={false}
        onSave={onSave}
      />,
    );
    expect((screen.getByLabelText("中文名") as HTMLInputElement).value).toBe("已保存值");
  });
});
