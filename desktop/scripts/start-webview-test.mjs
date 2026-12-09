import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command, lifecycle } from '../../scripts/artifacts/lifecycle.mjs';

const executable = process.env.WOC_DESKTOP_EXE;
const port = process.env.WOC_E2E_CDP_PORT;
const root = fs.realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const policy = JSON.parse(fs.readFileSync(path.join(root, '.artifact-policy.json'), 'utf8'));

if (!executable || !fs.existsSync(executable)) {
  throw new Error(`WOC_DESKTOP_EXE does not exist: ${executable ?? '<unset>'}`);
}
if (!port || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
  throw new Error(`WOC_E2E_CDP_PORT is invalid: ${port ?? '<unset>'}`);
}

let stopping = false;
const markStopping = () => { stopping = true; };
process.once('SIGINT', markStopping);
process.once('SIGTERM', markStopping);
process.exitCode = await lifecycle(root, policy, async (env, onSpawn) => {
  const requested = process.env.WOC_E2E_PROFILE;
  if (requested !== 'app') {
    // Caller-owned external profiles are preserved; default profiles belong to this run.
    const legacyRoot = path.join(root, 'desktop', '.e2e') + path.sep;
    env.WEBVIEW2_USER_DATA_FOLDER = requested && !path.resolve(requested).startsWith(legacyRoot)
      ? path.resolve(requested) : path.join(env.ARTIFACT_RUN_DIR, 'webview-profile');
  }
  const code = await command(executable, [`--automation-port=${port}`], {
    cwd: path.dirname(executable), env, onSpawn, windowsHide: false,
  });
  return stopping ? 0 : code;
});
