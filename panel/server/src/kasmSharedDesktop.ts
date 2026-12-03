import { randomBytes } from 'node:crypto';

type UserPermissions = { user: string; read: boolean; write: boolean; owner: boolean };

function authorization(user: string, password: string) {
  return 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');
}

// KasmVNC 1.5.2 budgets 80 bytes of JSON per password entry in get_users.
const viewerName = /^(?:wv-[0-9a-f]{8}|wocviewer-[0-9a-f]{24})$/;

export class KasmSharedDesktop {
  private pending: Promise<unknown> = Promise.resolve();
  private ready = false;
  private allocated = new Set<string>();

  constructor(readonly target: string, private readonly password: string) {}

  // Provisioning, handoffs and cleanup must agree on the order of changes.
  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.catch(() => {});
    return result;
  }

  private async request(path: 'get_users' | 'create_user' | 'update_user' | 'remove_user', users?: UserPermissions[]) {
    const response = await fetch(`${this.target}/api/${path}`, {
      method: users ? 'POST' : 'GET',
      headers: {
        authorization: authorization('woc-control', this.password),
        ...(users && { 'content-type': 'application/json' }),
      },
      body: users && JSON.stringify(users),
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    const body = await response.text();
    if (!response.ok || !response.headers.get('server')?.startsWith('KasmVNC/')) {
      throw new Error(`KasmVNC ${path} failed (${response.status})`);
    }
    return body;
  }

  async initialize() {
    if (!this.ready) {
      // A panel restart closes every proxied connection. Clear any leftover
      // credentials before allowing the new first viewer to start writing.
      let raw = await this.request('get_users');
      let users: UserPermissions[];
      const removed = new Set<string>();
      for (;;) {
        try {
          users = JSON.parse(raw);
          break;
        } catch (error) {
          // Older panels created long names. A cold restart can leave several
          // of them in the password file, truncating even the closing bracket.
          // Remove only fully quoted legacy identities from the owner API.
          const stale = [...raw.matchAll(/"user":\s*"(wocviewer-[0-9a-f]{24})"/g)]
            .map(match => match[1]).filter(user => !removed.has(user));
          if (!stale.length) throw error;
          for (const user of stale) {
            await this.remove(user);
            removed.add(user);
          }
          raw = await this.request('get_users');
        }
      }
      if (!users.some(user => user.owner && user.user === 'woc-control')) throw new Error('KasmVNC shared control is unavailable');
      const leftover = users.filter(({ user }) => viewerName.test(user));
      if (leftover.length) await this.request('remove_user', leftover);
      this.ready = true;
    }
  }

  async connect(write: boolean) {
    await this.initialize();
    let user: string;
    do { user = 'wv-' + randomBytes(4).toString('hex'); } while (this.allocated.has(user));
    const password = randomBytes(24).toString('hex');
    const permissions = { user, password, read: true, write, owner: false };
    await this.request('create_user', [permissions]);
    this.allocated.add(user);
    return { user, authorization: authorization(user, password) };
  }

  async take(previous: string | undefined, next: string) {
    if (previous === next) return;
    const permissions = (user: string, write: boolean): UserPermissions => ({ user, read: true, write, owner: false });
    // KasmVNC processes the array in order. Revoke the previous writer first.
    await this.request('update_user', [
      ...(previous ? [permissions(previous, false)] : []),
      permissions(next, true),
    ]);
  }

  async remove(user: string) {
    await this.request('remove_user', [{ user, read: false, write: false, owner: false }]);
    this.allocated.delete(user);
  }
}
