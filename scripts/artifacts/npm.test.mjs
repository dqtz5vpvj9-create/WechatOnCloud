import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const source = fileURLToPath(new URL('../../', import.meta.url));
const npm = process.env.npm_execpath ?? path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
for (const code of [0, 19]) test(`ordinary npm script bootstraps, forwards arguments and cleans after exit ${code}`, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-npm-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  assert.equal(spawnSync('git', ['init', '--quiet', root], { windowsHide: true }).status, 0);
  fs.cpSync(path.join(source, 'scripts/artifacts'), path.join(root, 'scripts/artifacts'), { recursive: true });
  fs.copyFileSync(path.join(source, 'desktop/scripts/managed-task.mjs'), path.join(root, 'scripts/managed-task.mjs'));
  fs.writeFileSync(path.join(root, '.artifact-policy.json'), JSON.stringify({ ephemeralDependencies: ['node_modules'] }));
  const manifest = { name: 'artifact-fixture', version: '1.0.0', private: true, scripts: {
    build: 'node scripts/managed-task.mjs artifact:build', 'artifact:build': 'node scripts/task.mjs',
  } };
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({ name: manifest.name, version: manifest.version, lockfileVersion: 3, packages: { '': { name: manifest.name, version: manifest.version } } }));
  fs.writeFileSync(path.join(root, 'scripts/task.mjs'), `import fs from 'node:fs'; import path from 'node:path';
    fs.mkdirSync('node_modules', {recursive:true}); fs.writeFileSync('node_modules/.package-lock.json','{}');
    fs.writeFileSync(path.join(process.env.ARTIFACT_RUN_DIR,'scratch'), 'temporary');
    fs.mkdirSync('dist',{recursive:true}); fs.writeFileSync('dist/result.json',JSON.stringify(process.argv.slice(2)));
    process.exit(${code});`);
  const result = spawnSync(process.execPath, [npm, 'run', 'build', '--', 'space value', '--flag'], {
    cwd: root, encoding: 'utf8', windowsHide: true, env: { ...process.env, ARTIFACT_PROJECT_ROOT: '', ARTIFACT_RUN_DIR: '' },
  });
  assert.equal(result.status, code, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'dist/result.json'), 'utf8')), ['space value', '--flag']);
  assert.equal(fs.existsSync(path.join(root, 'node_modules')), false);
  assert.deepEqual(fs.readdirSync(path.join(root, '.artifact-runs')), []);
});

test('standalone container package runs without repository tools', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-container-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(path.join(source, 'desktop/scripts/managed-task.mjs'), path.join(root, 'scripts/managed-task.mjs'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: {
    build: 'node scripts/managed-task.mjs artifact:build', 'artifact:build': 'node scripts/task.cjs',
  } }));
  fs.writeFileSync(path.join(root, 'scripts/task.cjs'), "require('node:fs').writeFileSync('built.txt','ok')");
  const result = spawnSync(process.execPath, [npm, 'run', 'build'], { cwd: root, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(path.join(root, 'built.txt'), 'utf8'), 'ok');
});
