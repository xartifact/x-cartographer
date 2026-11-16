// @vitest-environment jsdom
/**
 * 产品组合列表页的行为测试。
 *
 * 覆盖的是**只有页面才能保证**的语义（纯逻辑已由 relationship-form.test.ts 覆盖）：
 * 默认状态、四种状态可区分、失败不显示为「无依赖」、来源过滤在客户端生效。
 * API 层整体打桩——这里测的是页面如何呈现给定数据，而不是网络接线。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProductRelationshipView } from "@x-cartographer/shared";
import { PortfolioPage } from "../portfolio-page";

const useAllRelationships = vi.fn();
const refetch = vi.fn();

vi.mock("../../lib/use-relationships", () => ({
  useAllRelationships: () => useAllRelationships(),
}));

// 产品目录视图用 Link 导航到产品页/架构页；这些用例不搭真路由，把 Link 退化成 <a>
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
vi.mock("@/lib/api/hooks", () => ({
  useProducts: () => ({
    data: [
      { id: "PROD-1", name: "x-scryer" },
      { id: "PROD-2", name: "x-courier" },
    ],
  }),
}));


function rel(overrides: Partial<ProductRelationshipView> = {}): ProductRelationshipView {
  return {
    id: "REL-001",
    consumer_product_id: "PROD-1",
    provider_product_id: "PROD-2",
    kind: "consumes_data",
    name: "频道实时消息",
    description: "",
    status: "active",
    provenance: "human_asserted",
    basis: "b",
    revision: 1,
    created_at: "2026-10-30T00:00:00.000Z",
    updated_at: "2026-10-30T00:00:00.000Z",
    consumer: { id: "PROD-1", name: "x-scryer" },
    provider: { id: "PROD-2", name: "x-courier" },
    ...overrides,
  } as ProductRelationshipView;
}

/**
 * 关系视图测试的公共入口。
 *
 * US-456 起「产品目录」是默认视图，因此这些针对关系列表的用例必须先切到
 * 「关系列表」——切换视图不重置筛选，正是本文件要保住的行为之一。
 */
function renderPage() {
  render(<PortfolioPage onOpenDetail={() => {}} onCreate={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "关系列表" }));
}

afterEach(() => {
  cleanup();
  useAllRelationships.mockReset();
  refetch.mockReset();
});

describe("默认视图", () => {
  it("默认只展示「当前使用」，plan/retired 需要显式切换", async () => {
    useAllRelationships.mockReturnValue({
      data: [
        rel({ id: "REL-A", status: "active" }),
        rel({ id: "REL-B", status: "planned", name: "计划协作" }),
        rel({ id: "REL-C", status: "retired", name: "已撤销协作" }),
      ],
      isLoading: false,
      error: null,
      refetch,
      isRefetching: false,
    });
    renderPage();
    await waitFor(() => expect(screen.getByText("频道实时消息")).toBeTruthy());
    expect(screen.queryByText("计划协作")).toBeNull();
    expect(screen.queryByText("已撤销协作")).toBeNull();
    // 默认值必须体现在控件上，而不是只靠文案声明
    expect((screen.getByLabelText("状态") as HTMLSelectElement).value).toBe("active");
  });

  it("显式切到「全部状态」后三种状态都出现", async () => {
    useAllRelationships.mockReturnValue({
      data: [
        rel({ id: "REL-A", status: "active" }),
        rel({ id: "REL-B", status: "planned", name: "计划协作" }),
        rel({ id: "REL-C", status: "retired", name: "已撤销协作" }),
      ],
      isLoading: false,
      error: null,
      refetch,
      isRefetching: false,
    });
    renderPage();
    fireEvent.change(screen.getByLabelText("状态"), { target: { value: "" } });
    await waitFor(() => expect(screen.getByText("计划协作")).toBeTruthy());
    expect(screen.getByText("已撤销协作")).toBeTruthy();
  });
});

describe("四种状态可区分", () => {
  it("加载中显示加载文案", () => {
    useAllRelationships.mockReturnValue({ data: undefined, isLoading: true, error: null, refetch, isRefetching: false });
    renderPage();
    expect(screen.getByText(/正在读取关系/)).toBeTruthy();
  });

  it("读取失败显示错误并提示「失败不等于没有依赖」，且可重试", async () => {
    useAllRelationships.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error("网络中断"),
      refetch,
      isRefetching: false,
    });
    renderPage();
    expect(screen.getByText("关系读取失败")).toBeTruthy();
    expect(screen.getByText(/失败不等于「没有依赖」/)).toBeTruthy();
    // 不得渲染成空态
    expect(screen.queryByText(/还没有登记任何关系/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(refetch).toHaveBeenCalled();
  });

  it("无任何关系时明确「未登记不等于没有依赖」", () => {
    useAllRelationships.mockReturnValue({ data: [], isLoading: false, error: null, refetch, isRefetching: false });
    renderPage();
    expect(screen.getByText("还没有登记任何关系")).toBeTruthy();
    // 空态自身要说明「未登记 ≠ 无依赖」（页头也有同义说明，故断言空态块内的文案）
    expect(screen.getByText(/空白表示「未登记」，不等于没有依赖/)).toBeTruthy();
  });

  it("筛选无匹配与真的没有关系是不同文案", async () => {
    useAllRelationships.mockReturnValue({
      data: [rel()],
      isLoading: false,
      error: null,
      refetch,
      isRefetching: false,
    });
    renderPage();
    fireEvent.change(screen.getByLabelText("搜索"), { target: { value: "不存在的关键词" } });
    await waitFor(() => expect(screen.getByText("当前筛选没有匹配关系")).toBeTruthy());
    expect(screen.queryByText("还没有登记任何关系")).toBeNull();
  });
});

describe("筛选", () => {
  it("来源过滤在客户端生效（服务端不支持该维度）", async () => {
    useAllRelationships.mockReturnValue({
      data: [
        rel({ id: "REL-A", provenance: "human_asserted", name: "人工主张的关系" }),
        rel({ id: "REL-B", provenance: "agent_inferred", name: "Agent 推断的关系" }),
      ],
      isLoading: false,
      error: null,
      refetch,
      isRefetching: false,
    });
    renderPage();
    fireEvent.change(screen.getByLabelText("来源"), { target: { value: "agent_inferred" } });
    await waitFor(() => expect(screen.getByText("Agent 推断的关系")).toBeTruthy());
    expect(screen.queryByText("人工主张的关系")).toBeNull();
  });

  it("产品 + 方向筛选同时生效", async () => {
    useAllRelationships.mockReturnValue({
      data: [
        rel({ id: "REL-A", consumer_product_id: "PROD-1", provider_product_id: "PROD-2", name: "本产品作为使用方" }),
        rel({
          id: "REL-B",
          consumer_product_id: "PROD-2",
          provider_product_id: "PROD-1",
          name: "本产品作为提供方",
        }),
      ],
      isLoading: false,
      error: null,
      refetch,
      isRefetching: false,
    });
    renderPage();
    fireEvent.change(screen.getByLabelText("产品"), { target: { value: "PROD-1" } });
    await waitFor(() => expect(screen.getByText("本产品作为使用方")).toBeTruthy());
    expect(screen.getByText("本产品作为提供方")).toBeTruthy();
  });
});

describe("三视图切换（US-456）", () => {
  const directory = {
    entries: [
      {
        id: "PROD-1",
        name: "x-scryer",
        description: "消费实时消息",
        profile: { english_name: "x-scryer", chinese_name: "侦察者", naming_rationale: "取「观测」之意" },
        tech_stack: ["Bun"],
      },
    ],
    isLoading: false,
    error: null,
    isRefetching: false,
    onRetry: () => {},
  };

  it("产品目录是默认视图，且无需关系数据即可渲染", () => {
    useAllRelationships.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
      refetch,
      isRefetching: false,
    });
    render(<PortfolioPage onOpenDetail={() => {}} onCreate={() => {}} directory={directory} />);
    expect(screen.getByRole("table", { name: "产品目录" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "产品目录" }).getAttribute("aria-pressed")).toBe("true");
    // 关系还在加载也不影响目录（两者数据源独立）
    expect(screen.queryByText("正在读取关系…")).toBeNull();
  });

  it("切到关系列表再切回产品目录，筛选与搜索都不重置", async () => {
    useAllRelationships.mockReturnValue({
      data: [rel({ id: "REL-A", status: "planned", name: "计划协作" })],
      isLoading: false,
      error: null,
      refetch,
      isRefetching: false,
    });
    render(<PortfolioPage onOpenDetail={() => {}} onCreate={() => {}} directory={directory} />);

    fireEvent.click(screen.getByRole("button", { name: "关系列表" }));
    fireEvent.change(screen.getByLabelText("状态"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("搜索关系"), { target: { value: "计划" } });

    fireEvent.click(screen.getByRole("button", { name: "产品目录" }));
    fireEvent.click(screen.getByRole("button", { name: "关系列表" }));

    expect((screen.getByLabelText("状态") as HTMLSelectElement).value).toBe("");
    expect((screen.getByLabelText("搜索关系") as HTMLInputElement).value).toBe("计划");
    expect(screen.getByText("计划协作")).toBeTruthy();
  });

  it("点目录行把该条目交给上层打开资料 Sheet", () => {
    const onOpenProfile = vi.fn();
    useAllRelationships.mockReturnValue({
      data: [],
      isLoading: false,
      error: null,
      refetch,
      isRefetching: false,
    });
    render(
      <PortfolioPage
        onOpenDetail={() => {}}
        onCreate={() => {}}
        onOpenProfile={onOpenProfile}
        directory={directory}
      />,
    );
    screen.getAllByRole("row")[1].click();
    expect(onOpenProfile).toHaveBeenCalledTimes(1);
    expect(onOpenProfile.mock.calls[0][0].id).toBe("PROD-1");
  });

  it("关系读取失败不影响产品目录视图", () => {
    useAllRelationships.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error("relations boom"),
      refetch,
      isRefetching: false,
    });
    render(<PortfolioPage onOpenDetail={() => {}} onCreate={() => {}} directory={directory} />);
    expect(screen.getByRole("table", { name: "产品目录" })).toBeTruthy();
    expect(screen.queryByText("关系读取失败")).toBeNull();
  });
});
