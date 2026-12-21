#!/usr/bin/env node
/**
 * Zero-Docker macOS native lifecycle manager for TREK.
 *
 * Mirrors the runtime assembly of the official Dockerfile without requiring
 * Docker Desktop, OrbStack, or a Linux VM:
 *   - Stages client build artifacts into `server/public/` (and `fonts/`)
 *   - Writes `server/VERSION` from root `package.json`
 *   - Ensures `server/data/` and `server/uploads/` directories exist
 *   - Marks `server/bin/kitinerary-extractor` executable
 *   - Bootstraps a secure local `server/.env` on first run (never overwrites)
 *   - Runs TREK directly on Node.js or installs/manages a macOS `launchd` LaunchAgent
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const SERVER_DIR = path.join(REPO_ROOT, 'server');
const CLIENT_DIR = path.join(REPO_ROOT, 'client');

export const SERVICE_LABEL = 'com.liketrek.trek';
export const PLIST_PATH = path.join(os.homedir(), 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`);

const UPLOAD_SUBDIRS = ['avatars', 'covers', 'files', 'journey', 'photos', 'places'];
const DATA_SUBDIRS = ['logs', 'backups', 'tmp'];

function readRootVersion() {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  return pkg.version || '0.0.0';
}

function readEnvMap(envFile) {
  const map = new Map();
  if (!existsSync(envFile)) return map;
  for (const rawLine of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    // Strip inline comments outside quotes
    if (!val.startsWith('"') && !val.startsWith("'")) {
      const hash = val.indexOf(' #');
      if (hash >= 0) val = val.slice(0, hash).trim();
    }
    val = val.replace(/^['"]|['"]$/g, '');
    map.set(key, val);
  }
  return map;
}

export function buildDefaultEnvContent(tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC') {
  const key = randomBytes(32).toString('hex');
  return [
    '# Generated automatically by scripts/macos/trek-native.mjs (zero-Docker native mode).',
    '# Safe to customize; re-running stage/build will never overwrite this file.',
    'NODE_ENV=production',
    'HOST=127.0.0.1',
    'PORT=3000',
    'APP_URL=http://localhost:3000',
    'COOKIE_SECURE=false',
    `TZ=${tz}`,
    'LOG_LEVEL=info',
    `ENCRYPTION_KEY=${key}`,
    '',
    '# Optional: set your Amap (高德地图) Web 服务 key for place search inside mainland China.',
    '# AMAP_API_KEY=',
    '# AMAP_API_SECRET=',
    '',
    '# Optional: override the bundled macOS native booking extractor with another binary.',
    '# KITINERARY_EXTRACTOR_PATH=',
    '',
  ].join('\n');
}

export function ensureEnvFile() {
  const envFile = path.join(SERVER_DIR, '.env');
  if (existsSync(envFile)) return { envFile, created: false };
  writeFileSync(envFile, buildDefaultEnvContent(), { mode: 0o600 });
  return { envFile, created: true };
}

export function stageNativeBuild() {
  const clientDist = path.join(CLIENT_DIR, 'dist');
  const serverDistEntry = path.join(SERVER_DIR, 'dist', 'index.js');
  if (!existsSync(serverDistEntry)) {
    throw new Error(`Missing ${serverDistEntry}. Run "npm run build:native" first.`);
  }
  if (!existsSync(path.join(clientDist, 'index.html'))) {
    throw new Error(`Missing ${path.join(clientDist, 'index.html')}. Run "npm run build:native" first.`);
  }

  const publicDir = path.join(SERVER_DIR, 'public');
  mkdirSync(publicDir, { recursive: true });
  for (const entry of readdirSync(publicDir)) {
    if (entry === '.gitkeep') continue;
    rmSync(path.join(publicDir, entry), { recursive: true, force: true });
  }
  cpSync(clientDist, publicDir, { recursive: true });

  const clientFonts = path.join(CLIENT_DIR, 'public', 'fonts');
  if (existsSync(clientFonts)) {
    cpSync(clientFonts, path.join(publicDir, 'fonts'), { recursive: true });
  }

  writeFileSync(path.join(SERVER_DIR, 'VERSION'), `${readRootVersion()}\n`, 'utf8');

  for (const sub of DATA_SUBDIRS) {
    mkdirSync(path.join(SERVER_DIR, 'data', sub), { recursive: true });
  }
  for (const sub of UPLOAD_SUBDIRS) {
    mkdirSync(path.join(SERVER_DIR, 'uploads', sub), { recursive: true });
  }

  const extractorBin = path.join(SERVER_DIR, 'bin', 'kitinerary-extractor');
  if (existsSync(extractorBin)) {
    chmodSync(extractorBin, 0o755);
  }

  const envResult = ensureEnvFile();
  return { version: readRootVersion(), ...envResult };
}

function resolveNpmBinary() {
  const name = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const sibling = path.join(path.dirname(process.execPath), name);
  if (existsSync(sibling)) return sibling;
  for (const fallback of ['/opt/homebrew/bin/npm', '/usr/local/bin/npm', '/usr/bin/npm']) {
    if (existsSync(fallback)) return fallback;
  }
  throw new Error(`Could not locate npm beside ${process.execPath} or in standard system directories.`);
}

function runFullBuild() {
  execFileSync(resolveNpmBinary(), ['run', 'build'], { cwd: REPO_ROOT, stdio: 'inherit' });
  const staged = stageNativeBuild();
  console.log(`[trek-native] Staged v${staged.version} into server/public/ (zero-Docker ready).`);
  if (staged.created) {
    console.log(`[trek-native] Created initial config at ${staged.envFile}`);
  }
}

function xmlEscape(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function renderLaunchdPlist({
  label = SERVICE_LABEL,
  nodePath = process.execPath,
  serverDir = SERVER_DIR,
  pathEnv,
} = {}) {
  const resolvedPath =
    pathEnv ||
    [
      path.dirname(nodePath),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ].join(':');
  const logsDir = path.join(serverDir, 'data', 'logs');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodePath)}</string>
    <string>--disable-sigusr1</string>
    <string>--require</string>
    <string>tsconfig-paths/register</string>
    <string>dist/index.js</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(serverDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(resolvedPath)}</string>
    <key>NODE_USE_ENV_PROXY</key>
    <string>1</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xmlEscape(path.join(logsDir, 'launchd.out.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(path.join(logsDir, 'launchd.err.log'))}</string>
</dict>
</plist>
`;
}

function assertMacOs() {
  if (process.platform !== 'darwin') {
    throw new Error('launchd service commands are only supported on macOS (darwin).');
  }
}

function guiDomain() {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('Cannot determine current macOS uid.');
  return `gui/${uid}`;
}

function bootoutIfLoaded() {
  try {
    execFileSync('/bin/launchctl', ['bootout', `${guiDomain()}/${SERVICE_LABEL}`], {
      stdio: 'ignore',
    });
  } catch {
    // Not loaded — expected on fresh install.
  }
}

export function formatLocalOrigin(host, port) {
  const connectHost = !host || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const formattedHost = connectHost.includes(':') && !connectHost.startsWith('[') ? `[${connectHost}]` : connectHost;
  return `http://${formattedHost}:${port}`;
}

function readServerOrigin() {
  const envMap = readEnvMap(path.join(SERVER_DIR, '.env'));
  const port = envMap.get('PORT') || '3000';
  const host = envMap.get('HOST');
  return {
    origin: formatLocalOrigin(host, port),
    appUrl: envMap.get('APP_URL') || `http://localhost:${port}`,
  };
}

async function waitForHealth(origin, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}/api/health/ready`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return true;
    } catch {
      // Still booting.
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

function readLaunchdPid() {
  try {
    const out = execFileSync('/bin/launchctl', ['print', `${guiDomain()}/${SERVICE_LABEL}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = /\bpid\s*=\s*(\d+)/.exec(out);
    return m ? Number.parseInt(m[1], 10) : null;
  } catch {
    return null;
  }
}

function readRssMb(pid) {
  try {
    const out = execFileSync('/bin/ps', ['-o', 'rss=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const kb = Number.parseInt(out, 10);
    return Number.isFinite(kb) && kb > 0 ? Math.round((kb / 1024) * 10) / 10 : null;
  } catch {
    return null;
  }
}

async function startForeground() {
  if (!existsSync(path.join(SERVER_DIR, 'dist', 'index.js')) || !existsSync(path.join(SERVER_DIR, 'public', 'index.html'))) {
    runFullBuild();
  } else {
    stageNativeBuild();
  }

  const child = spawn(
    process.execPath,
    ['--disable-sigusr1', '--require', 'tsconfig-paths/register', 'dist/index.js'],
    {
      cwd: SERVER_DIR,
      stdio: 'inherit',
      env: { ...process.env, NODE_USE_ENV_PROXY: '1' },
    },
  );

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      if (!child.killed) child.kill(sig);
    });
  }

  await new Promise((resolve) => {
    child.once('exit', (code) => {
      process.exitCode = code ?? 0;
      resolve();
    });
  });
}

async function installService() {
  assertMacOs();
  if (!existsSync(path.join(SERVER_DIR, 'dist', 'index.js')) || !existsSync(path.join(SERVER_DIR, 'public', 'index.html'))) {
    runFullBuild();
  } else {
    stageNativeBuild();
  }

  mkdirSync(path.dirname(PLIST_PATH), { recursive: true });
  writeFileSync(PLIST_PATH, renderLaunchdPlist(), 'utf8');

  bootoutIfLoaded();
  execFileSync('/bin/launchctl', ['bootstrap', guiDomain(), PLIST_PATH], { stdio: 'inherit' });

  const { origin, appUrl } = readServerOrigin();
  const ready = await waitForHealth(origin);
  console.log(`[trek-native] LaunchAgent installed: ${PLIST_PATH}`);
  console.log(`[trek-native] Service URL: ${appUrl} (MCP: ${appUrl}/mcp)`);
  if (ready) {
    console.log('[trek-native] Health check passed (/api/health/ready -> 200).');
  } else {
    console.warn('[trek-native] Service started but did not answer /api/health/ready within 20s. Check `npm run macos:logs`.');
  }
}

function uninstallService() {
  assertMacOs();
  bootoutIfLoaded();
  if (existsSync(PLIST_PATH)) {
    rmSync(PLIST_PATH);
    console.log(`[trek-native] Removed ${PLIST_PATH}`);
  } else {
    console.log('[trek-native] LaunchAgent was not installed.');
  }
}

function isServiceLoaded() {
  try {
    execFileSync('/bin/launchctl', ['print', `${guiDomain()}/${SERVICE_LABEL}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function startService() {
  assertMacOs();
  if (!existsSync(PLIST_PATH)) {
    throw new Error('LaunchAgent is not installed. Run "npm run macos:install" first.');
  }
  stageNativeBuild();
  if (isServiceLoaded()) {
    execFileSync('/bin/launchctl', ['kickstart', `${guiDomain()}/${SERVICE_LABEL}`], { stdio: 'inherit' });
  } else {
    execFileSync('/bin/launchctl', ['bootstrap', guiDomain(), PLIST_PATH], { stdio: 'inherit' });
  }
  const { origin } = readServerOrigin();
  const ready = await waitForHealth(origin);
  console.log(ready ? '[trek-native] Started and healthy.' : '[trek-native] Started; health check still warming up.');
}

async function restartService() {
  assertMacOs();
  if (!existsSync(PLIST_PATH)) {
    throw new Error('LaunchAgent is not installed. Run "npm run macos:install" first.');
  }
  stageNativeBuild();
  if (isServiceLoaded()) {
    execFileSync('/bin/launchctl', ['kickstart', '-k', `${guiDomain()}/${SERVICE_LABEL}`], { stdio: 'inherit' });
  } else {
    execFileSync('/bin/launchctl', ['bootstrap', guiDomain(), PLIST_PATH], { stdio: 'inherit' });
  }
  const { origin } = readServerOrigin();
  const ready = await waitForHealth(origin);
  console.log(ready ? '[trek-native] Restarted and healthy.' : '[trek-native] Restarted; health check still warming up.');
}

function stopService() {
  assertMacOs();
  bootoutIfLoaded();
  console.log(`[trek-native] Stopped ${SERVICE_LABEL}.`);
}

async function showStatus() {
  const { origin, appUrl } = readServerOrigin();
  const plistExists = existsSync(PLIST_PATH);
  const pid = process.platform === 'darwin' ? readLaunchdPid() : null;
  const rssMb = pid ? readRssMb(pid) : null;

  let extractor = 'missing';
  const extractorBin = path.join(SERVER_DIR, 'bin', 'kitinerary-extractor');
  if (existsSync(extractorBin)) {
    try {
      extractor = execFileSync(extractorBin, ['--version'], { encoding: 'utf8', timeout: 3000 }).trim();
    } catch {
      extractor = 'present (failed --version)';
    }
  }

  let health = 'unreachable';
  let features = null;
  try {
    const res = await fetch(`${origin}/api/health/ready`, { signal: AbortSignal.timeout(2000) });
    health = res.ok ? 'ready (HTTP 200)' : `HTTP ${res.status}`;
    const featRes = await fetch(`${origin}/api/health/features`, { signal: AbortSignal.timeout(2000) });
    if (featRes.ok) features = await featRes.json();
  } catch {
    // Offline
  }

  console.log(`TREK Native Status (${SERVICE_LABEL})`);
  console.log(`  LaunchAgent: ${plistExists ? PLIST_PATH : 'not installed'}`);
  console.log(`  Process:     ${pid ? `running (pid=${pid}${rssMb !== null ? `, RSS=${rssMb} MB` : ''})` : 'not running via launchd'}`);
  console.log(`  Health:      ${health}`);
  console.log(`  App URL:     ${appUrl}`);
  console.log(`  MCP URL:     ${appUrl}/mcp`);
  console.log(`  Extractor:   ${extractor}`);
  if (features && typeof features === 'object') {
    console.log(`  Import API:  bookingImport=${Boolean(features.bookingImport)}`);
  }
}

function readTailLines(filePath, maxLines = 40, maxBytes = 64 * 1024) {
  const { size } = statSync(filePath);
  if (size === 0) return '';
  const bytesToRead = Math.min(size, maxBytes);
  const offset = size - bytesToRead;
  const buf = Buffer.allocUnsafe(bytesToRead);
  const fd = openSync(filePath, 'r');
  try {
    readSync(fd, buf, 0, bytesToRead, offset);
  } finally {
    closeSync(fd);
  }
  const lines = buf.toString('utf8').split(/\r?\n/);
  return lines.slice(-maxLines).join('\n');
}

function showLogs() {
  const logsDir = path.join(SERVER_DIR, 'data', 'logs');
  const candidates = [
    path.join(logsDir, 'trek.log'),
    path.join(logsDir, 'launchd.out.log'),
    path.join(logsDir, 'launchd.err.log'),
  ].filter(existsSync);
  if (candidates.length === 0) {
    console.log(`[trek-native] No log files yet under ${logsDir}`);
    return;
  }
  for (const file of candidates) {
    console.log(`=== ${file} (last 40 lines) ===`);
    console.log(readTailLines(file, 40));
  }
}

function printHelp() {
  console.log(`Usage: node scripts/macos/trek-native.mjs <command>

Commands:
  build               Build shared/server/client and stage zero-Docker native layout
  stage               Copy client/dist into server/public, ensure dirs & .env
  init-env            Generate initial server/.env if missing
  start               Run TREK natively in foreground (zero Docker)
  install-service     Install & start macOS launchd LaunchAgent (${SERVICE_LABEL})
  uninstall-service   Stop and remove macOS launchd LaunchAgent
  start-service       Start an installed launchd service (after stop-service)
  restart-service     Re-stage and restart the launchd service
  stop-service        Stop the launchd service without removing the plist
  status              Show launchd PID, RSS memory, health, extractor, and MCP URL
  logs                Print recent trek.log and launchd logs`);
}

async function main() {
  const cmd = process.argv[2] || 'help';
  switch (cmd) {
    case 'build':
      runFullBuild();
      break;
    case 'stage': {
      const res = stageNativeBuild();
      console.log(`[trek-native] Staged v${res.version}.`);
      break;
    }
    case 'init-env': {
      const res = ensureEnvFile();
      console.log(res.created ? `[trek-native] Created ${res.envFile}` : `[trek-native] Already exists: ${res.envFile}`);
      break;
    }
    case 'start':
      await startForeground();
      break;
    case 'install-service':
      await installService();
      break;
    case 'uninstall-service':
      uninstallService();
      break;
    case 'start-service':
      await startService();
      break;
    case 'restart-service':
      await restartService();
      break;
    case 'stop-service':
      stopService();
      break;
    case 'status':
      await showStatus();
      break;
    case 'logs':
      showLogs();
      break;
    default:
      printHelp();
      if (cmd !== 'help' && cmd !== '--help' && cmd !== '-h') process.exitCode = 1;
      break;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[trek-native] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
