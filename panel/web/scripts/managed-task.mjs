import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let root = packageRoot;
let repository = false;
while (!fs.existsSync(path.join(root, '.artifact-policy.json'))) {
  repository ||= fs.existsSync(path.join(root, '.git'));
  const parent = path.dirname(root);
  if (parent === root) { root = null; break; }
  root = parent;
}
if (root) {
  process.argv.splice(2, 0, '--npm', path.relative(root, packageRoot) || '.');
  await import(pathToFileURL(path.join(root, 'scripts/artifacts/run.mjs')));
} else {
  // Container builds copy a standalone package without repository-level tools.
  if (repository) throw new Error('Repository artifact policy is missing.');
  const [script, ...forwarded] = process.argv.slice(2);
  const child = spawn(process.execPath, [process.env.npm_execpath, 'run', script, '--', ...forwarded], {
    cwd: packageRoot, stdio: 'inherit', windowsHide: true,
  });
  child.on('error', error => { console.error(error); process.exitCode = 1; });
  child.on('exit', code => { process.exitCode = code ?? 1; });
}
