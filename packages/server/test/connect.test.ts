import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startServer, type RunningServer } from '../src'
import { bridgeLaunch, claudeAddArgs, installSkill, skillDest, upsertCodexConfig } from '../src/connect'

const launch = bridgeLaunch({ command: '/app/Stetpad', args: ['/app/mcp.mjs'], env: { ELECTRON_RUN_AS_NODE: '1' }, connectionFile: '/data/mcp-connection.json' }, 'agt_x', 'Codex')

describe('agent config helpers', () => {
  it('replaces earlier stetpad tables in config.toml and keeps the rest', () => {
    const before = [
      'model = "o4"',
      '',
      '[mcp_servers.stetpad]',
      'command = "old"',
      '',
      '[mcp_servers.stetpad.env]',
      'STETPAD_TOKEN = "agt_old"',
      '',
      '[mcp_servers.other]',
      'command = "other"',
      '',
    ].join('\n')
    const after = upsertCodexConfig(before, '[mcp_servers.stetpad]\ncommand = "new"')
    expect(after).toBe('model = "o4"\n\n[mcp_servers.other]\ncommand = "other"\n\n[mcp_servers.stetpad]\ncommand = "new"\n')
    expect(upsertCodexConfig('', 'X')).toBe('X\n')
    expect(upsertCodexConfig('[mcp_servers . "stetpad"]\ncommand = "old"\n', 'X')).toBe('X\n')
    const notes = 'notes = """\n[mcp_servers.stetpad]\n"""\n'
    expect(upsertCodexConfig(notes, 'X')).toBe(notes + '\nX\n')
  })

  it('builds claude mcp add arguments with the token in the environment', () => {
    expect(claudeAddArgs(launch)).toEqual([
      'mcp', 'add', 'stetpad', '--scope', 'user', '-e', 'ELECTRON_RUN_AS_NODE=1', '-e', 'STETPAD_TOKEN=agt_x', '--',
      '/app/Stetpad', '/app/mcp.mjs', '--connect', '/data/mcp-connection.json', '--author', 'Codex',
    ])
  })

  it('updates the skill and keeps files the user added', () => {
    const d = mkdtempSync(join(tmpdir(), 'aiw-skill-'))
    try {
      mkdirSync(join(d, 'dest'), { recursive: true })
      writeFileSync(join(d, 'dest', 'SKILL.md'), 'old')
      writeFileSync(join(d, 'dest', 'mine.md'), 'notes')
      installSkill(join(__dirname, '../../../skills/stetpad'), join(d, 'dest'))
      expect(readFileSync(join(d, 'dest', 'SKILL.md'), 'utf8')).toMatch(/^---\r?\nname: stetpad\r?\n/)
      expect(readFileSync(join(d, 'dest', 'mine.md'), 'utf8')).toBe('notes')
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })

  // Creating symlinks on Windows needs developer mode or admin rights.
  it.skipIf(process.platform === 'win32')('never writes through a symlinked skill folder or file', () => {
    const d = mkdtempSync(join(tmpdir(), 'aiw-skill-'))
    try {
      installSkill(join(__dirname, '../../../skills/stetpad'), join(d, 'dest'))
      writeFileSync(join(d, 'own.md'), 'mine')
      rmSync(join(d, 'dest', 'SKILL.md'))
      symlinkSync(join(d, 'own.md'), join(d, 'dest', 'SKILL.md'))
      installSkill(join(__dirname, '../../../skills/stetpad'), join(d, 'dest'))
      expect(readFileSync(join(d, 'own.md'), 'utf8')).toBe('mine')
      symlinkSync(join(d, 'dest'), join(d, 'linked'))
      expect(installSkill(join(__dirname, '../../../skills/stetpad'), join(d, 'linked'))).toBe(false)
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })

  it('puts skills where each agent reads them', () => {
    expect(skillDest('claude', '/h', {})).toBe(join('/h', '.claude', 'skills', 'stetpad'))
    expect(skillDest('codex', '/h', { CODEX_HOME: '/c' })).toBe(join('/c', 'skills', 'stetpad'))
  })
})

describe.skipIf(process.platform === 'win32')('one-click connect', () => {
  const TOKEN = 'local-connect-test'
  let server: RunningServer
  let dir: string
  let home: string
  let bin: string
  let base = ''
  const savedPath = process.env.PATH
  const savedEnv = { CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR }
  const connect = async (body: unknown) => {
    const res = await fetch(base + '/api/agent-connect', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: res.status, body: (await res.json()) as Record<string, any> }
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aiw-connect-'))
    home = join(dir, 'home')
    bin = join(dir, 'bin')
    mkdirSync(bin, { recursive: true })
    delete process.env.CODEX_HOME
    delete process.env.CLAUDE_CONFIG_DIR
    server = await startServer({
      dataDir: join(dir, 'data'), port: 0, token: TOKEN, homeDir: home,
      skillDir: join(__dirname, '../../../skills/stetpad'),
      mcpCommand: { command: '/app/Stetpad', args: ['/app/mcp.mjs'], env: { ELECTRON_RUN_AS_NODE: '1' } },
    })
    base = `http://127.0.0.1:${server.port}`
  })
  afterAll(async () => {
    process.env.PATH = savedPath
    Object.assign(process.env, Object.fromEntries(Object.entries(savedEnv).filter(([, v]) => v !== undefined)))
    await server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('writes the Codex config and installs the skill', async () => {
    mkdirSync(join(home, '.codex'), { recursive: true })
    writeFileSync(join(home, '.codex', 'config.toml'), 'model = "o4"\n')
    const r = await connect({ target: 'codex', canEdit: false })
    expect(r.status).toBe(200)
    const toml = readFileSync(join(home, '.codex', 'config.toml'), 'utf8')
    expect(toml).toMatch(/^model = "o4"\n\n\[mcp_servers\.stetpad\]\n/)
    expect(toml).toMatch(/STETPAD_TOKEN = "agt_[\w-]+"/)
    expect(toml).toContain('"--author", "Codex"')
    expect(r.body.skill).toBe(join(home, '.codex', 'skills', 'stetpad'))
    expect(readFileSync(join(r.body.skill, 'SKILL.md'), 'utf8')).toMatch(/^---\nname: stetpad\n/)
    const tokens = (await (await fetch(base + '/api/agent-tokens', { headers: { authorization: `Bearer ${TOKEN}` } })).json()).tokens
    expect(tokens[0]).toMatchObject({ name: 'Codex', can_edit: false, folders: null })
  })

  it('registers with the claude CLI, or returns the command when it is missing', async () => {
    process.env.PATH = '/usr/bin:/bin'
    const missing = await connect({ target: 'claude' })
    expect(missing.body.mcp).toBeNull()
    expect(missing.body.manual.args.slice(0, 4)).toEqual(['claude', 'mcp', 'add', 'stetpad'])

    const log = join(dir, 'claude.log')
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\necho "$@" >> '${log}'\n`)
    chmodSync(join(bin, 'claude'), 0o755)
    process.env.PATH = [bin, '/usr/bin', '/bin'].join(delimiter)
    const added = await connect({ target: 'claude' })
    expect(added.body.mcp).toBe('claude')
    const calls = readFileSync(log, 'utf8').trim().split('\n')
    expect(calls[0]).toBe('mcp remove stetpad --scope user')
    expect(calls[1]).toMatch(/^mcp add stetpad --scope user -e ELECTRON_RUN_AS_NODE=1 -e STETPAD_TOKEN=agt_\S+ -- \/app\/Stetpad \/app\/mcp\.mjs --connect \S+mcp-connection\.json --author Claude Code$/)
    expect(existsSync(join(home, '.claude', 'skills', 'stetpad', 'SKILL.md'))).toBe(true)
  })

  it('rejects unknown agents and empty folder scopes', async () => {
    expect((await connect({ target: 'cursor' })).status).toBe(400)
    expect((await connect({ target: 'codex', folders: [] })).status).toBe(400)
  })
})
