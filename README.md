# dsh-dlpath · 固定下载路径插件

为 [DeepSeek Harness](https://github.com/deepseek-ai) 提供**固定的下载/存储目录**：默认存储位置可在设置页修改；下载自动新建时间戳文件夹；C 盘非必要路径自动重定向到存储位置，避免文件散落 C 盘。

> 纯静态 profile 插件，随部署自动加载，无需每次手动运行。

## 功能

- **固定存储位置**：所有下载统一进入默认存储目录（自动探测首个可写的非 C 盘 `Downloads`：D→E→F→G，全部不可写时退回系统下载目录）。
- **下载自动建文件夹**：每次下载在存储目录下自动新建时间戳文件夹存放文件（如 `D:\Downloads\2026-08-17-153025\xxx`）；支持 `subdir` 显式子目录。
- **C 盘重定向规则**：仅「必须留在 C 盘」的路径（`C:\Windows`、`Program Files*`、`ProgramData`、`AppData`、用户点目录如 `.dsh`）保留原位；其余指向 C 盘的保存目标自动重定向到存储位置；非 C 盘路径不干预。
- **双通道下载**：优先 `web.fetch`（文本）；web provider 缺失时自动回退 `curl.exe`（经宿主 shell，支持二进制）。
- **GUI 设置页**：侧边栏 → 设置 →「下载存储」——查看/修改存储位置（目录浏览使用 DSH 0.4.0-rc.2 的 `uiWorkspace.pickDirectory()`）、落盘规则说明、已存文件列表（可下载）。
- **文件取回路由**：`/dlpath/<目录>/<文件>` 直接下载（支持子目录）。

## 安装

### 方式一：从 GitHub（推荐）

```sh
dsh plugin --profile web add lstalu/dsh-dlpath
```

### 方式二：本地 link（开发）

在 profile 的 `package.json` 添加依赖并加入 `dsh.profile.bundles`：

```jsonc
// dsh-home/profiles/web/package.json
{
  "dependencies": { "dsh-dlpath": "link:F:/path/to/dsh-dlpath" },
  "dsh": { "profile": { "bundles": [ "…", "dsh-dlpath" ] } }
}
```

然后在 `dsh-home/profiles/web/node_modules` 建立链接（或 `pnpm install`），重启 DSH。

> 依赖说明：插件在运行时使用宿主的 `@deepseek-ai/dsh-tools`（peerDependency），浏览器设置页依赖客户端的 `uiWorkspace` 服务。当前版本面向 DSH `0.4.0-rc.2`：peer 为 `@deepseek-ai/cordis ~4.3.0`、`@deepseek-ai/dsh-tools 0.4.0-rc.2`。本地 link 安装时应确保这些 peer 从 DSH 安装的宿主模块解析；不要安装一份不匹配的独立副本。

## 兼容性与测试

- 支持版本：DSH `0.4.0-rc.2`（Node.js ≥ 22.13）。
- 宿主半体沿用 `defineTool` 的扁平参数表、注册三个工具与 `dlpath` 服务；5 条 Web 路由均通过 `webCtx.effect(() => webServer.register(...))` 注册，随插件卸载释放；异步初始化完成前，公开的读写操作会等待最终存储位置就绪。
- curl 兜底使用 0.4 的 `ctx.shell.resolve()` + `ctx.shell.execute()` + `handle.result()`（同时兼容旧的 `resolve()` + `run()`），并把 `timeoutMs` 与 `sandboxPolicy` 传给 shell。
- 浏览器半体使用 0.4 的模块加载契约（`window.__ModuleLoader__.load`、`inject = ["slots", "uiWorkspace"]`）和 `uiWorkspace.pickDirectory()`。
- 自动化测试：`npm test`。设置 `DSH_CORE` 为解包后的 DSH `dsh` 目录（内含 `node_modules/@deepseek-ai`）后，测试会解析并导入其中的真实 `dsh-tools` 校验工具定义。没有该环境时仍运行独立的路径/客户端/路由单元测试，依赖宿主的用例会明确显示 skip；这不等于完成实机兼容验证。
- 待实机确认：在真实 DSH 0.4.0-rc.2 中加载插件，打开设置页并用系统目录对话框选取目录、保存配置、重启后确认持久化；登录浏览器后验证三条工具、下载通道和取回链接。自动化测试不替代这些检查。

## 使用

- **模型工具**：
  - `download_file(url, name?, subdir?, target?)` — 下载到固定存储位置
  - `dlpath_status()` — 查看当前存储位置 / 是否在 C 盘 / 配置文件
  - `dlpath_set_dir(dir)` — 更改默认存储位置（目录不存在自动创建，持久化）
- **设置页**：侧边栏 → 设置 →「下载存储」
- **取回文件**：`http://127.0.0.1:<端口>/dlpath/<目录>/<文件>`

## 配置

配置文件：DSH 策略锚点 `workspaceRoot` 目录下的 `dlpath.config.json`（JSON：`{ "dir": "F:/Downloads" }`；通常位于用户家目录），由插件读写，进程重启后自动恢复。

## 目录结构

```
dsh-dlpath/
├── package.json        # 包声明（dsh.bundle.patch + dsh.client）
├── cordis.patch.yml    # 宿主组合行（insert dlpath）
├── index.mjs           # 宿主半体：3 个工具 + dlpath 服务 + /dlpath 路由 + /dlpath-api/* API
├── lib/client.js       # 浏览器半体：设置页「下载存储」
└── tests/              # Node.js 内置测试与 0.4 兼容检查
```

## 限制

- `web.fetch` 只返回文本/html 正文；二进制文件经 curl 兜底通道下载。
- `/dlpath` 路由只服务文本文件（读取通道限制）。
- 浏览器「另存为」的目标目录由浏览器设置决定，不受本插件控制。

## License

MIT © [lstalu](https://github.com/lstalu)
