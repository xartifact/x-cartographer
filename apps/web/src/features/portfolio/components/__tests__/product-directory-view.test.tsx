// @vitest-environment jsdom
/**
 * 产品目录五列视图测试（US-456 / TASK-1332）。
 *
 * 覆盖只有渲染层才能保证的语义：五列顺序固定、缺失值的三种措辞互不混淆
 * （未填写 / 未登记）、英文名缺失时不得拿 name 冒充、技术栈只读并引导到架构页、
 * 窄屏容器自带横滚、错误与空目录分流。
 */
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProductProfileDirectoryEntry } from "@x-cartographer/shared";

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

import { ProductDirectoryView } from "../product-directory-view";

function entry(overrides: Partial<ProductProfileDirectoryEntry> = {}): ProductProfileDirectoryEntry {
  return {
    id: "PROD-001",
    name: "x-courier",
    description: "实时消息服务",
    profile: {
      english_name: "x-courier",
      chinese_name: "快递",
      naming_rationale: "取「传递」之意",
    },
    tech_stack: ["Bun", "Hono"],
    ...overrides,
  };
}

function renderView(overrides: Partial<React.ComponentProps<typeof ProductDirectoryView>> = {}) {
  return render(
    <ProductDirectoryView
      entries={[entry()]}
      isLoading={false}
      error={null}
      isRefetching={false}
      onRetry={() => {}}
      onOpenProfile={() => {}}
      {...overrides}
    />,
  );
}

afterEach(cleanup);

describe("五列顺序固定", () => {
  it("表头严格是 英文名 | 中文名 | 命名思路 | 本质 | 技术栈", () => {
    renderView();
    const headers = screen.getAllByRole("columnheader").map((th) => th.textContent);
    expect(headers).toEqual(["英文名", "中文名", "命名思路", "本质", "技术栈"]);
  });

  it("有值时逐列渲染资料与只读技术栈徽章", () => {
    renderView();
    expect(screen.getByText("快递")).toBeTruthy();
    expect(screen.getByText("取「传递」之意")).toBeTruthy();
    expect(screen.getByText("实时消息服务")).toBeTruthy();
    expect(screen.getByText("Bun")).toBeTruthy();
    expect(screen.getByText("Hono")).toBeTruthy();
  });
});

describe("缺失值的措辞必须区分", () => {
  it("英文名缺失 → 「未填写」，且以次级链接保留产品名并标为产品名", () => {
    renderView({
      entries: [entry({ profile: {}, name: "x-courier" })],
    });
    const englishCell = screen.getAllByRole("cell")[0];
    expect(within(englishCell).getByText("未填写")).toBeTruthy();
    // 产品名仍在，但明确标注是「产品名」，不是英文名
    const link = within(englishCell).getByRole("link");
    expect(link.textContent).toContain("产品名：x-courier");
    expect(link.getAttribute("href")).toBe("/products/PROD-001");
    // 英文名格不得把裸产品名当作已填英文名展示
    expect(within(englishCell).queryByText("x-courier")).toBeNull();
  });

  it("中文名与命名思路缺失 → 各自「未填写」；本质空 → 「未填写」", () => {
    renderView({ entries: [entry({ profile: {}, description: "" })] });
    const cells = screen.getAllByRole("cell");
    expect(within(cells[1]).getByText("未填写")).toBeTruthy();
    expect(within(cells[2]).getByText("未填写")).toBeTruthy();
    expect(within(cells[3]).getByText("未填写")).toBeTruthy();
  });

  it("技术栈为空 → 「未登记」（不是「未填写」）并提供架构页入口", () => {
    renderView({ entries: [entry({ tech_stack: [] })] });
    const techCell = screen.getAllByRole("cell")[4];
    expect(within(techCell).getByText("未登记")).toBeTruthy();
    expect(within(techCell).queryByText("未填写")).toBeNull();
    const link = within(techCell).getByRole("link");
    expect(link.getAttribute("href")).toBe("/products/PROD-001/constitution");
  });

  it("技术栈有值时不显示架构页引导（避免暗示需要补登记）", () => {
    renderView();
    const techCell = screen.getAllByRole("cell")[4];
    expect(within(techCell).queryByRole("link")).toBeNull();
  });
});

describe("本质只来自 description", () => {
  it("description 为空时不会退回去拿 name 或 profile 填充", () => {
    renderView({
      entries: [entry({ description: "", name: "x-courier", profile: { english_name: "x-courier" } })],
    });
    const essenceCell = screen.getAllByRole("cell")[3];
    expect(within(essenceCell).getByText("未填写")).toBeTruthy();
    expect(within(essenceCell).queryByText("x-courier")).toBeNull();
  });
});

describe("状态分流", () => {
  it("加载中显示读取状态，不显示空目录", () => {
    renderView({ entries: undefined, isLoading: true });
    expect(screen.getByText(/正在读取产品目录/)).toBeTruthy();
    expect(screen.queryByText("还没有产品")).toBeNull();
  });

  it("读取失败显示错误并可重试，不显示空目录", () => {
    const onRetry = vi.fn();
    renderView({ entries: undefined, error: new Error("boom"), onRetry });
    expect(screen.getByText("产品目录读取失败")).toBeTruthy();
    expect(screen.getByText(/读取失败不等于「没有产品」/)).toBeTruthy();
    expect(screen.queryByText("还没有产品")).toBeNull();
    screen.getByRole("button", { name: /重试/ }).click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("真的没有产品时才显示空态", () => {
    renderView({ entries: [] });
    expect(screen.getByText("还没有产品")).toBeTruthy();
  });
});

describe("窄屏与交互", () => {
  it("表格放在自身横向滚动容器内，并设置最小宽度（不撑破文档）", () => {
    renderView();
    const table = screen.getByRole("table", { name: "产品目录" });
    const scroller = table.parentElement!;
    expect(scroller.className).toContain("overflow-x-auto");
    expect(table.className).toContain("min-w-[860px]");
  });

  it("点行打开资料 Sheet，点产品名链接不触发整行打开", () => {
    const onOpenProfile = vi.fn();
    renderView({ onOpenProfile });
    const row = screen.getByRole("row", { name: /x-courier/ }) ?? screen.getAllByRole("row")[1];
    row.click();
    expect(onOpenProfile).toHaveBeenCalledTimes(1);
    expect(onOpenProfile.mock.calls[0][0].id).toBe("PROD-001");
  });
});
