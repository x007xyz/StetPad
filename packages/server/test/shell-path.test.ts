import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { commonBinDirs, loginShellPath, mergePath } from '../src/shell-path'

const dir = mkdtempSync(join(tmpdir(), 'aiw-shell-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const fakeShell = (name: string, body: string): string => {
  const p = join(dir, name)
  writeFileSync(p, `#!/bin/sh\n${body}\n`)
  chmodSync(p, 0o755)
  return p
}

describe.skipIf(process.platform === 'win32')('shell PATH', () => {
  it('merges lists in order without duplicates or empty entries', () => {
    expect(mergePath('/a:/b', undefined, '/b::/c', '/a')).toBe('/a:/b:/c')
  })

  it('reads PATH from the login shell and ignores what rc files print', async () => {
    const shell = fakeShell('ok', 'echo "welcome banner"\nPATH=/opt/tools/bin:/usr/bin\neval "$2"\necho "bye"')
    expect(await loginShellPath(shell)).toBe('/opt/tools/bin:/usr/bin')
  })

  it('gives undefined when the shell fails or hangs', async () => {
    expect(await loginShellPath(join(dir, 'missing'))).toBeUndefined()
    expect(await loginShellPath(fakeShell('hang', 'sleep 5'), 200)).toBeUndefined()
  })

  it('lists Homebrew and per-user install directories', () => {
    expect(commonBinDirs('/home/u')).toEqual(expect.arrayContaining(['/opt/homebrew/bin', '/home/u/.local/bin']))
  })
})
