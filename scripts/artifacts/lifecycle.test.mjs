import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { safePath, removeGenerated, pruneCaches, lifecycle, command } from './lifecycle.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-lifecycle-test-'));
  assert.equal(spawnSync('git', ['init', '--quiet', root], { windowsHide: true }).status, 0);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}
function put(root, relative, value = 'generated') {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
  return file;
}

test('rejects root, traversal, Git metadata, tracked content and linked directories', t => {
  const root = fixture(t);
  for (const relative of ['', '.', '../outside', '.git/objects']) assert.throws(() => safePath(root, relative));
  put(root, 'source/important.txt', 'keep');
  assert.equal(spawnSync('git', ['-C', root, 'add', 'source/important.txt'], { windowsHide: true }).status, 0);
  assert.throws(() => removeGenerated(root, 'source'), /tracked/);
  fs.symlinkSync(path.join(root, 'source'), path.join(root, 'linked'), 'junction');
  assert.throws(() => removeGenerated(root, 'linked'), /Linked/);
  assert.equal(fs.readFileSync(path.join(root, 'source/important.txt'), 'utf8'), 'keep');
});

test('enforces cache budget while preserving binaries, bundles and runtime resources', t => {
  const root = fixture(t);
  put(root, 'target/debug/deps/cache.lib');
  put(root, 'target/debug/build/generated.obj');
  put(root, 'target/debug/yunwei.pdb');
  put(root, 'target/debug/yunwei.exe', 'binary');
  put(root, 'target/release/bundle/setup.exe', 'installer');
  put(root, 'target/release/resources/data.json', 'runtime');
  put(root, 'target/x86_64-pc-windows-msvc/release/deps/cache.rlib');
  pruneCaches(root, { caches: [{ kind: 'cargo', paths: ['target'], maxBytes: 0, maxAgeDays: 7 }] });
  assert.equal(fs.existsSync(path.join(root, 'target/debug/deps')), false);
  assert.equal(fs.existsSync(path.join(root, 'target/debug/yunwei.pdb')), false);
  for (const file of ['target/debug/yunwei.exe', 'target/release/bundle/setup.exe', 'target/release/resources/data.json']) assert.ok(fs.existsSync(path.join(root, file)));
});

test('expires old cache even below budget', t => {
  const root = fixture(t);
  put(root, 'cache/item');
  pruneCaches(root, { caches: [{ paths: ['cache'], maxBytes: 100000, maxAgeDays: 7 }] }, Date.now() + 8 * 86400000);
  assert.equal(fs.existsSync(path.join(root, 'cache')), false);
});

test('routes tool logs into the disposable workspace', async t => {
  const root = fixture(t);
  let log;
  await lifecycle(root, { scratchEnvironment: { WRANGLER_LOG_PATH: 'wrangler.log' } }, async env => {
    log = env.WRANGLER_LOG_PATH;
    assert.ok(log.startsWith(env.ARTIFACT_RUN_DIR + path.sep));
    fs.writeFileSync(log, 'log');
    return 0;
  });
  assert.equal(fs.existsSync(log), false);
});

test('unlinks dependency junctions without deleting their destination', t => {
  const root = fixture(t);
  put(root, 'outside/keep.txt', 'keep');
  put(root, 'node_modules/package/file');
  fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'node_modules/linked'), 'junction');
  removeGenerated(root, 'node_modules');
  assert.equal(fs.existsSync(path.join(root, 'node_modules')), false);
  assert.equal(fs.readFileSync(path.join(root, 'outside/keep.txt'), 'utf8'), 'keep');
});

test('defers dependency removal until the last concurrent task finishes', async t => {
  const root = fixture(t);
  let release;
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const policy = { ephemeralDependencies: ['node_modules'] };
  const first = lifecycle(root, policy, async env => {
    put(root, 'node_modules/dependency');
    fs.writeFileSync(path.join(env.ARTIFACT_RUN_DIR, 'dependencies.txt'), 'node_modules\n');
    started();
    await wait;
    return 0;
  });
  await ready;
  await lifecycle(root, policy, async () => 0);
  assert.ok(fs.existsSync(path.join(root, 'node_modules/dependency')));
  release();
  assert.equal(await first, 0);
  assert.equal(fs.existsSync(path.join(root, 'node_modules')), false);
  assert.deepEqual(fs.readdirSync(path.join(root, '.artifact-runs')), []);
});

for (const exitCode of [0, 23]) test(`task exit ${exitCode} cleans owned scratch and used dependencies`, async t => {
  const root = fixture(t);
  put(root, 'other/node_modules/keep');
  const code = await lifecycle(root, { ephemeralDependencies: ['node_modules', 'other/node_modules'] }, async (env, onSpawn) => {
    put(root, 'node_modules/.package-lock.json', '{}');
    fs.writeFileSync(path.join(env.ARTIFACT_RUN_DIR, 'dependencies.txt'), 'node_modules\n');
    fs.writeFileSync(path.join(env.ARTIFACT_RUN_DIR, 'frame.png'), 'frame');
    return await command(process.execPath, ['-e', `process.exit(${exitCode})`], { env, onSpawn });
  });
  assert.equal(code, exitCode);
  assert.deepEqual(fs.readdirSync(path.join(root, '.artifact-runs')), []);
  assert.equal(fs.existsSync(path.join(root, 'node_modules')), false);
  assert.ok(fs.existsSync(path.join(root, 'other/node_modules/keep')));
});

test('spawn failures still release scratch and propagate failure', async t => {
  const root = fixture(t);
  await assert.rejects(lifecycle(root, {}, async (env, onSpawn) => command(path.join(root, 'absent.exe'), [], { env, onSpawn })), /ENOENT/);
  assert.deepEqual(fs.readdirSync(path.join(root, '.artifact-runs')), []);
});

test('recovers dead runs and preserves live runs with their caches', async t => {
  const root = fixture(t);
  put(root, '.artifact-runs/run-dead/owner.json', JSON.stringify({ pid: 2147483647 }));
  put(root, '.artifact-runs/run-dead/profile/data');
  put(root, '.artifact-runs/run-live/owner.json', JSON.stringify({ pid: process.pid }));
  put(root, 'cache/item');
  await lifecycle(root, { caches: [{ paths: ['cache'], maxBytes: 0, maxAgeDays: 1 }] }, async () => 0);
  assert.equal(fs.existsSync(path.join(root, '.artifact-runs/run-dead')), false);
  assert.ok(fs.existsSync(path.join(root, '.artifact-runs/run-live/owner.json')));
  assert.ok(fs.existsSync(path.join(root, 'cache/item')));
});

test('cleanup failure returns failure and preserves tracked data', async t => {
  const root = fixture(t);
  put(root, 'node_modules/source.txt', 'tracked');
  assert.equal(spawnSync('git', ['-C', root, 'add', 'node_modules/source.txt'], { windowsHide: true }).status, 0);
  const code = await lifecycle(root, { ephemeralDependencies: ['node_modules'] }, async env => {
    fs.writeFileSync(path.join(env.ARTIFACT_RUN_DIR, 'dependencies.txt'), 'node_modules\n');
    return 0;
  });
  assert.equal(code, 1);
  assert.ok(fs.existsSync(path.join(root, 'node_modules/source.txt')));
});

test('interrupt handler stops the child tree and removes the run', { timeout: 15000 }, async t => {
  const root = fixture(t);
  const runner = put(root, 'interrupt.mjs', `
    import { lifecycle, command } from ${JSON.stringify(new URL('./lifecycle.mjs', import.meta.url).href)};
    process.on('message', () => process.emit('SIGTERM'));
    process.exitCode = await lifecycle(${JSON.stringify(root)}, {}, async (env, track) =>
      command(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
        env, onSpawn: pid => { track(pid); process.send('ready'); }
      }));
    process.disconnect();
  `);
  const child = spawn(process.execPath, [runner], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const exited = once(child, 'exit');
  await once(child, 'message');
  child.send('stop');
  const [code] = await exited;
  assert.equal(code, 130);
  assert.deepEqual(fs.readdirSync(path.join(root, '.artifact-runs')), []);
});

for (const fail of [false, true]) test(`PowerShell producer cleanup after ${fail ? 'failure' : 'success'}`, { skip: process.platform !== 'win32' }, async t => {
  const root = fixture(t);
  const script = put(root, 'producer.ps1', `$ErrorActionPreference = 'Stop'
    Set-Content -LiteralPath (Join-Path $env:ARTIFACT_RUN_DIR 'frame.png') -Value 'temporary frame'
    ${fail ? "throw 'fixture render failure'" : "Write-Output 'fixture render success'"}
  `);
  const code = await lifecycle(root, {}, (env, onSpawn) => command('pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script], { env, onSpawn }));
  assert.equal(code, fail ? 1 : 0);
  assert.deepEqual(fs.readdirSync(path.join(root, '.artifact-runs')), []);
});
