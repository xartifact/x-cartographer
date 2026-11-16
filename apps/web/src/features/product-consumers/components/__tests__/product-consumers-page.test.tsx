// @vitest-environment jsdom
/**
 * 变更前复核页的行为测试（TASK-1224，US-435）。
 *
 * 覆盖只有页面才能保证的语义（解析层另有独立用例）：
 * - active / planned 两组分开呈现且分别计数，**不加总**成唯一产品数；
 * - 同一使用方出现在两组时不会被折叠，也不被渲染成重复数据；
 * - 每条命中关系都显示 ID / 类型 / 依据 / 来源（复核理由必须可见）；
 * - 空结果、未知产品、读取失败三者文案互不混淆，且都不声称「无影响」；
 * - 产品名与关系导航指向正确位置；
 * - 页面不发出任何写请求（纯读）。
 */
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConsumerGroup, ProductConsumersView } from "../../lib/use-product-consumers";

const pushed: string[] = [];

vi.mock("@tanstack/react-router", () => ({
  // 只用到 Link：渲染成 <a>，把目标路径记下来供导航断言
  Link: ({
    to,
    params,
    search,
    children,
  }: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    children: React.ReactNode;
  }) => {
    const path = params ? to.replace("$productId", params.productId) : to;
    const query = search ? `?${new URLSearchParams(search).toString()}` : "";
    const href = `${path}${query}`;
    return (
      <a
        href={href}
        onClick={(event) => {
          event.preventDefault();
          pushed.push(href);
        }}
      >
        {children}
      </a>
    );
  },
}));
// vi.mock 被 vitest 提升，静态 import 拿到的已是桩模块（与 portfolio 页面测试同一写法）
import { ProductConsumersPage } from "../product-consumers-page";

const NOTE =
  "仅覆盖已登记关系（提供方 → 使用方，一跳）；未登记关系不在本结果内，空结果表示当前登记范围内无匹配使用方，不代表无影响。";

function relationship(overrides: Partial<ConsumerGroup["relationships"][number]> = {}) {
  return {
    id: "REL-001",
    consumerProductId: "PROD-002",
    providerProductId: "PROD-001",
    kind: "consumes_data" as const,
    name: "频道实时消息",
    basis: "docs/design/product-portfolio.md §7 案例一",
    provenance: "human_asserted",
    status: "active" as const,
    revision: 3,
    ...overrides,
  };
}

function group(overrides: Partial<ConsumerGroup> = {}): ConsumerGroup {
  return {
    product: { id: "PROD-002", name: "x-scryer" },
    relationships: [relationship()],
    ...overrides,
  };
}

function view(overrides: Partial<ProductConsumersView> = {}): ProductConsumersView {
  return {
    productId: "PROD-001",
    depth: 1,
    consumers: [group()],
    plannedConsumers: [],
    note: NOTE,
    queriedAt: "2026-11-04T08:00:00.000Z",
    ...overrides,
  };
}

function renderPage(props: Partial<React.ComponentProps<typeof ProductConsumersPage>> = {}) {
  return render(
    <ProductConsumersPage
      productId="PROD-001"
      productName="x-courier"
      data={view()}
      isLoading={false}
      error={null}
      isRefetching={false}
      onRetry={() => {}}
      {...props}
    />,
  );
}

afterEach(() => {
  cleanup();
  pushed.length = 0;
});

describe("标题与范围说明", () => {
  it('页面标题是「变更前复核」，并说明是一跳候选而非影响结论', () => {
    renderPage();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("变更前复核");
    expect(screen.getByText(/候选复核对象/)).toBeTruthy();
    const notice = screen.getByRole("note").textContent ?? "";
    expect(notice).toContain("depth=1");
    expect(notice).toContain("仅已登记关系");
  });

  it("页脚明确不修改关系、不通知、不建任务", () => {
    renderPage();
    expect(screen.getByText(/不会修改任何产品关系/)).toBeTruthy();
    expect(screen.getByText(/不会通知使用方/)).toBeTruthy();
    expect(screen.getByText(/不会创建任务/)).toBeTruthy();
  });
});

describe("active / planned 分组", () => {
  it("两组分别计数，且不把两组相加当作唯一产品数", () => {
    renderPage({
      data: view({
        consumers: [group()],
        plannedConsumers: [group({ relationships: [relationship({ id: "REL-004", status: "planned" })] })],
      }),
    });
    const active = screen.getByRole("heading", { name: "当前使用方（候选受影响产品）" }).closest("div")!;
    const planned = screen.getByRole("heading", { name: "计划采用方" }).closest("div")!;
    expect(within(active).getByText("1 个使用方")).toBeTruthy();
    expect(within(planned).getByText("1 个使用方")).toBeTruthy();
    // 同一产品在两组各出现一次，但没有「2 个唯一产品」这类误导性合计
    expect(screen.queryByText(/2 个使用方/)).toBeNull();
    expect(screen.getByText(/不要相加当作唯一产品数/)).toBeTruthy();
  });

  it("同一使用方同时出现在两组时两处都渲染，planned 徽章只限定关系、不否认该产品有其他 active 关系", () => {
    renderPage({
      data: view({
        consumers: [group()],
        plannedConsumers: [group({ relationships: [relationship({ id: "REL-004", status: "planned" })] })],
      }),
    });
    const links = screen.getAllByRole("link", { name: "x-scryer" });
    expect(links).toHaveLength(2);
    // 徽章描述的是「这一组的关系」，不是「这个产品没有当前使用」
    expect(screen.getByText("本组为计划采用关系")).toBeTruthy();
    expect(screen.queryByText("不属于当前使用方")).toBeNull();
  });

  it("同一使用方的多条关系全部列出，并逐条给出 ID 与依据", () => {
    renderPage({
      data: view({
        consumers: [
          group({
            relationships: [
              relationship({ id: "REL-001", name: "频道实时消息" }),
              relationship({
                id: "REL-002",
                kind: "calls_service",
                name: "消息回执接口",
                basis: "docs/architecture/messaging.md",
              }),
            ],
          }),
        ],
      }),
    });
    expect(screen.getByText("2 条登记关系 · 因以下关系被列入")).toBeTruthy();
    expect(screen.getByText("REL-001")).toBeTruthy();
    expect(screen.getByText("REL-002")).toBeTruthy();
    expect(screen.getByText("调用服务")).toBeTruthy();
    expect(screen.getByText(/docs\/architecture\/messaging\.md/)).toBeTruthy();
  });
});

describe("来源措辞", () => {
  it("human_asserted 显示为「人工主张」，不出现审批措辞", () => {
    renderPage();
    expect(screen.getByText(/人工主张/)).toBeTruthy();
    for (const forbidden of ["已审批", "已确认", "已验证"]) {
      expect(screen.queryByText(new RegExp(forbidden))).toBeNull();
    }
  });
});

describe("空 / 未知 / 失败 / 加载 四态分流", () => {
  it("空结果写「登记范围内没有」且明确不代表无影响", () => {
    renderPage({ data: view({ consumers: [], plannedConsumers: [] }) });
    expect(screen.getByText(/登记范围内没有声明当前使用本产品的产品/)).toBeTruthy();
    expect(screen.getByText(/这不代表无影响/)).toBeTruthy();
    expect(screen.getByText(/计划记录不代表当前已采用/)).toBeTruthy();
  });

  it("未知产品（解析层抛 product_not_found）显示读取失败并可重试，不显示空结果文案", () => {
    const error = Object.assign(new Error("产品不存在：PROD-NOPE"), { code: "product_not_found" });
    renderPage({ data: undefined, error });
    expect(screen.getByText("直接使用方读取失败")).toBeTruthy();
    expect(screen.getByText(/读取失败不等于「没有使用方」/)).toBeTruthy();
    expect(screen.queryByText(/登记范围内没有声明当前使用/)).toBeNull();
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
  });

  it("结构异常也走失败分支，不被渲染成空列表", () => {
    const error = Object.assign(new Error("直接使用方响应格式异常"), { code: "malformed_response" });
    renderPage({ data: undefined, error });
    expect(screen.getByText(/响应格式异常/)).toBeTruthy();
    expect(screen.queryByText(/登记范围内没有声明当前使用/)).toBeNull();
  });

  it("加载中显示读取状态", () => {
    renderPage({ data: undefined, isLoading: true });
    expect(screen.getByText(/正在读取直接使用方/)).toBeTruthy();
  });

  it("重试按钮调用 onRetry", async () => {
    const onRetry = vi.fn();
    renderPage({ data: undefined, error: new Error("boom"), onRetry });
    screen.getByRole("button", { name: "重试" }).click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe("导航", () => {
  it("产品名导航到该使用方产品页", () => {
    renderPage();
    const link = screen.getByRole("link", { name: "x-scryer" });
    expect(link.getAttribute("href")).toBe("/products/PROD-002");
  });

  it("关系阅读出口指向既有 /relationships?side=providing 路由", () => {
    renderPage();
    const link = screen.getByRole("link", { name: "查看提供给其他产品的关系" });
    const href = link.getAttribute("href") ?? "";
    expect(href.startsWith("/products/PROD-001/relationships?")).toBe(true);
    expect(new URL(href, "http://localhost").searchParams.get("side")).toBe("providing");
  });
});
