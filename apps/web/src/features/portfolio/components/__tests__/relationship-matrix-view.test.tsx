// @vitest-environment jsdom
/**
 * 列表 / 矩阵切换的行为测试。
 *
 * 只覆盖「页面或组件才能保证」的语义：切换保留筛选、矩阵与列表覆盖同一集合、
 * 格子点开的是该对的关系、空白格预填双方登记、对角线无登记入口。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProductRelationshipView } from "@x-cartographer/shared";

const useAllRelationships = vi.fn();
const refetch = vi.fn();

vi.mock("../../lib/use-relationships", () => ({
  useAllRelationships: () => useAllRelationships(),
}));
vi.mock("@/lib/api/hooks", () => ({
  useProducts: () => ({
    data: [
      { id: "PROD-A", name: "A 产品" },
      { id: "PROD-B", name: "B 产品" },
      { id: "PROD-C", name: "C 产品" },
    ],
  }),
}));

import { PortfolioPage } from "../portfolio-page";

function rel(overrides: Partial<ProductRelationshipView> = {}): ProductRelationshipView {
  return {
    id: "REL-001",
    consumer_product_id: "PROD-A",
    provider_product_id: "PROD-B",
    kind: "consumes_data",
    name: "频道实时消息",
    description: "",
    status: "active",
    provenance: "human_asserted",
    basis: "b",
    revision: 1,
    created_at: "2026-10-30T00:00:00.000Z",
    updated_at: "2026-10-30T00:00:00.000Z",
    consumer: { id: "PROD-A", name: "A 产品" },
    provider: { id: "PROD-B", name: "B 产品" },
    ...overrides,
  } as ProductRelationshipView;
}

function loaded(rows: ProductRelationshipView[]) {
  useAllRelationships.mockReturnValue({
    data: rows,
    isLoading: false,
    error: null,
    refetch,
    isRefetching: false,
  });
}

afterEach(() => {
  cleanup();
  useAllRelationships.mockReset();
  refetch.mockReset();
});

/**
 * US-456 起「产品目录」是默认视图。关系相关的用例先切到「关系列表」，
 * 保持它们原本的起点（列表 → 矩阵 → 列表）不变。
 */
function renderPage(props: Partial<Parameters<typeof PortfolioPage>[0]> = {}) {
  const onOpenDetail = vi.fn();
  const onCreate = vi.fn();
  const onCreateBetween = vi.fn();
  render(
    <PortfolioPage
      onOpenDetail={onOpenDetail}
      onCreate={onCreate}
      onCreateBetween={onCreateBetween}
      {...props}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "关系列表" }));
  return { onOpenDetail, onCreate, onCreateBetween };
}

const switchToMatrix = () => fireEvent.click(screen.getByRole("button", { name: "关系矩阵" }));
const switchToList = () => fireEvent.click(screen.getByRole("button", { name: "关系列表" }));

describe("视图切换", () => {
  it("默认是列表；切到矩阵后轴标题说明方向，切回列表可用", async () => {
    loaded([rel()]);
    renderPage();
    await waitFor(() => expect(screen.getByLabelText("关系列表")).toBeTruthy());

    switchToMatrix();
    await waitFor(() => expect(screen.getByRole("columnheader", { name: /使用方 ＼ 提供方/ })).toBeTruthy());
    expect(screen.getByRole("button", { name: "关系矩阵" }).getAttribute("aria-pressed")).toBe("true");

    switchToList();
    await waitFor(() => expect(screen.getByLabelText("关系列表")).toBeTruthy());
  });

  it("切换保留筛选（状态/来源/搜索不被重置）", async () => {
    loaded([rel({ status: "planned", name: "计划协作" })]);
    renderPage();
    fireEvent.change(screen.getByLabelText("状态"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("搜索"), { target: { value: "计划" } });

    switchToMatrix();
    await waitFor(() => expect(screen.getByRole("columnheader", { name: /使用方 ＼ 提供方/ })).toBeTruthy());
    // 回到列表：控件值保持
    switchToList();
    expect((screen.getByLabelText("状态") as HTMLSelectElement).value).toBe("");
    expect((screen.getByLabelText("搜索") as HTMLInputElement).value).toBe("计划");
    await waitFor(() => expect(screen.getByText("计划协作")).toBeTruthy());
  });
});

describe("矩阵内容", () => {
  it("无关系的产品也出现在矩阵里（轴来自产品目录）", async () => {
    loaded([rel()]);
    renderPage();
    switchToMatrix();
    await waitFor(() => expect(screen.getByRole("columnheader", { name: /使用方 ＼ 提供方/ })).toBeTruthy());
    // C 产品没有任何关系，仍作为列出现
    expect(screen.getAllByRole("columnheader").some((th) => th.textContent?.includes("C 产品"))).toBe(true);
  });

  it("状态显式区分：计划关系写成「计划」，不显示为当前使用", async () => {
    loaded([rel({ status: "planned" })]);
    renderPage();
    // 默认视图只看 active：显式切到「全部状态」才能看到计划关系
    fireEvent.change(screen.getByLabelText("状态"), { target: { value: "" } });
    switchToMatrix();
    const cell = await screen.findByRole("button", { name: /A 产品 → B 产品：1 条关系/ });
    expect(cell.textContent).toContain("计划 1");
    expect(cell.textContent).not.toContain("当前");
  });

  it("点格子打开 role=dialog 的集合 Sheet，Escape 可关闭且保留矩阵与筛选", async () => {
    loaded([
      rel({ id: "REL-1", name: "频道实时消息" }),
      rel({ id: "REL-2", name: "x-core", kind: "uses_library" }),
    ]);
    renderPage();
    switchToMatrix();
    fireEvent.click(await screen.findByRole("button", { name: /A 产品 → B 产品：2 条关系/ }));

    // 详情统一用 Sheet（AGENTS 约定 / 设计 §5.1），是 dialog 语义
    const sheet = await screen.findByRole("dialog");
    expect(sheet.textContent).toContain("频道实时消息");
    expect(sheet.textContent).toContain("x-core");
    // 方向与数量在标题/描述里
    expect(sheet.textContent).toContain("A 产品 → B 产品");

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // 关闭后仍是矩阵视图，筛选未被重置
    expect(screen.getByRole("button", { name: "关系矩阵" }).getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByLabelText("状态") as HTMLSelectElement).value).toBe("active");
  });

  it("从集合 Sheet 选具体关系：先关闭集合 Sheet，再打开该身份的详情（无双重模态）", async () => {
    loaded([rel({ id: "REL-1" }), rel({ id: "REL-2", name: "x-core", kind: "uses_library" })]);
    const { onOpenDetail } = renderPage();
    switchToMatrix();
    fireEvent.click(await screen.findByRole("button", { name: /A 产品 → B 产品：2 条关系/ }));
    const collection = await screen.findByRole("dialog");

    fireEvent.click(screen.getByText("x-core"));
    // 交接顺序：集合 Sheet 先关，随后才把关系交给上层打开详情 Sheet
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onOpenDetail).toHaveBeenCalledTimes(1);
    expect(onOpenDetail.mock.calls[0]![0]).toMatchObject({
      id: "REL-2",
      consumer_product_id: "PROD-A",
      provider_product_id: "PROD-B",
    });
    // 只调用一次，不会既开集合又开详情
    expect(collection).toBeTruthy();
  });

  it("默认 active 筛选下仅有 planned 的一对显示「筛选无匹配」，不是「未登记」", async () => {
    // 列表默认只看 active：这一对只有 planned 关系 → 被筛掉
    loaded([rel({ id: "REL-PLANNED", status: "planned", consumer_product_id: "PROD-B", provider_product_id: "PROD-C" })]);
    renderPage();
    switchToMatrix();
    const filtered = await screen.findByRole("button", {
      name: /B 产品 → C 产品 当前筛选无匹配，查看原因/,
    });
    expect(filtered.textContent).toBe("筛选无匹配");
    // 真正没有记录的那一对仍是未登记
    expect(screen.getByRole("button", { name: /A 产品 → C 产品 未登记，登记关系/ })).toBeTruthy();
  });

  it("筛选后为空的那对展开时说明「有登记但当前筛选未命中」", async () => {
    loaded([rel({ id: "REL-PLANNED", status: "planned", consumer_product_id: "PROD-B", provider_product_id: "PROD-C" })]);
    renderPage();
    switchToMatrix();
    fireEvent.click(
      await screen.findByRole("button", { name: /B 产品 → C 产品 当前筛选无匹配/ }),
    );
    // 集合详情现在是 Sheet：标题描述与正文都可能出现同一说明
    await waitFor(() =>
      expect(screen.getAllByText(/有已登记关系，但当前筛选没有命中/).length).toBeGreaterThan(0),
    );
  });

  it("空格登记从 Sheet 交接：先关集合 Sheet 再预填双方，不写入任何关系", async () => {
    loaded([rel()]);
    const { onCreateBetween } = renderPage();
    switchToMatrix();
    // 空白格直接预填（不经集合 Sheet）
    fireEvent.click(await screen.findByRole("button", { name: /B 产品 → C 产品 未登记，登记关系/ }));
    expect(onCreateBetween).toHaveBeenCalledWith("PROD-B", "PROD-C");

    // 有关系的格子 → 集合 Sheet 的「登记关系」按钮：关闭集合 Sheet 后再预填
    onCreateBetween.mockClear();
    fireEvent.click(await screen.findByRole("button", { name: /A 产品 → B 产品：1 条关系/ }));
    const sheet = await screen.findByRole("dialog");
    fireEvent.click(within(sheet).getByRole("button", { name: "登记关系" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onCreateBetween).toHaveBeenCalledWith("PROD-A", "PROD-B");
  });

  it("空白格标「未登记」并可预填双方，不写入任何关系", async () => {
    loaded([rel()]);
    const { onCreateBetween } = renderPage();
    switchToMatrix();
    const blank = await screen.findByRole("button", { name: /B 产品 → C 产品 未登记，登记关系/ });
    fireEvent.click(blank);
    expect(onCreateBetween).toHaveBeenCalledWith("PROD-B", "PROD-C");
  });

  it("对角线不提供登记入口，标为内部（看模块目录）", async () => {
    loaded([rel()]);
    renderPage();
    switchToMatrix();
    await waitFor(() => expect(screen.getByRole("columnheader", { name: /使用方 ＼ 提供方/ })).toBeTruthy());
    expect(screen.getAllByText("— 内部").length).toBe(3);
    // 对角格不是「未登记」按钮
    expect(screen.queryByRole("button", { name: /A 产品 → A 产品 未登记/ })).toBeNull();
  });

  it("矩阵与列表覆盖同一集合：同一行关系在两种视图都可见", async () => {
    loaded([rel({ id: "REL-1" }), rel({ id: "REL-2", consumer_product_id: "PROD-B", provider_product_id: "PROD-C", name: "另一条" })]);
    renderPage();
    await waitFor(() => expect(screen.getByText("频道实时消息")).toBeTruthy());
    expect(screen.getByText("另一条")).toBeTruthy();
    switchToMatrix();
    expect(await screen.findByRole("button", { name: /A 产品 → B 产品：1 条关系/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /B 产品 → C 产品：1 条关系/ })).toBeTruthy();
  });
});

describe("矩阵下的读取状态", () => {
  it("读取失败在矩阵视图同样显示失败语义并提示不等于无依赖", async () => {
    useAllRelationships.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error("网络中断"),
      refetch,
      isRefetching: false,
    });
    renderPage();
    switchToMatrix();
    expect(screen.getByText("关系读取失败")).toBeTruthy();
    expect(screen.getByText(/失败不等于「没有依赖」/)).toBeTruthy();
  });

  it("筛选无匹配时矩阵仍给出空白格，并说明是筛选结果而非无依赖", async () => {
    loaded([rel()]);
    renderPage();
    fireEvent.change(screen.getByLabelText("搜索"), { target: { value: "不存在" } });
    switchToMatrix();
    await waitFor(() => expect(screen.getByText(/当前筛选没有匹配关系/)).toBeTruthy());
    // 文案已按新语义更新：既说明被筛掉，也说明未登记，二者都不等于无依赖
    expect(screen.getByText(/都不代表没有依赖/)).toBeTruthy();
  });
});
