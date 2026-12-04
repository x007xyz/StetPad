import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { Adapters, agentEnv, atLeast, findAgent, updateCommand, type AgentProgram } from '../src/adapters'

/** A minimal ustar archive; a PAX record carries names over 100 bytes. */
function tgz(files: Record<string, string>, executable: string[] = []): Buffer {
  const blocks: Buffer[] = []
  const header = (name: string, size: number, type: string, mode = '0000644') => {
    const h = Buffer.alloc(512)
    h.write(name.slice(0, 100), 0)
    h.write(`${mode}\0`, 100)
    h.write(size.toString(8).padStart(11, '0') + '\0', 124)
    h.write('00000000000\0', 136)
    h.write(type, 156)
    h.write('ustar\0', 257)
    h.write('        ', 148)
    let sum = 0
    for (const b of h) sum += b
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
    return h
  }
  const body = (data: Buffer) => [data, Buffer.alloc((512 - (data.length % 512)) % 512)]
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text)
    if (name.length > 100) {
      const rec = ` path=${name}\n`
      const pax = Buffer.from(`${rec.length + String(rec.length + 2).length}${rec}`)
      blocks.push(header('PaxHeader', pax.length, 'x'), ...body(pax))
    }
    blocks.push(header(name, data.length, '0', executable.includes(name) ? '0000755' : '0000644'), ...body(data))
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks))
}

const registry = (packages: Record<string, Buffer>, tamper = false): typeof fetch =>
  (async (url: string) => {
    const tarball = /^https:\/\/registry\.npmjs\.org\/(.+)\/([^/]+)$/.exec(url)
    if (url.endsWith('.tgz')) {
      const name = decodeURIComponent(url.slice('https://tarballs/'.length, -'.tgz'.length))
      return new Response(new Uint8Array(packages[name]!))
    }
    const name = decodeURIComponent(tarball![1]!)
    const data = packages[name]
    if (!data) return new Response('{}', { status: 404 })
    const integrity = 'sha512-' + createHash('sha512').update(tamper ? Buffer.from('x') : data).digest('base64')
    return Response.json({ dist: { tarball: `https://tarballs/${encodeURIComponent(name)}.tgz`, integrity } })
  }) as typeof fetch

describe('one-click ACP adapters', () => {
  const dirs: string[] = []
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), 'aiw-adapters-'))
    dirs.push(d)
    return d
  }
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const has = (programs: Record<string, AgentProgram | null>) => (id: string) => programs[id] ?? null

  it('downloads the Codex adapter and points it at the user’s own codex', async () => {
    const root = tmp()
    const long = `package/${'deep/'.repeat(25)}notes.txt`
    const pkg = tgz({ 'package/dist/index.js': '// codex-acp', 'package/../../evil.txt': 'no', [long]: 'kept' })
    const adapters = new Adapters(root, { command: '/node' }, registry({ '@agentclientprotocol/codex-acp': pkg }), { platform: 'linux', find: has({ codex: { path: '/usr/bin/codex', version: '0.174.0' } }) })
    expect(adapters.launch('codex')).toBeNull()
    adapters.install('codex')
    expect(adapters.status('codex').installing).toBe(true)
    await adapters.settled('codex')
    expect(adapters.status('codex')).toEqual({ version: '2.13.0', size: 3, installing: false, agent: { version: '0.174.0', found: true, min: '0.172.0', ok: true } })
    const pkgDir = join(root, 'codex', '2.13.0', 'node_modules', '@agentclientprotocol', 'codex-acp')
    expect(adapters.launch('codex')).toEqual({ command: '/node', args: [join(pkgDir, 'dist', 'index.js')], env: { CODEX_PATH: '/usr/bin/codex' } })
    expect(existsSync(join(root, 'evil.txt'))).toBe(false)
    expect(readFileSync(join(pkgDir, ...long.split('/').slice(1)), 'utf8')).toBe('kept')
  })

  it('downloads the Claude Code adapter without the SDK’s bundled CLI and uses the user’s claude', async () => {
    const root = tmp()
    const names = ['@agentclientprotocol/claude-agent-acp', '@agentclientprotocol/sdk', '@anthropic-ai/claude-agent-sdk', 'zod', 'diff']
    const packages = Object.fromEntries(names.map((n) => [n, tgz({ 'package/package.json': '{}', 'package/dist/index.js': `// ${n}`, 'package/bin/run': '#!/bin/sh\n' }, ['package/bin/run'])]))
    const fetched: string[] = []
    const fetchSpy = (async (url: string) => {
      fetched.push(url)
      return registry(packages)(url)
    }) as typeof fetch
    const adapters = new Adapters(root, { command: '/Stetpad', env: { ELECTRON_RUN_AS_NODE: '1' } }, fetchSpy, { platform: 'darwin', find: has({ claude: { path: '/opt/homebrew/bin/claude', version: '2.1.336' } }) })
    adapters.install('claude')
    await adapters.settled('claude')
    const dir = join(root, 'claude', '0.114.0', 'node_modules')
    expect(adapters.launch('claude')).toEqual({
      command: '/Stetpad',
      args: [join(dir, '@agentclientprotocol', 'claude-agent-acp', 'dist', 'index.js')],
      env: { ELECTRON_RUN_AS_NODE: '1', CLAUDE_CODE_EXECUTABLE: '/opt/homebrew/bin/claude' },
    })
    expect(fetched.some((u) => u.includes('claude-agent-sdk-'))).toBe(false)
    // Windows has no execute bit.
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'zod', 'bin', 'run')).mode & 0o111).not.toBe(0)
      expect(statSync(join(dir, 'zod', 'package.json')).mode & 0o111).toBe(0)
    }
  })

  it('asks for the official agent first, or a newer one, and only runs with a recent enough agent', async () => {
    const root = tmp()
    const programs: Record<string, AgentProgram | null> = {}
    const adapters = new Adapters(root, { command: '/node' }, registry({ '@agentclientprotocol/codex-acp': tgz({ 'package/dist/index.js': '//' }) }), { platform: 'win32', find: has(programs) })
    expect(() => adapters.install('claude')).toThrow('请先安装官方的 Claude Code')
    expect(adapters.status('claude').agent).toEqual({ version: null, found: false, min: '2.1.328', ok: false, hint: 'irm https://claude.ai/install.ps1 | iex' })
    programs.codex = { path: 'C:\\npm\\codex.cmd', version: '0.150.0' }
    expect(() => adapters.install('codex')).toThrow('已安装的版本太旧，需要 0.172.0 或更新')
    expect(adapters.status('codex').agent).toMatchObject({ found: true, ok: false, hint: 'npm install -g @openai/codex@latest' })
    programs.codex = { path: 'C:\\npm\\codex.cmd', version: '0.172.0' }
    adapters.install('codex')
    await adapters.settled('codex')
    expect(adapters.launch('codex')?.env).toMatchObject({ CODEX_PATH: 'C:\\npm\\codex.cmd' })
    // Uninstalling Codex later turns the agent off rather than failing at start.
    programs.codex = null
    expect(adapters.launch('codex')).toBeNull()
  })

  it('refuses a download whose hash does not match and keeps nothing', async () => {
    const root = tmp()
    const adapters = new Adapters(root, { command: '/node' }, registry({ '@agentclientprotocol/codex-acp': tgz({ 'package/dist/index.js': 'x' }) }, true), { find: has({ codex: { path: '/bin/codex', version: '1.0.0' } }) })
    adapters.install('codex')
    await adapters.settled('codex')
    expect(adapters.status('codex')).toMatchObject({ version: null, installing: false, error: '@agentclientprotocol/codex-acp 校验失败' })
    expect(adapters.launch('codex')).toBeNull()
    expect(existsSync(join(root, 'codex', '2.13.0.partial'))).toBe(false)
  })

  it('compares versions', () => {
    expect(atLeast('2.1.336', '2.1.328')).toBe(true)
    expect(atLeast('2.1.328', '2.1.328')).toBe(true)
    expect(atLeast('2.1.99', '2.1.328')).toBe(false)
    expect(atLeast('codex-cli 0.174.0', '0.172.0')).toBe(true)
    expect(atLeast('garbage', '0.1.0')).toBe(false)
  })

  // Shell scripts stand in for the agents; Windows can't run them.
  it.skipIf(process.platform === 'win32')('finds the user’s agent on PATH and reads its version', () => {
    const bin = tmp()
    writeFileSync(join(bin, 'codex'), '#!/bin/sh\necho "codex-cli 0.174.0"\n', { mode: 0o755 })
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "2.1.336 (Claude Code)"\n', { mode: 0o644 })
    const env = { PATH: `${tmp()}:${bin}` }
    expect(findAgent('codex', env)).toEqual({ path: join(bin, 'codex'), version: '0.174.0' })
    // Not executable: not an install.
    expect(findAgent('claude', env)).toBeNull()
    chmodSync(join(bin, 'claude'), 0o755)
    expect(findAgent('claude', env)).toEqual({ path: join(bin, 'claude'), version: '2.1.336' })
  })

  it('also looks where the Windows installers put the agent, which an open app’s PATH lacks', () => {
    const appdata = tmp()
    mkdirSync(join(appdata, 'npm'))
    writeFileSync(join(appdata, 'npm', 'codex.cmd'), '')
    expect(findAgent('codex', { PATH: tmp(), APPDATA: appdata }, 'win32')?.path).toBe(join(appdata, 'npm', 'codex.cmd'))
    expect(findAgent('codex', { PATH: tmp(), APPDATA: appdata }, 'linux')).toBeNull()
    expect(agentEnv({ Path: 'C:\\bin', ProgramFiles: 'C:\\PF' }, 'win32')).toEqual({ Path: `C:\\bin;${join('C:\\PF', 'nodejs')}`, ProgramFiles: 'C:\\PF' })
  })

  it('updates the agent the way it was installed', () => {
    expect(updateCommand('claude', '/opt/homebrew/Caskroom/claude-code/2.1.300/claude')).toBe('brew upgrade claude-code')
    expect(updateCommand('codex', '/opt/homebrew/Cellar/codex/0.150.0/bin/codex')).toBe('brew upgrade codex')
    expect(updateCommand('claude', 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Packages\\x\\claude.exe')).toBe('winget upgrade Anthropic.ClaudeCode')
    expect(updateCommand('claude', '/usr/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe')).toBe('npm install -g @anthropic-ai/claude-code@latest')
    expect(updateCommand('claude', '/home/me/.local/bin/claude')).toBe('claude update')
    expect(updateCommand('codex', 'C:\\npm\\codex.cmd')).toBe('npm install -g @openai/codex@latest')
  })
})
