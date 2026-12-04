import { describe, expect, it } from 'vitest'
import { claudeCommand, codexToml, mcpJson, shellQuote } from './mcpConfig'

const bridge = {
  command: '/Applications/Stetpad.app/Contents/MacOS/Stetpad',
  args: ['/Applications/Stetpad.app/Contents/Resources/app.asar/dist/mcp.mjs'],
  env: { ELECTRON_RUN_AS_NODE: '1' },
  connectionFile: "/Users/me/Library/Application Support/stetpad/mcp-connection.json",
}

describe('MCP connection snippets', () => {
  it('quotes only words that need it, for the user’s shell', () => {
    expect(shellQuote('/usr/bin/node', 'darwin')).toBe('/usr/bin/node')
    expect(shellQuote("it's here", 'darwin')).toBe(`'it'\\''s here'`)
    expect(shellQuote('C:\\Program Files\\Stetpad.exe', 'win32')).toBe('"C:\\Program Files\\Stetpad.exe"')
  })

  it('builds a claude mcp add command with the token and the connection file', () => {
    expect(claudeCommand(bridge, 'agt_x', 'darwin')).toBe(
      "claude mcp add stetpad --scope user -e ELECTRON_RUN_AS_NODE=1 -e STETPAD_TOKEN=agt_x -- /Applications/Stetpad.app/Contents/MacOS/Stetpad /Applications/Stetpad.app/Contents/Resources/app.asar/dist/mcp.mjs --connect '/Users/me/Library/Application Support/stetpad/mcp-connection.json' --author 'Claude Code'",
    )
  })

  it('builds a Codex config.toml block', () => {
    expect(codexToml(bridge, 'agt_x')).toBe([
      '# Replaces any earlier [mcp_servers.stetpad] table: delete that one first.',
      '[mcp_servers.stetpad]',
      'command = "/Applications/Stetpad.app/Contents/MacOS/Stetpad"',
      'args = ["/Applications/Stetpad.app/Contents/Resources/app.asar/dist/mcp.mjs", "--connect", "/Users/me/Library/Application Support/stetpad/mcp-connection.json", "--author", "Codex"]',
      'env = { ELECTRON_RUN_AS_NODE = "1", STETPAD_TOKEN = "agt_x" }',
    ].join('\n'))
  })

  it('builds generic mcpServers JSON', () => {
    expect(JSON.parse(mcpJson(bridge, 'agt_x')).mcpServers.stetpad).toEqual({
      command: bridge.command,
      args: [...bridge.args, '--connect', bridge.connectionFile, '--author', 'External agent'],
      env: { ELECTRON_RUN_AS_NODE: '1', STETPAD_TOKEN: 'agt_x' },
    })
  })
})
