/**
 * Host-side resident memory (RSS) probe for a supervised child process.
 *
 * Never trusts a child's self-reported heartbeat RSS (a malicious plugin can
 * spoof it):
 *   - Linux: reads `/proc/<pid>/status` (`VmRSS`, page-size-independent kB).
 *   - macOS (`darwin`): invokes `/bin/ps -o rss= -p <pid>` by absolute path
 *     (never via PATH), which reports resident set size in kB.
 *   - Other platforms / exited process: returns `null` so the supervisor falls
 *     back to the last reported heartbeat value.
 */
import childProcess from 'node:child_process';
import fs from 'node:fs';

const PS_BINARY_DARWIN = '/bin/ps';
const PS_TIMEOUT_MS = 1000;

export function readProcessRssBytes(pid: number, platform: NodeJS.Platform = process.platform): number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;

  if (platform === 'darwin') {
    try {
      const out = childProcess
        .execFileSync(PS_BINARY_DARWIN, ['-o', 'rss=', '-p', String(pid)], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: PS_TIMEOUT_MS,
        })
        .trim();
      const kb = Number.parseInt(out, 10);
      return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
    } catch {
      return null;
    }
  }

  try {
    const match = fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/^VmRSS:\s+(\d+)\s+kB/m);
    if (!match) return null;
    const kb = Number(match[1]);
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
  } catch {
    return null;
  }
}
