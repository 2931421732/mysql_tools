# NavMini v0.12.0

发布日期：2026-12-15

## 本次改动

- 右键单元格新增「转时间戳」
  - 10~16 位时间戳转为本地日期时间
  - 仅改变界面显示，可「还原原始值」
  - 不修改数据库，编辑仍提交原始值
- 表头新增表状态与大小
  - 使用 `SELECT 1 ... LIMIT 1` 判断是否为空表
  - 显示「空表 / 有数据」
  - 显示数据 + 索引总大小
- 筛选查询时显示「查询中…」
  - 顶部提示条 + 状态栏
  - 保留当前数据，查询完成后刷新
- 筛选条件新增启用勾选框
  - 取消勾选后条件不进入 SQL
  - 对应 AND / OR 连接符自动忽略，不会出现空连接
- 右键「查看详情」始终以点击单元格为准
  - 立即切换标题，加载期间显示加载中
  - 异步返回按请求序号校验，旧请求不会覆盖新选择
- 表数据「添加条件」不再默认填充字段，字段留空由用户输入

## 下载

| 文件 | 大小 | SHA-256 |
|---|---|---|
| `NavMini-0.12.0-macos-arm64.dmg` | 5.6 MB | `912598d034945503d75056698399fac3d6d70e6577ddfca06df01663aa932a2b` |
| `NavMini-0.12.0-windows-amd64.exe` | 16.4 MB | `f5228308f1436bdf87697fafeb0901d14efdf0cdc49d3ae846fb79692f1a1113` |
| `NavMini-0.12.0-windows-amd64.zip` | 6.5 MB | `c37e59dc7d2731f9cf71a2d7cfa3b5c6c9879e3bad9be09c8f25058bf1987371` |

## 安装

### macOS（Apple Silicon，macOS 13+）

打开 DMG → 拖入 Applications。被 Gatekeeper 拦截时右键打开，或：
`xattr -dr com.apple.quarantine /Applications/NavMini.app`

### Windows（x64）

双击 `NavMini.exe`，需要 WebView2 Runtime；单 exe 原生窗口，不使用浏览器。
