/**
 * Postgres 错误码读取（驱动错误可能被 drizzle 包一层 `cause`）。
 *
 * 单独成文件是因为两处都需要：关系写入的重复键（23505）与产品删除的
 * 引用拒绝（23503 / 23001）。放在任一仓库里会让另一侧跨模块 import 实现细节。
 *
 * **RESTRICT 拒绝有两个真实码**，不能只认一个（2026-10-30 真实 PG 18 复测）：
 * - `23503 foreign_key_violation`：外键用 NO ACTION（默认）时，在语句结束时校验；
 * - `23001 restrict_violation`：外键显式声明 `ON DELETE RESTRICT` 时，立即校验。
 * PGlite 对两者都报 23503，PostgreSQL 对 RESTRICT 报 23001——只捕获一个就会在
 * 另一种驱动上退化成 500。判定「是否由外键引用导致」其余依据见调用方回读。
 */
export const FOREIGN_KEY_VIOLATION = "23503";
export const RESTRICT_VIOLATION = "23001";

export function pgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  if ("code" in err && typeof err.code === "string") return err.code;
  if ("cause" in err) return pgErrorCode(err.cause);
  return undefined;
}
