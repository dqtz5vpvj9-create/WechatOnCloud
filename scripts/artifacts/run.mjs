import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command, lifecycle, safePath } from './lifecycle.mjs';

const root = fs.realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const policy = JSON.parse(fs.readFileSync(path.join(root, '.artifact-policy.json'), 'utf8'));
const [mode, ...args] = process.argv.slice(2);
process.exitCode = await lifecycle(root, policy, async (env, onSpawn) => {
  if (mode === '--cargo') return await command('cargo', args, { cwd: process.cwd(), env, onSpawn });
  if (mode === '--exec' && args.length) return await command(args[0], args.slice(1), { cwd: process.cwd(), env, onSpawn });
  if (mode !== '--npm' || args.length < 2) throw new Error('Usage: run.mjs --npm <package> <raw-script> [args] | --cargo [args]');
  const [packageName, script, ...forwarded] = args;
  const cwd = packageName === '.' ? root : safePath(root, packageName);
  const npm = process.env.npm_execpath;
  if (!npm || !fs.existsSync(npm)) throw new Error('Launch this task through npm run so npm_execpath is available.');
  const dependencies = path.relative(root, path.join(cwd, 'node_modules')).replaceAll('\\', '/');
  fs.appendFileSync(path.join(env.ARTIFACT_RUN_DIR, 'dependencies.txt'), dependencies + '\n');
  if (!fs.existsSync(path.join(cwd, 'node_modules', '.package-lock.json'))) {
    const installed = await command(process.execPath, [npm, 'ci', '--no-audit', '--no-fund'], { cwd, env, onSpawn });
    if (installed !== 0) return installed;
  }
  return await command(process.execPath, [npm, 'run', script, '--', ...forwarded], { cwd, env, onSpawn });
});
