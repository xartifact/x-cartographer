# 工作空间迁移使用说明（CLI）

> 面向已有使用者与 Agent 的**操作迁移指引**：2026-11 起 CLI 的每条业务命令都必须在
> 一个工作空间（workspace）内执行。契约见 `docs/design/workspaces-implementation-contract.md`，
> 设计背景见 `docs/design/workspaces-and-product-families.md`。

## 1. 一句话变化

以前：`xcart product list` 直接返回全部产品。
现在：`xcart product list` **必须**知道自己属于哪个工作空间，否则**本地失败**（不发请求）。

失败长这样：

```
错误: xcart product list 需要工作空间 scope：本次调用没有 --workspace、也没有 XCART_WORKSPACE_ID、
配置里也没有为 http://localhost:8787 选过 workspace。
  fail-closed：不会返回跨空间数据，也不会按 product id 反推归属。三选一：
    --workspace <workspaceId>            仅本次调用
    XCART_WORKSPACE_ID=<workspaceId>     本次 shell
    xcart workspace use <workspaceId>    为当前 server 持久选择
  查看可用空间：xcart workspace list
```

这是**有意的**：隔离的意义是让 Agent 与脚本无法「顺手」读到别的空间的内容，所以没有「全部空间」回退，也不会从 product id 猜归属。

## 2. 三步迁移

```bash
# ① 发现可用空间（这一步不需要 scope）
xcart workspace list

# ② 为当前 server 选择默认空间（用户主动命令才会写配置）
xcart workspace use WS-001

# ③ 之后照常使用
xcart product list
xcart context export PROD-005 --format markdown
```

不想写配置的两种替代（优先级从高到低）：

| 方式 | 写法 | 适用 |
|---|---|---|
| 单次 flag | `xcart product list --workspace WS-001` | 脚本里一次性指定、CI |
| 环境变量 | `export XCART_WORKSPACE_ID=WS-001` | 一个 shell 会话内固定 |

优先级固定为 **`--workspace` > `XCART_WORKSPACE_ID` > 配置文件**。

## 3. 配置怎么存的

`~/.config/xcart/config.toml`（或 `$XDG_CONFIG_HOME/xcart/config.toml`）：

```toml
server = "http://gateway:8787"
token = "<token>"

[workspaces]
"http://gateway:8787" = "WS-001"
"http://100.80.110.125:8787" = "WS-000"
```

- 选择**按 server 分区键**保存。同一个 id 在另一个 gateway 上没有意义，所以**切 server 不会沿用旧选择**——换 server 后请重新 `workspace use`。
- 只有 `workspace use` / `workspace delete`（清理已删 id 的选择）会写这个文件；其他命令（包括失败路径）不会改动它。

## 4. 哪些命令不需要 scope

| 命令 | scope |
|---|---|
| `workspace list / info / create / use / current / rename / archive / restore / delete` | **免**（它们就是选择 scope 的地方） |
| `skill list / install`、`--help`、`--version` | 免（与业务数据无关） |
| 其他全部业务命令（product / activity / user-task / story / dev-task / milestone / module / adr / relation / status / trace / ctx / overview / context export） | **必需** |
| `family *`（产品族） | **必需**（族属于某个空间，不豁免） |

## 5. 旧网关会明确拒绝，不会降级

CLI 在发业务请求**之前**先做一次能力握手：`GET /api/workspaces`。

| 握手结果 | CLI 行为 |
|---|---|
| 200 + `WorkspaceJson[]`（每项含 `id`/`name`/`status`） | 支持，继续 |
| 404 / 200 + `null` / HTML / 形状不符 | 报 `workspace_scope_unsupported`，**终止**，不发任何业务请求 |

报错长这样：

```
错误: 网关 http://old-gateway:8787 不支持工作空间（GET /api/workspaces → 404）。
  这是版本不支持：本 CLI 强制 workspace 隔离，不会用「无 scope」请求绕过边界。
  请升级该网关到包含 workspaces 的版本，或改用支持 workspace 的 --server。
```

**为什么不「带 header 就当生效」**：旧网关会静默忽略未知 header 并照常返回全量数据（实测带不带 `X-Workspace-Id` 返回同样的 1.2MB / 27 个产品）。如果 CLI 不做握手，用户会以为自己在一个空间里工作，实际拿到的是全部空间的数据。

## 6. 归属变更：只能走迁移

```bash
# 预检（只读）：阻断项、完整闭包、关系全状态、依赖正反向、证据计数、资料
xcart transfer preflight PROD-014 --target WS-002

# 提交（单事务，失败回滚）：productIds 必须**显式等于完整闭包**，服务端不替你补
xcart transfer commit --products PROD-014,PROD-015 --target WS-002 [--family FAM-010]
```

- `product update` **不能**改空间归属：带 `--workspace-id` 会被本地拒绝（否则就绕过了闭包校验）。换空间只有 transfer 一条路。
- `--family` 省略或 `none` → 目标空间未归族（`familyId: null`）；原族留在源空间。
- 预检的 `allowed: false` 不装成成功：CLI 会逐条打印 `blockers`（含 code / message / 实体）。
- 预检的 scope 是**源空间**，目标只作为查询参数——CLI 不会为了读目标而临时切换全局选择。

## 7. 产品族（family）

```bash
xcart family list [--include-archived]         # 当前空间的族
xcart family create --name 生态 --note "备注"   # 归属空间取自 scope
xcart family add FAM-001 --product PROD-014    # 加入族（= product PATCH familyId）
xcart family remove --product PROD-014         # 移出族（familyId=null，永远允许）
xcart family archive FAM-001                   # 归档：保留成员与历史、禁止新增、可移出
xcart family delete FAM-001                    # 仅无成员的族
```

跨空间的族对当前空间表现为「不存在」（`产品族不存在: FAM-xxx`），不会透露它属于别处。

## 8. `context export` 的隔离保证

- 必须有一个 workspace；缺了直接失败（**不会**导出全部空间）。
- 只包含该空间的产品、活动、故事、任务、版本、ADR、关系、trace 与历史。
- 若服务端返回了不属于当前 scope 的产品（不该发生），CLI 会拒绝导出并在 stderr 说明，**不回显对端空间的信息**。

## 9. Agent / 脚本提示

```bash
# 显式给 scope，别依赖交互式选择
XCART_WORKSPACE_ID=WS-001 xcart dev-task next --project PROD-005 --format json

# 确认当前生效的 scope（含来源：flag / env / config）
xcart workspace current --format json
```

- 在 Agent 会话开始时先 `xcart workspace current`，明确自己是哪个空间，再干活。
- 不确定空间时 `xcart workspace list`（免 scope），不要靠猜 product 归属。
- 自动化脚本**建议**显式传 `--workspace` 或 `XCART_WORKSPACE_ID`：配置文件是用户级状态，换机器/换 server 时不可预期。

## 10. 生产环境注意（本轮实现期）

本轮改造期间，生产网关（`http://100.80.110.125:8787`）**尚未部署** workspace 能力。
全局 `xcart` 指向本仓库源码，因此它现在对生产网关会报 `workspace_scope_unsupported`——这是预期行为。

生产板读写请使用冻结的快照二进制（改造前版本，自动指向生产网关）：

```bash
~/.local/share/xcart-board/bin/xcart-board task next --project PROD-005
```

新 CLI **不会**加入「无 workspace 时兼容旧网关」的静默绕过：隔离必须 fail-closed。
待生产网关部署包含 workspaces 的版本后，直接使用 `xcart` 并按 §2 选择空间即可。
