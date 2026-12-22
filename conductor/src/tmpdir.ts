import { chmodSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

/**
 * S34: TMPDIR (mode 0700) with no claude-resume-* dir left in it. A container
 * restart keeps the emptyDir, so a killed process's store-resume copies,
 * each a transcript, would otherwise stay. The conductor and the evals both
 * run it at start.
 */
export function prepareTmpDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  for (const d of readdirSync(dir)) {
    if (d.startsWith('claude-resume-')) rmSync(join(dir, d), { recursive: true, force: true })
  }
}
