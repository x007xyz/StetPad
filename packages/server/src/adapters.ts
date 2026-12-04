import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { accessSync, chmodSync, constants, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, normalize, sep } from 'node:path'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'

/**
 * One-click ACP adapters. Claude Code and Codex don't speak ACP themselves, so Stetpad puts
 * a small pinned adapter from the npm registry in its own data directory and runs it with its
 * own Node: users need neither npm nor Node, and nothing goes through a shell or an npm `.cmd`
 * shim. The adapter drives the agent the user installed (`CLAUDE_CODE_EXECUTABLE`,
 * `CODEX_PATH`), so it uses that agent's version, login and settings. Stetpad never downloads
 * the agent itself: without it, Settings says how to install the official one.
 */

interface Pkg { name: string; version: string }
interface AdapterSpec {
  version: string
  /** Approximate download, MB. */
  size: number
  packages: Pkg[]
  /** The adapter's entry, run as Node, relative to the install directory. */
  entry: string[]
  /** The agent the adapter drives: the user's own install. */
  agent: {
    label: string
    command: string
    /** Oldest version the adapter works with. */
    min: string
    /** Tells the adapter where the agent is. */
    env: string
    install: (platform: string) => string
    update: string
  }
}

// Exact versions with no further dependencies: updating means bumping these together.
// The SDKs' platform packages (the agents' own native programs) are left out on purpose.
export const ADAPTERS: Record<string, AdapterSpec> = {
  claude: {
    version: '0.114.0',
    size: 25,
    packages: [
      { name: '@agentclientprotocol/claude-agent-acp', version: '0.114.0' },
      { name: '@agentclientprotocol/sdk', version: '2.12.0' },
      { name: '@anthropic-ai/claude-agent-sdk', version: '0.3.333' },
      { name: 'zod', version: '4.6.7' },
      { name: 'diff', version: '9.0.0' },
    ],
    entry: ['node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist', 'index.js'],
    agent: {
      label: 'Claude Code',
      command: 'claude',
      // Hands a session's MCP servers and settings over stdin (see the adapter's claude-cli.js).
      min: '2.1.328',
      env: 'CLAUDE_CODE_EXECUTABLE',
      install: (platform) => (platform === 'win32' ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash'),
      update: 'claude update',
    },
  },
  codex: {
    // Bundles all its JavaScript; it starts `codex app-server` from the user's Codex.
    version: '2.13.0',
    size: 3,
    packages: [{ name: '@agentclientprotocol/codex-acp', version: '2.13.0' }],
    entry: ['node_modules', '@agentclientprotocol', 'codex-acp', 'dist', 'index.js'],
    agent: {
      label: 'Codex',
      command: 'codex',
      // The Codex the adapter is built against.
      min: '0.172.0',
      env: 'CODEX_PATH',
      install: () => 'npm install -g @openai/codex',
      update: 'npm install -g @openai/codex@latest',
    },
  },
}

export interface Launch { command: string; args: string[]; env: Record<string, string> }
/** The user's own agent that an adapter drives. */
export interface AgentProgram { path: string; version: string | null }
export interface AgentStatus {
  /** Installed version; null when not found or the version can't be read. */
  version: string | null
  found: boolean
  min: string
  /** Found and new enough. */
  ok: boolean
  /** Command to copy when not ok: install the official agent, or update it. */
  hint?: string
}
export interface AdapterStatus { version: string | null; size: number; installing: boolean; error?: string; agent: AgentStatus }

const parseVersion = (v: string): number[] | null => {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(v)
  return m ? m.slice(1).map(Number) : null
}

/** a >= b for x.y.z versions. */
export function atLeast(a: string, b: string): boolean {
  const x = parseVersion(a)
  const y = parseVersion(b)
  if (!x || !y) return false
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!
  return true
}

const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/** Looks `name` up on PATH like the shell would, without running one. */
export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string | null {
  const dirs = (env[pathKey(env)] ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean)
  const exts = platform === 'win32' ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase()) : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = join(dir, name + ext)
      if (!isFile(file)) continue
      if (platform !== 'win32') {
        try {
          accessSync(file, constants.X_OK)
        } catch {
          continue
        }
      }
      return file
    }
  }
  return null
}

const versions = new Map<string, { stamp: string; version: string | null }>()

/** `<program> --version`, cached until the file changes. */
export function programVersion(path: string, platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): string | null {
  let stamp: string
  try {
    const st = statSync(path)
    stamp = `${st.mtimeMs}:${st.size}`
  } catch {
    return null
  }
  const hit = versions.get(path)
  if (hit?.stamp === stamp) return hit.version
  const script = platform === 'win32' && /\.(cmd|bat)$/i.test(path)
  // A .cmd shim only runs under cmd.exe; the path comes from PATH and the argument is fixed.
  if (script && /["%]/.test(path)) return null
  const out = script
    ? spawnSync(env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `""${path}" --version"`], { env, encoding: 'utf8', timeout: 5000, windowsVerbatimArguments: true, windowsHide: true })
    : spawnSync(path, ['--version'], { env, encoding: 'utf8', timeout: 5000, windowsHide: true })
  const parsed = out.status === 0 ? parseVersion(String(out.stdout)) : null
  const version = parsed ? parsed.join('.') : null
  versions.set(path, { stamp, version })
  return version
}

const pathKey = (env: NodeJS.ProcessEnv): string => Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'

/**
 * PATH plus where the installers in `install` (and Node, which npm's shims run) go on Windows.
 * A running app keeps the PATH it started with, so it would not see a directory added since.
 */
export function agentEnv(env: NodeJS.ProcessEnv, platform: string): NodeJS.ProcessEnv {
  if (platform !== 'win32') return env
  const key = pathKey(env)
  const dirs = [env.USERPROFILE && join(env.USERPROFILE, '.local', 'bin'), env.APPDATA && join(env.APPDATA, 'npm'), env.ProgramFiles && join(env.ProgramFiles, 'nodejs')]
  return { ...env, [key]: [env[key] ?? '', ...dirs].filter(Boolean).join(';') }
}

/** The user's installed agent for an adapter, from PATH. */
export function findAgent(id: string, env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): AgentProgram | null {
  const spec = ADAPTERS[id]
  if (!spec) return null
  env = agentEnv(env, platform)
  let path = findOnPath(spec.agent.command, env, platform)
  // The Claude SDK spawns its CLI without a shell, so on Windows it needs the .exe behind npm's shim.
  if (path && id === 'claude' && platform === 'win32' && !/\.exe$/i.test(path)) {
    const exe = join(dirname(path), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
    path = isFile(exe) ? exe : null
  }
  return path ? { path, version: programVersion(path, platform, env) } : null
}

/** Updates the agent the way it was installed, so the new version is the one on PATH. */
export function updateCommand(id: string, path: string): string {
  let real = path
  try {
    real = realpathSync(path)
  } catch {}
  const p = real.replace(/\\/g, '/')
  if (/\/(Cellar|Caskroom)\//.test(p)) return id === 'claude' ? 'brew upgrade claude-code' : 'brew upgrade codex'
  if (/\/WinGet\//i.test(p)) return id === 'claude' ? 'winget upgrade Anthropic.ClaudeCode' : 'winget upgrade OpenAI.Codex'
  if (p.includes('/node_modules/')) return id === 'claude' ? 'npm install -g @anthropic-ai/claude-code@latest' : 'npm install -g @openai/codex@latest'
  return ADAPTERS[id]!.agent.update
}

const REGISTRY = 'https://registry.npmjs.org'

export class Adapters {
  private jobs = new Map<string, { promise: Promise<void>; error?: string }>()

  private platform: string
  private find: (id: string) => AgentProgram | null

  constructor(
    private root: string,
    /** Runs the adapters: Electron's own binary as Node, or node in development. */
    private node: { command: string; env?: Record<string, string> },
    private fetchImpl: typeof fetch = fetch,
    /** `find` locates the user's agent; tests stub it. */
    opts: { platform?: string; find?: (id: string) => AgentProgram | null } = {},
  ) {
    this.platform = opts.platform ?? process.platform
    this.find = opts.find ?? ((id) => findAgent(id, process.env, this.platform))
  }

  static installable(id: string): boolean {
    return id in ADAPTERS
  }

  private installed(id: string): { version: string } | null {
    try {
      return JSON.parse(readFileSync(join(this.root, id, 'installed.json'), 'utf8')) as { version: string }
    } catch {
      return null
    }
  }

  /** The user's agent that the adapter drives, and whether it is new enough. */
  agent(id: string): AgentStatus & { path: string | null } {
    const spec = ADAPTERS[id]!.agent
    const found = this.find(id)
    const ok = !!found?.version && atLeast(found.version, spec.min)
    return {
      path: found?.path ?? null,
      version: found?.version ?? null,
      found: !!found,
      min: spec.min,
      ok,
      ...(ok ? {} : { hint: found ? updateCommand(id, found.path) : spec.install(this.platform) }),
    }
  }

  status(id: string): AdapterStatus {
    const job = this.jobs.get(id)
    const { path: _path, ...agent } = this.agent(id)
    return { version: this.installed(id)?.version ?? null, size: ADAPTERS[id]!.size, installing: !!job && !job.error, ...(job?.error ? { error: job.error } : {}), agent }
  }

  /** How to start a downloaded adapter; null unless it and a recent enough agent are installed. */
  launch(id: string): Launch | null {
    const spec = ADAPTERS[id]
    const done = this.installed(id)
    if (!spec || !done) return null
    const file = join(this.root, id, done.version, ...spec.entry)
    if (!existsSync(file)) return null
    const agent = this.agent(id)
    if (!agent.ok || !agent.path) return null
    // npm's Windows shim runs Node, which may have been installed after Stetpad started.
    const path = this.platform === 'win32' ? { [pathKey(process.env)]: agentEnv(process.env, 'win32')[pathKey(process.env)]! } : {}
    return { command: this.node.command, args: [file], env: { ...this.node.env, ...path, [spec.agent.env]: agent.path } }
  }

  /** Starts a download in the background; `status` reports progress and errors. */
  install(id: string): void {
    const spec = ADAPTERS[id]
    if (!spec) throw new Error('这个 Agent 不支持一键安装')
    const agent = this.agent(id)
    if (!agent.found) throw new Error(`请先安装官方的 ${spec.agent.label}`)
    if (!agent.ok) throw new Error(`已安装的版本太旧，需要 ${agent.min} 或更新`)
    const running = this.jobs.get(id)
    if (running && !running.error) return
    const job: { promise: Promise<void>; error?: string } = { promise: Promise.resolve() }
    job.promise = this.download(id).then(
      () => void this.jobs.delete(id),
      (err: unknown) => { job.error = err instanceof Error ? err.message : String(err) },
    )
    this.jobs.set(id, job)
  }

  /** Resolves when the current download of `id` (if any) finishes. */
  async settled(id: string): Promise<void> {
    await this.jobs.get(id)?.promise
  }

  private async download(id: string): Promise<void> {
    const spec = ADAPTERS[id]!
    const base = join(this.root, id)
    const staging = join(base, `${spec.version}.partial`)
    rmSync(staging, { recursive: true, force: true })
    mkdirSync(staging, { recursive: true })
    try {
      for (const pkg of spec.packages) await this.fetchPackage(pkg, join(staging, 'node_modules', ...pkg.name.split('/')))
      if (!existsSync(join(staging, ...spec.entry))) throw new Error('下载的适配器不完整')
      const final = join(base, spec.version)
      rmSync(final, { recursive: true, force: true })
      renameSync(staging, final)
      writeFileSync(join(base, 'installed.json'), JSON.stringify({ version: spec.version }))
    } catch (err) {
      rmSync(staging, { recursive: true, force: true })
      throw err
    }
  }

  private async fetchPackage(pkg: Pkg, dest: string): Promise<void> {
    const metaRes = await this.fetchImpl(`${REGISTRY}/${pkg.name.replace('/', '%2F')}/${pkg.version}`)
    if (!metaRes.ok) throw new Error(`下载 ${pkg.name} 失败（${metaRes.status}）`)
    const meta = (await metaRes.json()) as { dist?: { tarball?: string; integrity?: string } }
    const integrity = /^sha512-(.+)$/.exec(meta.dist?.integrity ?? '')?.[1]
    if (!meta.dist?.tarball || !integrity) throw new Error(`${pkg.name} 缺少校验信息`)
    const res = await this.fetchImpl(meta.dist.tarball)
    if (!res.ok || !res.body) throw new Error(`下载 ${pkg.name} 失败（${res.status}）`)
    // Download to a file and check the registry's hash before unpacking anything.
    const tgz = dest + '.tgz'
    mkdirSync(dirname(tgz), { recursive: true })
    const hash = createHash('sha512')
    await pipeline(res.body as unknown as NodeJS.ReadableStream, async function* (chunks: AsyncIterable<Buffer>) {
      for await (const c of chunks) {
        hash.update(c)
        yield c
      }
    }, createWriteStream(tgz))
    if (hash.digest('base64') !== integrity) {
      rmSync(tgz, { force: true })
      throw new Error(`${pkg.name} 校验失败`)
    }
    await pipeline(createReadStream(tgz), createGunzip(), untar(dest))
    rmSync(tgz, { force: true })
  }
}

/**
 * A writable that unpacks an npm tarball into `dest`, dropping the leading `package/`.
 * Only regular files are written; links and paths that leave `dest` are skipped.
 */
export function untar(dest: string): Writable {
  const root = normalize(dest + sep)
  let buf: Buffer = Buffer.alloc(0)
  /** The entry whose body is being read: a file to write (path), a long-name record (meta), or one to skip. */
  let entry: { path: string | null; exec?: boolean; meta: 'x' | 'L' | null; left: number; pad: number; chunks: Buffer[] } | null = null
  let longName: string | null = null
  const step = (): boolean => {
    if (entry) {
      const n = Math.min(entry.left, buf.length)
      if (n) {
        if (entry.path || entry.meta) entry.chunks.push(buf.subarray(0, n))
        buf = buf.subarray(n)
        entry.left -= n
      }
      if (entry.left || buf.length < entry.pad) return false
      buf = buf.subarray(entry.pad)
      const body = Buffer.concat(entry.chunks)
      if (entry.meta === 'L') longName = body.toString('utf8').replace(/\0.*$/s, '')
      else if (entry.meta === 'x') longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))?.[1] ?? null
      else if (entry.path) {
        mkdirSync(dirname(entry.path), { recursive: true })
        writeFileSync(entry.path, body, { mode: entry.exec ? 0o755 : 0o644 })
        if (entry.exec) chmodSync(entry.path, 0o755)
      }
      entry = null
      return true
    }
    if (buf.length < 512) return false
    const h = buf.subarray(0, 512)
    buf = buf.subarray(512)
    if (h.every((b) => b === 0)) return true
    const str = (from: number, len: number) => h.subarray(from, from + len).toString('utf8').replace(/\0.*$/s, '')
    const size = parseInt(str(124, 12).trim() || '0', 8)
    const type = str(156, 1) || '0'
    const pad = (512 - (size % 512)) % 512
    if (type === 'x' || type === 'L') {
      entry = { path: null, meta: type, left: size, pad, chunks: [] }
      return true
    }
    const prefix = str(345, 155)
    const name = (longName ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100))).replace(/^package\//, '')
    longName = null
    const target = normalize(join(dest, name))
    // Keep the execute bit: packages ship native programs (e.g. Claude Code's CLI) that must stay runnable.
    const exec = (parseInt(str(100, 8).trim() || '0', 8) & 0o111) !== 0
    entry = { path: type === '0' && target.startsWith(root) ? target : null, exec, meta: null, left: size, pad, chunks: [] }
    return true
  }
  return new Writable({
    write(chunk: Buffer, _enc, cb) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
      try {
        while (step()) {}
        cb()
      } catch (err) {
        cb(err as Error)
      }
    },
  })
}
