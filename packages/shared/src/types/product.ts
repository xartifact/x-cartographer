/**
 * 产品（Product）类型定义 —— 原 Project 正名。
 * 产品是持续演进的需求载体，承载用户故事地图与发布线。
 * 见 docs/design/story-map-redesign.md §3.1。
 */

import { Timestamp, type Provenance } from "./common";
import { UserActivity } from "./user-activity";

/**
 * 产品接口
 */
export interface Product {
  provenance?: "human_asserted" | "agent_inferred" | "imported";
  /** 唯一标识符 */
  id: string;

  /** 产品名称 */
  name: string;

  /** 产品描述 */
  description?: string;

  /** 创建时间 */
  created_at: Timestamp;

  /** 更新时间 */
  updated_at: Timestamp;

  /** 用户活动列表（故事地图 backbone） */
  user_activities: UserActivity[];

  /** 产品元数据 */
  metadata: ProductMetadata;

  /** 产品设置 */
  settings: ProductSettings;

  /**
   * 内容 scope 归属（工作空间）。产品是既有子树里唯一的 scope 根，
   * 其余实体（活动/步骤/故事/任务/版本/ADR/模块）经真实父链继承。
   *
   * 迁移前的存量行可能为 null；运行期每条读路径都按 scope 过滤，
   * 因此 null 不会出现在任何空间的响应里。
   */
  workspace_id?: string | null;

  /** 主产品族（0 或 1 个）；null / 缺省 = 未归族（合法状态） */
  family_id?: string | null;

  /** 族名（只读展开，来自 `product_families.name`；未归族或族已删为 null） */
  family_name?: string | null;
}

/**
 * 产品元数据
 */
export interface ProductMetadata {
  /**
   * 技术栈（遗留扁平字符串数组）
   *
   * @deprecated 已由**技术宪法**取代：结构化选型请用 ADR 的 `tech_stack` changes
   * （`TechStackEntry`：id/layer/choice/version/rationale）→ `xcart adr current --product <id>`。
   * 本字段不做自动迁移——`"react": "19"` 这类扁平字符串**无法无损映射**到
   * `{ layer, choice, version }`，猜测映射会产生假数据（见 `docs/design/technical-constitution.md` §8）。
   * 新代码不要写入或读取本字段；写入侧请改用 ADR。
   */
  tech_stack: string[];

  /** 版本号 */
  version: string;

  /** 标签 */
  tags: string[];

  /** 总用户故事数 */
  total_stories?: number;

  /** 总研发任务数 */
  total_tasks?: number;

  /** 总估算工时 */
  total_estimation?: number;

  /**
   * 产品资料（可选，结构化）。
   *
   * 只承载「人工补充的命名资料」这三项：英文展示名、中文展示名、命名思路。
   * 刻意不包含「本质」——本质复用 `Product.description`（人工维护的产品定位），
   * 避免第二个事实源；也不包含技术栈（权威来源是 ADR current）。
   *
   * 缺失 = 未填写，不做任何自动推导；`Product.name` 仍是唯一展示名与引用身份。
   */
  profile?: ProductProfile;
}

/**
 * 产品资料（`metadata.profile`）。
 *
 * 全部字段可选：区分「未填写」与「填写为空」由写入端负责（显式空串表示清空）。
 */
export interface ProductProfile {
  /** 英文展示名（不得用含中文的 `name` 冒充） */
  english_name?: string;
  /** 中文展示名 */
  chinese_name?: string;
  /** 命名思路：为什么叫这个名字 */
  naming_rationale?: string;
}

/**
 * 产品目录视图的一行（GET /api/products/profile-directory）。
 *
 * 五列语义固定：英文名、中文名、命名思路、本质（`description`）、技术栈。
 * `tech_stack` 是**只读聚合**，来自该产品 ADR 生效折叠的当前技术栈；
 * 绝不回读已弃用的 `metadata.tech_stack`。
 */
export interface ProductProfileDirectoryEntry {
  id: string;
  /** 现有展示名（保留原有身份与引用语义） */
  name: string;
  /** 本质列来源；空串表示未填写 */
  description: string;
  profile: ProductProfile;
  /** 生效技术栈（ADR current）；空数组表示未登记 */
  tech_stack: string[];
}

/**
 * 产品设置
 */
export interface ProductSettings {
  /** 自动保存 */
  auto_save: boolean;

  /** 显示偏好 */
  display_preferences: DisplayPreferences;

  /** 源代码工作空间绝对路径 */
  workspace_dir?: string;
}

/**
 * 显示偏好
 */
export interface DisplayPreferences {
  /** 显示优先级颜色 */
  show_priority_colors: boolean;

  /** 显示估算 */
  show_estimation: boolean;

  /** 默认视图 */
  default_view: "map" | "list" | "kanban";
}

/**
 * 产品创建 DTO
 */
export interface CreateProductDTO {
  name: string;
  description?: string;
  tech_stack?: string[];
  workspace_dir?: string;
  provenance?: Provenance;
  /** 可选产品资料（英文名 / 中文名 / 命名思路） */
  profile?: ProductProfile;
  /** 内容 scope：必须与本请求 header 的 workspace 一致 */
  workspace_id?: string;
  /** 主产品族：必须属同一空间且 active（未归族则不传） */
  family_id?: string | null;
}

/**
 * 产品更新 DTO
 */
export interface UpdateProductDTO {
  name?: string;
  description?: string;
  settings?: Partial<ProductSettings>;
  metadata?: Partial<ProductMetadata>;
  user_activities?: UserActivity[];
  /**
   * 主产品族；`null` = 显式移出族（合法）。
   *
   * **不含 workspace 变更**：换空间只能走迁移预检/提交，
   * 否则会绕过闭包校验，把跨空间引用留在原地。
   */
  family_id?: string | null;
}
