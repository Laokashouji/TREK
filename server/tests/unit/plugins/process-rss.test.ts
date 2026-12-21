import { readProcessRssBytes } from '../../../src/nest/plugins/supervisor/process-rss';

import childProcess from 'node:child_process';
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('readProcessRssBytes', () => {
  it('returns null for non-positive or non-integer pids', () => {
    expect(readProcessRssBytes(0)).toBeNull();
    expect(readProcessRssBytes(-1)).toBeNull();
    expect(readProcessRssBytes(1.5)).toBeNull();
  });

  it('reads VmRSS in bytes from /proc/<pid>/status on Linux and returns null when unreadable', () => {
    const spy = vi.spyOn(fs, 'readFileSync').mockReturnValue('Name:\tnode\nVmRSS:\t  42000 kB\n');
    expect(readProcessRssBytes(1234, 'linux')).toBe(42000 * 1024);
    expect(spy).toHaveBeenCalledWith('/proc/1234/status', 'utf8');

    spy.mockReturnValue('Name:\tnode\n');
    expect(readProcessRssBytes(1234, 'linux')).toBeNull();

    spy.mockImplementation(() => {
      throw new Error('ENOENT');
    });
    expect(readProcessRssBytes(1234, 'linux')).toBeNull();
  });

  it('parses host-side RSS in bytes from /bin/ps on macOS (platform-independent unit test)', () => {
    const spy = vi.spyOn(childProcess, 'execFileSync').mockReturnValue('  65536\n' as never);
    expect(readProcessRssBytes(4321, 'darwin')).toBe(65536 * 1024);
    expect(spy).toHaveBeenCalledWith(
      '/bin/ps',
      ['-o', 'rss=', '-p', '4321'],
      expect.objectContaining({ encoding: 'utf8', timeout: 1000 }),
    );

    spy.mockReturnValue('0\n' as never);
    expect(readProcessRssBytes(4321, 'darwin')).toBeNull();

    spy.mockImplementation(() => {
      throw new Error('process exited');
    });
    expect(readProcessRssBytes(4321, 'darwin')).toBeNull();
  });

  it('measures real host-side RSS via /bin/ps when running on macOS', () => {
    if (process.platform !== 'darwin') return;
    const rss = readProcessRssBytes(process.pid, 'darwin');
    expect(rss).not.toBeNull();
    expect(rss as number).toBeGreaterThan(1024 * 1024);
  });
});
