/** How an external agent starts Stetpad's MCP bridge; given by the server, with the token added. */
export interface Bridge {
  command: string
  args: string[]
  env?: Record<string, string>
  connectionFile: string
}

export type ConnectTarget = 'claude' | 'codex' | 'other'

export const TARGET_AUTHOR: Record<ConnectTarget, string> = { claude: 'Claude Code', codex: 'Codex', other: 'External agent' }

function launch(bridge: Bridge, token: string, author: string): { command: string; args: string[]; env: Record<string, string> } {
  return {
    command: bridge.command,
    args: [...bridge.args, '--connect', bridge.connectionFile, '--author', author],
    env: { ...bridge.env, STETPAD_TOKEN: token },
  }
}

/** Quotes one word for the user's shell: single quotes on macOS/Linux, double quotes on Windows. */
export function shellQuote(word: string, platform: string): string {
  if (/^[\w@%+=:,./-]+$/.test(word)) return word
  if (platform === 'win32') return `"${word.replace(/"/g, '\\"')}"`
  return `'${word.replace(/'/g, `'\\''`)}'`
}

/** A `claude mcp add` command that registers Stetpad for every project of the user. */
export function claudeCommand(bridge: Bridge, token: string, platform: string): string {
  const l = launch(bridge, token, TARGET_AUTHOR.claude)
  const q = (w: string): string => shellQuote(w, platform)
  const env = Object.entries(l.env).map(([k, v]) => `-e ${q(`${k}=${v}`)}`)
  return ['claude mcp add stetpad --scope user', ...env, '--', q(l.command), ...l.args.map(q)].join(' ')
}

/** The block to add to ~/.codex/config.toml. JSON strings are valid TOML basic strings. */
export function codexToml(bridge: Bridge, token: string): string {
  const l = launch(bridge, token, TARGET_AUTHOR.codex)
  const env = Object.entries(l.env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(', ')
  return [
    '# Replaces any earlier [mcp_servers.stetpad] table: delete that one first.',
    '[mcp_servers.stetpad]',
    `command = ${JSON.stringify(l.command)}`,
    `args = [${l.args.map((a) => JSON.stringify(a)).join(', ')}]`,
    `env = { ${env} }`,
  ].join('\n')
}

/** The `mcpServers` JSON most other MCP clients read. */
export function mcpJson(bridge: Bridge, token: string): string {
  return JSON.stringify({ mcpServers: { stetpad: launch(bridge, token, TARGET_AUTHOR.other) } }, null, 2)
}
