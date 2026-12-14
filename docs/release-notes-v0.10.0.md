# NavMini v0.10.0

发布日期：2026-12-14

## AI 助手

- 新增按数据库选择具体表：
  - AI 面板的「选择表」可按库勾选表/视图
  - 只把选中表的结构发给模型，减少上下文
  - 不选则继续使用所选库的完整 Schema
- 修复 AI 面板发送按钮被挤压/不可见的问题：
  - 简化输入框底部工具条
  - 发送按钮固定可见
- 继续保留查询/排障双模式、当前 SQL 和错误上下文、上下文预算预览

## 表结构编辑

- 结构页新增「编辑结构」按钮
- 支持：
  - 修改字段类型、NULL、默认值、注释
  - 新增字段
  - 删除字段（保存前确认）
- 后端生成单个 `ALTER TABLE` 语句执行，支持 `MODIFY` / `ADD` / `DROP COLUMN`
- 保留已有字段的字符集、排序规则、AUTO_INCREMENT、ON UPDATE 选项
- 生成列只读；已有字段名不可重命名
- 保存后清理表结构缓存并重新加载结构和数据

## 下载

| 文件 | 大小 | SHA-256 |
|---|---|---|
| `NavMini-0.10.0-macos-arm64.dmg` | 5.6 MB | `57df0dc198c38ec65eb8ba247ff92089fc3206d9f695d5abb1bc1ec5c4b06bd9` |
| `NavMini-0.10.0-windows-amd64.exe` | 16.3 MB | `c05750fc916f3414c8804a42eac7e07f7ed6b8f9e8f1f37a7d0ca7eeb29d2f4b` |
| `NavMini-0.10.0-windows-amd64.zip` | 6.5 MB | `e967294337d31a99ca5ec08ba46ed70c318d3738c5deb5eea01336579a24544d` |

## 安装

### macOS（Apple Silicon，macOS 13+）

打开 DMG → 拖入 Applications。被 Gatekeeper 拦截时右键打开，或：
`xattr -dr com.apple.quarantine /Applications/NavMini.app`

### Windows（x64）

双击 `NavMini.exe`，需要 WebView2 Runtime；单 exe 原生窗口，不使用浏览器。
