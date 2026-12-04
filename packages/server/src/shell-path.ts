import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

/**
 * Apps opened from Finder or the Dock get launchd's PATH (/usr/bin:/bin:...), so commands
 * installed with npm, Homebrew or nvm are not found. External agents are looked up on PATH,
 * and most are Node scripts that need `node` there too.
 */
const MARK = '__STETPAD_PATH__'

/** Where package managers put commands, for when the login shell gives nothing. */
export function commonBinDirs(home = homedir()): string[] {
  return ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.local/bin'), join(home, '.npm-global/bin'), join(home, '.volta/bin'), join(home, '.bun/bin')]
}

/** PATH lists joined in order, each directory once. */
export function mergePath(...lists: (string | undefined)[]): string {
  const seen = new Set<string>()
  for (const list of lists) for (const dir of (list ?? '').split(delimiter)) if (dir) seen.add(dir)
  return [...seen].join(delimiter)
}

/** PATH as the user's interactive login shell sets it, or undefined when the shell fails or takes too long. */
export function loginShellPath(shell = process.env.SHELL || '/bin/zsh', timeout = 5000): Promise<string | undefined> {
  return new Promise((resolve) => {
    // Interactive shells ignore SIGTERM, and a profile that reads input would wait forever on an open stdin.
    const child = execFile(shell, ['-ilc', `printf '${MARK}%s${MARK}' "$PATH"`], { encoding: 'utf8', timeout, killSignal: 'SIGKILL', env: { ...process.env, DISABLE_AUTO_UPDATE: 'true' } }, (_err, stdout) => {
      const m = new RegExp(`${MARK}(.*?)${MARK}`, 's').exec(stdout ?? '')
      resolve(m?.[1]?.trim() || undefined)
    })
    child.stdin?.end()
  })
}

/** Extends process.env.PATH with the login shell's PATH and the common install directories. No-op on Windows. */
export async function fixShellPath(): Promise<void> {
  if (process.platform === 'win32') return
  process.env.PATH = mergePath(await loginShellPath(), process.env.PATH, commonBinDirs().join(delimiter))
}
