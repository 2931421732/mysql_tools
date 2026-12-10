# NavMini v0.9.0

发布日期：2026-12-10

本版继续清理代码审查报告中的 P1 与 P2：会话模型、查询分页、导入导出、AI 安全边界、SSH 连接与桌面壳均做了调整。所有改动通过 `go build`、`go vet`、`go test ./internal/...`，并在本地 MySQL 8.0.28 上做了接口级回归。

## 会话与连接

- **连接级共享会话（P1-1 / P2-1）**：同一连接的标签页、对象树、AI 面板共用一个 MySQL 会话并做引用计数，关闭最后一个引用才断开；连接数不再随标签页增长。
- **会话过期可识别**：`409 SESSION_EXPIRED`，前端按错误码重连。
- **导出走独立连接（P1-22）**：CSV / XLSX / 数据库 dump 使用单独的只读会话，不再阻塞交互会话。

## 查询与结果

- **结果分页（P1-5）**：查询请求支持 `offset`，结果集带 `offset` / `hasMore`，结果页提供「继续取下一页」。
- **超长单元格回读（P1-6）**：新增 `POST /api/query/cell`，详情面板可按语句 + 行号重新读取完整值（上限 8 MiB）。
- **多结果集**：`CALL` 返回的每个结果集各占一个标签页。
- **列类型**：`baseType()` 统一识别 `binary(16)` / `decimal(10,2)` / `int unsigned` 等。
- **有效 SQL**：服务端返回真实执行的语句（`effectiveSql`）。

## 数据编辑

- **无主键回退（P1-10）**：主键缺失时使用「全部列 NOT NULL 的唯一键」作为行标识，仍无可用键时明确只读并说明原因。
- **乐观锁（P1-11）**：更新带上读取时的原值，行被并发修改时返回 0 行并提示刷新。
- **主键保护**：网格中禁止直接改主键，需使用「生成 SQL」。
- **插入三态（P1-13）**：每列可选「默认值 / NULL / 输入值」，默认值交给数据库计算，不再把 `CURRENT_TIMESTAMP` 当字符串写入。
- **IN 条件**：支持带引号的多值（`"a,b", c`）并按数组提交，逗号不再是分隔符死结。

## 导入 / 备份

- **导入分批与逐行错误（P1-18）**：批量失败时按行重试并返回前 20 条错误（行号 + 原因）；可选「出错继续」。
- **保留空白（P1-19）**：CHAR/VARCHAR 值不再被 TrimSpace 改写。
- **上传清理（P1-20）**：后台协程 + 启动清扫。
- **备份目标（P1-21）**：支持 `db.table`，用 `information_schema` 校验库与表，跨库备份实测通过。
- **导出截断可见（P1-7）**：CSV 达到 50 万行上限时文件末尾写 `-- truncated at N rows`。

## 监控

- **辅助连接**：PROCESSLIST / KILL 走辅助连接，不被长查询阻塞。
- **权限降级（P1-23）**：缺少 PROCESS 时降级为 `SHOW SESSION STATUS`，进程列表返回 `limited + reason`，UI 隐藏 KILL。
- **瞬时 QPS（P1-24）**：用两次轮询的增量计算「瞬时」，累计平均值单独标注。
- **增量渲染（P1-26）**：进程表按 id 做 keyed 更新，保留滚动与选中；页面隐藏时暂停轮询；支持 5s / 15s / 关闭三档。
- **禁止自杀（P1-25）**：当前会话的 KILL 按钮禁用，服务端同样拒绝。

## AI

- **执行令牌（P1-34）**：chat 返回一次性 `sqlToken`，`/api/ai/execute` 必须携带且与 SQL 匹配（10 分钟窗口），保证执行的就是模型刚生成的那条。
- **分类加固（P1-27）**：词边界匹配 + 剥离字符串/注释；拦截 `LOAD_FILE` / `SLEEP` / `BENCHMARK` / `GET_LOCK`。
- **Provider 去重（P1-28）**：规范化与协议映射只保留 `ai` 包一份，模型列表不再硬编码。
- **超时（P1-29）**：HTTP 120s ≥ 服务端 100s，第二轮探测前检查剩余预算。
- **解压预算（P1-30）**：500 条目 / 单文件 2 MiB / 总量 16 MiB。
- **截断口径（P1-31）**：预览 6000、prompt 30000 统一为常量。
- **token 估算（P1-32）**：按 CJK/拉丁字符比例给出区间，不再用 `chars/3` 假装精确。
- **本地配置（P1-33）**：仅允许 home 内文件且 ≤ 1 MiB。

## 连接与安全

- **SSH 主机密钥 TOFU（P1-35）**：首次连接记录到 `~/.navmini/known_hosts`，变更时报错并同时显示两个指纹；可按连接勾选忽略。
- **私钥口令（P1-36）**：独立字段并加密保存，与 SSH 登录密码区分。
- **Windows ssh-agent（P1-37）**：改用 `\\.\pipe\openssh-ssh-agent` 命名管道。
- **凭据清理（P1-39）**：新增 `clearPassword` / `clearSSHPassword` / `clearSSHPassphrase`，可显式删除已保存口令。
- **日志脱敏（P1-38）**：不再打印带 token 的 URL。

## 桌面壳与工程

- **版本目录 + 单实例（P1-40）**：服务端按版本解压到 `NavMini\<version>\`，哈希一致则跳过写入；第二次启动激活已有窗口而不是再开一个。
- **请求 ID 与结构化日志（P2-6）**：`X-NavMini-Request-Id`，访问日志为 `method= path= dur_ms= req_id=` 形式；新增 `GET /api/health`。
- **对象模型（P2-3）**：对象树包含存储过程、函数、触发器、事件。
- **SQL 文件（P2-5）**：查询工具栏新增「打开 .sql」，按原有 `SplitStatements` 逐条执行并复用历史与错误展示。
- **i18n**：动态创建的监控表头等节点补上 `translateTree`。

## 仍然部分完成

- **P1-16 条件树**：后端已按「每层都加括号」的规则生成 WHERE，前端仍是逐行 AND/OR + 选择器，尚未提供嵌套分组 UI。
- **P1-41 i18n 覆盖率**：`h()` 创建的节点会即时翻译，但仍有 `innerHTML` 模板与部分提示文案未走 `tr()`，也没有自动覆盖率检查。
- **P2-2 统一 SQL 构造层**：`effectiveSql` 让前端不再自拼，但 `Rows` / `ExportTable` / `ExportTableXLSX` / `RowSQL` 仍是各自的构造函数，尚未抽成独立包。
- **P2-4 游标**：目前是 `LIMIT/OFFSET` 分页，不是服务端游标。

## 下载

| 文件 | 大小 | SHA-256 |
|---|---|---|
| `NavMini-0.9.0-windows-amd64.exe` | 15.8 MB | `8f9be80142f1e5547f5edf10a319d767341d36046637cea28a752a7b0289571c` |
| `NavMini-0.9.0-windows-amd64.zip` | 6.3 MB | `ce02b504038b32cf44702c304c9233e3113a5f474602ce6e8b098a4f269e4157` |

macOS 版需在 Mac 上执行 `make app` 构建后上传。

## 安装

### Windows（x64）

双击 `NavMini.exe`，需要 WebView2 Runtime；单 exe 原生窗口。

### macOS（Apple Silicon，macOS 13+）

打开 DMG → 拖入 Applications。被 Gatekeeper 拦截时右键打开，或：
`xattr -dr com.apple.quarantine /Applications/NavMini.app`
