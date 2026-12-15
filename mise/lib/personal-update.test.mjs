import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { nativeLock, privateHamAlert, sharedStatus, update } from './personal-update.mjs';

const pi = 'packages/pi/agent/settings.defaults.json';
const native = 'packages/mise/config.toml';
const lock = 'packages/mise/mise.lock';
const launcher = 'mise/tasks/pi/durable-ui';
const otherLock = '[[tools.node]]\nversion = "26.14.0"\n';
const oldLock = '[[tools."github:rwjblue/projects"]]\nversion = "0.4.0"\nspecifiers = ["0.4.0"]\n\n' +
  '[[tools."github:rwjblue/agent-pr-alerts"]]\nversion = "0.1.2"\nspecifiers = ["0.1.2"]\nunsupported_platforms = ["linux-x64-musl"]\n\n' + otherLock;

function generatedLock(next, tool = 'agent-pr-alerts') {
  return `[[tools."github:rwjblue/${tool}"]]\nversion = "${next}"\nspecifiers = ["${next}"]\n` +
    ['linux-x64', 'linux-x64-baseline', 'macos-arm64'].map((platform) => `
[tools."github:rwjblue/${tool}"."platforms.${platform}"]
checksum = "sha256:${'3'.repeat(64)}"
url = "https://github.com/rwjblue/${tool}/releases/download/v${next}/${tool}-v${next}-${platform.replace('-baseline', '')}.tar.gz"
provenance = "github-attestations"
`).join('') + '\n[[tools.node]]\nversion = "999.0.0"\n';
}

function fixture(t, { projects = '0.4.1', alerts = '0.1.3', unavailable, lockFailure } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'personal-tests-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries({
    [pi]: '{"theme":"dark","packages":["npm:unrelated@1.0.0","npm:@rwjblue/pi-projects@0.4.0","npm:@rwjblue/pi-agent-pr-alerts@0.1.2"]}\n',
    [native]: '"github:rwjblue/projects" = { version = "0.4.0" }\n"github:rwjblue/agent-pr-alerts" = { version = "0.1.2" }\n',
    [lock]: oldLock,
    [launcher]: 'exec npm exec --package=@rwjblue/pi-durable-ui@0.1.0 -- test\n',
  })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const sources = {
    npm(name) {
      if (name === unavailable) throw new Error('metadata unavailable');
      return {
        name, dist: { integrity: 'sha512-fixture' },
        version: {
          '@rwjblue/pi-projects': projects,
          '@rwjblue/pi-agent-pr-alerts': alerts, '@rwjblue/pi-durable-ui': '0.2.0',
        }[name],
      };
    },
    nativeRelease(tool) {
      const tag = tool === 'projects' ? 'v0.4.1' : 'v0.1.3';
      return { tag_name: tag, assets: ['linux-x64', 'macos-arm64'].map((p) => ({ name: `${tool}-${tag}-${p}.tar.gz` })) };
    },
    sharedStatus: () => sharedStatus(root, (args) => ({
      'rev-parse --show-toplevel': root, 'rev-parse HEAD': 'a'.repeat(40),
      'status --porcelain': ' M src/lib.rs',
      'ls-remote https://github.com/malleatus/shared_binutils.git HEAD': `${'b'.repeat(40)}\tHEAD`,
    })[args.join(' ')]),
    refreshNativeLock(_root, _config, before, next, tool) {
      if (lockFailure === tool) throw new Error('lock refresh failed');
      return nativeLock(before, generatedLock(next, tool), next, tool);
    },
  };
  const messages = [];
  return {
    read: (path) => readFileSync(join(root, path), 'utf8'),
    run: (apply = false) => update(root, { apply, sharedPath: root, log: (line) => messages.push(line) }, sources),
    messages,
  };
}

test('preview reads public candidates without updating pins, including an edited shared checkout', (t) => {
  const f = fixture(t);
  assert.deepEqual(f.run(), [pi, launcher, native]);
  assert.match(f.read(pi), /pi-projects@0\.4\.0/);
  assert.equal(f.read(lock), oldLock);
  assert.match(f.messages.join('\n'), /differs from upstream bbbbbbbbbbbb \(local edits\)/);
});

test('apply updates the affected pins and only the verified native lock tables; repeat is a no-op', (t) => {
  const f = fixture(t);
  assert.deepEqual(f.run(true), [pi, launcher, native, lock]);
  assert.deepEqual(JSON.parse(f.read(pi)), { theme: 'dark', packages: ['npm:unrelated@1.0.0', 'npm:@rwjblue/pi-projects@0.4.1', 'npm:@rwjblue/pi-agent-pr-alerts@0.1.3'] });
  assert.match(f.read(launcher), /pi-durable-ui@0\.2\.0/);
  for (const path of [native, lock]) {
    assert.match(f.read(path), /0\.4\.1/);
    assert.match(f.read(path), /0\.1\.3/);
  }
  assert.match(f.read(lock), /unsupported_platforms = \["linux-x64-musl"\]/);
  assert.ok(f.read(lock).endsWith(otherLock));
  assert.deepEqual(f.run(true), []);
});

test('missing metadata and unmatched npm releases do not unpair pins', (t) => {
  const f = fixture(t, { projects: '0.4.0', alerts: '0.1.2', unavailable: '@rwjblue/pi-durable-ui' });
  assert.deepEqual(f.run(true), []);
  assert.equal(f.read(lock), oldLock);
  assert.match(f.messages.join('\n'), /CLI 0\.4\.1 and npm 0\.4\.0[\s\S]*verify compatibility[\s\S]*metadata unavailable/);
});

test('a failed native lock refresh does not change either Alerts pin', (t) => {
  const f = fixture(t, { lockFailure: 'agent-pr-alerts' });
  assert.deepEqual(f.run(true), [pi, launcher, native, lock]);
  assert.match(f.read(pi), /pi-agent-pr-alerts@0\.1\.2/);
  for (const path of [native, lock]) {
    assert.match(f.read(path), /0\.1\.2/);
    assert.match(f.read(path), /0\.4\.1/);
  }
});

test('Projects stays pinned when its lock refresh fails, without blocking Alerts', (t) => {
  const f = fixture(t, { lockFailure: 'projects' });
  f.run(true);
  assert.match(f.read(pi), /pi-projects@0\.4\.0/);
  for (const path of [native, lock]) {
    assert.match(f.read(path), /0\.4\.0/);
    assert.match(f.read(path), /0\.1\.3/);
  }
});

test('the optional HamAlert fork pin is reported without editing private config', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'personal-hamalert-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'config.local.toml');
  assert.equal(privateHamAlert(path), undefined);
  const original = `[tools]\n"cargo:rwjblue/hamalert-cli" = "rev:${'a'.repeat(40)}"\n`;
  writeFileSync(path, original);
  assert.match(privateHamAlert(path, () => `${'b'.repeat(40)}\tHEAD`), /differs from fork HEAD bbbbbbbbbbbb/);
  assert.equal(readFileSync(path, 'utf8'), original);
});

test('an unexpected native platform or missing attestations is refused', () => {
  assert.throws(() => nativeLock(oldLock, generatedLock('0.1.3').replace('platforms.linux-x64"', 'platforms.linux-x64-musl"'), '0.1.3', 'agent-pr-alerts'), /unexpected agent-pr-alerts platforms/);
  assert.throws(() => nativeLock(oldLock, generatedLock('0.1.3').replace('github-attestations', 'checksum'), '0.1.3', 'agent-pr-alerts'), /missing verified native archive/);
});
