import { execFile } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** How an agent starts the MCP bridge in library mode. */
export interface Bridge { command: string; args: string[]; env?: Record<string, string>; connectionFile: string }
export interface Launch { command: string; args: string[]; env: Record<string, string> }
export type ConnectTarget = 'claude' | 'codex'
export const TARGET_LABEL: Record<ConnectTarget, string> = { claude: 'Claude Code', codex: 'Codex' }

export function bridgeLaunch(bridge: Bridge, token: string, author: string): Launch {
  return {
    command: bridge.command,
    args: [...bridge.args, '--connect', bridge.connectionFile, '--author', author],
    env: { ...bridge.env, STETPAD_TOKEN: token },
  }
}

/** Where each agent reads user-level skills. */
export function skillDest(target: ConnectTarget, home: string, env: NodeJS.ProcessEnv = process.env): string {
  if (target === 'claude') return join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'skills', 'stetpad')
  return join(env.CODEX_HOME || join(home, '.codex'), 'skills', 'stetpad')
}

/**
 * Copies the Stetpad skill files over an older copy; files the user added stay. Plain reads,
 * since the source can be inside app.asar. A symlinked skill folder is the user's own and is left
 * alone; a symlinked file is replaced by a real one, never written through.
 */
export function installSkill(from: string, dest: string): boolean {
  if (lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink()) return false
  const copy = (src: string, to: string): void => {
    mkdirSync(to, { recursive: true })
    for (const e of readdirSync(src, { withFileTypes: true })) {
      const target = join(to, e.name)
      if (e.isDirectory()) copy(join(src, e.name), target)
      else {
        if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(target)
        writeFileSync(target, readFileSync(join(src, e.name)))
      }
    }
  }
  copy(from, dest)
  return true
}

export function codexConfigFile(home: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CODEX_HOME || join(home, '.codex'), 'config.toml')
}

/** The `[mcp_servers.stetpad]` table. JSON strings are valid TOML basic strings. */
export function codexBlock(l: Launch): string {
  const env = Object.entries(l.env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(', ')
  return [
    '[mcp_servers.stetpad]',
    `command = ${JSON.stringify(l.command)}`,
    `args = [${l.args.map((a) => JSON.stringify(a)).join(', ')}]`,
    `env = { ${env} }`,
  ].join('\n')
}

/** Replaces any earlier stetpad server tables in a Codex config.toml and keeps everything else. */
export function upsertCodexConfig(existing: string, block: string): string {
  const kept: string[] = []
  let skipping = false
  /** The delimiter of a multi-line string still open at this line, whose lines are never headers. */
  let open: string | null = null
  for (const line of existing.split(/\r?\n/)) {
    const header = open ? null : /^\s*\[\[?([^\[\]]+?)\]\]?\s*(#.*)?$/.exec(line)
    if (header) {
      const key = header[1]!.split('.').map((part) => part.trim().replace(/^(["'])(.*)\1$/, '$2'))
      skipping = key[0] === 'mcp_servers' && key[1] === 'stetpad'
    }
    for (const m of line.matchAll(/"""|'''/g)) {
      if (!open) open = m[0]
      else if (open === m[0]) open = null
    }
    if (!skipping) kept.push(line)
  }
  const rest = kept.join('\n').trimEnd()
  return (rest ? rest + '\n\n' : '') + block + '\n'
}

export function writeCodexConfig(file: string, l: Launch): void {
  mkdirSync(dirname(file), { recursive: true })
  const before = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const next = upsertCodexConfig(before, codexBlock(l))
  // The user's own config: keep what it was, in case they need it back.
  if (before) {
    // It can hold an earlier token: readable by the user only, like the config itself.
    writeFileSync(file + '.bak', before, { mode: 0o600 })
    chmodSync(file + '.bak', 0o600)
  }
  writeFileSync(file + '.tmp', next, { mode: 0o600 })
  renameSync(file + '.tmp', file)
}

/** The `claude mcp add` arguments that register Stetpad for every project of the user. */
export function claudeAddArgs(l: Launch): string[] {
  return ['mcp', 'add', 'stetpad', '--scope', 'user', ...Object.entries(l.env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), '--', l.command, ...l.args]
}

const run = (cmd: string, args: string[]): Promise<{ ok: boolean; output: string }> =>
  new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: 20_000, killSignal: 'SIGKILL', encoding: 'utf8' }, (err, stdout, stderr) =>
      resolve({ ok: !err, output: `${stdout ?? ''}${stderr ?? ''}`.trim() || (err?.message ?? '') }))
    child.stdin?.end()
  })

/** Registers the bridge with Claude Code's own CLI, replacing an earlier registration. */
export async function addToClaude(l: Launch, claude = 'claude'): Promise<{ ok: boolean; output: string }> {
  await run(claude, ['mcp', 'remove', 'stetpad', '--scope', 'user'])
  return run(claude, claudeAddArgs(l))
}
