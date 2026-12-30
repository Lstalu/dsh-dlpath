// dsh-dlpath 固定下载路径插件（宿主半体）
// 静态 profile 插件：随部署自动加载，无需在「Cordis 插件」面板手动运行。
// 能力：download_file / dlpath_status / dlpath_set_dir 工具、dlpath 服务、
// /dlpath/* 文件路由、/dlpath-api/* JSON API（供设置页使用）。
// 依赖由 DSH 宿主按 peerDependencies 提供（当前支持 0.4.0-rc.2）。
import { defineTool } from '@deepseek-ai/dsh-tools'

const name = 'dlpath'
const inject = ['fs', 'web', 'sandboxPolicy', 'tools']

function apply(ctx) {
  const fsSvc = ctx.fs
  const web = ctx.web
  const policy = ctx.sandboxPolicy
  // 插件上下文中的 workspaceRoot 是无会话 cwd 时的 workspace-write 回退根（OS 家目录）
  const anchor = policy.workspaceRoot
  const CONFIG_NAME = 'dlpath.config.json'

  // 显式放宽写策略：存储目录可能位于任意盘（D:\Downloads 等），与宿主会话的 danger-full-access 一致
  let writePolicy
  try {
    writePolicy = policy.resolve({ mode: 'danger-full-access' })
  } catch (err) {
    console.log('[dlpath] write policy resolve failed, falling back: ' + String(err && err.message || err))
  }
  const wp = writePolicy

  // ---------- 路径工具 ----------
  const join = (...segs) => segs.filter((s) => s != null && s !== '').join('/')
  const norm = (p) => String(p).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '')
  const isAbs = (p) => /^[a-zA-Z]:\//.test(p) || /^\/\//.test(p)
  const driveOf = (p) => { const m = /^([a-zA-Z]):\//.exec(norm(p)); return m ? m[1].toLowerCase() : null }
  const baseName = (p) => { const s = norm(p); const i = s.lastIndexOf('/'); return i >= 0 ? s.slice(i + 1) : s }
  const dirName = (p) => { const s = norm(p); const i = s.lastIndexOf('/'); return i >= 0 ? s.slice(0, i) : '' }
  const lower = (p) => norm(p).toLowerCase()
  const isOnC = (p) => driveOf(p) === 'c'

  // ---------- C 盘必要路径（保留原位，不重定向） ----------
  const ESSENTIAL_PREFIXES = [
    'c:/windows', 'c:/program files', 'c:/program files (x86)', 'c:/programdata',
    'c:/$recycle.bin', 'c:/users/public', 'c:/users/default',
  ]
  const isEssential = (p) => {
    const l = lower(p)
    for (const e of ESSENTIAL_PREFIXES) if (l === e || l.startsWith(e + '/')) return true
    // 任意用户的 AppData
    if (/^c:\/users\/[^/]+\/appdata(\/|$)/.test(l)) return true
    // 用户家目录下的点目录（.dsh / .claude / .ssh / .codex 等）
    if (/^c:\/users\/[^/]+\/\.[^/]+(\/|$)/.test(l)) return true
    return false
  }

  // ---------- 默认存储位置：首个可写的非 C 盘 Downloads，全失败退回家目录 Downloads ----------
  const DRIVE_CANDIDATES = ['D', 'E', 'F', 'G']
  let defaultDir = join(anchor, 'Downloads')

  const ensureDir = async (d) => {
    const t = await fsSvc.resolve(d)
    const info = await fsSvc.stat(t)
    if (info && info.type === 'directory') return t
    // writeText 会递归创建父目录
    await fsSvc.writeText(await fsSvc.resolve(join(d, '.dlpath-init')), '', undefined, undefined, wp)
    const info2 = await fsSvc.stat(t)
    return info2 ? t : null
  }

  const resolveDefaultDir = async () => {
    for (const drv of DRIVE_CANDIDATES) {
      const candidate = drv + ':/Downloads'
      try {
        const t = await ensureDir(candidate)
        if (t) return norm(fsSvc.processPath(t))
      } catch (err) {
        console.log('[dlpath] candidate failed: ' + candidate + ' - ' + String(err && err.message || err))
      }
    }
    try {
      const fallback = join(anchor, 'Downloads')
      const t = await ensureDir(fallback)
      if (t) return norm(fsSvc.processPath(t))
    } catch (err) {
      console.log('[dlpath] fallback failed: ' + String(err && err.message || err))
    }
    return join(anchor, 'Downloads')
  }

  // ---------- 配置（持久化到锚点目录 dlpath.config.json） ----------
  let dir = defaultDir
  let configTarget = null
  // 异步读取配置、探测默认目录完成后，公开操作才能使用最终存储位置。
  let ready = null
  const whenReady = async () => { if (ready) await ready }

  const loadConfig = async () => {
    try {
      configTarget = await fsSvc.resolve(CONFIG_NAME, { cwd: anchor })
      const info = await fsSvc.stat(configTarget)
      if (info && info.type === 'file') {
        const text = await fsSvc.readText(configTarget)
        const parsed = JSON.parse(text)
        if (parsed && typeof parsed.dir === 'string' && parsed.dir.trim() !== '') {
          dir = norm(parsed.dir.trim())
        }
      }
    } catch (err) {
      console.log('[dlpath] config load failed: ' + String(err && err.message || err))
    }
  }

  const saveConfig = async () => {
    if (!configTarget) configTarget = await fsSvc.resolve(CONFIG_NAME, { cwd: anchor })
    await fsSvc.writeText(configTarget, JSON.stringify({ dir: dir }, null, 2), undefined, undefined, wp)
  }

  const status = async () => {
    await whenReady()
    const t = await fsSvc.resolve(dir)
    const info = await fsSvc.stat(t)
    return {
      dir: dir,
      exists: !!(info && info.type === 'directory'),
      onC: isOnC(dir),
      anchor: anchor,
      defaultDir: defaultDir,
      configPath: configTarget ? fsSvc.processPath(configTarget) : join(anchor, CONFIG_NAME),
      essential: [
        'C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData',
        'C:\\Users\\<用户>\\AppData', 'C:\\Users\\<用户>\\.dsh 等点目录',
      ],
      rule: '默认存储位置 = 首个可写的非 C 盘 Downloads（D→E→F→G），全部不可写时退回系统下载目录。下载时在存储目录下自动新建一个时间戳文件夹存放文件；仅「必须留在 C 盘」的路径保留原位；其余指向 C 盘的保存目标会被自动重定向到默认存储位置；非 C 盘路径不受影响。',
    }
  }

  // 把调用方传入的路径规范化为绝对路径（兼容 Windows 反斜杠和相对路径）
  const requestedPath = (p) => {
    const raw = String(p == null ? '' : p).trim()
    const normalized = norm(raw)
    return isAbs(normalized) ? normalized : join(anchor, normalized)
  }

  // decide：给定一个期望路径，返回实际应落盘的位置（先规范化，再判断绝对性，兼容 Windows 反斜杠）
  const decide = (p) => {
    const abs = requestedPath(p)
    const l = lower(abs)
    const dl = lower(dir)
    if (l === dl || l.startsWith(dl + '/')) return { target: abs, relocated: false, reason: 'already-in-storage' }
    if (!isOnC(abs)) return { target: abs, relocated: false, reason: 'not-on-c' }
    if (isEssential(abs)) return { target: abs, relocated: false, reason: 'essential-on-c' }
    return { target: join(dir, baseName(abs)), relocated: true, reason: 'relocated-from-c' }
  }

  // ---------- 保存能力 ----------
  const sanitizeName = (name) => {
    const base = baseName(String(name == null ? '' : name).trim()).replace(/[<>:"|?*]/g, '_')
    return base === '' || base === '.' || base === '..' ? 'file.txt' : base
  }

  const sanitizeSubdir = (subdir) => {
    const rel = norm(String(subdir == null ? '' : subdir)).replace(/^\/+|\/+$/g, '')
    const segs = rel === '' ? [] : rel.split('/')
    for (const s of segs) if (s === '' || s === '.' || s === '..' || s.includes(':')) return ''
    return segs.join('/')
  }

  // 每次下载自动新建的时间戳文件夹名，如 2026-08-17-153025
  let folderCounter = 0
  const pad = (n) => (n < 10 ? '0' + n : '' + n)
  const newFolderName = () => {
    try {
      const d = new Date()
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds())
    } catch (err) {
      folderCounter += 1
      return 'dl-' + folderCounter
    }
  }

  // saveText：未指定 subdir 时自动新建一个时间戳文件夹（下载默认行为）
  const saveText = async (name, content, subdir) => {
    await whenReady()
    const explicit = sanitizeSubdir(subdir)
    const rel = explicit !== '' ? explicit : newFolderName()
    const safe = sanitizeName(name)
    const want = join(dir, rel, safe)
    let target = want
    let n = 1
    for (;;) {
      const t = await fsSvc.resolve(target)
      const info = await fsSvc.stat(t)
      if (!info) break
      const dot = safe.lastIndexOf('.')
      const stem = dot > 0 ? safe.slice(0, dot) : safe
      const ext = dot > 0 ? safe.slice(dot) : ''
      target = join(dir, rel, stem + ' (' + n + ')' + ext)
      n += 1
    }
    const tt = await fsSvc.resolve(target)
    await fsSvc.writeText(tt, content, undefined, undefined, wp)
    return { path: fsSvc.processPath(tt), size: Buffer.byteLength(String(content), 'utf8'), name: baseName(target), folder: rel }
  }

  const saveUrl = async (url, name, subdir, signal) => {
    await whenReady()
    let result
    try {
      result = await web.fetch({ url: url }, signal)
    } catch (err) {
      return { ok: false, reason: '获取失败: ' + String(err && err.message || err) }
    }
    if (result.statusCode >= 400) {
      return { ok: false, reason: 'HTTP ' + result.statusCode, statusCode: result.statusCode, url: result.url }
    }
    const body = result.body
    const content = body && typeof body.content === 'string' ? body.content : ''
    const fromUrl = baseName((url.split('?')[0] || '')) || 'download.txt'
    const saved = await saveText(name || fromUrl, content, subdir)
    return {
      ok: true, path: saved.path, size: saved.size, name: saved.name, folder: saved.folder,
      statusCode: result.statusCode, url: result.url, truncated: !!result.truncated,
    }
  }

  const saveAt = async (targetPath, content) => {
    await whenReady()
    const original = requestedPath(targetPath)
    const d = decide(original)
    if (d.relocated) {
      const saved = await saveText(baseName(d.target), content)
      return { ok: true, path: saved.path, size: saved.size, relocated: true, original: original, reason: d.reason, folder: saved.folder }
    }
    const tt = await fsSvc.resolve(d.target)
    await fsSvc.writeText(tt, content, undefined, undefined, wp)
    return { ok: true, path: fsSvc.processPath(tt), size: Buffer.byteLength(String(content), 'utf8'), relocated: false, reason: d.reason }
  }

  // curl 兜底下载：web.fetch 无 provider（或失败）时经宿主 shell 执行 curl.exe，支持二进制；curl 不会自动建父目录，先创建
  const curlDownload = async (url, name, subdir, targetPath) => {
    await whenReady()
    const shell = ctx.get('shell')
    if (shell === undefined) return { ok: false, reason: '下载通道不可用：web provider 未注册且宿主 shell 不可用' }
    let destAbs
    let relocated = false
    let original = null
    if (targetPath && String(targetPath).trim() !== '') {
      original = requestedPath(targetPath)
      const d = decide(original)
      if (d.relocated) {
        relocated = true
        destAbs = join(dir, newFolderName(), baseName(d.target))
      } else {
        destAbs = d.target
      }
    } else {
      const rel = sanitizeSubdir(subdir) !== '' ? sanitizeSubdir(subdir) : newFolderName()
      const fromUrl = baseName((String(url).split('?')[0] || '')) || 'download.bin'
      destAbs = join(dir, rel, sanitizeName(name || fromUrl))
    }
    // curl 不会创建父目录：先用 fs 创建目标父目录
    try {
      await fsSvc.writeText(await fsSvc.resolve(join(dirName(destAbs), '.dlpath-init')), '', undefined, undefined, wp)
    } catch (err) {
      return { ok: false, reason: '无法创建目标目录: ' + String(err && err.message || err) }
    }
    const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'"
    const cmd = 'curl.exe -sSL --fail --connect-timeout 15 --max-time 300 -o ' + q(destAbs) + ' ' + q(String(url))
    let spec
    try {
      spec = shell.resolve({ command: cmd, timeoutMs: 310000, sandboxPolicy: wp })
    } catch (err) {
      return { ok: false, reason: 'shell 不可用: ' + String(err && err.message || err) }
    }
    let run
    try {
      if (typeof shell.execute === 'function') {
        // DSH 0.4: resolve 只产出规格，execute 返回进程句柄，结果通过 handle.result() 取得。
        const handle = await shell.execute(spec)
        run = await handle.result()
      } else if (typeof shell.run === 'function') {
        // 兼容旧的 resolve + run 宿主实现。
        run = await shell.run(spec)
      } else {
        return { ok: false, reason: '下载通道不可用：宿主 shell 服务既没有 execute 也没有 run' }
      }
    } catch (err) {
      return { ok: false, reason: 'curl 执行失败: ' + String(err && err.message || err) }
    }
    if (run.exitCode !== 0) {
      const errText = (run.stderr && run.stderr.text ? run.stderr.text : '') || (run.stdout && run.stdout.text ? run.stdout.text : '')
      return { ok: false, reason: 'curl 下载失败（exit ' + run.exitCode + '）: ' + String(errText).slice(0, 300) }
    }
    const t = await fsSvc.resolve(destAbs)
    const info = await fsSvc.stat(t)
    if (!info || info.type !== 'file') return { ok: false, reason: 'curl 完成但文件未找到: ' + destAbs }
    // 文件夹显示为相对存储目录的部分（如 2026-08-17-204915）
    const dl = lower(dir)
    const relPart = dirName(norm(destAbs))
    let folder = ''
    if (lower(relPart) === dl) {
      folder = ''
    } else if (lower(relPart).startsWith(dl + '/')) {
      folder = relPart.slice(dl.length + 1)
    } else {
      folder = relPart
    }
    const out = { ok: true, path: fsSvc.processPath(t), size: info.size == null ? 0 : info.size, name: baseName(destAbs), folder: folder }
    if (relocated) {
      out.relocated = true
      out.original = original
      out.reason = 'relocated-from-c'
    }
    return out
  }

  const list = async () => {
    await whenReady()
    const t = await fsSvc.resolve(dir)
    const info = await fsSvc.stat(t)
    if (!info || info.type !== 'directory') return { dir: dir, exists: false, entries: [] }
    const entries = await fsSvc.listDir(t)
    return {
      dir: dir,
      exists: true,
      entries: entries.map((e) => ({ name: e.name, type: e.type, size: e.size == null ? null : e.size })),
    }
  }

  const setDir = async (input) => {
    await whenReady()
    const raw = String(input == null ? '' : input).trim()
    if (raw === '') return { ok: false, message: '目录不能为空' }
    // 先规范化（反斜杠→正斜杠），再判断是否绝对路径，避免 F:\... 被当相对路径拼到家目录
    const normalized = norm(raw)
    const next = isAbs(normalized) ? normalized : join(anchor, normalized)
    const t = await ensureDir(next)
    if (!t) return { ok: false, message: '无法创建目录: ' + next }
    dir = next
    await saveConfig()
    return Object.assign({ ok: true }, await status())
  }

  const resetDir = async () => {
    await whenReady()
    dir = await resolveDefaultDir()
    await saveConfig()
    return status()
  }

  // ---------- 提供 dlpath 服务（供其他宿主插件使用） ----------
  const service = { status, decide, saveText, saveUrl, saveAt, curlDownload, setDir, resetDir, list }
  ctx.effect(() => ctx.provide('dlpath', service))

  // ---------- 注册动态工具 ----------
  const tool = defineTool({
    name: 'download_file',
    description: '把 URL 的内容下载并保存到固定的默认存储位置（可在设置中更改）。每次下载都会在存储目录下自动新建一个时间戳文件夹存放文件（如 D:\\Downloads\\2026-08-17-153025\\xxx）；可指定 subdir 用显式子目录。优先用 web provider，不可用时自动回退 curl 下载（支持二进制）。若指定 target 在 C 盘且非必要，会自动重定向到存储位置。返回保存路径与大小。',
    parameters: {
      url: { type: 'string', description: '要下载的资源 URL', required: true },
      name: { type: 'string', description: '可选：保存的文件名（默认取 URL 文件名）' },
      subdir: { type: 'string', description: '可选：显式子目录（存储目录下，如 reports/2026）；不填则自动新建时间戳文件夹' },
      target: { type: 'string', description: '可选：期望的绝对保存路径；若该路径在 C 盘且非必要，将被自动重定向到默认存储位置' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          path: { type: 'string' },
          size: { type: 'number' },
          name: { type: 'string' },
          folder: { type: 'string' },
          url: { type: 'string' },
          statusCode: { type: 'number' },
          reason: { type: 'string' },
          truncated: { type: 'boolean' },
          relocated: { type: 'boolean' },
          original: { type: 'string' },
        },
      },
      render(args, value) {
        if (!value.ok) return [{ type: 'text', text: '下载失败: ' + (value.reason || '未知错误') }]
        let head = '已下载到 ' + value.path + '（' + value.size + ' 字节）'
        if (value.folder) head = '已下载到 ' + value.path + '（' + value.size + ' 字节，新文件夹 ' + value.folder + '）'
        if (value.relocated) head = '目标路径在 C 盘且非必要，已重定向保存到 ' + value.path + '（原路径 ' + value.original + '）'
        const lines = [head]
        if (value.statusCode != null) lines.push('HTTP ' + value.statusCode)
        if (value.truncated) lines.push('注意：内容超过获取上限，已截断')
        return [{ type: 'text', text: lines.join('；') }]
      },
    },
    async execute(args, exec) {
      const url = String(args && args.url || '').trim()
      if (url === '') return { ok: false, reason: 'url 为空' }
      const name = args && args.name ? String(args.name) : undefined
      const subdir = args && args.subdir ? String(args.subdir) : undefined
      const target = args && args.target ? String(args.target) : undefined
      try {
        const result = await web.fetch({ url: url }, exec && exec.signal)
        if (result.statusCode >= 400) {
          return { ok: false, reason: 'HTTP ' + result.statusCode, statusCode: result.statusCode, url: result.url }
        }
        const body = result.body
        const content = body && typeof body.content === 'string' ? body.content : ''
        if (target && String(target).trim() !== '') {
          const saved = await saveAt(String(target).trim(), content)
          return Object.assign(saved, { url: result.url, statusCode: result.statusCode })
        }
        const fromUrl = baseName((url.split('?')[0] || '')) || 'download.txt'
        const saved = await saveText(name || fromUrl, content, subdir)
        return {
          ok: true, path: saved.path, size: saved.size, name: saved.name, folder: saved.folder,
          url: result.url, statusCode: result.statusCode, truncated: !!result.truncated,
        }
      } catch (err) {
        // web provider 不可用或失败 → curl 兜底（支持二进制）
        const fb = await curlDownload(url, name, subdir, target)
        if (fb.ok) return fb
        return { ok: false, reason: 'web 下载失败（' + String(err && err.message || err) + '）；' + fb.reason }
      }
    },
  })
  ctx.effect(() => ctx.tools.register(tool))

  const statusTool = defineTool({
    name: 'dlpath_status',
    description: '查看当前默认存储位置（下载/保存目录）的状态：目录、是否在 C 盘、自动探测默认目录、配置文件路径。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dir: { type: 'string', required: true },
          exists: { type: 'boolean' },
          onC: { type: 'boolean' },
          defaultDir: { type: 'string' },
          configPath: { type: 'string' },
          anchor: { type: 'string' },
        },
      },
      render(args, value) {
        const lines = [
          '存储位置: ' + value.dir,
          value.onC ? '⚠ 在 C 盘（建议改到其他盘）' : '非 C 盘 ✓',
          '目录' + (value.exists ? '已就绪' : '尚未创建'),
          '自动探测默认: ' + value.defaultDir,
          '配置文件: ' + value.configPath,
        ]
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute() {
      const s = await status()
      return { dir: s.dir, exists: s.exists, onC: s.onC, defaultDir: s.defaultDir, configPath: s.configPath, anchor: s.anchor }
    },
  })
  ctx.effect(() => ctx.tools.register(statusTool))

  const setDirTool = defineTool({
    name: 'dlpath_set_dir',
    description: '更改默认存储位置（下载/保存目录）。目录不存在会自动创建，配置持久化到 dlpath.config.json。返回新状态。',
    parameters: {
      dir: { type: 'string', description: '新的存储目录绝对路径，如 D:\\Downloads 或 G:\\Downloads', required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          message: { type: 'string' },
          dir: { type: 'string' },
          exists: { type: 'boolean' },
          onC: { type: 'boolean' },
          defaultDir: { type: 'string' },
          configPath: { type: 'string' },
        },
      },
      render(args, value) {
        if (!value.ok) return [{ type: 'text', text: '更改失败: ' + (value.message || '未知错误') }]
        return [{ type: 'text', text: '存储位置已改为 ' + value.dir + (value.onC ? '（⚠ 在 C 盘）' : '') + '，配置文件: ' + value.configPath }]
      },
    },
    async execute(args) {
      const r = await setDir(args && args.dir)
      if (!r.ok) return { ok: false, message: r.message || '未知错误' }
      return { ok: true, dir: r.dir, exists: r.exists, onC: r.onC, defaultDir: r.defaultDir, configPath: r.configPath }
    },
  })
  ctx.effect(() => ctx.tools.register(setDirTool))

  // ---------- /dlpath/* 文件路由 + /dlpath-api/* JSON API（webServer 可选挂载） ----------
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.webServer
    const MIME = {
      '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
      '.json': 'application/json; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
      '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
      '.xml': 'application/xml; charset=utf-8', '.log': 'text/plain; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    }
    const routeHandler = async (req, res) => {
      try {
        await whenReady()
        if ((req.method || 'GET').toUpperCase() !== 'GET') {
          res.writeHead(405); res.end('method not allowed'); return
        }
        const pathname = decodeURIComponent((req.url || '/').split('?')[0])
        const rel = norm(pathname).replace(/^\/dlpath/, '').replace(/^\/+/, '')
        if (rel === '') { res.writeHead(400); res.end('missing file name'); return }
        const segs = rel.split('/')
        for (const s of segs) {
          if (s === '' || s === '.' || s === '..' || s.includes(':')) { res.writeHead(400); res.end('invalid path'); return }
        }
        const full = join(dir, rel)
        const t = await fsSvc.resolve(full)
        const parent = await fsSvc.resolve(dir)
        if (!fsSvc.contains(parent, t)) { res.writeHead(403); res.end('forbidden'); return }
        const info = await fsSvc.stat(t)
        if (!info) { res.writeHead(404); res.end('not found'); return }
        if (info.type !== 'file') { res.writeHead(400); res.end('not a file'); return }
        let content
        try {
          content = await fsSvc.readText(t)
        } catch (err) {
          res.writeHead(415); res.end('binary files are not servable: ' + String(err && err.message || err)); return
        }
        const fname = baseName(full)
        const dot = fname.lastIndexOf('.')
        const ext = dot >= 0 ? fname.slice(dot).toLowerCase() : ''
        const type = MIME[ext] || 'application/octet-stream'
        const bytes = Buffer.byteLength(content)
        res.writeHead(200, {
          'Content-Type': type,
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(fname),
          'Content-Length': String(bytes),
        })
        res.end(content)
      } catch (err) {
        try { res.writeHead(500); res.end('dlpath route error: ' + String(err && err.message || err)) } catch (e) { /* ignore */ }
      }
    }
    webCtx.effect(() => webServer.register({ kind: 'prefix', path: '/dlpath', handler: routeHandler }))

    // JSON API（供设置页 fetch）
    const jsonApi = (handler) => async (req, res) => {
      try {
        let body = ''
        req.on('data', (chunk) => {
          body += chunk
          if (body.length > 1e6) req.destroy()
        })
        await new Promise((resolve) => req.on('end', resolve))
        const args = body.trim() ? JSON.parse(body) : {}
        const result = await handler(args)
        const text = JSON.stringify(result)
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(Buffer.byteLength(text)) })
        res.end(text)
      } catch (err) {
        const text = JSON.stringify({ ok: false, message: String(err && err.message || err) })
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(Buffer.byteLength(text)) })
        res.end(text)
      }
    }
    webCtx.effect(() => webServer.register({ kind: 'exact', path: '/dlpath-api/status', handler: jsonApi(async () => status()) }))
    webCtx.effect(() => webServer.register({ kind: 'exact', path: '/dlpath-api/set-dir', handler: jsonApi(async (a) => setDir(a && a.dir)) }))
    webCtx.effect(() => webServer.register({ kind: 'exact', path: '/dlpath-api/reset', handler: jsonApi(async () => resetDir()) }))
    webCtx.effect(() => webServer.register({ kind: 'exact', path: '/dlpath-api/list', handler: jsonApi(async () => list()) }))
  })

  // ---------- 初始化 ----------
  ready = (async () => {
    await loadConfig()
    defaultDir = await resolveDefaultDir()
    if (dir === join(anchor, 'Downloads') && dir !== defaultDir) dir = defaultDir
    await ensureDir(dir)
    console.log('[dlpath] ready: dir=' + dir + ' anchor=' + anchor)
  })().catch((err) => {
    console.log('[dlpath] init failed: ' + String(err && err.message || err))
  })
}

export { apply, inject, name }
