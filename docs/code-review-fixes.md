# NavMini 代码审查与修复计划

> 范围：`cmd/`、`internal/`、`web/js/`（约 1.4 万行）
> 方法：静态阅读。审查环境没有 Go 工具链（`go: command not found`），未执行 `go build / go vet / go test`；前端问题已按 JS 作用域核对。
> 结论：9 项 P0（功能不可用或数据错误）、41 项 P1（需求与设计缺陷），另有若干 P2 架构级调整。

## 优先级总览

| 级别 | 数量 | 判断标准 |
|---|---|---|
| P0 | 9 | 用户一操作就报错、数据被静默写错、导出无法恢复 |
| P1 | 41 | 设计口径不一致、权限/安全边界缺失、大表或异常场景下不可用 |
| P2 | 6 | 需要调整会话模型、对象模型或前端渲染架构 |

建议按 `P0（1 个 PR）→ P1 会话/导出/安全（3 个 PR）→ P2` 拆分，每个 PR 带对应回归测试。

---

## P0：必须立即修复

### P0-1 AI 写操作确认框被无关代码污染，写/删除 SQL 无法执行

- 位置：`web/js/ai.js:487-490`
- 现象：点击"确认执行"后弹窗打开但没有底部按钮；控制台报 `ReferenceError: refreshModels is not defined`，Promise reject 后按钮也不复位。只读 SELECT 不受影响。
- 根因：`confirmWrite()` 中误粘了设置页 `openAISettings()` 的监听代码，`refreshModels / baseURL / key / loadModels` 只在另一个函数作用域里声明。
- 修复：删除 487-490 四行，确认 `confirmWrite` 只保留 `check / cancel / run / m.footer.append` 的逻辑。
- 验收：权限为 `modify` 时生成 UPDATE，确认框底部有"取消/确认执行"，勾选后能真正调用 `/api/ai/execute`；`delete` 模式同理。

### P0-2 数据库导出把二进制列写成空值

- 位置：`internal/mysqlx/dbdump.go:137-181`、`internal/mysqlx/sqlgen.go:95-116`
- 现象：含 BLOB / VARBINARY 的表导出后，INSERT 中该列为 `X''`，恢复即丢数据。
- 根因：dump 用原始字节调用 `sqlLiteral`，而 `sqlLiteral` 只在值以 `0x` 开头时才输出十六进制，否则走 `hexOrEmpty()` 返回空串。`RowSQL` 之所以"正常"，是因为网格里的值已被编码成 `0x...`。
- 修复：
  ```go
  // dumpTableData 内按列类型分别处理
  if cols[i].Binary {
      batch.WriteString("0x" + hex.EncodeToString(val))
  } else {
      v := string(val)
      batch.WriteString(sqlLiteral(cols[i], &v))
  }
  ```
  同时把 `sqlLiteral` 的二进制分支改为：非 `0x` 前缀时直接对原始字节做 hex 编码，而不是返回空串；`X''` 只能用于真正的空值。
- 回归测试：建含 `BLOB`、`VARBINARY(16)` 的表，插入 `0x00ff10`，导出 SQL 中应出现 `0x00ff10`，导入后逐字节比较。

### P0-3 导出 SQL 包含生成列，恢复必然失败

- 位置：`dbdump.go:137-141`
- 现象：目标表有 `GENERATED ALWAYS AS (...)` 列时，导入报 `ERROR 3105`。
- 根因：dump 未过滤 `TableColumn.Generated`；`backup.go:81-85` 已经做过过滤，两条路径不一致。
- 修复：`dumpTableData` 构造列清单时跳过 `c.Generated`；`RowSQL` 的 insert/update 同样跳过。
- 顺带补齐同一函数的三个已知缺口（同属导出正确性）：
  1. 文件头补 `CREATE DATABASE IF NOT EXISTS` + `USE`，或在文件名/注释中明确"需手动选库"。
  2. 视图 DDL 去掉 `DEFINER=...`（或改为 `SQL SECURITY INVOKER`），避免跨实例恢复失败。
  3. 在文档中说明不含触发器/存储过程/事件；后续按 P2-5 补齐。
- 验收：演示库中同时存在生成列、BLOB、视图，导出后在空实例恢复成功且行数一致。

### P0-4 多结果集只保留最后一个

- 位置：`internal/mysqlx/query.go:441-463`
- 现象：`CALL proc()` 返回多个结果集时，前端只能看到最后一个。
- 根因：`queryOne` 在 `NextResultSet` 循环里反复覆盖同一个 `ResultSet`。
- 修复：让 `runOne` 返回 `[]ResultSet`，`Run` 按顺序 append；`Index` 用"语句序号 + 结果集序号"或保留语句序号并在 `Message` 中标注。前端 `renderQueryResults` 已按结果集渲染，无需改动。
- 验收：`CALL` 返回 2 个结果集时前端出现两个"结果"标签页。

### P0-5 会话过期后所有写操作失败，但读操作能自动重连

- 位置：`web/js/app.js:1683`（更新）、`1710`（删除）、`1955`（插入）、`1288`（详情）、`2362`（KILL）
- 现象：后端 30 分钟回收空闲会话后，页面仍能翻页（走了 `withTabSession`），但双击改值、插入、删除、详情、KILL 全部报 `session not found or closed`。
- 根因：这些调用直接使用 `tab.sessionId`，绕过了 `withTabSession` 的失效重连逻辑。
- 修复：统一改为
  ```js
  const res = await withTabSession(tab, (sid) => apiPost('/api/rows/update', { ...body, session: sid }));
  ```
  `withTabSession` 只对 `isStaleSession` 匹配的错误重试，因此不会造成写操作重复执行；注意保持"先拿到新 session，再发请求"的顺序。
- 验收：`KILL` 掉会话或用 `NAVMINI_HOME` 重启后，直接在表页编辑，能自动重连并成功写入。

### P0-6 AI 执行接口在没有会话时空指针

- 位置：`internal/server/ai.go:369-396`
- 现象：请求不带 `session` 时 `sess.Run` 空指针，被 recoverer 兜成 500 `internal error`。
- 根因：`sess` 只在 `req.Session != ""` 时赋值，后续没有判空。
- 修复：在执行前显式校验：
  ```go
  if sess == nil {
      fail(w, http.StatusBadRequest, errors.New("session is required"))
      return
  }
  ```
  前端 `executeAI` 在 `live.sessionId` 为空时先 `ensureSession()`，或直接提示"请选择数据库"。
- 验收：`POST /api/ai/execute` 带合法 token、空 session，返回 400 而不是 500。

### P0-7 NCX 自导出后无法导回 SSH 私钥路径

- 位置：`internal/server/ncx.go:297` 与 `internal/server/ncx_export.go:76`
- 现象：导出 `.ncx` 再导入，`SSH.PrivateKey` 为空，只能用密码登录。
- 根因：导出属性名 `SSH_PrivateKey` 归一化为 `ssh_privatekey`，而别名表只有 `ssh_private_key` / `sshprivatekey` / `privatekey` / `keypath`。
- 修复：在 `ncxAliases["sshkey"]` 增加 `"ssh_privatekey"`；顺带补 `"ssh_key"`、`"identityfile"`。
- 验收：写一个 round-trip 测试：`ConnectionsForExport → 生成 XML → parseNCX`，断言 `SSH.KeyPath` 一致。

### P0-8 列类型判定不识别带长度的类型

- 位置：`internal/mysqlx/meta.go:200-202`、`internal/mysqlx/query.go:86-106`
- 现象：`binary(16)`、`varbinary(255)`、`decimal(10,2)` 在表数据网格里没有被识别为二进制/数值列：二进制列按文本渲染、可被直接编辑，导出时当作字符串拼接。
- 根因：`columns()` 传的是 `COLUMN_TYPE`（含长度与 `unsigned`），`isBinaryType/isNumericType` 只做全等匹配。查询结果走 `DatabaseTypeName()`（不带长度），所以两处行为不一致。
- 修复：抽出基类型函数并在两处统一使用：
  ```go
  func baseType(t string) string {
      t = strings.ToUpper(strings.TrimSpace(t))
      if i := strings.IndexByte(t, '('); i >= 0 { t = t[:i] }
      t = strings.ReplaceAll(t, "UNSIGNED", "")
      t = strings.ReplaceAll(t, "ZEROFILL", "")
      return strings.TrimSpace(t)
  }
  ```
  `columns()` 改用 `c.DataType` 或 `baseType(c.ColumnType)`。
- 回归测试：覆盖 `binary(16)`、`varbinary(255)`、`decimal(10,2)`、`int unsigned`、`blob`、`geometry`。

### P0-9 "有效 SQL"预览与后端实际执行语义不一致

- 位置：`web/js/app.js:1482-1516` 与 `internal/mysqlx/table.go:348-412`
- 现象：条件 `A OR B AND C` 时，预览显示 `A OR B AND C`（SQL 优先级为 `A OR (B AND C)`），后端执行的是 `((A OR B) AND C)`，复制预览 SQL 可能查到不同结果。
- 根因：同一套过滤条件在两个地方各实现了一次拼接，前端没有按后端规则加括号。
- 修复（推荐从根上消除重复）：在 `RowsResult` 中返回服务端实际执行的 `EffectiveSQL`，前端只展示该字段；`ExportTable`/`ExportTableXLSX` 复用同一构造函数。若暂时不改接口，前端按后端规则补全括号：每新增一个条件都用 `(<已有表达式> CONNECTOR (<条件>))` 包裹。
- 验收：构造 3 个条件、连接符为 `AND/OR/OR`，比较预览 SQL 与 `RowsResult.EffectiveSQL` 的括号结构；对同一数据集执行两者，行集合必须一致。

---

## P1：需求与设计缺陷

### 会话与连接

1. **连接数膨胀**：每个标签页、连接树、AI 面板各开一个会话，每个会话再建一个 2 连接的 admin 池（`session.go:96-104`）。改法：引入"连接级共享会话 + 引用计数"，标签页复用连接树会话，关闭最后一个引用时再释放；`admin` 池降为单连接（只用于 KILL）。
2. **监控被长查询阻塞**：`Processlist/Kill` 与查询共用 pinned 连接并抢 `runMu`（`meta.go:381-427`）。改法：这两个操作改走 `admin` 连接（与 `Cancel` 一致），并在 UI 上标注"通过辅助连接执行"。
3. **Cancel 的降级会断连接**：`session.go:409-417` 在拿不到 `ConnectionID` 时调用 `cancel()`，go-sql-driver 会关闭底层连接，事务状态丢失。改法：会话打开时把 `loadInfo` 失败从"仅记 unknown"改为"重试一次 / 记录失败原因"，KILL 拿不到 ID 时返回 `false` 而不是静默断连；前端提示"无法取消，请等待或重连"。
4. **会话回收对前端不可见**：`Manager.Reap` 静默关闭。改法：所有读接口返回 409/400 并带固定错误码 `SESSION_EXPIRED`，前端按错误码而不是字符串匹配重连（`app.js:182-185`）。

### 查询与结果

5. **SELECT 结果无分页**：只有 `maxRows` 截断（默认 1000、上限 10000）。改法：结果集带 `hasMore` 与 `nextOffset`，或提供"服务端游标"模式；短期至少提供"继续取下一页"按钮，复用同一 SQL 加 `LIMIT/OFFSET`。
6. **超长单元格不可恢复**：`EncodeCell` 截断到 1 MiB（`query.go:10,58-83`），查询结果的"详情"没有回读通路（只有表数据能按主键回读）。改法：结果单元格附 `truncated:true` + `rowKey`（若结果集含主键列）或提供 `/api/query/cell` 按语句 + 行号重新取；否则在 UI 明确"该值仅展示前 1 MiB"。
7. **导出静默截断**：CSV `LIMIT 500000`、XLSX 结果 5 万行、单元格 1 MiB（`table.go:291`、`server/xlsx.go:44`）。改法：在响应头/文件内写入截断标记；超过阈值时先询问用户；流式导出时周期性 flush 并在末尾追加 `-- truncated at N rows`。
8. **Excel 的 SQL 工作表不含过滤条件**：前端表导出只传 `database/table/orderBy/filters`，`handleExportXLSX` 回退成 `SELECT * FROM db.table`。改法：由服务端用与查询相同的构造函数生成 `EffectiveSQL` 并写入 SQL 表（与 P0-9 同源），前端不再自拼 SQL 文本。
9. **历史记录明文落盘**：`config.go:397-407` 把完整 SQL（含 INSERT 的敏感值）写入 `history.json`。改法：默认只存语句首行 + 摘要（如 SHA-256 前 16 位 + 命中的表名），提供"保存完整 SQL"开关；至少保证 `history.json` 0600 并在设置页明示。

### 数据编辑

10. **无主键即完全只读**：`table.go:172-174`。改法：无主键时尝试"所有 NOT NULL 的唯一键"作为行标识；都没有时降级为只读并在 UI 说明原因。
11. **写操作无事务/无并发保护**：单语句即时生效，后写覆盖先写。改法：保留单语句，但在 `UPDATE/DELETE` 的 WHERE 中附带读取时的全部列值或版本列（乐观锁），`affected=0` 时提示"数据已被修改，请刷新"。
12. **UpdateRow 未排除主键列**：`table.go:179-192` 与 `RowSQL` 的策略相反。改法：`changes` 中出现 PK 列时直接返回 400，或在 UI 禁止编辑 PK（只允许通过"生成 SQL"显式修改）。
13. **插入对话框默认值语义错误**：`app.js:1933` 把列默认值当普通字符串回填，`CURRENT_TIMESTAMP` 会被当字面量写入。改法：每个字段提供"使用默认值 / NULL / 输入值"三态，默认值只作为占位提示；提交时未填字段直接省略列，让数据库计算默认值。

### 查询构建与分页

14. **无主键表分页不稳定**：`buildOrder` 在无排序无主键时返回空（`table.go:437-445`），翻页可能重复/漏行，导出同样受影响。改法：无主键时 UI 给出"分页顺序不稳定"提示；可选用所有列 `ORDER BY`（小表）或要求用户先选排序。
15. **IN 条件按逗号拆分**：`table.go:414-423`，无法筛选含逗号的值。改法：前端用可增删的值标签（chips）提交数组，后端接收 `[]string`；兼容旧格式时支持反斜杠转义。
16. **布尔分组能力缺失**：前端只支持逐行 AND/OR，不能加括号。改法：引入简单条件树（`{op:"and"|"or", items:[...]}`），前后端共用同一序列化结构，并在 UI 上显示括号层级。
17. **总计行数永远不显示**：前端固定 `count:false`（`app.js:1394`），`tab.total` 是死分支。改法：加"统计总数"按钮，单独发 `COUNT(*)`（超时 10s，失败则显示"—"），不要阻塞首屏。

### 导入 / 导出 / 备份

18. **导入一行失败全回滚**：`import.go:322`、`insert.go:38-77`，5 万行硬上限。改法：分批提交（每批 500–1000 行）并记录逐行错误；提供"出错继续/出错停止"；返回前 20 条错误（行号 + 列名 + 原因）。
19. **导入静默 TrimSpace**：`import.go:501`。改法：只用 `TrimSpace` 判断是否为空，写入时保留原值；对 CHAR/VARCHAR 至少提供"保留前后空格"选项。
20. **上传临时文件无人清理**：`import.go:65-89` 只在下次上传时顺带清理。改法：启动时启动一个 `time.Ticker` 清理协程，进程退出时删除 `navmini-imports` 目录；上传失败也删除半成品。
21. **快速备份能力受限**：目标名正则 `[A-Za-z0-9_]`（`backup.go:24`）、只能同库、不能落文件、data 模式要求目标已存在。改法：用 `information_schema` 校验目标名合法性而不是字符正则；支持 `db.table` 目标；增加"导出为 .sql"复用 dump 逻辑。
22. **备份/导出阻塞整个会话**：`runMu` 全程持有。改法：导出走独立只读连接（新建一个 `sql.DB` 或从池中取），避免阻塞同一会话的其他操作。

### 监控

23. **权限依赖未处理**：`SHOW GLOBAL STATUS / PROCESSLIST / KILL` 需要 PROCESS/REFRESH。改法：启动监控时探测权限，不足时降级为 `SHOW SESSION STATUS` + 隐藏 KILL，并显示原因（"当前账号缺少 PROCESS 权限"）。
24. **QPS 口径错误**：用 `Queries/Uptime` 的历史平均值，标签却写"查询/秒"。改法：保留上次轮询的 `Queries` 与时间戳，计算瞬时 QPS；平均值单独标注为"平均 QPS"。
25. **可以 KILL 自己**：进程列表包含当前会话，无排除。改法：用 `ServerInfo.ConnectionID` 标记本连接，隐藏或禁用其 KILL 按钮。
26. **5 秒轮询重建 DOM**：`renderMonitor` 每次 `innerHTML=''`，滚动与选中丢失，后台标签页也轮询。改法：`document.hidden` 时暂停；进程表按 id 做 keyed diff，只更新变化的行；提供 5s/15s/关闭三档。

### AI 助手

27. **权限判定误杀与漏放**：`ai/guard.go:74-76` 对 `WITH` 做子串匹配，`updated_at`、`deleted_at` 等列名会触发"含写语句"；`SELECT LOAD_FILE()/SLEEP()/BENCHMARK()` 被当作只读放行。改法：
    - 用词边界（`regexp \bINSERT\b`）并跳过字符串/注释后再匹配；
    - `WITH` 只检查最外层随后的语句首关键字（`SELECT` 为读，`UPDATE/DELETE/INSERT` 拦截）；
    - 只读语句增加危险函数黑名单：`LOAD_FILE`、`SLEEP`、`BENCHMARK`、`GET_LOCK`、`INTO OUTFILE/DUMPFILE`。
28. **Provider 逻辑重复**：`ai/local.go` 与 `server/ai_provider.go` 各有一份 `normalize/providerProtocol`，`aiStatePayload` 还硬编码 DeepSeek 模型列表（`ai_provider.go:64`）。改法：只保留 `ai` 包一份，server 直接调用；模型列表从配置/`/models` 获取，不再硬编码。
29. **超时不一致**：服务端 100s、HTTP client 90s（`ai.go:193`、`adapters.go:24`）。改法：client 超时 ≥ 服务端超时 + 余量；两轮 chat 使用同一个带截止时间的 ctx，第二轮前检查剩余时间。
30. **压缩包内存放大**：2000 条 × 2 MB 全部读入（`ai_archive.go:40-64`）。改法：设置全局解压预算（如 16 MB）与条目上限（500），逐条累计，超预算立即停止；对 tar 先看 `h.Size` 再读。
31. **附件截断不一致**：响应截 6000、prompt 截 30000。改法：统一为常量，响应里返回 `truncated:true` 与原始大小，让 UI 提示。
32. **token 估算粗糙**：`chars/3`（`ai_context.go:39`）。改法：按 CJK 字符比例估算（中文约 1.5 字/token），或直接展示"字符数 + 粗略 token 区间"，避免给用户精确假象。
33. **本地配置路径可任意读**：`localPath` 直接透传给 `os.ReadFile`。改法：只允许用户主目录下的固定文件名（`~/.claude/settings.json`、`~/.codex/config.toml`、`.env`），大小上限 1 MB，路径必须在 home 内；错误信息不回显文件内容。
34. **执行接口与"只生成"策略脱节**：任何持有 token 的客户端都能直接调 `/api/ai/execute`。改法：要么把该接口改名为通用的 `/api/query/execute` 并明确"等价于查询编辑器"，要么 chat 返回一次性 `sqlToken`，执行时校验 token + SQL 哈希，保证"执行的就是模型刚生成的那条"。

### 连接与安全

35. **SSH 主机密钥不校验**：`tunnel.go:49-52` 恒返回 nil，UI 却写"首次连接时自动信任"。改法：实现 TOFU：首次连接把指纹写入 `~/.navmini/known_hosts`，后续比对，不一致直接失败并展示两个指纹；需要跳过时提供显式开关"忽略主机密钥校验"。
36. **私钥口令无法输入**：`app.js` 的 `applyAuth()` 在 `auth === 'key'` 时隐藏密码框，而后端用 `cfg.Password` 作口令（`tunnel.go:90-92`）。改法：key 模式显示"私钥口令（可选）"独立字段，加密保存；保存时区分 SSH 密码与 key passphrase。
37. **ssh-agent 在 Windows 不可用**：`net.Dial("unix", ...)`（`tunnel.go:104`）对 Windows OpenSSH agent（命名管道）无效。改法：Windows 分支使用 `\\.\pipe\openssh-ssh-agent`（`go-winio`），失败时在 UI 提示改用私钥。
38. **token 进入日志与 URL**：`cmd/navmini/main.go:70-73,102` 打印带 token 的 URL，Windows 壳写入 `shell.log`。改法：日志只打印 `http://host:port/`；token 通过独立 stdout 行或环境变量交给壳；`/api/*` 不再接受 query 参数 token（header/cookie 已足够）。
39. **凭据加密的边界被夸大**：AES-256-GCM 密钥与密文同目录（`config.go:177`），无法清空已保存密码（`Upsert` 空值保留旧值）。改法：优先使用系统凭据库（macOS Keychain / Windows DPAPI / libsecret），退化为独立密钥文件时在文档中写明威胁模型；增加 `clearPassword`/`clearSSHPassword` 显式标志。

### 桌面壳与工程

40. **Windows 壳多开会互相覆盖可执行文件**：`cmd/navmini-windows/main_windows.go:32-44` 固定写到 `%LOCALAPPDATA%\NavMini\navmini-server.exe`，旧进程未退出时写入失败。改法：按版本分目录（`NavMini\<version>\`），已存在且哈希一致则跳过写入；用命名互斥量实现单实例，第二次启动直接激活已有窗口。
41. **i18n 覆盖不足**：`i18n.js` 用 DOM 文本遍历替换，`app.js` 中 0 处 `tr()`，监控表、Toast、服务端错误大量漏翻。改法：渲染时统一走 `tr()`（或至少对动态创建的 DOM 调用 `translateTree(el)`），错误信息在 API 层映射为稳定的英文 key；给 `EN` 表加覆盖率检查（扫描源码中的中文字面量并对比映射表）。

---

## P2：架构级调整

1. **共享会话与执行队列**：把"每个标签页一个会话"改为"每个连接一个会话 + 引用计数 + 语句级排队"，取消操作走辅助连接。需要重新设计 `Manager`、前端 session 生命周期和取消语义，单独排期。
2. **统一 SQL 构造层**：过滤/排序/分页/导出目前在前端、`Rows`、`ExportTable`、`ExportTableXLSX`、`RowSQL` 各自拼接。抽出一个 `querybuilder` 包，输出 SQL + 参数 + 展示文本，前端只渲染服务端返回的 `EffectiveSQL`。
3. **对象模型扩展**：补齐存储过程、函数、触发器、事件（`information_schema.ROUTINES/TRIGGERS/EVENTS`），对象树增加对应分组与 DDL 查看。
4. **结果流式与游标**：为大结果集提供游标/分页接口，替代 `maxRows` 硬截断；导出改走独立的只读连接，避免阻塞。
5. **SQL 文件导入**：当前只有 Excel 向导。`.sql` 文件可按 `SplitStatements` 逐条执行，复用现有历史/错误展示。
6. **可观测性与诊断**：增加 `/api/health`、请求 ID、结构化日志（JSON），导出失败时前端能拿到明确的错误码而不是"文件已损坏"。

---

## 回归测试清单（按 PR 归属）

| 测试 | 覆盖缺陷 |
|---|---|
| `TestDumpBinaryAndGenerated` | P0-2、P0-3 |
| `TestQueryMultiResultSets` | P0-4 |
| `TestRowsEffectiveSQLEquivalence` | P0-9、P1-14/16 |
| `TestSessionExpiryRetriesMutation`（前端手测脚本） | P0-5 |
| `TestAIExecuteRequiresSession` | P0-6 |
| `TestNCXRoundTripSSHKey` | P0-7 |
| `TestBaseTypeDetection` | P0-8 |
| `TestImportKeepsWhitespaceAndReportsRowErrors` | P1-18/19 |
| `TestClassifyWordBoundary` | P1-27 |
| `TestTunnelKnownHostsMismatch` | P1-35 |
| `TestArchiveBudget` | P1-30 |

---

## 变更影响文件

- 前端：`web/js/ai.js`、`web/js/app.js`、`web/js/i18n.js`
- 后端核心：`internal/mysqlx/{query,table,dbdump,sqlgen,meta,session,tunnel}.go`、`internal/server/{ai,ai_archive,ai_provider,import,ncx,xlsx,api}.go`
- 配置与安全：`internal/config/config.go`、`cmd/navmini/main.go`、`cmd/navmini-windows/main_windows.go`
- 文档：`README.md`、`README.zh-CN.md`（导出限制、SSH 主机密钥策略、凭据存储威胁模型需要同步修正）
