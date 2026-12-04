import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { Adapters } from '../src/adapters'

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

  it('downloads the native Codex adapter, checks it and runs it directly', async () => {
    const root = tmp()
    const long = `package/${'deep/'.repeat(25)}notes.txt`
    const pkg = tgz({ 'package/bin/codex-acp': '#!/bin/sh\necho hi\n', 'package/../../evil.txt': 'no', [long]: 'kept' })
    const adapters = new Adapters(root, { command: '/node' }, registry({ '@zed-industries/codex-acp-linux-x64': pkg }), 'linux', 'x64')
    expect(adapters.launch('codex')).toBeNull()
    adapters.install('codex')
    expect(adapters.status('codex').installing).toBe(true)
    await adapters.settled('codex')
    expect(adapters.status('codex')).toEqual({ version: '0.16.0', installing: false })
    const launch = adapters.launch('codex')!
    expect(launch.command).toBe(join(root, 'codex', '0.16.0', 'node_modules', 'codex-acp', 'bin', 'codex-acp'))
    expect(launch.args).toEqual([])
    if (process.platform !== 'win32') expect(statSync(launch.command).mode & 0o111).not.toBe(0)
    expect(existsSync(join(root, 'evil.txt'))).toBe(false)
    expect(readFileSync(join(root, 'codex', '0.16.0', 'node_modules', 'codex-acp', ...long.split('/').slice(1)), 'utf8')).toBe('kept')
  })

  it('runs the Claude Code adapter with Stetpad’s own Node', async () => {
    const root = tmp()
    const names = ['@agentclientprotocol/claude-agent-acp', '@agentclientprotocol/sdk', '@anthropic-ai/claude-agent-sdk', '@anthropic-ai/claude-agent-sdk-darwin-arm64', 'zod', 'diff']
    const packages = Object.fromEntries(names.map((n) => [n, tgz({ 'package/package.json': '{}', 'package/dist/index.js': `// ${n}`, 'package/claude': '#!/bin/sh\n' }, ['package/claude'])]))
    const adapters = new Adapters(root, { command: '/Stetpad', env: { ELECTRON_RUN_AS_NODE: '1' } }, registry(packages), 'darwin', 'arm64')
    adapters.install('claude')
    await adapters.settled('claude')
    const launch = adapters.launch('claude')!
    expect(launch).toEqual({ command: '/Stetpad', args: [join(root, 'claude', '0.114.0', 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist', 'index.js')], env: { ELECTRON_RUN_AS_NODE: '1' } })
    const sdk = join(root, 'claude', '0.114.0', 'node_modules', '@anthropic-ai', 'claude-agent-sdk-darwin-arm64')
    // Windows has no execute bit.
    if (process.platform !== 'win32') {
      expect(statSync(join(sdk, 'claude')).mode & 0o111).not.toBe(0)
      expect(statSync(join(sdk, 'package.json')).mode & 0o111).toBe(0)
    }
  })

  it('refuses a download whose hash does not match and keeps nothing', async () => {
    const root = tmp()
    const adapters = new Adapters(root, { command: '/node' }, registry({ '@zed-industries/codex-acp-linux-x64': tgz({ 'package/bin/codex-acp': 'x' }) }, true), 'linux', 'x64')
    adapters.install('codex')
    await adapters.settled('codex')
    expect(adapters.status('codex')).toMatchObject({ version: null, installing: false, error: '@zed-industries/codex-acp-linux-x64 校验失败' })
    expect(adapters.launch('codex')).toBeNull()
    expect(existsSync(join(root, 'codex', '0.16.0.partial'))).toBe(false)
  })
})
