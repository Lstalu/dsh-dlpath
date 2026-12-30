import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = join(here, '..')
const anchor = 'G:/TestHome'
const dshCore = process.env.DSH_CORE ? join(process.env.DSH_CORE) : null
const hostToolsFile = dshCore && join(dshCore, 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js')
const hasHost = Boolean(hostToolsFile && existsSync(hostToolsFile))
const toolsFile = hasHost ? hostToolsFile : join(here, 'fixtures', 'tools-stub.mjs')

// The published plugin imports its host peer by package name. In a source
// checkout that peer is not installed as a local dependency, so resolve only
// this specifier to the running DSH installation (or the minimal stub).
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') {
      return { url: pathToFileURL(toolsFile).href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

const tools = await import(pathToFileURL(toolsFile).href)
const plugin = await import(pathToFileURL(join(pluginRoot, 'index.mjs')).href)
const pkg = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'))
const clientSource = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')

function createMockFs(options = {}) {
  const files = new Map()
  const dirs = new Set()
  const failDrives = options.failDrives ?? new Set()
  const norm = (p) => String(p).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '')
  const isAbs = (p) => /^[a-zA-Z]:\//.test(p) || /^\/\//.test(p)
  const resolve = (p, opts = {}) => norm(isAbs(p) ? p : `${norm(opts.cwd ?? anchor)}/${p}`)
  const parent = (p) => {
    const s = norm(p)
    const i = s.lastIndexOf('/')
    return i < 0 ? '' : s.slice(0, i)
  }
  const base = (p) => norm(p).slice(norm(p).lastIndexOf('/') + 1)
  const addDir = (p) => {
    let s = norm(p)
    while (s) {
      dirs.add(s)
      if (/^[a-zA-Z]:$/.test(s) || s === '/') break
      s = parent(s)
    }
  }
  const assertWritable = (p) => {
    const m = /^([a-zA-Z]):\//.exec(norm(p))
    if (m && failDrives.has(m[1].toUpperCase())) {
      throw Object.assign(new Error(`mock EACCES on ${m[1]}`), { code: 'EACCES' })
    }
  }
  const writeBuffer = (p, buffer) => {
    const target = resolve(p)
    assertWritable(target)
    addDir(parent(target))
    files.set(target, Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), 'utf8'))
  }
  addDir(anchor)

  return {
    resolve,
    processPath: (p) => norm(p).replace(/\//g, '\\'),
    stat: async (p) => {
      const s = norm(p)
      if (dirs.has(s)) return { type: 'directory' }
      if (files.has(s)) return { type: 'file', size: files.get(s).length }
      return null
    },
    writeText: async (p, content) => writeBuffer(p, Buffer.from(String(content), 'utf8')),
    readText: async (p) => {
      const s = norm(p)
      if (!files.has(s)) throw new Error(`mock: not a readable file: ${s}`)
      return files.get(s).toString('utf8')
    },
    listDir: async (p) => {
      const dir = norm(p)
      if (!dirs.has(dir)) throw new Error(`mock: not a directory: ${dir}`)
      const prefix = dir + '/'
      const entries = []
      for (const d of dirs) {
        if (d.startsWith(prefix) && !d.slice(prefix.length).includes('/')) {
          entries.push({ name: d.slice(prefix.length), type: 'directory', size: null })
        }
      }
      for (const [f, buf] of files) {
        if (f.startsWith(prefix) && !f.slice(prefix.length).includes('/')) {
          entries.push({ name: f.slice(prefix.length), type: 'file', size: buf.length })
        }
      }
      return entries
    },
    contains: (parentPath, childPath) => {
      const a = norm(parentPath).toLowerCase()
      const b = norm(childPath).toLowerCase()
      return b === a || b.startsWith(a + '/')
    },
    _seedFile: (p, content) => writeBuffer(p, Buffer.from(String(content), 'utf8')),
    _writeBuffer: writeBuffer,
    _read: (p) => {
      const buf = files.get(norm(p))
      return buf === undefined ? undefined : buf.toString('utf8')
    },
    _exists: (p) => files.has(norm(p)) || dirs.has(norm(p)),
    _norm: norm,
    _base: base,
  }
}

function createHarness(options = {}) {
  const fs = options.fs ?? createMockFs({ failDrives: options.failDrives ?? new Set(['D', 'E']) })
  const calls = { web: [], shell: [], routes: [] }
  const effects = []
  const provided = {}
  const toolsRegistered = {}
  const web = {
    fetch: async (request, signal) => {
      calls.web.push({ request, signal })
      if (options.webFetch) return options.webFetch(request, signal)
      return { statusCode: 200, url: request.url, body: { content: `content:${request.url}` } }
    },
  }
  const shell = options.noShell ? undefined : {
    resolve: (spec) => ({ ...spec }),
    // DSH 0.4 shell contract: execute(spec) returns a handle whose result() resolves the run outcome.
    execute: async (spec) => {
      calls.shell.push(spec)
      return {
        result: async () => {
          if (options.onShell) return options.onShell(spec, fs, calls)
          return { exitCode: 0, stdout: { text: '' }, stderr: { text: '' } }
        },
      }
    },
  }
  const ctx = {
    fs,
    web,
    shell,
    sandboxPolicy: {
      workspaceRoot: anchor,
      resolve: (input) => ({ mode: input.mode, mock: true }),
    },
    tools: {
      register: (tool) => {
        toolsRegistered[tool.name] = tool
        return () => { delete toolsRegistered[tool.name] }
      },
    },
    effect: (setup) => {
      const dispose = setup()
      if (typeof dispose === 'function') effects.push(dispose)
      return dispose
    },
    provide: (name, service) => {
      provided[name] = service
      return () => { delete provided[name] }
    },
    get: (name) => (name === 'shell' ? shell : provided[name]),
    inject: (names, callback) => {
      if (!names.includes('webServer')) return
      const webCtx = {
        webServer: {
          register: (route) => {
            const record = { ...route, disposed: false }
            calls.routes.push(record)
            return () => { record.disposed = true }
          },
        },
        effect: (setup) => {
          const dispose = setup()
          if (typeof dispose === 'function') effects.push(dispose)
          return dispose
        },
      }
      callback(webCtx)
    },
  }
  plugin.apply(ctx)
  return {
    fs, ctx, calls, effects, tools: toolsRegistered, service: provided.dlpath,
    dispose: () => {
      for (const fn of effects.reverse()) {
        try { fn() } catch { /* collect all disposers */ }
      }
    },
  }
}

function responseStub() {
  return {
    status: null,
    headers: {},
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers ?? {} },
    end(body = '') { this.body += String(body) },
  }
}

async function invokeRoute(route, { method = 'GET', url = route.path, body } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.url = url
  const res = responseStub()
  await route.handler(req, res)
  return res
}

async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

after(() => {
  // All writable state above is in memory; no temporary files are left behind.
})

describe('0.4 package and host registration', () => {
  test('peer ranges match the installed 0.4 host family', { skip: !hasHost && 'set DSH_CORE to the unpacked DSH dsh directory' }, () => {
    const hostRoot = join(dshCore, 'node_modules', '@deepseek-ai')
    const readVersion = (name) => JSON.parse(readFileSync(join(hostRoot, name, 'package.json'), 'utf8')).version
    assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-tools'], '0.4.0-rc.2')
    assert.equal(pkg.peerDependencies['@deepseek-ai/cordis'], '~4.3.0')
    assert.equal(readVersion('dsh-tools'), '0.4.0-rc.2')
    assert.equal(readVersion('cordis'), '4.3.0')
    assert.equal(pkg.dsh.client.platform, 'web')
  })

  test('registers all tools and routes, then releases route registrations via effect', async () => {
    const h = createHarness({ failDrives: new Set(['D', 'E', 'F']) })
    assert.equal(plugin.name, 'dlpath')
    assert.deepEqual(plugin.inject, ['fs', 'web', 'sandboxPolicy', 'tools'])
    assert.deepEqual(Object.keys(h.tools).sort(), ['dlpath_set_dir', 'dlpath_status', 'download_file'])
    assert.deepEqual(h.calls.routes.map((r) => r.path).sort(), [
      '/dlpath', '/dlpath-api/list', '/dlpath-api/reset', '/dlpath-api/set-dir', '/dlpath-api/status',
    ])
    assert.ok(h.calls.routes.every((r) => r.disposed === false))
    h.dispose()
    assert.ok(h.calls.routes.every((r) => r.disposed === true), 'every rc5 register disposer must run')
    assert.deepEqual(Object.keys(h.tools), [])
  })

  test('tool schemas pass real 0.4 projection and argument/output validation', { skip: !hasHost && 'host tools unavailable' }, () => {
    const h = createHarness({ failDrives: new Set(['D', 'E', 'F']) })
    for (const tool of Object.values(h.tools)) {
      assert.doesNotThrow(() => tools.projectToolSchema(tool, true))
      assert.equal(typeof tool.execute, 'function')
      assert.ok(tool.output && tool.output.schema)
    }
    // defineTool has already compiled the specs into JSON Schemas by registration time.
    const argErrors = (name, value) => tools.validateJsonSchemaValue(h.tools[name].parameters, value)
    assert.deepEqual(argErrors('download_file', { url: 'https://example.test/a' }), [])
    assert.ok(argErrors('download_file', {}).length > 0)
    assert.deepEqual(argErrors('dlpath_status', {}), [])
    assert.deepEqual(argErrors('dlpath_set_dir', { dir: 'F:/Downloads' }), [])
    assert.ok(argErrors('dlpath_set_dir', {}).length > 0)
    const outputErrors = (name, value) => tools.validateJsonSchemaValue(h.tools[name].output.schema, value)
    assert.deepEqual(outputErrors('download_file', { ok: false, reason: 'offline' }), [])
    assert.deepEqual(outputErrors('download_file', { ok: true, path: 'F:/x', size: 2, name: 'x', folder: '2026', statusCode: 200, truncated: false, relocated: true, original: 'C:/x' }), [])
    assert.ok(outputErrors('download_file', { ok: 'yes' }).length > 0)
    assert.deepEqual(outputErrors('dlpath_status', { dir: 'F:/x', exists: true, onC: false, defaultDir: 'F:/x', configPath: 'G:/c', anchor }), [])
    assert.deepEqual(outputErrors('dlpath_set_dir', { ok: true, dir: 'F:/x', exists: true, onC: false, defaultDir: 'F:/x', configPath: 'G:/c' }), [])
    assert.deepEqual(outputErrors('dlpath_set_dir', { ok: false, message: '目录不能为空' }), [])
  })
})

describe('fixed storage, persistence, and C-drive relocation', () => {
  test('async config load gates status and selects the persisted directory', async () => {
    const fs = createMockFs({ failDrives: new Set(['D', 'E']) })
    fs._seedFile('G:/TestHome/dlpath.config.json', JSON.stringify({ dir: 'F:\\Pinned' }))
    const h = createHarness({ fs })
    // Deliberately do not wait for timers: the public API itself waits for init.
    const status = await h.service.status()
    assert.equal(status.dir, 'F:/Pinned')
    assert.equal(status.defaultDir, 'F:/Downloads')
    assert.equal(status.exists, true)
    assert.equal(status.onC, false)
    assert.equal(status.configPath, 'G:\\TestHome\\dlpath.config.json')
    assert.ok(status.essential.some((s) => s.includes('AppData')))
  })

  test('falls back from unwritable drives and creates the default directory', async () => {
    const h = createHarness({ failDrives: new Set(['D', 'E', 'F']) })
    const status = await h.service.status()
    assert.equal(status.dir, 'G:/Downloads')
    assert.equal(status.defaultDir, 'G:/Downloads')
    assert.equal(status.exists, true)
    assert.equal(status.onC, false)
  })

  test('saveText creates a timestamp folder, counts UTF-8 bytes, and avoids overwriting', async () => {
    const fs = createMockFs({ failDrives: new Set(['D', 'E', 'F']) })
    const h = createHarness({ fs })
    // Call immediately after apply: readiness is enforced inside saveText.
    const first = await h.service.saveText('a.txt', 'first', undefined)
    assert.match(first.folder, /^\d{4}-\d{2}-\d{2}-\d{6}$/)
    assert.equal(first.path, `G:\\Downloads\\${first.folder}\\a.txt`)
    assert.equal(first.size, 5)
    assert.equal(fs._read(`G:/Downloads/${first.folder}/a.txt`), 'first')
    const second = await h.service.saveText('a.txt', 'second', first.folder)
    assert.equal(second.name, 'a (1).txt')
    assert.equal(fs._read(`G:/Downloads/${first.folder}/a.txt`), 'first')
    assert.equal(fs._read(`G:/Downloads/${first.folder}/a (1).txt`), 'second')
    const zh = await h.service.saveText('../报告.txt', '你好，世界', 'reports/2026')
    assert.equal(zh.path, 'G:\\Downloads\\reports\\2026\\报告.txt')
    assert.equal(zh.folder, 'reports/2026')
    assert.equal(zh.size, Buffer.byteLength('你好，世界', 'utf8'))
    assert.equal(fs._read('G:/Downloads/reports/2026/报告.txt'), '你好，世界')
    const listing = await h.service.list()
    assert.equal(listing.exists, true)
    assert.ok(listing.entries.some((e) => e.name === 'reports' && e.type === 'directory'))
  })

  test('decide preserves essential C paths and non-C paths, relocates other C paths', async () => {
    const h = createHarness({ failDrives: new Set(['D', 'E', 'F']) })
    const status = await h.service.status()
    assert.equal(status.dir, 'G:/Downloads')
    assert.deepEqual(h.service.decide('C:\\Windows\\System32\\note.txt'), { target: 'C:/Windows/System32/note.txt', relocated: false, reason: 'essential-on-c' })
    assert.deepEqual(h.service.decide('C:\\Users\\alice\\AppData\\Local\\Temp\\x.bin'), { target: 'C:/Users/alice/AppData/Local/Temp/x.bin', relocated: false, reason: 'essential-on-c' })
    assert.deepEqual(h.service.decide('C:\\Users\\alice\\.dsh\\settings.json'), { target: 'C:/Users/alice/.dsh/settings.json', relocated: false, reason: 'essential-on-c' })
    assert.deepEqual(h.service.decide('X:\\Work\\out.txt'), { target: 'X:/Work/out.txt', relocated: false, reason: 'not-on-c' })
    assert.deepEqual(h.service.decide('G:/Downloads/already/out.txt'), { target: 'G:/Downloads/already/out.txt', relocated: false, reason: 'already-in-storage' })
    assert.deepEqual(h.service.decide('C:\\Temp\\loose.txt'), { target: 'G:/Downloads/loose.txt', relocated: true, reason: 'relocated-from-c' })
  })

  test('saveAt writes preserved paths and redirects a non-essential C target', async () => {
    const fs = createMockFs({ failDrives: new Set(['D', 'E', 'F']) })
    const h = createHarness({ fs })
    await h.service.status()
    const keep = await h.service.saveAt('C:\\Windows\\System32\\note.txt', 'keep')
    assert.equal(keep.ok, true)
    assert.equal(keep.relocated, false)
    assert.equal(keep.reason, 'essential-on-c')
    assert.equal(fs._read('C:/Windows/System32/note.txt'), 'keep')
    const plain = await h.service.saveAt('X:/Work/数据.txt', '你好')
    assert.equal(plain.relocated, false)
    assert.equal(plain.reason, 'not-on-c')
    assert.equal(plain.size, Buffer.byteLength('你好', 'utf8'))
    const moved = await h.service.saveAt('C:\\Temp\\loose.txt', 'move me')
    assert.equal(moved.ok, true)
    assert.equal(moved.relocated, true)
    assert.equal(moved.original, 'C:/Temp/loose.txt')
    assert.equal(moved.reason, 'relocated-from-c')
    assert.match(moved.path, /^G:\\Downloads\\\d{4}-\d{2}-\d{2}-\d{6}\\loose\.txt$/)
    assert.equal(fs._exists('C:/Temp/loose.txt'), false)
    assert.equal(fs._read(`G:/Downloads/${moved.folder}/loose.txt`), 'move me')
  })

  test('setDir persists to the config file and resetDir repersists the detected default', async () => {
    const fs = createMockFs({ failDrives: new Set(['D', 'E', 'F']) })
    const h = createHarness({ fs })
    const bad = await h.service.setDir('   ')
    assert.equal(bad.ok, false)
    const set = await h.service.setDir('G:\\CustomStore')
    assert.equal(set.ok, true)
    assert.equal(set.dir, 'G:/CustomStore')
    assert.equal(set.exists, true)
    assert.equal(fs._read('G:/TestHome/dlpath.config.json'), JSON.stringify({ dir: 'G:/CustomStore' }, null, 2))
    const reset = await h.service.resetDir()
    assert.equal(reset.dir, 'G:/Downloads')
    assert.equal(JSON.parse(fs._read('G:/TestHome/dlpath.config.json')).dir, 'G:/Downloads')
  })
})

describe('download channels and HTTP routes', () => {
  test('saveUrl and download_file use web.fetch and return canonical results', async () => {
    const fs = createMockFs({ failDrives: new Set(['D', 'E', 'F']) })
    const h = createHarness({ fs, webFetch: async (req) => ({ statusCode: 201, url: req.url, body: { content: 'alpha' }, truncated: true }) })
    const direct = await h.service.saveUrl('https://example.test/report.txt?x=1', 'r.txt', 'docs')
    assert.equal(direct.ok, true)
    assert.equal(direct.path, 'G:\\Downloads\\docs\\r.txt')
    assert.equal(direct.statusCode, 201)
    assert.equal(direct.truncated, true)
    assert.equal(direct.size, 5)
    const d = await h.tools.download_file.execute({ url: 'https://example.test/a.txt', name: 'a.txt', subdir: 'docs' }, { signal: new AbortController().signal })
    assert.equal(d.ok, true)
    assert.equal(d.path, 'G:\\Downloads\\docs\\a.txt')
    assert.equal(d.statusCode, 201)
    assert.equal(h.calls.shell.length, 0)
    const httpFail = createHarness({ failDrives: new Set(['D', 'E', 'F']), webFetch: async (req) => ({ statusCode: 404, url: req.url, body: { content: 'no' } }) })
    const failed = await httpFail.tools.download_file.execute({ url: 'https://example.test/missing' }, {})
    assert.deepEqual(failed, { ok: false, reason: 'HTTP 404', statusCode: 404, url: 'https://example.test/missing' })
  })

  test('download_file falls back to curl.exe for binary delivery when web.fetch throws', async () => {
    const fs = createMockFs({ failDrives: new Set(['D', 'E', 'F']) })
    let observed
    const h = createHarness({
      fs,
      webFetch: async () => { throw new Error('web provider unavailable') },
      onShell: async (spec, mockFs) => {
        observed = spec
        const dest = /-o '([^']+)'/.exec(spec.command)?.[1]
        assert.ok(dest, 'curl command must contain a destination')
        mockFs._writeBuffer(dest, Buffer.from([0, 1, 2, 255]))
        return { exitCode: 0, stdout: { text: '' }, stderr: { text: '' } }
      },
    })
    await h.service.status()
    const result = await h.tools.download_file.execute({ url: 'https://example.test/pic.png', name: 'pic.png' }, {})
    assert.equal(result.ok, true)
    assert.equal(result.name, 'pic.png')
    assert.equal(result.size, 4)
    assert.equal(result.path, `G:\\Downloads\\${result.folder}\\pic.png`)
    assert.ok(observed.command.startsWith('curl.exe -sSL --fail'))
    assert.ok(observed.command.includes("'https://example.test/pic.png'"))
    assert.equal(observed.sandboxPolicy.mode, 'danger-full-access')
    assert.equal(observed.timeoutMs, 310000)
  })

  test('curl fallback redirects a non-essential C target and reports the requested original path', async () => {
    const fs = createMockFs({ failDrives: new Set(['D', 'E', 'F']) })
    let observed
    const h = createHarness({
      fs,
      webFetch: async () => { throw new Error('web provider unavailable') },
      onShell: async (spec, mockFs) => {
        observed = spec
        const dest = /-o '([^']+)'/.exec(spec.command)?.[1]
        assert.ok(dest)
        mockFs._writeBuffer(dest, Buffer.from('binary payload'))
        return { exitCode: 0, stdout: { text: '' }, stderr: { text: '' } }
      },
    })
    await h.service.status()
    const result = await h.tools.download_file.execute({ url: 'https://example.test/blob.bin', target: 'C:\\Temp\\blob.bin' }, {})
    assert.equal(result.ok, true)
    assert.equal(result.relocated, true)
    assert.equal(result.reason, 'relocated-from-c')
    assert.equal(result.original, 'C:/Temp/blob.bin')
    assert.equal(result.name, 'blob.bin')
    assert.match(result.path, /^G:\\Downloads\\\d{4}-\d{2}-\d{2}-\d{6}\\blob\.bin$/)
    assert.equal(fs._exists('C:/Temp/blob.bin'), false)
    assert.ok(observed.command.includes("'G:/Downloads/"))
    assert.equal(result.size, Buffer.byteLength('binary payload'))
  })

  test('JSON APIs, file download, traversal rejection, and tool service execute paths', async () => {
    const fs = createMockFs({ failDrives: new Set(['D', 'E', 'F']) })
    const h = createHarness({ fs })
    await h.service.status()
    const route = (path) => h.calls.routes.find((r) => r.path === path)
    const statusRes = await invokeRoute(route('/dlpath-api/status'))
    assert.equal(statusRes.status, 200)
    assert.equal(JSON.parse(statusRes.body).dir, 'G:/Downloads')
    const setRes = await invokeRoute(route('/dlpath-api/set-dir'), { method: 'POST', body: { dir: 'G:/PickedStore' } })
    assert.equal(JSON.parse(setRes.body).ok, true)
    assert.equal(JSON.parse(setRes.body).dir, 'G:/PickedStore')
    await h.service.saveText('hello.txt', 'hello route', 'docs')
    const fileRes = await invokeRoute(route('/dlpath'), { url: '/dlpath/docs/hello.txt' })
    assert.equal(fileRes.status, 200)
    assert.equal(fileRes.body, 'hello route')
    assert.equal(fileRes.headers['Content-Type'], 'text/plain; charset=utf-8')
    assert.ok(fileRes.headers['Content-Disposition'].includes('hello.txt'))
    const traversal = await invokeRoute(route('/dlpath'), { url: '/dlpath/%2e%2e/secret.txt' })
    assert.equal(traversal.status, 400)
    const missing = await invokeRoute(route('/dlpath'), { url: '/dlpath/docs/missing.txt' })
    assert.equal(missing.status, 404)
    const postFile = await invokeRoute(route('/dlpath'), { method: 'POST', url: '/dlpath/docs/hello.txt' })
    assert.equal(postFile.status, 405)
    const listRes = await invokeRoute(route('/dlpath-api/list'))
    assert.ok(JSON.parse(listRes.body).entries.some((e) => e.name === 'docs'))
    const resetRes = await invokeRoute(route('/dlpath-api/reset'), { method: 'POST' })
    assert.equal(JSON.parse(resetRes.body).dir, 'G:/Downloads')
    const statusTool = await h.tools.dlpath_status.execute({})
    assert.equal(statusTool.dir, 'G:/Downloads')
    const setTool = await h.tools.dlpath_set_dir.execute({ dir: 'G:/ToolStore' })
    assert.equal(setTool.ok, true)
    assert.equal(setTool.dir, 'G:/ToolStore')
    const badTool = await h.tools.dlpath_set_dir.execute({ dir: ' ' })
    assert.equal(badTool.ok, false)
  })
})

function loadClient() {
  let registration
  const context = {
    window: { __ModuleLoader__: { load: (spec) => { registration = spec } } },
    fetch: async () => { throw new Error('fetch must be installed by the test') },
  }
  vm.runInNewContext(clientSource, context, { filename: 'lib/client.js' })
  assert.ok(registration, 'client module must register with __ModuleLoader__')
  return { registration, context }
}

function makeReact() {
  let states = []
  let cursor = 0
  let pendingEffects = []
  const effectDeps = []
  let effectCursor = 0
  const react = {
    createElement: (type, props, ...children) => ({
      type,
      props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children },
    }),
    useState: (initial) => {
      const index = cursor++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      return [states[index], (next) => { states[index] = typeof next === 'function' ? next(states[index]) : next }]
    },
    useEffect: (effect, deps) => {
      const index = effectCursor++
      const previous = effectDeps[index]
      const changed = deps === undefined || previous === undefined || deps.some((value, i) => !Object.is(value, previous[i]))
      if (changed) {
        effectDeps[index] = deps === undefined ? undefined : [...deps]
        pendingEffects.push(effect)
      }
    },
  }
  return {
    react,
    beginRender() { cursor = 0; effectCursor = 0; pendingEffects = [] },
    runEffects() { const run = pendingEffects; pendingEffects = []; for (const fn of run) fn() },
  }
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

function findByType(node, type, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) findByType(child, type, out); return out }
  if (node.type === type) out.push(node)
  if (node.props?.children !== undefined) findByType(node.props.children, type, out)
  return out
}

function findButton(tree, label) {
  const button = findByType(tree, 'button').find((node) => textOf(node) === label)
  assert.ok(button, `button not found: ${label}`)
  return button
}

function mountClient(uiWorkspace, apiHandler) {
  const { registration, context } = loadClient()
  const react = makeReact()
  const calls = []
  context.fetch = async (path, init) => {
    calls.push({ path, init })
    return { json: async () => apiHandler(path, init) }
  }
  const exported = registration.factory((name) => {
    assert.equal(name, 'react')
    return react.react
  })
  return { registration, context, react, calls, exported }
}

describe('0.4 browser client', () => {
  test('registers under the current module loader, injects uiWorkspace, and uses its picker', async () => {
    const api = (path) => path === '/dlpath-api/status'
      ? { dir: 'G:/Downloads', onC: false, exists: true, configPath: 'G:\\config.json', rule: 'rule text', essential: ['C:\\Windows'] }
      : { entries: [] }
    const picked = { value: null }
    const uiWorkspace = { pickDirectory: async () => picked.value }
    const { registration, react, exported, calls } = mountClient(uiWorkspace, api)
    assert.equal(registration.id, 'dsh-dlpath')
    assert.equal(exported.name, 'dlpath')
    assert.deepEqual([...exported.inject], ['slots', 'uiWorkspace'])
    let slot
    exported.apply({
      get: (name) => {
        if (name === 'uiWorkspace') return uiWorkspace
        throw new Error(`client asked for wrong service: ${name}`)
      },
      effect: (setup) => setup(),
      slots: { register: (meta, render) => { slot = { meta, render } } },
    })
    assert.equal(slot.meta.name, 'settings.section')
    assert.equal(slot.meta.id, 'download-path')
    assert.equal(slot.meta.label(), '下载存储')
    const draw = () => {
      react.beginRender()
      const tree = slot.render()
      assert.equal(tree.props.uiWorkspace, uiWorkspace)
      const output = tree.type(tree.props)
      react.runEffects()
      return output
    }
    let tree = draw()
    await flush()
    tree = draw()
    assert.match(textOf(tree), /G:\/Downloads/)
    assert.equal(findByType(tree, 'input')[0].props.value, 'G:/Downloads')
    picked.value = 'F:/Chosen by picker'
    await findButton(tree, '浏览…').props.onClick()
    tree = draw()
    assert.equal(findByType(tree, 'input')[0].props.value, 'F:/Chosen by picker')
    await findButton(tree, '保存').props.onClick()
    tree = draw()
    const saveCall = calls.find((c) => c.path === '/dlpath-api/set-dir')
    assert.equal(saveCall.init.method, 'POST')
    assert.equal(JSON.parse(saveCall.init.body).dir, 'F:/Chosen by picker')
  })

  test('picker failure is reported instead of silently swallowed', async () => {
    const uiWorkspace = { pickDirectory: async () => { throw new Error('dialog unavailable') } }
    const { react, exported } = mountClient(uiWorkspace, (path) => path === '/dlpath-api/status'
      ? { dir: 'G:/Downloads', onC: false, exists: true, configPath: 'G:\\config.json', rule: 'r', essential: [] }
      : { entries: [] })
    let render
    exported.apply({ get: () => uiWorkspace, effect: (fn) => fn(), slots: { register: (_meta, fn) => { render = fn } } })
    const draw = () => {
      react.beginRender()
      const tree = render().type(render().props)
      react.runEffects()
      return tree
    }
    let tree = draw()
    await flush()
    tree = draw()
    await findButton(tree, '浏览…').props.onClick()
    tree = draw()
    assert.match(textOf(tree), /选择目录失败: Error: dialog unavailable/)
  })

  test('missing picker service yields a manual-entry message and still saves typed path', async () => {
    const { react, exported, calls } = mountClient(undefined, (path, init) => {
      if (path === '/dlpath-api/status') return { dir: 'G:/Downloads', onC: false, exists: true, configPath: 'G:\\config.json', rule: 'r', essential: [] }
      if (path === '/dlpath-api/set-dir') return { ok: true, dir: JSON.parse(init.body).dir }
      return { entries: [] }
    })
    let render
    exported.apply({ get: () => undefined, effect: (fn) => fn(), slots: { register: (_meta, fn) => { render = fn } } })
    const draw = () => {
      react.beginRender()
      const element = render()
      const tree = element.type(element.props)
      react.runEffects()
      return tree
    }
    let tree = draw()
    await flush()
    tree = draw()
    await findButton(tree, '浏览…').props.onClick()
    tree = draw()
    assert.match(textOf(tree), /未提供目录选择服务.*手动输入路径/)
    findByType(tree, 'input')[0].props.onChange({ target: { value: 'G:/Typed' } })
    tree = draw()
    await findButton(tree, '保存').props.onClick()
    tree = draw()
    assert.match(textOf(tree), /已保存，存储位置: G:\/Typed/)
    assert.equal(JSON.parse(calls.find((c) => c.path === '/dlpath-api/set-dir').init.body).dir, 'G:/Typed')
  })
})
