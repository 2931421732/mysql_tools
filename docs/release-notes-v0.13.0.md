# NavMini v0.13.0

发布日期：2026-12-15

## SQL 美化

- 查询界面工具栏新增「美化」按钮
- 优先美化当前选中的 SQL，未选中时美化整个编辑器
- 按 SELECT 字段分行
- FROM / JOIN 分行并缩进
- WHERE / HAVING 按 AND / OR 分行
- GROUP BY / ORDER BY 字段分行
- 嵌套 SELECT 自动递归缩进
- 保留大小写、字符串、注释、函数和括号结构
- 只调整空白，不改变 SQL Token 顺序和语义
- 带优化器 Hint（`/*+ ... */`）的 SQL 保持原样
- 使用编辑器原生替换，支持撤销

已验证示例包括子查询、UNION、WITH CTE、BETWEEN / CASE、字符串内关键字与逗号、
`N'...'` / `_utf8mb4'...'`、多语句和选择片段；格式化前后 Token 完全一致。

## 下载

| 文件 | 大小 | SHA-256 |
|---|---|---|
| `NavMini-0.13.0-macos-arm64.dmg` | 5.6 MB | `1fbb0fe395e19f20afbd84357e8e19655cfa3bf743dcecacd460943970973d19` |
| `NavMini-0.13.0-windows-amd64.exe` | 16.4 MB | `a7184da80e3716e534fc062e19101647e7c192de108e0f374f44f2540bbaa535` |
| `NavMini-0.13.0-windows-amd64.zip` | 6.5 MB | `506a266e9366acc4936851706d09f5bdd61e43dea3fe7cc9eb33b9abf0ff8ee6` |

## 安装

### macOS（Apple Silicon，macOS 13+）

打开 DMG → 拖入 Applications。被 Gatekeeper 拦截时右键打开，或：
`xattr -dr com.apple.quarantine /Applications/NavMini.app`

### Windows（x64）

双击 `NavMini.exe`，需要 WebView2 Runtime；单 exe 原生窗口，不使用浏览器。
