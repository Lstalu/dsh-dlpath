# Changelog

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
