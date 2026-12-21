import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildDefaultEnvContent, formatLocalOrigin, renderLaunchdPlist, SERVICE_LABEL } from './trek-native.mjs';

describe('trek-native macOS runner helpers', () => {
  it('generates a secure local default .env with a 64-hex ENCRYPTION_KEY', () => {
    const env = buildDefaultEnvContent('Asia/Shanghai');
    assert.match(env, /NODE_ENV=production/);
    assert.match(env, /HOST=127\.0\.0\.1/);
    assert.match(env, /PORT=3000/);
    assert.match(env, /COOKIE_SECURE=false/);
    assert.match(env, /TZ=Asia\/Shanghai/);
    assert.match(env, /ENCRYPTION_KEY=[0-9a-f]{64}/);
  });

  it('formats local origins safely for wildcard, IPv4, and IPv6 hosts', () => {
    assert.equal(formatLocalOrigin(undefined, '3000'), 'http://127.0.0.1:3000');
    assert.equal(formatLocalOrigin('0.0.0.0', '3000'), 'http://127.0.0.1:3000');
    assert.equal(formatLocalOrigin('::', '3000'), 'http://127.0.0.1:3000');
    assert.equal(formatLocalOrigin('::1', '3000'), 'http://[::1]:3000');
    assert.equal(formatLocalOrigin('[::1]', '3000'), 'http://[::1]:3000');
    assert.equal(formatLocalOrigin('127.0.0.1', '4000'), 'http://127.0.0.1:4000');
  });

  it('renders a valid launchd plist targeting the native Node runtime', () => {
    const plist = renderLaunchdPlist({
      nodePath: '/opt/homebrew/bin/node',
      serverDir: '/Users/dev/trek/server',
    });
    assert.match(plist, new RegExp(`<string>${SERVICE_LABEL}</string>`));
    assert.match(plist, /<string>\/opt\/homebrew\/bin\/node<\/string>/);
    assert.match(plist, /<string>dist\/index\.js<\/string>/);
    assert.match(plist, /<string>\/Users\/dev\/trek\/server<\/string>/);
    assert.match(plist, /launchd\.out\.log/);
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  });
});
