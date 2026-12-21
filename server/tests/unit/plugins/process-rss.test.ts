import { readProcessRssBytes } from '../../../src/nest/plugins/supervisor/process-rss';

import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

describe('readProcessRssBytes', () => {
  it('returns null for non-positive or non-integer pids', () => {
    expect(readProcessRssBytes(0)).toBeNull();
    expect(readProcessRssBytes(-1)).toBeNull();
    expect(readProcessRssBytes(1.5)).toBeNull();
  });

  it('reads VmRSS in bytes from /proc/<pid>/status on Linux', () => {
    const spy = vi.spyOn(fs, 'readFileSync').mockReturnValue('Name:\tnode\nVmRSS:\t  42000 kB\n');
    try {
      expect(readProcessRssBytes(1234, 'linux')).toBe(42000 * 1024);
      expect(spy).toHaveBeenCalledWith('/proc/1234/status', 'utf8');
    } finally {
      spy.mockRestore();
    }
  });

  it('measures real host-side RSS via /bin/ps on macOS', () => {
    if (process.platform !== 'darwin') return;
    const rss = readProcessRssBytes(process.pid, 'darwin');
    expect(rss).not.toBeNull();
    expect(rss as number).toBeGreaterThan(1024 * 1024);
  });
});
