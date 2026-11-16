/**
 * 迁移选择的纯逻辑（可单测，不含 React）。
 *
 * 把「目标族」与「引用闭包」的判定从组件里拆出来，因为这两条最容易写错：
 * 1. 目标族为「未归族」时必须发送 `null`——发空串会被服务端当成族 id；
 * 2. 提交的产品集必须**显式等于**服务端给出的闭包，缺一个就是拆分迁移（会被拒），
 *    多一个则是替用户扩大了影响面（前端不允许）。
 */

export const FAMILY_NONE = '__none__';

/** UI 选择 → 请求体 familyId（`null` 是「未归族」的合法取值，不是缺失） */
export function safeFamilyId(selected: string): string | null {
  return selected === FAMILY_NONE || selected.length === 0 ? null : selected;
}

export interface ClosureSelection {
  /** 可提交（闭包被完整选中） */
  complete: boolean;
  /** 缺少的闭包成员（服务端闭包里有、用户没选） */
  missing: string[];
  /** 越界选择（用户选了闭包之外的产品） */
  extra: string[];
}

/** 比对用户选择与闭包 */
export function compareClosure(closure: readonly string[], selected: readonly string[]): ClosureSelection {
  const closureSet = new Set(closure);
  const selectedSet = new Set(selected);
  const missing = closure.filter((id) => !selectedSet.has(id));
  const extra = selected.filter((id) => !closureSet.has(id));
  return { complete: missing.length === 0 && extra.length === 0 && closure.length > 0, missing, extra };
}

/** 提交前的请求体（`productIds` 显式传入，服务端不代补） */
export function buildTransferBody(
  selected: readonly string[],
  targetWorkspaceId: string,
  familySelection: string,
): { productIds: string[]; targetWorkspaceId: string; familyId: string | null } {
  return {
    productIds: [...selected],
    targetWorkspaceId,
    familyId: safeFamilyId(familySelection),
  };
}
