/**
 * Standalone CLI entry point implementing the `kitinerary-extractor` contract
 * for macOS (and any OS without KDE's Linux `libkitinerary-bin` package).
 *
 * Contract:
 *   kitinerary-extractor --version  → prints `trek-native-extractor <version>`
 *   kitinerary-extractor <file>     → prints JSON array of `KiReservation` to stdout
 */
import { extractBookings } from './extract';

import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

function readPackageVersion(): string {
  try {
    const pkgPath = join(__dirname, '..', '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

export async function runCli(argv: readonly string[]): Promise<number> {
  if (argv.includes('--version') || argv.includes('-v')) {
    process.stdout.write(`trek-native-extractor ${readPackageVersion()}\n`);
    return 0;
  }

  const filePath = argv.find((arg) => !arg.startsWith('-'));
  if (!filePath) {
    process.stderr.write('Usage: kitinerary-extractor [--version] <file>\n');
    return 1;
  }

  const buffer = readFileSync(filePath);
  const reservations = await extractBookings(buffer, basename(filePath));
  process.stdout.write(`${JSON.stringify(reservations)}\n`);
  return 0;
}

if (require.main === module) {
  void runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
