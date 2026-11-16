"use client";

/**
 * 产品资料（五列）表单纯逻辑 — US-456 / TASK-1332。
 *
 * 与 UI 分离的理由：这里决定「保存时到底发出什么」，最容易出错的地方不是渲染而是
 * 第三个字段被同一次提交擦掉、或空值没清空却看起来清空了。逐条可测：
 *
 * 1. **本质只有 description 一个来源**（AC2）：不引入 essence，也不自动生成；
 * 2. **三项资料在 metadata.profile 内，snake_case 键名**（与 GET 输出一致）：
 *    english_name / chinese_name / naming_rationale；
 * 3. **部分更新安全**：只有用户真正改过的子键才进请求体——这样服务端的嵌套合并
 *    不需要为新值承担「另一个字段恰好没传」的风险；同时未改动的字段绝不会被发成
 *    空串（那会把兄弟字段清掉一半语义）；
 * 4. **显式清空**：用户把有值字段删空 → 发空串（服务端语义即清空）；
 *    本来就是空、用户也没动 → 不发该键；
 * 5. **技术栈只读**：不在请求体里出现；权威来源是 ADR current。
 */

import type { ProductProfile, ProductProfileDirectoryEntry } from "@x-cartographer/shared";

/** Sheet 里的可编辑草稿（全部为字符串，便于受控输入） */
export interface ProfileDraft {
  english_name: string;
  chinese_name: string;
  naming_rationale: string;
  /** 本质：复用 description，不另存 */
  description: string;
}

export const PROFILE_FIELDS = ["english_name", "chinese_name", "naming_rationale"] as const;
export type ProfileField = (typeof PROFILE_FIELDS)[number];

export const PROFILE_FIELD_LABEL: Record<ProfileField, string> = {
  english_name: "英文名",
  chinese_name: "中文名",
  naming_rationale: "命名思路",
};

/** 从目录行初始化草稿：缺省一律空串（缺失 = 未填写，不做推断） */
export function draftFromEntry(entry: ProductProfileDirectoryEntry): ProfileDraft {
  const profile: ProductProfile = entry.profile ?? {};
  return {
    english_name: profile.english_name ?? "",
    chinese_name: profile.chinese_name ?? "",
    naming_rationale: profile.naming_rationale ?? "",
    description: entry.description ?? "",
  };
}

/** 字段是否将被清空：草稿为空且原先有值 */
function willClear(draft: string, original: string | undefined): boolean {
  return draft.trim() === "" && (original ?? "").trim() !== "";
}

/**
 * 构造 PATCH 请求体。
 *
 * 返回 `null` 表示没有任何改动——不发请求（避免无意义的 `updated_at` 抖动与
 * 并发修订变化）。返回体的外层遵循现有惯例（`metadata` 为 jsonb 透传结构），
 * 内层 `profile` 键名与 GET 输出保持一致。
 */
export function buildProfilePatch(
  draft: ProfileDraft,
  entry: ProductProfileDirectoryEntry,
): Record<string, unknown> | null {
  const original = draftFromEntry(entry);
  const profile: Record<string, string> = {};

  for (const field of PROFILE_FIELDS) {
    const next = draft[field];
    const prev = original[field];
    if (next === prev) continue;
    // 用户把字段删空 → 显式空串（服务端定义为清空）；
    // 本来就空且没动 → 不出现该键（不制造「清空一个从未填写的字段」的写入）
    if (willClear(next, prev) || next.trim() !== "") profile[field] = next.trim();
  }

  const patch: Record<string, unknown> = {};
  if (Object.keys(profile).length > 0) patch.metadata = { profile };

  // 本质：空 → 空串同样表示「清空描述」，与 profile 的清空语义一致
  const nextDescription = draft.description.trim();
  if (nextDescription !== original.description.trim()) patch.description = nextDescription;

  return Object.keys(patch).length > 0 ? patch : null;
}

/**
 * 校验：英文名不得用现有 `name` 冒充，也不得包含中日韩字符
 * （AC2「不能中文 name 冒充英文」——这里只拦明显违规，命名风格不做强判）。
 */
export function validateProfileDraft(draft: ProfileDraft): { english_name?: string } {
  const english = draft.english_name.trim();
  if (english && /[\u3400-\u9fff\uf900-\ufaff]/.test(english))
    return { english_name: "英文名不应包含中文；中文名请填在「中文名」字段" };
  if (english.length > 120) return { english_name: "英文名过长（≤120 字符）" };
  return {};
}

/** 列展示值：空 → 未填写 */
export function displayOrEmpty(value: string | undefined): { text: string; empty: boolean } {
  const trimmed = (value ?? "").trim();
  return trimmed ? { text: trimmed, empty: false } : { text: "未填写", empty: true };
}

/** 技术栈展示：空数组 → 未登记（区别于「未填写」：不是忘了填，而是架构上没登记） */
export function techStackDisplay(techStack: readonly string[] | undefined): {
  text: string;
  empty: boolean;
} {
  const items = (techStack ?? []).map((t) => t.trim()).filter(Boolean);
  return items.length ? { text: items.join("、"), empty: false } : { text: "未登记", empty: true };
}
