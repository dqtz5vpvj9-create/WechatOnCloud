import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const stateName = '.artifact-runs';
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
};
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value));

export function safePath(root, relative) {
  root = fs.realpathSync(root);
  if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).some(p => p === '..' || p.toLowerCase() === '.git')) {
    throw new Error(`Unsafe artifact path: ${relative}`);
  }
  const target = path.resolve(root, relative);
  if (target === root || !target.startsWith(root + path.sep)) throw new Error(`Artifact escapes project: ${relative}`);
  let cursor = root;
  for (const part of path.relative(root, target).split(path.sep)) {
    cursor = path.join(cursor, part);
    try { if (fs.lstatSync(cursor).isSymbolicLink()) throw new Error(`Linked artifact excluded: ${cursor}`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return target;
}

function inspect(target) {
  const stat = fs.lstatSync(target);
  if (path.basename(target).toLowerCase() === '.git') throw new Error(`Protected artifact: ${target}`);
  if (stat.isSymbolicLink()) return { bytes: 0, newest: stat.mtimeMs };
  let bytes = stat.isFile() ? stat.size : 0;
  let newest = stat.isFile() ? Math.max(stat.mtimeMs, stat.birthtimeMs) : 0;
  if (stat.isDirectory()) for (const name of fs.readdirSync(target)) {
    const child = inspect(path.join(target, name));
    bytes += child.bytes;
    newest = Math.max(newest, child.newest);
  }
  return { bytes, newest };
}

export function removeGenerated(root, relative) {
  const target = safePath(root, relative);
  if (!fs.existsSync(target)) return;
  inspect(target); // Never traverse links; reject nested repositories before deletion.
  const tracked = spawnSync('git', ['-C', root, 'ls-files', '-z', '--', relative.replaceAll('\\', '/')], { windowsHide: true });
  if (tracked.status !== 0 || tracked.stdout.length) throw new Error(`Artifact is tracked or Git check failed: ${relative}`);
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

function cargoCaches(root, relative) {
  const target = safePath(root, relative);
  if (!fs.existsSync(target)) return [];
  const profiles = [path.join(relative, 'debug'), path.join(relative, 'release')];
  for (const name of fs.readdirSync(target)) {
    if (/^[\w]+-(?:[\w]+-)+[\w]+$/.test(name)) {
      profiles.push(path.join(relative, name, 'debug'), path.join(relative, name, 'release'));
    }
  }
  const entries = [];
  for (const profile of profiles) {
    const full = safePath(root, profile);
    if (!fs.existsSync(full)) continue;
    for (const name of fs.readdirSync(full)) {
      // Preserve runnable binaries, DLLs, bundles, resources and signing output.
      if (['deps', 'build', 'incremental', '.fingerprint', 'examples'].includes(name) || /\.(?:rlib|rmeta|lib|pdb|exp)$/.test(name)) {
        entries.push(path.join(profile, name));
      }
    }
  }
  return entries;
}

export function pruneCaches(root, policy, now = Date.now()) {
  for (const group of policy.caches ?? []) {
    const paths = group.kind === 'cargo' ? group.paths.flatMap(p => cargoCaches(root, p)) : group.paths;
    const entries = paths.map(relative => {
      const target = safePath(root, relative);
      return fs.existsSync(target) ? { relative, ...inspect(target) } : null;
    }).filter(Boolean).sort((a, b) => a.newest - b.newest);
    let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    for (const entry of entries) {
      if (total <= group.maxBytes && entry.newest >= now - group.maxAgeDays * 86400000) continue;
      removeGenerated(root, entry.relative);
      total -= entry.bytes;
      console.error(`[artifacts] reclaimed ${entry.relative} (${entry.bytes} bytes)`);
    }
  }
}

function owners(root) {
  const state = safePath(root, stateName);
  return fs.readdirSync(state).filter(name => name.startsWith('run-')).map(name => {
    const relative = path.join(stateName, name);
    try { return { relative, ...readJson(path.join(safePath(root, relative), 'owner.json')) }; }
    catch { return { relative, unknown: true }; } // Preserve unrecognized directories.
  });
}
function ownerAlive(owner) { return owner.unknown || alive(owner.pid) || alive(owner.childPid); }

function rememberDependencies(root, directory) {
  const record = path.join(directory, 'dependencies.txt');
  if (!fs.existsSync(record)) return;
  const pending = safePath(root, path.join(stateName, 'pending-dependencies.json'));
  const used = fs.readFileSync(record, 'utf8').trim().split('\n').filter(Boolean);
  writeJson(pending, [...new Set([...(fs.existsSync(pending) ? readJson(pending) : []), ...used])]);
}
function pruneDependencies(root, policy) {
  const relative = path.join(stateName, 'pending-dependencies.json');
  const pending = safePath(root, relative);
  if (!fs.existsSync(pending)) return;
  for (const dependencies of readJson(pending)) {
    if (policy.ephemeralDependencies?.includes(dependencies)) removeGenerated(root, dependencies);
  }
  removeGenerated(root, relative);
}

async function withGate(root, action) {
  const gate = safePath(root, path.join(stateName, '.gate'));
  const deadline = Date.now() + 10000;
  while (true) {
    try {
      fs.mkdirSync(gate);
      writeJson(path.join(gate, 'owner.json'), { pid: process.pid });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let owner;
      try { owner = readJson(path.join(gate, 'owner.json')); } catch { /* Creator may still be writing. */ }
      if (owner && !alive(owner.pid)) { removeGenerated(root, path.join(stateName, '.gate')); continue; }
      if (Date.now() >= deadline) throw new Error('Artifact maintenance lock is busy.');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  try { return await action(); }
  finally { removeGenerated(root, path.join(stateName, '.gate')); }
}

export async function command(executable, args, options = {}) {
  return await new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: 'inherit', windowsHide: true, detached: process.platform !== 'win32', ...options });
    let interrupted = false;
    const stop = () => {
      interrupted = true;
      if (!child.pid || child.exitCode !== null) return;
      if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else { try { process.kill(-child.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const detach = () => { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); };
    child.once('spawn', () => options.onSpawn?.(child.pid));
    child.once('error', error => { detach(); reject(error); });
    child.once('exit', code => { detach(); resolve(interrupted ? 130 : (code ?? 1)); });
  });
}

export async function lifecycle(root, policy, action) {
  root = fs.realpathSync(root);
  if (process.env.ARTIFACT_PROJECT_ROOT === root && process.env.ARTIFACT_RUN_DIR) {
    const relative = path.relative(root, process.env.ARTIFACT_RUN_DIR);
    const nested = safePath(root, relative);
    const owner = readJson(path.join(nested, 'owner.json'));
    if (alive(owner.pid)) return await action({ ...process.env }, () => {});
  }
  fs.mkdirSync(safePath(root, stateName), { recursive: true });
  const relative = path.join(stateName, `run-${process.pid}-${crypto.randomUUID()}`);
  const directory = safePath(root, relative);
  await withGate(root, () => {
    const previous = owners(root);
    for (const owner of previous) if (!ownerAlive(owner)) {
      rememberDependencies(root, safePath(root, owner.relative));
      removeGenerated(root, owner.relative);
    }
    if (!previous.some(ownerAlive)) { pruneDependencies(root, policy); pruneCaches(root, policy); }
    fs.mkdirSync(directory);
    writeJson(path.join(directory, 'owner.json'), { pid: process.pid });
  });
  const environment = {
    ...process.env, ARTIFACT_PROJECT_ROOT: root, ARTIFACT_RUN_DIR: directory,
    npm_config_cache: path.join(directory, 'npm-cache'), npm_config_update_notifier: 'false',
  };
  for (const [name, filename] of Object.entries(policy.scratchEnvironment ?? {})) {
    environment[name] = safePath(root, path.join(relative, filename));
    fs.mkdirSync(path.dirname(environment[name]), { recursive: true });
  }
  const trackChild = childPid => writeJson(path.join(directory, 'owner.json'), { pid: process.pid, childPid });
  let code = 1;
  let failure;
  try { code = await action(environment, trackChild); }
  catch (error) { failure = error; }
  finally {
    try {
      await withGate(root, () => {
        const others = owners(root).filter(owner => owner.relative !== relative);
        const owner = readJson(path.join(directory, 'owner.json'));
        if (alive(owner.childPid)) throw new Error('Child remains active; artifacts preserved for recovery.');
        rememberDependencies(root, directory);
        removeGenerated(root, relative);
        if (!others.some(ownerAlive)) {
          pruneDependencies(root, policy);
          pruneCaches(root, policy);
        }
      });
    } catch (error) {
      console.error(`[artifacts] cleanup failed: ${error.message}`);
      if (code === 0) code = 1;
    }
  }
  if (failure) throw failure;
  return code;
}
