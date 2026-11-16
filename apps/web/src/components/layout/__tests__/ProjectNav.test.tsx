// @vitest-environment jsdom
/**
 * 产品内导航「产品协作」组的发现性测试（TASK-1224）。
 *
 * 背景缺陷：`defaultProjectNavItems` 里配置了「协作关系」，但渲染时按 `group.ids`
 * 白名单过滤，未列入任何组的项根本不会被渲染——入口配置存在但用户点不到。
 * 因此这里不直接访问 URL，而是从产品页渲染真实 ProjectNav，断言：
 * - 该组同时包含「协作关系」与「变更复核」两个入口；
 * - 两项的 href 都指向本产品；
 * - 当前页面对应项被选中（select 的 value），换页后选中随之改变。
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

let currentPath = "/products/PROD-001";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, ...rest }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
  useLocation: () => ({ pathname: currentPath }),
  useNavigate: () => () => {},
}));

// vi.mock 被提升，静态 import 即拿到桩模块
import { ProjectNav } from "../ProjectNav";

function renderNav() {
  return render(<ProjectNav projectId="PROD-001" projectName="x-courier" />);
}

// 每个用例后卸载：否则前一个用例的 DOM 残留，getByRole 会命中多个同名 select
afterEach(() => {
  cleanup();
  currentPath = "/products/PROD-001";
});

describe("产品协作组：两个入口都可发现", () => {
  it("组内同时提供「协作关系」与「变更复核」，且都指向本产品", () => {
    renderNav();
    const group = screen.getByRole("combobox", { name: "产品协作" });
    const options = Array.from(group.querySelectorAll("option"))
      .map((o) => ({ value: o.value, label: o.textContent }))
      .filter((o) => o.value);

    expect(options).toEqual([
      { value: "/products/PROD-001/relationships", label: "协作关系" },
      { value: "/products/PROD-001/consumers", label: "变更复核" },
    ]);
  });

  it("协作关系页面：组内选中协作关系（旧配置项不再静默丢失）", () => {
    currentPath = "/products/PROD-001/relationships";
    renderNav();
    const group = screen.getByRole("combobox", { name: "产品协作" }) as HTMLSelectElement;
    expect(group.value).toBe("/products/PROD-001/relationships");
  });

  it("变更复核页面：组内选中变更复核", () => {
    currentPath = "/products/PROD-001/consumers";
    renderNav();
    const group = screen.getByRole("combobox", { name: "产品协作" }) as HTMLSelectElement;
    expect(group.value).toBe("/products/PROD-001/consumers");
  });

  it("两个入口前缀不同，不会互相串选中", () => {
    currentPath = "/products/PROD-001/consumers";
    renderNav();
    const group = screen.getByRole("combobox", { name: "产品协作" }) as HTMLSelectElement;
    expect(group.value).not.toBe("/products/PROD-001/relationships");
  });

  it("产品页（概览）时该组无选中项，但入口仍可见", () => {
    renderNav();
    const group = screen.getByRole("combobox", { name: "产品协作" }) as HTMLSelectElement;
    expect(group.value).toBe("");
    expect(group.querySelectorAll("option[value]")).toHaveLength(3);
  });
});
