# NavMini v0.8.0

发布日期：2026-12-10

本版集中修复代码审查报告中的 P0（9/9）以及 P1 中的会话、监控、导入导出与 AI 安全项。
所有改动均通过 `go build`、`go vet`、`go test ./internal/...`，并在本地 MySQL 8.0.28 实例上做了接口级回归。

## 修复内容

### 导出 / 导入正确性（P0-2、P0-3）

- 二进制列（`BLOB` / `VARBINARY`）导出为 `0x...` 十六进制字面量，不再写成 `X''` 丢数据；
- 导出跳过生成列（`GENERATED ALWAYS AS`），并改用显式列清单，恢复时不再报 `ERROR 3105`；
- dump 文件头补 `CREATE DATABASE IF NOT EXISTS` + `USE`，视图 DDL 去掉 `DEFINER=`；
- Excel 导出的 SQL 工作表改由服务端生成，包含当前筛选条件；
- CSV 导出到达 50 万行上限时，文件末尾写入 `-- truncated at 500000 rows`。

### 会话与监控（P0-5、P1-2/3/4/25）

- 会话过期返回 `409` + 稳定错误码 `SESSION_EXPIRED`，前端按错误码自动重连（不再匹配字符串）；
- 更新单元格 / 插入 / 删除 / 详情 / KILL 全部走 `withTabSession`，会话被回收后可直接继续操作；
- `SHOW PROCESSLIST` 与 `KILL` 改走辅助连接，不再被长查询阻塞；
- 取消查询不再降级为断开连接（会丢失事务），拿不到线程 ID 时明确提示"无法取消"；
- 进程列表标记当前会话，禁止自我 KILL（服务端同样拒绝）。

### 查询结果（P0-4、P0-8、P0-9、P1-14/17）

- `CALL` 多结果集全部保留，每个结果集一个标签页；
- 列类型判定改用 `baseType()`，`binary(16)`、`varbinary(255)`、`decimal(10,2)`、`int unsigned` 均可正确识别；
  同时修正了 `COLUMN_TYPE` / `DATA_TYPE` 扫描顺序颠倒的问题；
- 「有效 SQL」改为服务端返回的实际执行语句（`effectiveSql`），括号层级与真实执行一致；
- 表数据页新增「统计总数」按钮（按需 `COUNT(*)`，3 秒超时）；
- 无主键且未排序时提示「分页顺序不稳定」。

### AI 安全（P0-6、P1-27/29/30/33）

- `/api/ai/execute` 缺少 session 时返回 400 而不是 500；前端执行前自动补开会话；
- SQL 分类改为词边界匹配并先剥离字符串/注释：`updated_at`、`deleted_at`、`'update'` 不再误判为写语句；
- 只读语句新增危险函数拦截：`LOAD_FILE`、`SLEEP`、`BENCHMARK`、`GET_LOCK`、`RELEASE_LOCK`；
- HTTP 客户端超时 120s ≥ 服务端 100s，第二轮探测前检查剩余预算；
- 压缩包解压增加预算：最多 500 个条目、单文件 2 MiB、总量 16 MiB；
- 本地配置探测限制在用户主目录内且不超过 1 MiB，不再能读取任意文件。

### 其他（P1-12/19/20/38）

- 网格中不允许直接修改主键列，需通过「生成 SQL」；
- Excel 导入保留 `CHAR` / `VARCHAR` 的前后空格（仅用 trim 判断空值）；
- 上传临时文件有后台清理协程，启动时也会清理上次残留；
- 服务端日志不再打印带 token 的 URL（token 仍通过 stdout 的 `NAVMINI_READY` 交给桌面壳）；
- 新增 `GET /api/health` 健康检查端点。

## 已知限制（下一版继续）

以下 P1/P2 项本轮未完成，已在 `docs/code-review-fixes.md` 中保留说明：

- P1-1 连接级共享会话与引用计数（架构调整）
- P1-5/6 结果分页与超长单元格回读
- P1-9 历史记录脱敏开关
- P1-10/11 无主键唯一键回退、乐观锁
- P1-13 插入对话框默认值三态
- P1-15/16 IN 值标签、条件树
- P1-18/21/22 导入分批与错误明细、备份目标校验、导出独立连接
- P1-23/24/26 监控权限探测、瞬时 QPS、进程表增量渲染
- P1-28/31/32/34 AI Provider 去重、截断口径、token 估算、一次性执行令牌
- P1-35/36/37/39/40/41 SSH 主机密钥 TOFU、私钥口令、Windows ssh-agent、DPAPI 凭据、单实例、i18n 覆盖
- P2-1/2/3/4/5/6 共享会话、统一 SQL 构造层、对象模型扩展、游标、`.sql` 导入、可观测性

## 下载

| 文件 | 大小 | SHA-256 |
|---|---|---|
| `NavMini-0.8.0-windows-amd64.exe` | 15.6 MB | `ffd03e4c809e2a198c166f35b636d7c9ee067ed77e58dc0229e8f12077f646a7` |
| `NavMini-0.8.0-windows-amd64.zip` | 6.3 MB | `a9815d1064e33b24268f4302472603e608a97ba21d213bb4867d304cf96c56f0` |

macOS 版需在 Mac 上执行 `make app` 构建后手动上传（CI 无法交叉编译 Swift/WebKit 外壳）。

## 安装

### Windows（x64）

双击 `NavMini.exe`，需要 WebView2 Runtime（Win10/11 通常已预装）；单 exe 原生窗口，不使用浏览器。

### macOS（Apple Silicon，macOS 13+）

打开 DMG → 拖入 Applications。被 Gatekeeper 拦截时右键打开，或：
`xattr -dr com.apple.quarantine /Applications/NavMini.app`
