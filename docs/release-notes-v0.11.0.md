# NavMini v0.11.0

发布日期：2026-12-14

## 本次改动

- 左侧连接树按「已连接数据源 / 其他数据源」分组
- 已连接数据源右键新增「断开链接」
  - 关闭连接树、查询页、表页和 AI 的会话
  - 不删除连接配置，点击连接可重新连接
- 表浏览器从右侧抽屉移到中间页签
  - 新增「全部 / 表 / 视图」导航
  - 保留表和视图搜索、刷新、直接打开
  - 不再占用右侧空间
- 设置新增「点击数据库时自动打开表浏览器」
  - 默认开启
  - 关闭后点击数据库改为展开左侧表树
- 保持 AI 按库/表选择和表结构编辑功能

## 下载

| 文件 | 大小 | SHA-256 |
|---|---|---|
| `NavMini-0.11.0-macos-arm64.dmg` | 5.6 MB | `02dc85ff41c8da8997dd53482899e00a0adc7f3d7a3a9014bf31b96d3671bf64` |
| `NavMini-0.11.0-windows-amd64.exe` | 16.4 MB | `6a8c48726dc72ad50072f5d4e896f1415c10533f0c60ab7e7d3fd9e591a6ba54` |
| `NavMini-0.11.0-windows-amd64.zip` | 6.5 MB | `67b5e54fe883637892baf838a5c78fb5d4679c1735eef61bc4501f7545199a0b` |

## 安装

### macOS（Apple Silicon，macOS 13+）

打开 DMG → 拖入 Applications。被 Gatekeeper 拦截时右键打开，或：
`xattr -dr com.apple.quarantine /Applications/NavMini.app`

### Windows（x64）

双击 `NavMini.exe`，需要 WebView2 Runtime；单 exe 原生窗口，不使用浏览器。
