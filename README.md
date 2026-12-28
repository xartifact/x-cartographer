# X-Cartographer

**AI-Native 的研发需求与任务管理工具**：基于 LLM 将自然语言需求分析为结构化用户故事，以**故事地图**（Story Map）可视化规划，拆解为可执行任务，并贯穿研发全流程进行任务管理与版本（milestone）排期。

同时，X-Cartographer 面向 AI 代理开放：通过 **`xcart` CLI + 内置 Skills（SKILL.md）** 让 Claude Code、OpenCode、Cursor、Windsurf、Cline 等 coding agent 直接读取、拆解和推进需求与任务。

## 核心能力

- **故事地图规划**：用户故事地图（Patton 语义：Product / 用户活动 → 用户任务 → 用户故事 + 研发任务），可视化画布（@xyflow/react），支持拖拽/筛选/版本切片
- **任务拆解与排期**：故事拆解为研发任务，按里程碑（版本）排期，Roadmap 泳道视图
- **研发任务管理**：状态流（backlog→todo→in_progress→in_review→testing→done）、乐观锁防并发冲突、依赖拓扑、`next` 可执行任务推荐、状态历史
- **技术宪法（ADR 账本）**：把"怎么做"沉淀为可审计约束——架构原则（RFC 2119 强制力 MUST/SHOULD/MAY/MUST_NOT）、技术栈选型、系统模块目录。**仅追加账本**（除状态外不可变），当前态由 accepted 记录折叠而来，可按里程碑回溯历史架构；模块目录是独立一等实体（ADR 只引用、不定义）。关键设计：原则是**纯信息注入**，不拦截任何状态流转——它约束实现方式，不做审批门禁
- **面向 AI 集成**：REST API + API Token 认证、`xcart` CLI、**Agent Skills**、产品全景上下文导出（含技术宪法全文）；`xcart ctx <taskId>` 给出动工前的上下文切片（意图/结构/规矩/依赖），`xcart story info` / `task info` 按模块范围过滤出相关架构原则

## 技术栈与架构

| 层 | 选型 |
|---|---|
| 前端 | **Vite + React 19 + TanStack Router**（SPA，纯客户端）+ TanStack Query + Zustand |
| 后端 | **Hono Gateway**（Bun.serve），REST `/api/*`，Bearer Token 认证，prometheus `/metrics` |
| 存储 | PGlite（内嵌 PostgreSQL）/ PostgreSQL + **Drizzle ORM** |
| 类型事实源 | `packages/shared`（zod4 schema + 类型） |
| CLI | **`xcart`**（Bun，零依赖，嵌套子命令 + GNU flag） |
| 测试 | bun:test（后端）+ vitest（前端单测）+ Playwright（e2e） |
| 工具链 | oxlint / oxfmt |

> 早期基于 Next.js + tRPC 的方案已迁移到 Vite + Hono，见 `docs/design/migration-to-vite-hono.md`；整体架构见 `docs/design/x-cartographer-architecture.md`；技术宪法（ADR）模型与消费契约见 `docs/design/technical-constitution.md`，域划分（约束/工作/证据三空间）见 `docs/design/domain-model.md`。

## Monorepo 结构

```
x-cartographer/
├── apps/
│   ├── web/                  # Vite + React 19 + TanStack Router（SPA）
│   ├── server/               # Hono Gateway（@x-cartographer/gateway）
│   └── cli/                  # xcart CLI（@x-cartographer/cli）
├── packages/
│   ├── db/                   # Drizzle + PGlite/PostgreSQL + repositories
│   ├── shared/               # zod4 schema + 类型（唯一类型事实源）
│   └── ui/                   # Radix + Tailwind 组件库
├── skills/                   # Agent Skills（被 AI 集成：SKILL.md）
├── tests/                    # 根级专项测试
└── docs/design/              # 设计文档
```

## 快速开始

```bash
bun install

# 启动前端（Vite dev server）
bun run dev

# 启动后端 Gateway（默认 http://localhost:8787）
bun run dev:api

# 构建 / 类型检查 / lint / 测试
bun run build
bun run type-check
bun run lint
bun run test
```

## xcart CLI（面向脚本与 AI 代理）

`xcart` 是 X-Cartographer 的命令行接口，直接操作 Gateway REST API。

### 安装（终端用户：联网，无需 clone、无需 npm 账号）

**前置**：`bun`（运行时与打包器）、`git`（把 ref 解析成 commit）、`tar`（解包快照）。
Windows 建议在 WSL/Git Bash 下执行；`git`/`tar` 缺失时安装器会直接报错退出，不会半装。

安装器从 GitHub 取**指定 commit 的快照**，在临时目录里打包并自检，最后原子切换到目标前缀。
CLI 与 Skills 来自**同一个 commit**，可反复升级/回滚。

```bash
# 1) 抓取安装器到临时文件（不需要 clone 仓库）
INSTALLER="$(mktemp -t xcart-install).ts"
curl -fsSL https://raw.githubusercontent.com/xartifact/x-cartographer/feat/core/scripts/install-xcart.ts -o "$INSTALLER"

# 2) 安装默认分支最新提交（安装器自身会再把分支解析成 40 位 commit）
bun "$INSTALLER"

# 3) 固定到某个版本（分支 / tag / 40 位 commit 均可，都会被解析成 SHA 记入 manifest）
bun "$INSTALLER" --ref <sha|tag|branch>

# 4) 自定义前缀（默认 ~/.local/share/xcart/cli）
bun "$INSTALLER" --prefix "$HOME/.local/bin/xcart-cli"
```

安装完成后，让入口进 PATH（默认前缀时）：

```bash
# 方式 A：把安装器的 bin 目录加入 PATH
export PATH="$HOME/.local/share/xcart/cli/bin:$PATH"   # 建议写进 ~/.zshrc / ~/.bashrc

# 方式 B：链接到已在 PATH 中的 ~/.local/bin
ln -sf "$HOME/.local/share/xcart/cli/bin/xcart" "$HOME/.local/bin/xcart"

# 同步 Agent 用的 Skills（与 CLI 同 commit）
xcart skill install
```

> 若 PATH 上已有 `bun link` 的开发用 `xcart`，它会**先**命中。安装器只提示、不写穿该链接；
> 要么把上面的 bin 目录放到 PATH 更前面，要么自行移除开发链接。

#### 升级与回滚

```bash
# 升级到最新（重跑同一条命令即可；同 commit 重装是幂等的）
INSTALLER="$(mktemp -t xcart-install).ts"
curl -fsSL https://raw.githubusercontent.com/xartifact/x-cartographer/feat/core/scripts/install-xcart.ts -o "$INSTALLER"
bun "$INSTALLER"

# 固定/回滚到某个 commit（重新 --ref 旧 commit 即手动回滚）
bun "$INSTALLER" --ref <old-sha>

# 核对当前装的是哪个 commit
xcart --version                  # 纯文本：xcart <version>（既有脚本契约不变）
xcart --version --format json    # { version, commit, built_at, build_source }
```

回滚后建议再跑一次 `xcart skill install`，让 Skills 与 CLI 回到同一 commit。
任一步失败都不会破坏现有安装（新内容先落 staging，成功后才原子切换）。

安装布局（版本并存，可回滚）：

```
<prefix>/versions/<commit>/{xcart.js, build-manifest.json, skills/}
<prefix>/current        → versions/<commit>          # 唯一切换点（原子替换）
<prefix>/bin/xcart      → ../current/xcart.js        # 稳定入口，不随版本变化
```

`bin/xcart` **始终**指向 `../current/xcart.js`，切换版本只替换 `current`：
因此若切换中途失败，入口仍解析到旧版本，不会出现「命令报失败、入口却已换」的状态。
首次安装若 `current` 建不出来，入口也不会被创建。

- **失败保留旧版本**：下载/打包/自检任一步失败都不会动现有安装。
- **不碰你的配置**：安装器不读不写 `~/.config/xcart/*`，也不打印 token。
- **不覆盖开发链接**：若 PATH 上的 `xcart` 是 `bun link` 的开发符号链接，安装器只提示，
  不会写穿它（那会改动他人工作树）。

> **前置要求**：新 CLI 强制工作空间 scope，需要**支持 workspace 能力的 Gateway**
> （`GET /api/workspaces` 存在）。对旧网关它会明确报 `workspace_scope_unsupported`
> 并**拒绝降级**为无 scope 请求——这是隔离设计，不是故障。
> 部署 workspace 之前的旧板可继续使用既有冻结 CLI。

### 开发者安装（仓库内）

```bash
# 直接跑源码（不安装）
bun run --cwd apps/cli src/index.ts <command> ...

# 或链接为全局命令（仅开发机；全局命令即工作树源码，改动立即生效）
cd apps/cli && bun link

# 产出可分发单文件包到 apps/cli/dist
bun run apps/cli/scripts/pack.ts
```

> 不要把 `bun link` 当终端用户安装方式：那会让全局命令等于某人的未提交编辑。
> 无 `node_modules` 的干净 checkout 也能打包（构建时用 tsconfig override 把
> `@x-cartographer/shared` 指向本仓源码，无需 `pnpm install`）。

### 常用命令（脚本解析推荐加 `--format json`）

所有业务命令都在**工作空间**内执行（`--workspace` > `XCART_WORKSPACE_ID` > 配置文件）。
先发现并选择空间，再操作产品子树：

```bash
# 工作空间（免 scope）：发现、选择、确认当前
xcart workspace list                              # 全部空间 + 产品/族计数，* 标出当前选择
xcart workspace use <workspaceId>                 # 为当前 server 持久选择
xcart workspace current                           # 当前生效 scope 及来源（flag/env/config）

# 产品（需 scope；换空间只能走迁移，不能 update）
xcart product list --workspace <workspaceId>
xcart product info <productId> --workspace <workspaceId>
xcart product directory --workspace <workspaceId>  # 五列资料对比表

# 用户活动 / 故事 / 研发任务（均需 scope）
xcart activity list --product <productId> --workspace <workspaceId>
xcart story list --activity <activityId> --workspace <workspaceId>
xcart story create --activity <activityId> --title "..." --priority high --workspace <workspaceId>
xcart dev-task list --product <productId> --workspace <workspaceId>
xcart dev-task next --product <productId> --workspace <workspaceId>   # 下一个可执行任务
xcart dev-task claim <taskId> --reason "开始"                          # 原子认领；条件不符返回 409

# 状态流转必须带原因（写入 status history）
xcart dev-task status <taskId> in_review --reason "实现完成，待评审"
xcart story status <storyId> accepted --reason "验收通过"

# 技术宪法 / 总览 / 上下文
xcart adr current --product <productId> --workspace <workspaceId>
xcart overview --project <productId> --workspace <workspaceId>
xcart context export <productId> --workspace <workspaceId>
xcart trace story <storyId> --workspace <workspaceId>       # module 需再给 --product
xcart ctx <taskId> --workspace <workspaceId>

# 产品族与迁移（族始终需 scope）
xcart family list --workspace <workspaceId>
xcart transfer preflight <productId> --target <workspaceId> --workspace <workspaceId>

xcart skill install                               # 同步 Skills 到用户级 ~/.agents/skills
xcart --help
```

> 旧扁平入口（如 `xcart project ...`）已返回 **410**，请改用上表的现行命令。

**全局选项 / 环境变量**

| 项 | 说明 |
|---|---|
| `--server / -s <url>` | Gateway 地址（优先级最高） |
| `XCART_API_URL` | Gateway 地址（**低于配置文件**，见下方优先级说明） |
| `--token / -t <token>` 或 `XCART_API_TOKEN` | API Token（Gateway 启用认证时需要） |
| `--format / -f table\|json\|markdown` | 输出格式（脚本解析用 `json`） |


CLI 持久化配置使用 `~/.config/xcart/config.toml`（或 `$XDG_CONFIG_HOME/xcart/config.toml`）：

```toml
server = "https://x-cartographer.ts.xartifact.dev"
# token = "<gateway-token>"
```

**实际优先级（高 → 低）**：`--server` flag > `config.toml` 的 `server` > `XCART_API_URL` > `http://localhost:8787`。

注意这是**当前实现**的行为，与常见 12-Factor 直觉（env 高于文件）相反：
只要配置文件里写过 `server`，`XCART_API_URL` 就会被静默忽略。CI/临时脚本要指向别的
网关时，请显式传 `--server`。（如需改变该优先级属行为变更，需单独决策，不在安装改造范围内。）

已有 `~/.config/xcart/config`
的 `key=value` 配置会在首次运行新 CLI 时自动写出等价的 `config.toml`；旧文件保留以兼容旧 CLI。
完整命令树与语义见 `apps/cli/src/index.ts` 顶部用法说明，以及各 SKILL.md。

> 旧命令名 `xpm` 已更名为 `xcart`（旧代号 XPM = X Product Manager）。

## Agent Skills（被 AI 集成）

`skills/` 目录提供符合 [agentskills.io](https://agentskills.io) 标准的 SKILL.md，让 coding agent 学会使用 `xcart` CLI 操作产品：

| Skill | 作用 |
|---|---|
| `skills/xcart-project-overview/SKILL.md` | 查询项目/版本/全景上下文，供 LLM 评审规划 |
| `skills/xcart-story-breakdown/SKILL.md` | 活动/故事维护、需求拆分为故事、版本排期、影响模块标注 |
| `skills/xcart-task-management/SKILL.md` | 任务生命周期、`task next` 可执行任务、CAS 并发认领、统计与历史 |
| `skills/xcart-technical-constitution/SKILL.md` | 技术宪法：读取当前态/回溯演进历史、创建 ADR、维护模块目录 |

一键安装到用户级 Agent Skills 目录（`--dir` 可指定其他安装目录；仓库内 `.claude/skills` 与 `.agents/skills` 的项目技能直接链接到 `skills/` 源目录）：

```bash
xcart skill install                # 默认复制到用户级 ~/.agents/skills
xcart skill install --dir <path>   # 或复制到自定义目标目录（如 ~/.claude/skills）
```

- Skills **随 CLI 同 commit 分发**：安装器把 `skills/` 放进版本目录，`skill install`
  从包内读取（不再依赖「上溯仓库根」，因此安装后的 CLI 同样可用）。
- **升级 CLI 后请重跑 `xcart skill install`**：否则用户级副本仍是旧契约（例如缺少
  workspace scope 说明），Agent 会按旧方式调用并失败。命令回执里的 `updated_stale`
  会指出哪些副本与源不同。
- 若你手改过已安装的 skill，覆盖前会自动备份到 `<目标>/.xcart-backup/<时间戳>/`，
  备份路径在回执的 `backups` 字段里。

## 设计哲学

X-Cartographer 是**纯存储与协调层**，**不内置任何 LLM/AI 处理能力**。智能（需求分析、故事拆解、里程碑排期等）由**外部 Agent** 通过 `xcart` CLI + Skills 驱动，调用现有 `create / update / bulk-create` 命令把结果写回。

```
┌─────────────────────────┐
│  外部 AI Agent          │
│  (Claude Code / OpenCode │
│   / Cursor / 自建)      │
│  + xcart CLI + Skills   │
└────────────┬────────────┘
             │ xcart create / update / bulk-create
             ▼
┌─────────────────────────┐
│  X-Cartographer         │
│  REST + CLI             │
│  (纯数据/协调层)         │
└─────────────────────────┘
```

## 许可证

（按需补充）

## Docker 部署（x99）

参照 x-herald 形态：源码构建发布到 GHCR，`~/Docker/x-cartographer` 用 compose 部署，连接外部 PostgreSQL。

### CI 自动发布（GitHub Actions）

`.github/workflows/docker-build.yml`（参照 x-herald）：

- **build**：`ubuntu-latest` 构建 multi-arch（amd64/arm64）镜像并推送 `ghcr.io/xartifact/x-cartographer:{latest|alpha|branch|sha}`（build 需要 `packages: write` 权限）
- **deploy**：`runs-on: self-hosted`，由 x99 上的 runner 拉镜像 → `docker compose up -d` → 健康检查（容器内 `:8787/health`）
- **notify**：部署完成发 Discord 通知（`secrets.DISCORD_WEBHOOK`）

### 前置：x99 自托管 runner 授权（一次性，需 org admin）

x99-arch-server runner 注册在 **org 级 runner 组**（gitHubUrl 显示为 `x-llm-gateway` 仓库，实际是 org 共享）。runner 组默认只对部分仓库可见，**x-cartographer 未在可见列表**，导致 deploy job 无限 queued。

修复（任选其一）：

**UI**：GitHub → `xartifact` org → Settings → Actions → Runners → 找到 `x99-arch-server` 所在组 → Repository access → **Add repository** → 勾选 `x-cartographer` → Save。

**CLI**（需 `admin:org` scope）：
```bash
gh auth refresh -h github.com -s admin:org
# 查看 runner 组 id 与当前可见仓库
gh api orgs/xartifact/actions/runner-groups
# 把 x-cartographer 加入 Default 组（<gid> 替换为实际 id）
gh api -X POST orgs/xartifact/actions/runner-groups/<gid>/repositories \
  -H "Accept: application/vnd.github+json" -f repository_id=<repo_id>
```

同理，notify 用到的 `DISCORD_WEBHOOK` secret 需在 **x-cartographer 仓库**添加（org Settings → Secrets → Actions → 添加）。

### 手动部署（CI 未生效时的过渡方式）

```bash
# x99 上
mkdir -p ~/Docker/x-cartographer
# 从仓库拷贝 Dockerfile / docker-compose.yml / .env.example.x99 → .env（改 DB_*）
docker pull ghcr.io/xartifact/x-cartographer:latest
cd ~/Docker/x-cartographer && docker compose up -d
curl http://localhost:8787/health   # {"status":"ok"}
```

### 外部 PostgreSQL

复用 x99 共享 postgresql 实例（`postgresql-db-1`，Postgres 18，`example` 用户）。`.env` 配置 `DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD`，compose 拼成 `DATABASE_URL`。首次部署时 `ensureDb()` 自动跑 `TABLE_SQLS` 建表（drizzle 幂等 DDL），无需手动迁移。
