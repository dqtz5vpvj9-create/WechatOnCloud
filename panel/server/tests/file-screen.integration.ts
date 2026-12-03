import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from 'bcryptjs';
import Docker from 'dockerode';
import { request as httpRequest } from 'node:http';
import { tarSingleFile } from '../src/tar.js';

test('isolated third screen accepts file drops and issues single-use drag-out tickets', { timeout: 90_000 }, async () => {
  const docker = new Docker();
  const id = randomUUID().replaceAll('-', '').slice(0, 10);
  const parentName = `woc-wx-${id}`;
  const sidecarName = `woc-files-${id}`;
  const parent = await docker.createContainer({ name: parentName, Image: process.env.WOC_FILE_TEST_IMAGE!, Entrypoint: ['sleep'], Cmd: ['180'], User: 'root', HostConfig: { NetworkMode: process.env.WOC_SCREEN_TEST_NETWORK || 'none' } });
  let sidecar: any;
  let server: ReturnType<typeof spawn> | undefined;
  let logs = '';
  const temp = await mkdtemp(join(tmpdir(), 'woc-third-screen-'));
  const run = async (container: any, cmd: string[], user = 'root', env: string[] = []) => {
    const ex = await container.exec({ Cmd: cmd, User: user, Env: env, AttachStdout: true, AttachStderr: true });
    const stream = await ex.start({ hijack: true, stdin: false });
    for await (const _ of stream) { /* consume */ }
    assert.equal((await ex.inspect()).ExitCode, 0, cmd[0]);
  };
  try {
    await parent.start();
    await run(parent, ['sh', '-c', 'usermod -o -u 1000 abc; mkdir -p /config/Desktop/sample; printf original >/config/Desktop/sample/source.txt; chown -R 1000:1000 /config']);
    // Production shares the parent's network namespace, including abstract X11
    // sockets. Occupy both existing display numbers to catch cross-screen joins.
    await run(parent, ['sh', '-c', 'Xvnc :1 -SecurityTypes None -interface 127.0.0.1 >/tmp/test-x1.log 2>&1 & Xvnc :2 -SecurityTypes None -interface 127.0.0.1 >/tmp/test-x2.log 2>&1 &'], 'abc');
    for (let i = 0; i < 50; i++) {
      try { await run(parent, ['sh', '-c', 'test -S /tmp/.X11-unix/X1 && test -S /tmp/.X11-unix/X2']); break; } catch { if (i === 49) throw new Error('parent X11 displays did not start'); await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    await parent.putArchive(tarSingleFile('woc-file-screen.conf', await readFile('/app/filescreen/nginx.conf')), { path: '/etc/nginx/conf.d' });
    await run(parent, ['sh', '-c', 'mkdir -p /run/nginx; openssl passwd -apr1 -salt test fixed-test-password | sed "s/^/filetest:/" > /etc/nginx/.htpasswd; nginx']);
    sidecar = await docker.createContainer({ name: sidecarName, Image: process.env.WOC_SCREEN_TEST_IMAGE!, User: '1000:1000', HostConfig: { NetworkMode: `container:${parentName}`, VolumesFrom: [parentName] } });
    await sidecar.start();
    let visible = false;
    for (let i = 0; i < 100; i++) {
      try { await run(sidecar, ['xdotool', 'search', '--onlyvisible', '--class', 'Thunar'], 'abc', ['DISPLAY=:3']); visible = true; break; } catch { await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    assert.ok(visible, 'file manager starts on the isolated screen');
    await run(sidecar, ['test', '-S', '/tmp/.X11-unix/X3']);
    await run(parent, ['sh', '-c', '! DISPLAY=:1 xdotool search --onlyvisible --class Thunar >/dev/null 2>&1 && ! DISPLAY=:2 xdotool search --onlyvisible --class Thunar >/dev/null 2>&1'], 'abc');
    await run(sidecar, ['sh', '-c', "xdotool search --onlyvisible --class Thunar windowactivate --sync; xdotool key ctrl+l; xdotool type --clearmodifiers /config/Desktop/sample; xdotool key Return"], 'abc', ['DISPLAY=:3', 'HOME=/config']);

    const password = randomUUID(); const createdAt = new Date().toISOString();
    await mkdir(join(temp, 'static'));
    await writeFile(join(temp, 'accounts.json'), JSON.stringify({
      users: [{ id: 'test-user', username: 'test-user', role: 'admin', passwordHash: bcrypt.hashSync(password, 4), disabled: false, createdAt, allowedInstances: [], mustChangePassword: false }],
      instances: [{ id, name: 'test', appType: 'wechat', containerName: parentName, volumeName: 'test', kasmUser: 'filetest', kasmPassword: 'fixed-test-password', createdAt, createdBy: 'test-user' }],
    }));
    const reserve = createServer(); reserve.listen(0, '127.0.0.1'); await once(reserve, 'listening');
    const port = (reserve.address() as { port: number }).port;
    await new Promise<void>(resolve => reserve.close(() => resolve()));
    server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], { cwd: '/app', env: {
      ...process.env, PANEL_DATA: join(temp, 'accounts.json'), PANEL_ADMIN_PASSWORD: password, STATIC_DIR: join(temp, 'static'),
      PORT: String(port), HOST: '127.0.0.1', WOC_UPDATE_TRACK_ONLY: '1', WOC_WATCHDOG_INTERVAL_SEC: '0', WOC_INSTANCE_NETWORK: '', PANEL_ALLOWED_HOSTS: '', WOC_FILE_SCREEN_INSTANCE: id,
    }, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stdout?.on('data', data => { logs = (logs + String(data)).slice(-12000); });
    server.stderr?.on('data', data => { logs = (logs + String(data)).slice(-12000); });
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 150; i++) {
      try { if ((await fetch(base + '/api/auth/me')).status === 401) { ready = true; break; } } catch { /* startup */ }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready);
    const login = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'test-user', password }) });
    const cookie = login.headers.get('set-cookie')?.split(';')[0]; assert.ok(cookie);
    const firstViewer = '123456789012345678901234';
    const secondViewer = '234567890123456789012345';
    const headers = { cookie, 'x-woc-screen': 'files', 'x-woc-viewer': firstViewer };
    const request = (path: string, opts: RequestInit = {}) => fetch(base + `/api/instances/${id}/` + path, { ...opts, headers: { ...headers, ...opts.headers } });

    const handshake = httpRequest({ host: '127.0.0.1', port, path: `/desktop/${id}/files/websockify?woc_viewer=123456789012345678901234`, headers: {
      cookie, connection: 'Upgrade', upgrade: 'websocket', origin: base, 'sec-websocket-protocol': 'binary', 'sec-websocket-version': '13', 'sec-websocket-key': Buffer.from('testkey123456789').toString('base64'),
    } });
    handshake.end();
    const rejected = new Promise<never>((_, reject) => handshake.once('response', response => {
      let body = ''; response.on('data', chunk => { body += String(chunk).slice(0, 300); });
      response.on('end', () => reject(new Error(`file screen websocket returned ${response.statusCode} ${body.slice(0, 300)}`)));
    }));
    const [upgrade, socket] = await Promise.race([once(handshake, 'upgrade'), rejected, new Promise<never>((_, reject) => setTimeout(() => {
      let instanceLog = ''; try { instanceLog = readFileSync(join(temp, 'logs', `${id}.log`), 'utf8'); } catch {}
      reject(new Error('file screen websocket timed out: ' + instanceLog.slice(-1000) + logs.slice(-500)));
    }, 8000))]);
    assert.equal(upgrade.statusCode, 101);
    socket.resume();
    const secondLogin = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'test-user', password }) });
    const secondCookie = secondLogin.headers.get('set-cookie')?.split(';')[0];
    assert.ok(secondCookie);
    const secondHeaders = { cookie: secondCookie, 'x-woc-viewer': secondViewer };
    const secondControl = await request('control', { headers: secondHeaders });
    assert.match((await secondControl.json()).superseded.by, /test-user/);
    assert.equal(socket.destroyed, false, 'opening a second device keeps the first connected');
    assert.equal((await request('shared-desktop', { headers: { cookie: '' } })).status, 401);
    const watching = new AbortController();
    const shared = await request('shared-desktop', { headers: secondHeaders, signal: watching.signal });
    assert.equal(shared.headers.get('content-type'), 'application/octet-stream');
    const frames = shared.body!.getReader();
    let buffered = Buffer.alloc(0);
    async function nextFrame(): Promise<Buffer> {
      while (true) {
        if (buffered.length >= 4) {
          const length = buffered.readUInt32BE();
          if (buffered.length >= 4 + length) {
            const frame = buffered.subarray(4, 4 + length);
            buffered = buffered.subarray(4 + length);
            assert.equal(frame.readUInt16BE(), 0xffd8);
            assert.equal(frame.readUInt16BE(frame.length - 2), 0xffd9);
            return frame;
          }
        }
        const part = await frames.read();
        assert.ok(!part.done, 'shared desktop delivered a complete JPEG');
        buffered = Buffer.concat([buffered, part.value]);
      }
    }
    const firstFrame = await nextFrame();
    await run(sidecar, ['xdotool', 'key', 'ctrl+l'], 'abc', ['DISPLAY=:3']);
    let changed = false;
    for (let i = 0; i < 20; i++) {
      if (!(await nextFrame()).equals(firstFrame)) { changed = true; break; }
    }
    assert.ok(changed, 'both devices see changes on the same display');
    await run(sidecar, ['xdotool', 'key', 'Escape'], 'abc', ['DISPLAY=:3']);
    watching.abort();

    const refused = await request('key', {
      method: 'POST', headers: { ...secondHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'Escape' }),
    });
    assert.equal(refused.status, 409, 'the same account on a different device cannot send input while watching');

    const controller = new AbortController();
    const events = await request('file-drag-events', { signal: controller.signal });
    assert.equal(events.status, 200);
    const reader = events.body!.getReader(); const decoder = new TextDecoder();
    const readyEvent = await reader.read(); assert.match(decoder.decode(readyEvent.value), /"ready"/);
    const drag = run(sidecar, ['xdotool', 'mousemove', '220', '136', 'mousedown', '1', 'mousemove', '--sync', '330', '210'], 'abc', ['DISPLAY=:3']);
    let pending = '';
    let ticket = '';
    for (let i = 0; i < 10 && !ticket; i++) {
      const next = await Promise.race([reader.read(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('drag event timed out')), 8000))]);
      pending += decoder.decode(next.value || new Uint8Array());
      for (const line of pending.split('\n')) if (line.startsWith('data: ')) {
        const event = JSON.parse(line.slice(6));
        if (event.type === 'files') ticket = event.paths[0].ticket;
      }
    }
    await drag;
    assert.equal(ticket.length, 43);
    assert.equal((await request('file-drag-release', { method: 'POST' })).status, 200);
    await run(parent, ['test', '-f', '/config/Desktop/sample/source.txt']);
    const file = await fetch(base + `/api/instances/${id}/drag-download`, { headers: { 'x-woc-file-ticket': ticket } });
    assert.equal(file.status, 200); assert.equal(await file.text(), 'original');
    assert.equal((await fetch(base + `/api/instances/${id}/drag-download`, { headers: { 'x-woc-file-ticket': ticket } })).status, 403);
    controller.abort();

    const upload = await request('upload?name=uploaded.txt&send=1', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'incoming-file' });
    assert.equal(upload.status, 200, await upload.text());
    let copied = false;
    for (let i = 0; i < 100; i++) {
      try { await run(parent, ['test', '-f', '/config/Desktop/sample/uploaded.txt']); copied = true; break; } catch { await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    assert.ok(copied, 'local upload lands in the currently open directory');
    const stopped = once(socket, 'close');
    assert.equal((await request('control/take', { method: 'POST', headers: secondHeaders })).status, 200);
    await stopped;
    assert.match((await (await request('control')).json()).superseded.by, /test-user/);
    assert.equal((await (await request('control', { headers: secondHeaders })).json()).superseded, null);
  } finally {
    if (server) { server.kill(); await once(server, 'exit').catch(() => {}); }
    if (sidecar) await sidecar.remove({ force: true, v: true });
    await parent.remove({ force: true, v: true });
    await rm(temp, { recursive: true, force: true });
  }
});
