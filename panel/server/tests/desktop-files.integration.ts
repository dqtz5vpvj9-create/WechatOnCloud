import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import Docker from 'dockerode';
import bcrypt from 'bcryptjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadDesktopPath, listInstanceFiles } from '../src/docker.js';
import type { Instance } from '../src/store.js';

test('real Docker file browser streams nested files and ZIP archives', { timeout: 90_000 }, async () => {
  const docker = new Docker();
  const id = randomUUID().replaceAll('-', '').slice(0, 10);
  const name = 'woc-wx-' + id;
  const image = process.env.WOC_FILE_TEST_IMAGE;
  assert.ok(image);
  const container = await docker.createContainer({ name, Image: image, Entrypoint: ['sleep'], Cmd: ['120'], User: 'root', HostConfig: { NetworkMode: 'none' } });
  const run = async (cmd: string[]) => {
    const exec = await container.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
    const stream = await exec.start({ hijack: true, stdin: false });
    for await (const _ of stream) { /* consume */ }
    assert.equal((await exec.inspect()).ExitCode, 0);
  };
  const read = async (stream: NodeJS.ReadableStream) => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream as any) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  };
  const inst = { id: name, containerName: name } as Instance;
  const temp = await mkdtemp(join(tmpdir(), 'woc-files-api-'));
  let server: ReturnType<typeof spawn> | undefined;
  try {
    await container.start();
    await run(['sh', '-c', 'mkdir -p /config/Desktop/texts/导出 /config/xwechat_files; printf "hello" > /config/Desktop/texts/导出/消息.json; ln -s /etc /config/Desktop/texts/escape; chown -R abc:abc /config']);
    const root = await listInstanceFiles(inst);
    assert.ok(root.some(f => f.name === 'texts' && f.kind === 'directory'));
    const nested = await listInstanceFiles(inst, 'texts/导出');
    assert.equal(nested[0].path, 'texts/导出/消息.json');
    const file = await downloadDesktopPath(inst, 'texts/导出/消息.json', false);
    assert.equal(file.size, 5);
    assert.equal((await read(file.stream)).toString(), 'hello');
    const archive = await downloadDesktopPath(inst, 'texts/导出', true);
    assert.equal(archive.size, undefined);
    assert.equal((await read(archive.stream)).subarray(0, 4).toString('hex'), '504b0304');
    await assert.rejects(downloadDesktopPath(inst, 'texts/escape/passwd', false));
    await assert.rejects(listInstanceFiles(inst, '../etc'));

    const password = randomUUID();
    const createdAt = new Date().toISOString();
    await mkdir(join(temp, 'static'));
    await writeFile(join(temp, 'accounts.json'), JSON.stringify({
      users: [{ id: 'test-user', username: 'test-user', role: 'admin', passwordHash: bcrypt.hashSync(password, 4), disabled: false, createdAt, allowedInstances: [], mustChangePassword: false }],
      instances: [{ id, name: 'test-instance', appType: 'wechat', containerName: name, volumeName: 'test-volume', kasmUser: 'woc', kasmPassword: randomUUID(), createdAt, createdBy: 'test-user' }],
    }));
    const reserve = createServer(); reserve.listen(0, '127.0.0.1'); await once(reserve, 'listening');
    const port = (reserve.address() as { port: number }).port;
    await new Promise<void>(resolve => reserve.close(() => resolve()));
    server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], { cwd: '/app', env: {
      ...process.env, PANEL_DATA: join(temp, 'accounts.json'), PANEL_ADMIN_PASSWORD: password, STATIC_DIR: join(temp, 'static'),
      PORT: String(port), HOST: '127.0.0.1', WOC_UPDATE_TRACK_ONLY: '1', WOC_WATCHDOG_INTERVAL_SEC: '0', WOC_INSTANCE_NETWORK: '', PANEL_ALLOWED_HOSTS: '',
    }, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stdout?.resume(); server.stderr?.resume();
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 150; i++) {
      try { if ((await fetch(base + '/api/auth/me')).status === 401) { ready = true; break; } } catch { /* startup */ }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready);
    const login = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'test-user', password }) });
    const cookie = login.headers.get('set-cookie')?.split(';')[0]; assert.ok(cookie);
    const request = (path: string) => fetch(base + `/api/instances/${id}/` + path, { headers: { cookie } });
    const listing = await request('files?path=' + encodeURIComponent('texts/导出'));
    assert.equal(listing.status, 200);
    assert.equal((await listing.json() as any).files[0].name, '消息.json');
    const downloaded = await request('download?desktop=' + encodeURIComponent('texts/导出/消息.json'));
    assert.equal(await downloaded.text(), 'hello');
    const zipped = await request('download?desktop=' + encodeURIComponent('texts/导出') + '&archive=1');
    assert.equal(zipped.headers.get('content-type'), 'application/zip');
    assert.equal(Buffer.from(await zipped.arrayBuffer()).subarray(0, 4).toString('hex'), '504b0304');
    assert.equal((await request('download?desktop=' + encodeURIComponent('texts/escape/passwd'))).status, 400);
  } finally {
    if (server) { server.kill(); await once(server, 'exit').catch(() => {}); }
    await container.remove({ force: true, v: true });
    await rm(temp, { recursive: true, force: true });
  }
});
