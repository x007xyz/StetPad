import { createHash } from 'node:crypto'
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, normalize, sep } from 'node:path'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'

/**
 * One-click ACP adapters: Stetpad downloads a pinned adapter from the npm registry into its
 * own data directory, so users need neither npm nor Node. Claude Code's adapter is plain
 * JavaScript run by Stetpad's own Node; Codex's is a native program run directly. Either way
 * nothing goes through a shell or an npm `.cmd` shim, which also makes them start on Windows.
 * Login stays with the user: the adapters use the agent's own account and keys.
 */

interface Pkg { name: string; version: string; /** Under node_modules; default: name. */ dir?: string }
interface AdapterSpec {
  version: string
  packages: (platform: string) => Pkg[] | null
  /** How to start it, relative to the install directory. */
  entry: (platform: string) => { node: boolean; path: string[] }
}

const platformTag = (platform: string, arch: string): string | null =>
  ['darwin', 'linux', 'win32'].includes(platform) && ['x64', 'arm64'].includes(arch) ? `${platform}-${arch}` : null

// Exact versions with no further dependencies: updating means bumping these together.
export const ADAPTERS: Record<string, AdapterSpec> = {
  claude: {
    version: '0.114.0',
    packages: (tag) => [
      { name: '@agentclientprotocol/claude-agent-acp', version: '0.114.0' },
      { name: '@agentclientprotocol/sdk', version: '2.12.0' },
      { name: '@anthropic-ai/claude-agent-sdk', version: '0.3.333' },
      { name: `@anthropic-ai/claude-agent-sdk-${tag}`, version: '0.3.333' },
      { name: 'zod', version: '4.6.7' },
      { name: 'diff', version: '9.0.0' },
    ],
    entry: () => ({ node: true, path: ['node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist', 'index.js'] }),
  },
  codex: {
    version: '0.16.0',
    packages: (tag) => [{ name: `@zed-industries/codex-acp-${tag}`, version: '0.16.0', dir: 'codex-acp' }],
    entry: (tag) => ({ node: false, path: ['node_modules', 'codex-acp', 'bin', tag.startsWith('win32') ? 'codex-acp.exe' : 'codex-acp'] }),
  },
}

export interface Launch { command: string; args: string[]; env: Record<string, string> }
export interface AdapterStatus { version: string | null; installing: boolean; error?: string }

const REGISTRY = 'https://registry.npmjs.org'

export class Adapters {
  private jobs = new Map<string, { promise: Promise<void>; error?: string }>()

  constructor(
    private root: string,
    /** Runs JavaScript adapters: Electron's own binary as Node, or node in development. */
    private node: { command: string; env?: Record<string, string> },
    private fetchImpl: typeof fetch = fetch,
    private platform: string = process.platform,
    private arch: string = process.arch,
  ) {}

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

  status(id: string): AdapterStatus {
    const job = this.jobs.get(id)
    return { version: this.installed(id)?.version ?? null, installing: !!job && !job.error, ...(job?.error ? { error: job.error } : {}) }
  }

  /** How to start a downloaded adapter; null when it isn't installed. */
  launch(id: string): Launch | null {
    const spec = ADAPTERS[id]
    const tag = platformTag(this.platform, this.arch)
    const done = this.installed(id)
    if (!spec || !tag || !done) return null
    const entry = spec.entry(tag)
    const file = join(this.root, id, done.version, ...entry.path)
    if (!existsSync(file)) return null
    return entry.node ? { command: this.node.command, args: [file], env: { ...this.node.env } } : { command: file, args: [], env: {} }
  }

  /** Starts a download in the background; `status` reports progress and errors. */
  install(id: string): void {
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
    const spec = ADAPTERS[id]
    const tag = platformTag(this.platform, this.arch)
    if (!spec) throw new Error('这个 Agent 不支持一键安装')
    if (!tag) throw new Error('这台电脑的系统不支持一键安装')
    const base = join(this.root, id)
    const staging = join(base, `${spec.version}.partial`)
    rmSync(staging, { recursive: true, force: true })
    mkdirSync(staging, { recursive: true })
    try {
      for (const pkg of spec.packages(tag) ?? []) await this.fetchPackage(pkg, join(staging, 'node_modules', ...(pkg.dir ?? pkg.name).split('/')))
      const entry = join(staging, ...spec.entry(tag).path)
      if (!existsSync(entry)) throw new Error('下载的适配器不完整')
      if (!spec.entry(tag).node && this.platform !== 'win32') chmodSync(entry, 0o755)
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
