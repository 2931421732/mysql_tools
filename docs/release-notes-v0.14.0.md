# NavMini v0.14.0

发布日期：2026-12-26

对应 Issues：#1、#2、#3，已按确认的决策实现。

## #1 Session 断线自动恢复

- 新增 Session 健康检查与强制重建能力
- 新增 `POST /api/session/reconnect`
- 后端区分 `DB_CONN_LOST` / `SESSION_EXPIRED` 稳定错误码
- 复用共享 Session 前做短 Ping，VPN 切换后可自动替换失效连接
- 读请求自动重连后重试一次；树、表数据、元数据请求均使用该恢复路径
- 写操作断线后自动重建 Session，但**不会自动重放**，会弹窗让用户确认是否重试
- 防止异步旧 Session 引用继续污染其他 tab/AI
- 「测试连接」改用独立临时 Session，不会关闭正在使用的共享连接
- 表加载失败显示重试按钮
- 已用 `KILL <连接>` 模拟断线验证：表刷新自动恢复，写操作弹窗确认，取消后数据未改变

## #2 新建连接数据库选择

- 新增 `POST /api/connections/databases`，用独立临时 Session 读取数据库列表
- 新建/编辑连接弹窗的「默认数据库」增加「加载数据库」按钮和选择列表
- 支持搜索/选择、仍可手动输入
- 加载结果包含系统数据库（按决策不隐藏）
- 「测试连接」成功后自动加载数据库列表
- 连接参数变更后使旧列表失效，避免选到另一台服务器的数据库
- SSH 密码/私钥口令会沿用已保存值
- 已验证能加载 analytics、demo_shop、information_schema、mysql、performance_schema、sys

## #3 内部 App 的 Eino AI 工具模式

- 引入 Eino `v0.9.24` 与 OpenAI Chat 组件（vendor）
- 对 OpenAI 兼容 Chat 协议（DeepSeek 等）的查询模式启用内部 Eino ADK Agent
- 4 个受限只读工具：
  - `describe_table`
  - `sample_rows`（最多 30 行）
  - `run_readonly_query`（受限为单条只读 SQL）
  - `explain_sql`
- 最多 4 轮 Agent / 8 次工具调用，单工具 15~20 秒超时
- 保留现有 `ai.Classify`、权限模式、写操作确认与 SQL 签名执行
- 工具错误以 JSON 返回，让模型纠正调用
- Eino 不可用或模型不支持工具调用时自动回退原有 JSON 提示词流程
- Anthropic Messages / OpenAI Responses 仍走原流程（后续可逐步扩展）
- **仅内部 App，不新增 MCP Server**（按决策）
- 用 Mock OpenAI 验证 Eino 工具循环（describe_table → sample_rows → 最终 SQL），
  以及工具模式失败后回退 legacy 流程

## 下载

| 文件 | 大小 | SHA-256 |
|---|---|---|
| `NavMini-0.14.0-macos-arm64.dmg` | 9.1 MB | `188f4f07c9735feaaae414173c00a91f39e39bef46d700c3b3c927b1601fc06d` |
| `NavMini-0.14.0-windows-amd64.exe` | 29.5 MB | `9db6c6f116f45ca749a2a9f3f80afc3b25d4324def90d9fc0cea4d6f92634aa5` |
| `NavMini-0.14.0-windows-amd64.zip` | 10.3 MB | `811bb60d2a1d6a1faad349837cf38f5e025a326ce2adde83522d627db030fba7` |

## 安装

### macOS（Apple Silicon，macOS 13+）

打开 DMG → 拖入 Applications。被 Gatekeeper 拦截时右键打开，或：
`xattr -dr com.apple.quarantine /Applications/NavMini.app`

### Windows（x64）

双击 `NavMini.exe`，需要 WebView2 Runtime；单 exe 原生窗口，不使用浏览器。
