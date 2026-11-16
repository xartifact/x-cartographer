// @vitest-environment jsdom
/**
 * 产品资料表单纯逻辑测试（US-456 / TASK-1332）。
 *
 * 这里钉住「保存时到底发什么」，因为最容易出的错不是渲染错误，而是
 * 兄弟字段被同一次提交擦掉、或空值没清空却看起来清空了。
 */
import { describe, expect, it } from "vitest";
import type { ProductProfileDirectoryEntry } from "@x-cartographer/shared";
import {
  buildProfilePatch,
  displayOrEmpty,
  draftFromEntry,
  techStackDisplay,
  validateProfileDraft,
} from "../product-profile-form";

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

describe("草稿初始化", () => {
  it("缺失字段一律空串，不做推断", () => {
    const draft = draftFromEntry(entry({ profile: {}, description: "" }));
    expect(draft).toEqual({
      english_name: "",
      chinese_name: "",
      naming_rationale: "",
      description: "",
    });
  });
});

describe("部分更新：只发改动过的键", () => {
  it("只改英文名时，请求体不含其他 profile 子键（兄弟字段由服务端合并保留）", () => {
    const current = entry();
    const draft = { ...draftFromEntry(current), english_name: "x-courier-next" };
    const patch = buildProfilePatch(draft, current);
    expect(patch).toEqual({ metadata: { profile: { english_name: "x-courier-next" } } });
  });

  it("只改中文名时不影响英文名与命名思路", () => {
    const current = entry();
    const patch = buildProfilePatch({ ...draftFromEntry(current), chinese_name: "快递员" }, current);
    expect(patch).toEqual({ metadata: { profile: { chinese_name: "快递员" } } });
  });

  it("同时改三项时一起提交", () => {
    const current = entry({ profile: {}, description: "" });
    const patch = buildProfilePatch(
      { english_name: "x-wand", chinese_name: "万得", naming_rationale: "取「权杖」", description: "" },
      current,
    );
    expect(patch).toEqual({
      metadata: {
        profile: { english_name: "x-wand", chinese_name: "万得", naming_rationale: "取「权杖」" },
      },
    });
  });

  it("无任何改动时返回 null（不发空写）", () => {
    const current = entry();
    expect(buildProfilePatch(draftFromEntry(current), current)).toBeNull();
  });
});

describe("显式清空", () => {
  it("把有值字段删空 → 发空串", () => {
    const current = entry();
    const patch = buildProfilePatch({ ...draftFromEntry(current), english_name: "" }, current);
    expect(patch).toEqual({ metadata: { profile: { english_name: "" } } });
  });

  it("本来就空且没动 → 不出现该键（不制造无意义清空）", () => {
    const current = entry({ profile: { chinese_name: "快递" } });
    const draft = { ...draftFromEntry(current), naming_rationale: "  " };
    expect(buildProfilePatch(draft, current)).toBeNull();
  });

  it("清空描述 → 发空串 description", () => {
    const current = entry();
    const patch = buildProfilePatch({ ...draftFromEntry(current), description: "" }, current);
    expect(patch).toEqual({ description: "" });
  });
});

describe("本质只来自 description", () => {
  it("请求体从不出现 essence 或 tech_stack 键", () => {
    const current = entry();
    const patch = buildProfilePatch(
      { english_name: "a", chinese_name: "b", naming_rationale: "c", description: "d" },
      current,
    );
    expect(JSON.stringify(patch)).not.toContain("essence");
    expect(JSON.stringify(patch)).not.toContain("tech_stack");
  });
});

describe("英文名校验", () => {
  it("英文名含中文时报错（不能拿中文冒充英文）", () => {
    const errors = validateProfileDraft({
      english_name: "万得",
      chinese_name: "",
      naming_rationale: "",
      description: "",
    });
    expect(errors.english_name).toContain("英文名");
  });

  it("纯英文名通过", () => {
    expect(
      validateProfileDraft({ english_name: "x-wand", chinese_name: "万得", naming_rationale: "", description: "" }),
    ).toEqual({});
  });
});

describe("展示值", () => {
  it("空 → 未填写；技术栈空 → 未登记（两种语义不同）", () => {
    expect(displayOrEmpty("")).toEqual({ text: "未填写", empty: true });
    expect(displayOrEmpty(undefined)).toEqual({ text: "未填写", empty: true });
    expect(displayOrEmpty(" x ")).toEqual({ text: "x", empty: false });
    expect(techStackDisplay([])).toEqual({ text: "未登记", empty: true });
    expect(techStackDisplay(["Bun", "Hono"])).toEqual({ text: "Bun、Hono", empty: false });
  });
});
