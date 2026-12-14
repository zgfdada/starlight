// Compatibility fork. The target is the Songloft Linux container, not the build host.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const target = join(root, 'bin', 'seek-audio');
const arch = process.env.SEEK_GOARCH || 'amd64';
if (!['amd64', 'arm64'].includes(arch)) throw Error('Unsupported SEEK_GOARCH');
const host = (process.env.SEEK_PROXY_PROVIDER || '').toLowerCase();
if (host && (!/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,63}$/.test(host) || host.length>253)) {
  throw Error('SEEK_PROXY_PROVIDER must be an exact DNS hostname');
}
mkdirSync(join(root, 'bin'), { recursive: true });
const flags = '-s -w' + (host ? ' -X main.proxyProvider=' + host : '');
execFileSync('go', ['build', '-trimpath', '-ldflags', flags, '-o', target, '.'], {
  cwd: join(root, 'segment-helper'), stdio: 'inherit',
  env: { ...process.env, GOOS: 'linux', GOARCH: arch, CGO_ENABLED: '0' },
});
await import('./build-plugin.mjs');
