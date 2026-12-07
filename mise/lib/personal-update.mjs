import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const projects = '@rwjblue/pi-projects';
const worker = '@rwjblue/pi-projects-worker';
const alerts = '@rwjblue/pi-agent-pr-alerts';
const durable = '@rwjblue/pi-durable-ui';
const native = 'github:rwjblue/agent-pr-alerts';
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const manifest = 'packages/pi/agent/settings.defaults.json';
const launcher = 'mise/tasks/pi/durable-ui';
const config = 'packages/mise/config.toml';
const lock = 'packages/mise/mise.lock';
const platforms = ['linux-x64', 'linux-x64-baseline', 'macos-arm64'];

function command(file, args, { cwd, env = {} } = {}) {
  return execFileSync(file, args, {
    cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 120_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function version(value) {
  if (typeof value !== 'string' || !stable.test(value)) throw new Error('expected an exact stable version');
  return value;
}

function newer(candidate, pin) {
  const before = pin.split('.').map(BigInt);
  const after = candidate.split('.').map(BigInt);
  for (let index = 0; index < before.length; index++) {
    if (before[index] !== after[index]) return after[index] > before[index];
  }
  return false;
}

const quoted = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function pin(text, prefix, suffix = '"') {
  const matches = [...text.matchAll(new RegExp(`(${quoted(prefix)})([\\d.]+)(?=${quoted(suffix)})`, 'g'))];
  if (matches.length !== 1) throw new Error(`expected exactly one pin for ${prefix}`);
  return version(matches[0][2]);
}

function npm(name, target = 'latest') {
  return JSON.parse(command('npm', ['view', `${name}@${target}`, '--json', '--registry=https://registry.npmjs.org', '--fetch-retries=0']));
}

function publicVersion(metadata, name) {
  if (metadata?.name !== name || !metadata.dist?.integrity) throw new Error(`no published artifact for ${name}`);
  return version(metadata.version);
}

function nativeRelease() {
  return JSON.parse(command('gh', ['api', 'repos/rwjblue/agent-pr-alerts/releases/latest']));
}

function readGit(args, cwd) {
  return command('git', args, { cwd, env: { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } });
}

function upstreamHead(url, git, cwd) {
  const listing = git(['ls-remote', url, 'HEAD'], cwd);
  const upstream = /^([0-9a-f]{40})\s+HEAD$/.exec(listing)?.[1];
  if (!upstream) throw new Error('no public default-branch revision found');
  return upstream;
}

export function sharedStatus(path, git = readGit) {
  if (!path || realpathSync(git(['rev-parse', '--show-toplevel'], path)) !== realpathSync(path)) {
    throw new Error('expected a shared_binutils checkout at SHARED_BINUTILS_PATH');
  }
  const local = git(['rev-parse', 'HEAD'], path);
  const dirty = Boolean(git(['status', '--porcelain'], path));
  const upstream = upstreamHead('https://github.com/malleatus/shared_binutils.git', git, path);
  const state = local === upstream ? 'matches upstream' : `differs from upstream ${upstream.slice(0, 12)}`;
  return `${local.slice(0, 12)} ${state}${dirty ? ' (local edits)' : ''}; review source changes before running mise run binutils:install`;
}

export function privateHamAlert(path, git = readGit) {
  let local;
  try { local = readFileSync(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const pin = /^\s*"cargo:rwjblue\/hamalert-cli"\s*=\s*"rev:([0-9a-f]{40})"/m.exec(local)?.[1];
  if (!pin) return;
  const head = upstreamHead('https://github.com/rwjblue/hamalert-cli.git', git);
  return pin === head ? `${pin.slice(0, 12)} matches fork HEAD`
    : `${pin.slice(0, 12)} differs from fork HEAD ${head.slice(0, 12)}; review the private mise pin separately`;
}

// Splice only the generated native-tool table, leaving other tools and lock
// metadata byte-for-byte intact. Keep the supported platforms from this repo's
// existing lock policy; the GitHub backend can mistake GNU archives for musl.
export function nativeLock(before, generated, next) {
  const heading = `[[tools."${native}"]]`;
  function sections(text) {
    return text.split(/(?=^\[\[tools\.)/m);
  }
  const current = sections(before);
  const index = current.findIndex((part) => part.startsWith(`${heading}\n`));
  const result = sections(generated).filter((part) => part.startsWith(`${heading}\n`) && part.includes(`\nversion = "${next}"\n`));
  if (index < 0 || result.length !== 1 || current.filter((part) => part.startsWith(`${heading}\n`)).length !== 1) {
    throw new Error('expected one installed and one generated Alerts lock entry');
  }
  const generatedEntry = result[0];
  const actual = [...generatedEntry.matchAll(/^\[tools\..*\."platforms\.([^"]+)"\]$/gm)].map((match) => match[1]);
  if (actual.length !== platforms.length || !platforms.every((platform) => actual.includes(platform))) {
    throw new Error('mise returned unexpected Alerts platforms');
  }
  for (const platform of platforms) {
    const file = platform === 'macos-arm64' ? platform : 'linux-x64';
    const section = generatedEntry.split(`[tools."${native}"."platforms.${platform}"]\n`)[1].split('\n\n')[0];
    if (!section.includes(`releases/download/v${next}/agent-pr-alerts-v${next}-${file}.tar.gz"`) ||
        !/^checksum = "sha256:[0-9a-f]{64}"$/m.test(section) || !section.includes('provenance = "github-attestations"')) {
      throw new Error(`missing verified native archive for ${platform}`);
    }
  }
  const unsupported = current[index].match(/^unsupported_platforms = \[[^\]]*\]\n/m)?.[0] ?? '';
  current[index] = generatedEntry.replace(/^unsupported_platforms = \[[^\]]*\]\n/m, '')
    .replace(`specifiers = ["${next}"]\n`, `specifiers = ["${next}"]\n${unsupported}`).trimEnd() + '\n\n';
  return current.join('');
}

function refreshNativeLock(root, nextConfig, before, next) {
  const scratch = mkdtempSync(join(tmpdir(), 'personal-mise-'));
  try {
    const candidate = join(scratch, 'config.toml');
    writeFileSync(candidate, nextConfig);
    writeFileSync(join(scratch, 'mise.lock'), before);
    cpSync(join(root, 'packages/mise/locks'), join(scratch, 'locks'), { recursive: true });
    command('mise', ['lock', '--global', '--platform', platforms.join(','), `${native}@${next}`], {
      cwd: root, env: { MISE_GLOBAL_CONFIG_FILE: candidate },
    });
    return nativeLock(before, readFileSync(join(scratch, 'mise.lock'), 'utf8'), next);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function update(root, options = {}, sources = { npm, nativeRelease, sharedStatus, refreshNativeLock, privateHamAlert }) {
  const paths = [manifest, launcher, config, lock];
  const before = Object.fromEntries(paths.map((path) => [path, readFileSync(join(root, path), 'utf8')]));
  const after = { ...before };
  const packages = (name) => `"npm:${name}@`;
  const nativePrefix = `"${native}" = { version = "`;
  const durablePrefix = `--package=${durable}@`;
  const current = {
    projects: pin(before[manifest], packages(projects)),
    alerts: pin(before[manifest], packages(alerts)),
    native: pin(before[config], nativePrefix),
    durable: pin(before[launcher], durablePrefix, ' '),
  };
  const log = options.log ?? console.log;
  function check(label, fn) {
    try {
      const result = fn();
      if (result !== undefined) log(`${label}: ${result}`);
    } catch (error) { log(`${label}: blocked — ${error.message.split('\n')[0]}`); }
  }
  function suggest(file, prefix, previous, available) {
    const change = newer(available, previous);
    if (change) after[file] = after[file].replace(`${prefix}${previous}`, `${prefix}${available}`);
    return change;
  }

  check(`Pi Projects (${current.projects})`, () => {
    const candidate = sources.npm(projects);
    const available = publicVersion(candidate, projects);
    if (candidate.dependencies?.[worker] !== available ||
        publicVersion(sources.npm(worker, available), worker) !== available) {
      throw new Error(`Projects ${available} needs the exact matching published worker`);
    }
    return suggest(manifest, packages(projects), current.projects, available)
      ? `→ ${available}; review registry/worker upgrade notes before applying to Pi`
      : `up to date (published ${available})`;
  });

  check(`Agent PR Alerts (CLI ${current.native}, Pi ${current.alerts})`, () => {
    const release = sources.nativeRelease();
    const available = version(release.tag_name?.replace(/^v/, ''));
    const assets = new Set(release.assets?.map(({ name }) => name));
    if (release.draft || release.prerelease || release.tag_name !== `v${available}` ||
        !['linux-x64', 'macos-arm64'].every((target) => assets.has(`agent-pr-alerts-v${available}-${target}.tar.gz`))) {
      throw new Error(`missing public native archives for ${available}`);
    }
    const pi = publicVersion(sources.npm(alerts), alerts);
    if (!newer(available, current.native) && !newer(pi, current.alerts)) return 'up to date';
    if (pi !== available || newer(current.alerts, pi) || newer(current.native, available)) {
      throw new Error(`CLI ${available} and npm ${pi} differ; verify compatibility before a manual pin change`);
    }
    const nextConfig = before[config].replace(`${nativePrefix}${current.native}"`, `${nativePrefix}${available}"`);
    if (options.apply && nextConfig !== before[config]) {
      after[lock] = sources.refreshNativeLock(root, nextConfig, before[lock], available);
    }
    after[config] = nextConfig;
    suggest(manifest, packages(alerts), current.alerts, pi);
    return `→ CLI and Pi ${available}; check the daemon version before switching a live profile`;
  });

  check(`Pi Durable UI (${current.durable})`, () => {
    const available = publicVersion(sources.npm(durable), durable);
    return suggest(launcher, durablePrefix, current.durable, available) ? `→ ${available}` : `up to date (published ${available})`;
  });
  check('shared_binutils', () => sources.sharedStatus(options.sharedPath));
  if (options.privateConfig) check('HamAlert CLI', () => sources.privateHamAlert(options.privateConfig));

  const changed = paths.filter((path) => after[path] !== before[path]);
  if (options.apply && changed.length) {
    for (const path of paths) {
      if (readFileSync(join(root, path), 'utf8') !== before[path]) throw new Error(`concurrent changes in ${path}; retry after review`);
    }
    for (const path of changed) writeFileSync(join(root, path), after[path]);
    log(`Prepared for review: ${changed.join(', ')}. Nothing installed.`);
  } else if (!options.apply && changed.length) {
    log('Preview only. Pass --apply to prepare the available pin changes.');
  } else {
    log('No managed pin changes.');
  }
  return changed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const miseConfig = process.env.MISE_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'mise');
    update(process.env.MISE_PROJECT_ROOT, {
      apply: process.env.usage_apply === 'true', sharedPath: process.env.SHARED_BINUTILS_PATH,
      privateConfig: join(miseConfig, 'config.local.toml'),
    });
  } catch (error) {
    console.error(`personal:update: ${error.message}`);
    process.exitCode = 1;
  }
}
