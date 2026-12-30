# Changelog

## 1.2.0 (2026-12-30)

- 适配 DSH `0.4.0-rc.2`：peerDependencies 升至 `@deepseek-ai/cordis ~4.3.0`、`@deepseek-ai/dsh-tools 0.4.0-rc.2`。
- curl 兜底改用 0.4 的 `ctx.shell.resolve()` + `ctx.shell.execute()` + `handle.result()`（保留旧 `resolve()` + `run()` 兼容分支），并保留 `timeoutMs` / `sandboxPolicy` 传递。
- 复核 0.4 的 `ctx.fs`、`ctx.sandboxPolicy`、`ctx.web.fetch`（`body.content`）、`webServer.register`、`defineTool`、`uiWorkspace.pickDirectory()` 与 `settings.section` 插槽契约。
- 测试更新为 0.4 宿主版本断言与 `execute`/`result` mock，新增 shell 规格断言。

## 1.1.0 (2026-12-27)

- 适配 DSH `0.3.0-rc.5`：peerDependencies 升至 `@deepseek-ai/cordis ~4.2.1`、`@deepseek-ai/dsh-tools 0.3.0-rc.5`。
- 修复设置页「浏览…」：rc5 的目录选择服务是 `uiWorkspace.pickDirectory()`，不再从 `workspaces` 服务调用；插件声明注入 `uiWorkspace`，服务缺失或选择失败时显示明确提示。
- 宿主 5 条 Web 路由改用 rc5 的 `effect(() => webServer.register(...))` 管理，卸载时释放注册。
- 公开读写操作等待异步配置加载与默认目录探测完成，避免启动瞬间读到旧默认位置。
- 文本保存返回值 `size` 改为 UTF-8 字节数，与实际落盘大小一致。
- 修复 C 盘目标被重定向时，`saveAt` 与 `curlDownload` 返回的 `original` 误报重定向后路径的问题；现在返回调用方请求的路径，实际落盘路径仍由 `target` 给出。
- `dlpath` 服务补充导出既有 `resetDir()`，便于调用方恢复探测到的默认目录。
- 新增测试、rc5 兼容检查和 README 兼容说明。

## 1.0.0 (2026-08-18)

- 首个发布版：静态 profile 插件，随部署自动加载。
- 功能：
  - `download_file` / `dlpath_status` / `dlpath_set_dir` 三个模型工具
  - 每次下载自动新建时间戳文件夹
  - C 盘非必要路径自动重定向规则
  - web.fetch 优先 + curl 兜底（支持二进制）
  - 设置页「下载存储」（侧边栏 → 设置）
  - `/dlpath/*` 文件路由 + `/dlpath-api/*` JSON API
- 修复：工具 `parameters` 使用 dsh-tools 要求的扁平参数表格式。
