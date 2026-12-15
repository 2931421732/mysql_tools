# NavMini v0.12.1

发布日期：2026-12-15

## 修复

- 修复详情面板打开后切换单元格不更新的问题：
  - 左键或右键选中其他单元格时，详情面板自动更新
  - 右键菜单「查看详情」仍可强制打开/刷新
  - 异步读取仍按序号校验，旧响应不会覆盖新选择
- 使用真实表 `geekplus_tool_hub.api_call_log` 验证：
  - id → request_method → project_id 连续切换
  - 详情标题和内容均立即跟随当前单元格

## 下载

| 文件 | 大小 | SHA-256 |
|---|---|---|
| `NavMini-0.12.1-macos-arm64.dmg` | 5.6 MB | `2dfa07ca09cc2f64ab08e60197ad6dccbf4236de7867a1db0cbbc410ee5397b1` |
| `NavMini-0.12.1-windows-amd64.exe` | 16.4 MB | `1b322c0edc94bd206edd57bee48c23168bcae9e190d929735194eeb3929fcced` |
| `NavMini-0.12.1-windows-amd64.zip` | 6.5 MB | `dec479b4e324e5acf59f6cc83340239a9d9a4bba91e917fb97e3d6c98ba877e4` |

## 安装

### macOS（Apple Silicon，macOS 13+）

打开 DMG → 拖入 Applications。被 Gatekeeper 拦截时右键打开，或：
`xattr -dr com.apple.quarantine /Applications/NavMini.app`

### Windows（x64）

双击 `NavMini.exe`，需要 WebView2 Runtime；单 exe 原生窗口，不使用浏览器。
