# NavMini Issues 分析与解决方案

- 查询日期：2026-12-26
- 仓库：`2931421732/mysql_tools`（GitHub）、`hgy_imust/mysql_tools`（Gitee）
- 查询结果：GitHub 共 **3 个 open issue**；Gitee Issues API 返回 **0 条**
- 当前代码基线：`f439be4` / `v0.13.0`

| Issue | 标题 | 类型 | 优先级 | 建议 |
|---|---|---|---|---|
| [#1](https://github.com/2931421732/mysql_tools/issues/1) | connection is already closed | 稳定性 Bug | **P0** | 先修复；共享 Session 需要真正的健康检查和强制重建机制 |
| [#2](https://github.com/2931421732/mysql_tools/issues/2) | right-clicking | 新建连接 UX | **P1** | 新建连接弹窗增加「加载数据库 / 选择默认数据库」 |
| [#3](https://github.com/2931421732/mysql_tools/issues/3) | ai model Suggest | 架构建议 | **P2** | 用 Eino 做 PoC，分阶段引入工具调用，不建议直接重写 |

建议实施顺序：**#1 → #2 → #3**。  
#1 会造成表数据无法刷新，直接影响可用性；#2 是一个低成本、高感知的交互修复；#3 是方向性建议，不应阻塞前两个修复的发布。

---

## Issue #1：`connection is already closed`

原 issue 描述：

> The error "connection is already closed" appears primarily when performing a table query, and the session cannot be dropped and reconnected. The issue can be reliably reproduced with the VPN active.

### 1. 问题现象

- 打开表、翻页、刷新表数据时出现 `connection is already closed`；
- 出现后无法自动恢复，继续查询仍然失败；
- VPN 切换、休眠唤醒、锁屏等导致网络中断的场景可以稳定复现；
- 不只是单个查询页，连接树、其他表页、AI 也可能一起失效（因为它们共用同一个 MySQL Session）。

### 2. 根因分析（代码级）

当前 Session 共享和管理机制有三个缺口：

1. **共享 Session 没有健康检查**
   - `internal/mysqlx/session.go:73` 的 `Manager.acquire()` 只判断 `Session.closed` 标志，不检查底层 MySQL 连接是否还活着；
   - `Manager.Open()` / `open()` 会直接复用 `byConn[conn.ID]` 中已有的 Session；
   - `Session` 内部固定持有单个 `*sql.Conn`（`max_open_conns=1`），VPN 断线后这个 socket 已失效，但 Session 对象还在。

2. **前端重试拿到的仍是同一个坏 Session**
   - `web/js/app.js:184` 的 `isStaleSession()` 用错误文案匹配 `connection is already closed`；
   - `web/js/app.js:192` 的 `withTabSession()` 只清空当前 tab 的 `sessionId`，然后调用 `/api/session/open` 重试；
   - `/api/session/open` 经过 `Manager.Open()` 又再次 `acquire(conn.ID)`，返回同一个已经失效的共享 Session；
   - 结果就是「清空 sessionId → 重新 open → 同一个死连接 → 再失败」。

3. **引用计数机制阻止旧 Session 被强制丢弃**
   - `Manager.Close()`（`internal/mysqlx/session.go:278`）只做 `refs--`，只要还有其他 tab/tree/ai 引用，就不会真正关闭底层连接；
   - `Session.Close()`（`internal/mysqlx/session.go:342`）才会关闭资源；
   - 因此“session cannot be dropped and reconnected”不是提示问题，而是当前 API 没有提供「强制废弃整个共享 Session」的能力。

本质上是：**一个网络故障导致共享的数据库连接失效，但系统没有把这个 Session 失效，也没有从管理器里移除它，后续所有请求都继续命中同一个坏连接。**

### 3. 推荐解决方案

#### 3.1 后端：把「会话失效」变成可识别、可强制重建的状态

**A. 增加稳定的错误分类**

在 Session 方法或统一执行包装层处理 driver 错误，把以下错误归类为 `DB_CONN_LOST`：

- `driver.ErrBadConn`
- `mysql.ErrInvalidConn`
- `net.OpError`
- `io.EOF`
- `connection reset by peer` / `broken pipe`
- `use of closed network connection`
- `connection is already closed`
- context timeout / 网络读超时

API 返回：

```json
{
  "code": "DB_CONN_LOST",
  "error": "MySQL connection lost"
}
```

不要让前端继续依赖英文错误文案匹配；`isStaleSession()` 可以保留旧的 fallback，但新增 `code` 判断。

**B. 增加 Manager 级别的强制失效/重连能力**

建议新增以下内部能力（具体命名可按项目风格调整）：

```go
func (m *Manager) InvalidateByConn(connID string) // 强制移除 byConn 映射
func (m *Manager) Reconnect(connID string) (*Session, error)
```

要求：

- `Reconnect` 在一个 connection 维度上做了 singleflight；
- 先把旧 Session 从 `byConn` / `sessions` 中移除并关闭底层连接，不管 `refs` 是多少；
- 然后重新创建新的 Session；
- 旧 Session 上的在途请求取消；
- 新 Session 有新的 Session ID（或递增 epoch），避免旧客户端继续使用坏 ID；
- 对并发重连只建立一个新连接，其他失败请求复用这次重连结果。

也可以新增接口：

```text
POST /api/session/reconnect
{ "connectionId": "..." }
```

由它完成「废弃旧 Session + 创建新 Session」，而不是让前端继续调用普通的 `/api/session/open`。

**C. 复用已有 Session 前做短健康检查**

- `Manager.open()` 命中共享 Session 时，对空闲超过阈值（例如 30 秒）的 Session 执行一次短 `PingContext`（1~2 秒超时）；
- Ping 失败就强制废弃并重新连接；
- 不建议每次 API 都无条件 Ping，会增加每个表的查询延迟；优先在空闲复用、错误恢复和 VPN/网络状态变化时检查。

**D. 防止无限重试和执行未完成的写操作**

- 自动重试只适用于幂等读操作：`/api/rows`、`/api/table`、`/api/objects`、`/api/databases`、`/api/ai/context` 等；
- `INSERT / UPDATE / DELETE / ALTER / DROP` 不能因为网络错误就盲目重放：连接断开时写操作可能已经在 MySQL 执行成功，客户端只是没有收到响应；
- 写操作遇到 `DB_CONN_LOST` 时提示：**连接中断，请刷新确认结果后再决定是否重试**；
- 读请求最多重连 2 次，失败后停止并显示“重连失败”。

#### 3.2 前端：当前 tab 触发，所有引用一起失效

当前 `withTabSession()` 的修复思路不够，需要改成：

1. 第一次请求返回 `DB_CONN_LOST` / `SESSION_EXPIRED`；
2. 调用新的重连接口，而不是直接清空 `tab.sessionId` 后调用普通 open；
3. 收到新 Session 后，替换同一连接下所有持有旧 Session 的引用：
   - 每个 query/table tab 的 `sessionId`；
   - 连接树 `connState(connId).sessionId`；
   - AI 面板持有的 Session；
4. 清除连接树的对象缓存、表详情缓存（网络切换后可能已过期）；
5. 重新加载当前表 / 当前分页 / 当前筛选；
6. 重连期间在表界面显示「连接已断开，正在重连…」，不要只弹一个错误 toast。

可以维护一个 `connectionSessionChanged(connId, oldID, newID)` 的事件，所有持有 Session 的模块监听并更新自己的引用。  
对同一个连接只有一个重连 Promise，避免多个 tab 同时触发重复重连。

#### 3.3 UI 增加显式「重新连接」

虽然自动重连是主方案，也建议在：

- 错误提示 / 状态栏；
- 已连接数据源右键菜单；
- 连接节点的重连图标；

提供「重新连接」入口。手动点击走同一个 `Reconnect` 流程，确保出现异常时用户有退路。

### 4. 涉及文件

| 文件 | 改动 |
|---|---|
| `internal/mysqlx/session.go` | 健康检查、强制失效、singleflight 重连、按 connection 管理 generation/epoch |
| `internal/server/api.go` | 新增 `/api/session/reconnect`、稳定错误码、写/读重连策略 |
| `internal/server/server.go` | 注册路由 |
| `web/js/app.js` | `withTabSession` 重连、缓存清理、所有 tab 引用更新、重连状态提示 |
| `internal/mysqlx/session_test.go` 或新增测试 | 失效 Session、并发重连、引用计数、不会重放写操作 |

### 5. 验收标准

- [ ] 模拟 MySQL TCP 连接断开（如管理连接执行 `KILL <thread_id>` 或 TCP proxy 断流）后，第一次表数据请求自动重连并成功返回，不需要用户关闭 App；
- [ ] VPN 切换 / 休眠唤醒后，表数据能恢复到正常分页和筛选；
- [ ] `/api/session/open` 不会返回已经失效的共享 Session；
- [ ] 多 tab 共享同一个 Session 时，其中一个 tab 触发重连，其他 tab 获取到新 Session，不再一起失败；
- [ ] 重连期间不会出现无限请求循环；最多 2 次读重试；
- [ ] 写操作断线不会自动重放，并给出明确提示；
- [ ] 原有 SSH / 连接超时 / `session` 过期测试不回归。

### 6. 工作量建议

- 后端强制失效 + 重连 + 错误分类：约 **1 天**
- 前端引用更新 + 用户提示：约 **0.5 天**
- 自动化测试 + VPN/KILL 手工回归：约 **0.5 天**

---

## Issue #2：右键新建连接时无法选择数据库

原 issue 描述：

> When right-clicking to add a new connection, the database cannot be selected, which needs to be optimized.

### 1. 当前行为

新建连接弹窗中的「默认数据库」只是一个普通文本输入框：

- `web/js/app.js:3096`：

```js
const database = h('input', { class: 'input', value: draft.database,
  placeholder: '可选，默认数据库' });
```

用户必须先知道数据库名并手输，不能从当前 MySQL 服务器的数据库列表中选择。

而现有「测试连接」接口：

- `internal/server/api.go:116` 的 `handleTestConnection()`
- 只返回 MySQL 版本、hostname、延迟，不返回数据库列表；
- 因此前端也没有数据可渲染成下拉框。

### 2. 推荐解决方案

#### 2.1 后端增加「按连接参数读取数据库列表」接口

新增：

```text
POST /api/connections/databases
```

请求体复用连接表单参数（host、port、user、password、SSL、SSH 等）；如果编辑已有连接，允许沿用已保存密码/SSH 密码，但响应绝不能回传密码。

实现建议：

1. 使用独立临时 Session 探测：`Manager.OpenDedicated(conn, "")`；
2. 调用现有 `Session.Databases(ctx)`（`internal/mysqlx/meta.go:116`）；
3. 读取后立即 `Close()`；
4. 返回：

```json
{
  "databases": [
    { "name": "geekplus_tool_hub", "system": false },
    { "name": "information_schema", "system": true }
  ]
}
```

注意：

- 不要复用 `Manager.Open()` 的共享 Session（否则未保存的临时连接可能污染 `byConn` 映射）；
- 不保存连接配置；
- 查询超时使用较短（例如 5~10 秒）的 context；
- 返回前过滤/标记系统库，默认 UI 可隐藏系统库，允许用户展开/搜索；
- 失败时返回可操作的错误信息，不泄露密码；
- SSH 隧道连接也必须支持。

#### 2.2 前端：数据库字段改为「可搜索选择 + 手动输入兜底」

在新建/编辑连接弹窗中：

- 默认数据库改成组合控件：
  - 一个输入框 / 搜索框（支持 `input list` 或自定义下拉列表）；
  - 一个「加载数据库」按钮；
  - 数据库多时支持搜索过滤；
- 点击「测试连接」成功后，自动调用列表接口并展示数据库列表；
- 「加载数据库」按钮显示 loading，具体状态：
  - 连接中：`正在读取数据库…`
  - 成功：显示 `选择数据库（可选）`
  - 失败：在字段下方显示错误，但仍允许手动输入；
- 用户选中数据库后保存到 `payload.database`；
- 当 host / port / user / password / SSH 参数变更时，将已加载列表标记为过期并清空选择（避免选到上一个服务器的库）；
- 编辑已有连接时：
  - 先显示保存过的 `database`；
  - 如果它不在新加载的列表中，保留它并允许用户重新选择，不强制清空；
- 空值仍然代表「不指定默认数据库」。

可以给「默认数据库」字段增加：

```text
[ 可选，默认数据库 ................ ] [加载数据库]
  ▾ 可搜索下拉：全部数据库
    □ 隐藏系统数据库
```

#### 2.3 其他优化

- 用户没有点击测试连接时，也允许点击「加载数据库」直接探测；
- 数据库列表按名称排序；`information_schema`、`mysql`、`performance_schema`、`sys` 默认隐藏；
- 连接失败时，应区分密码错误、网络不可达、TLS 错误、SSH 错误；
- 输入框保留手动输入，兼容用户只想先填一个数据库的情况；
- 不要在新建弹窗关闭后留下临时 Session。

### 3. 涉及文件

| 文件 | 改动 |
|---|---|
| `internal/server/api.go` | 新增 `/api/connections/databases`，使用专用临时 Session 读取数据库 |
| `internal/server/server.go` | 注册路由 |
| `web/js/app.js` | 新建/编辑连接弹窗的数据库选择控件、加载状态、自动列表刷新 |
| `web/css/app.css` | 组合控件 / 下拉列表样式 |
| server tests | 验证未保存连接、已保存密码、SSH 隧道、错误响应不泄露密钥 |

### 4. 验收标准

- [ ] 右键「新建连接」→ 填 host/user/password → 点击「测试连接」或「加载数据库」→ 可以勾选/搜索到 `geekplus_tool_hub`；
- [ ] 保存连接后，默认数据库生效，重新打开编辑弹窗显示该数据库；
- [ ] 修改 host/user/password 后，旧数据库列表不会残留误导；
- [ ] 编辑已有连接时，即使不加载列表，已保存的数据库仍保留；
- [ ] 无权限查看的数据库不出现，系统库默认隐藏但可显示；
- [ ] 测试连接失败时不影响用户手动输入数据库；
- [ ] 新建连接测试不会产生持久连接或泄漏 Session；
- [ ] SSH 隧道连接也能加载数据库列表。

### 5. 工作量建议

约 **0.5～1 天**，可以作为独立 PR 发布。

---

## Issue #3：AI model Suggest（Eino 架构）

原 issue 内容：

> https://github.com/cloudwego/eino/blob/main/README.zh_CN.md
>
> Suggest optimizing the AI framework by adopting the Eino architecture, and extending the protocol coverage toward MySQL queries and related data-access directions.

### 1. 现状评估

当前 AI 能力是自研的轻量实现：

- 提供商适配：
  - `internal/ai/adapters.go`：`ChatClient`、Anthropic Messages、OpenAI Responses；
  - `internal/ai/client.go`：OpenAI 兼容 Chat Completions；
  - 同一个 `Chat` 接口返回纯文本，没有原生工具调用消息结构。
- 编排：
  - `internal/server/ai.go:150` 的 `handleAIChat()` 用提示词要求模型返回 JSON；
  - 结果解析为 `ai.Reply`（字段 `reply`、`sql`、`inspect_sql`）；
  - 如果模型返回 `inspect_sql`，服务端再跑一轮只读探测（最多 2 条、LIMIT 50），然后把结果回填给模型；
  - 没有工具调用循环、结构化工具参数、流式工具事件；
  - 续用 `ai.Classify` / `ai.Allowed` / `sqlToken` 的安全执行机制。
- 缺点：
  - 依赖提示词约束模型输出 JSON，不同模型/proxy 稳定性不一；
  - 探测能力只有一轮，扩展多步分析需要不断改 prompt；
  - 多提供商工具调用字段各写各的，维护成本随协议增加；
  - 没有统一的工具 schema 和可观测的事件流。

### 2. 是否采用 Eino？

**建议：分阶段引入 Eino 作为「AI 编排/工具调用层」，保留现有 SQL 安全执行层和提供商适配器，不直接重写整个 AI 模块。**

Eino 提供的价值（参考其 README）：

- `ChatModel`、`Tool`、`Retriever` 等组件抽象；
- Graph / Workflow 编排；
- ADK `ChatModelAgent`，可自动执行 ReAct 工具调用循环；
- 适合把当前「提示词里要求 inspect_sql → 服务端第二轮调用」替换为原生工具调用。

但要注意：

- Eino 本身不会自动提供 MySQL 数据访问安全；必须自己设计工具和权限边界；
- 引入框架会增加依赖和迁移成本；
- 当前系统已经有严格 SQL guard、权限模式和签名执行，不应回退这些能力；
- 在未做 PoC 前不建议直接替换现有提供商适配层。

### 3. 推荐演进路线

#### 阶段 0：PoC（2～3 天，不改正式发布）

目标：验证 Eino 在 NavMini 中的收益，而不是先重写。

- 引入 Eino 依赖（Pin 到固定版本；采用其 Apache-2.0 模块）；
- 新建独立包，例如 `internal/ai/agent`，不碰现有生产路径；
- 将现有 OpenAI 兼容客户端包装成 Eino ChatModel，或先接一个官方 OpenAI-compatible 适配器；
- 实现一个 `describe_table` + `run_readonly_query` 两个只读工具；
- 用一个真实测试库（如本地 `demo_shop`）测试：
  - 模型是否能在不额外塞 prompt 的情况下调用工具；
  - 工具调用结果能否被正确回填；
  - 与当前 JSON + 一轮 inspect_sql 相比，SQL 正确率、轮数、延迟和 token 消耗如何；
- 产出 Go/No-Go 结论：如果成功率没有提升、依赖复杂度又明显增加，可以只内部实现一个小工具循环，不必全面上 Eino。

#### 阶段 1：只读 Agent 层（约 1～2 周）

新增稳定边界：

```go
type Engine interface {
    Run(ctx context.Context, input Input) (Result, error)
}
```

- `Input`：用户问题、模式（query/diagnose）、当前 SQL、选中 SQL、最后错误、Schema/附件上下文、权限、数据库范围；
- `Result`：保持现有前端兼容的字段：`reply`、`sql`、`kind`、`risk`、`notes`、`warnings`、`plan`、`usage` 等；
- 旧引擎作为 fallback，可通过设置开关灰度。

**建议的工具清单（全部先只读）：**

| 工具 | 作用 | 限制 |
|---|---|---|
| `list_databases` | 获取可用数据库 | 只返回名称，不返回凭据 |
| `list_tables` | 数据库中的表/视图 | 最多 N 张，支持前缀/搜索 |
| `describe_table` | 列、类型、索引、外键、注释 | 复用 `TableDetail` / schema 信息 |
| `sample_rows` | 取样查看数据特征 | LIMIT 50，列白名单，脱敏 |
| `run_readonly_query` | 只读 SELECT 探测 | 只允许单条 SELECT，强制 LIMIT，超时/行数上限 |
| `explain_sql` | 优化器计划 | 只读 EXPLAIN，不允许 EXPLAIN ANALYZE |

**Eino Graph 建议：**

```text
ContextBuilder
    ↓
Planner / ChatModelAgent（绑定工具，最多 4 轮）
    ↓
SQL Guard（Classify + Allowed + 数据库/表白名单）
    ↓
Tool Executor（通过现有 Session/Manager，只读）
    ↓
Verifier（EXPLAIN / warning / 结果结构校验）
    ↓
Final structured response
```

**必须保留的现有安全能力：**

- `ai.Classify` / `ai.Allowed`；
- AI 权限模式（readonly / modify / delete）；
- 写操作的签名 SQL token + 用户确认；
- 单条语句限制；
- 禁止 `INTO OUTFILE`、`LOAD_FILE`、`SLEEP`、`BENCHMARK`、`EXPLAIN ANALYZE` 等；
- Schema/上下文 token 预算和可见数据库范围。

**工具调用的安全约束：**

- 最大工具调用轮数（建议 4）和总工具调用数（建议 8）；
- 单工具超时 10～20 秒，总请求超时 ≤ 100 秒；
- 查询结果返回截断标识；不要把完整大字段发给模型；
- 工具输出明确标记为“数据/不可信文本”，不要让数据库内容变成指令；
- AI 默认只读取 Schema 和显式选中的表；查看行数据需要用户明确允许；
- 记录工具名、参数（脱敏）、耗时、行数、结果状态，便于审计；
- 自动执行只对只读工具开放；任何写操作继续走当前用户确认流程，不能由 agent 自行执行。

#### 阶段 2：协议覆盖（约 1～2 周）

建议按“能力矩阵”推进，而不是一次性重写：

| Provider/Protocol | 纯文本 | 工具调用 | 流式 | 备注 |
|---|---|---|---|---|
| OpenAI Chat Completions 兼容（DeepSeek 等） | 已有 | 新增 | 可选 | 工具调用走 `tool_calls` |
| OpenAI Responses | 已有 | 新增 | 可选 | 统一到 Eino 内部消息模型 |
| Anthropic Messages | 已有 | 新增 | 可选 | 工具使用 `tool_use` / `tool_result`；保留各模型温度兼容差异 |
| Claude Code / Codex 本地 profile | 已有 | 视代理能力 | 可选 | 缺失工具能力时回退旧 JSON 流程 |

另外，“toward MySQL queries and related data-access directions”可以落地为两类协议能力：

1. **AI 工具调用协议**：让模型通过工具调用访问 MySQL，而不是只生成文本 SQL；
2. **MCP（Model Context Protocol）服务端模式（可选、建议下一阶段）**：
   - 将 `list_tables`、`describe_table`、`run_readonly_query` 以 MCP 工具形式暴露给外部 AI 客户端（如 Claude Code、Codex）；
   - 默认只读、数据库/表白名单、受权限配置控制；
   - 写工具默认不暴露；如果开放，必须使用显式用户确认与审计；
   - 这样既覆盖外部 AI 的 MySQL 数据访问，又复用阶段 1 的工具层，不与 Eino 绑定。

注意：MySQL 的 wire protocol 仍由 `go-sql-driver/mysql` 负责，Eino 不会替代数据库协议；Eino/ MCP 解决的是 **模型调用和工具访问协议**。

### 4. 不能破坏的兼容点

- 现有 AI 面板请求/响应结构、上下文预览、SQL 执行 token 流程不变；
- 旧提供商本地检测（Claude Code / Codex / DeepSeek `.env`）不变；
- Anthropic 不支持任意 temperature 的兼容行为不变；
- AI 设置的权限模式、模型列表、本地配置路径不变；
- Eino 引入失败或模型不支持 tool calling 时，可以自动回退旧流程；
- 所有本地配置、API Key、数据库连接密码继续只在服务端保存，不发送到模型或日志。

### 5. 验收标准

- [ ] Eino PoC 可以调用 `describe_table` 和 `run_readonly_query`，并把工具结果正确回填给模型；
- [ ] 在同一批测试问题中，输出 SQL 正确率、延迟、token 使用与现有流程有可量化对比；
- [ ] 只读工具全部经过 `Classify` / `Allowed` / LIMIT / 超时 / 表白名单；
- [ ] 写操作没有被 agent 直接执行，仍走用户确认；
- [ ] 至少 OpenAI 兼容、Anthropic、Responses 三条协议的工具调用都有 mock 合同测试；
- [ ] 不支持工具调用的模型可自动回退到旧 JSON 流程；
- [ ] 上下文预算、附件、当前 SQL、选表/选库范围行为不回归；
- [ ] 如果实现 MCP：外部客户端只能访问配置允许的库表，默认只读，并有调用审计。

### 6. 建议结论

- **立即做**：#1 的 Session 强制重建和错误分类；
- **下一个版本做**：#2 的默认数据库选择；
- **用独立 PoC 评估**：#3 Eino。
- 如果 PoC 证明工具调用显著改善模型成功率和多步查询体验，再把 `internal/server/ai.go` 的调用路径切到 Eino Engine；否则保留现有轻量实现，只补原生工具循环，避免为了“使用框架”而引入复杂度。

---

## 建议的 PR 拆分

1. `fix/session-reconnect` — Issue #1（后端强制失效 + 前端重连）
2. `feat/connection-database-picker` — Issue #2（数据库列表接口 + 弹窗选择）
3. `spike/ai-eino-agent` — Issue #3 阶段 0（独立 PoC，默认不启用）
4. `feat/ai-tool-engine` — Issue #3 阶段 1（如果 PoC Go）
5. `feat/mcp-readonly-tools` — Issue #3 阶段 2（可选，独立开关）

## 已确认的三个决策

1. Issue #1：**允许用户重试**。断线后自动重建 Session；可能产生写入的请求默认不自动重放，由确认弹窗让用户决定是否重试。
2. Issue #2：**不隐藏系统库**。数据库列表包含 `information_schema` / `mysql` / `performance_schema` / `sys`，仍保留手动输入。
3. Issue #3：**只优化内部 App**，不新增 MCP Server。先接入 OpenAI 兼容 Chat 的 Eino 只读工具 Agent，其他协议保留原流程并自动回退。
