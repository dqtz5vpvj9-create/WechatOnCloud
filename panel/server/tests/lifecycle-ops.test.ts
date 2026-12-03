import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  removeExistingContainerForRebuild,
  removeInstanceContainer,
  stopContainerGracefully,
  stopInstanceContainer,
  type LifecycleContainer,
  type LifecycleDeps,
} from '../src/lifecycleOps.js';

function dockerErr(statusCode: number | undefined, message: string) {
  const err: any = new Error(message);
  if (statusCode !== undefined) err.statusCode = statusCode;
  return err;
}

function makeHarness(overrides: {
  stop?: (opts?: { t?: number }) => Promise<unknown>;
  remove?: (opts?: { force?: boolean }) => Promise<unknown>;
  removeVolumeWithData?: (name: string) => Promise<void>;
}) {
  const calls = {
    stop: [] as Array<{ t?: number } | undefined>,
    remove: [] as Array<{ force?: boolean } | undefined>,
    removeVolume: [] as string[],
    logs: [] as Array<{ id: string; msg: string }>,
    deletedLogs: [] as string[],
    warnings: [] as string[],
  };
  const container: LifecycleContainer = {
    async stop(opts) {
      calls.stop.push(opts);
      if (overrides.stop) return overrides.stop(opts);
    },
    async remove(opts) {
      calls.remove.push(opts);
      if (overrides.remove) return overrides.remove(opts);
    },
  };
  const deps: LifecycleDeps = {
    stopGraceSec: 15,
    getContainer: () => container,
    removeVolumeWithData: async (vol) => {
      calls.removeVolume.push(vol);
      if (overrides.removeVolumeWithData) return overrides.removeVolumeWithData(vol);
    },
    appendInstanceLog: (id, msg) => calls.logs.push({ id, msg }),
    deleteInstanceLog: (id) => calls.deletedLogs.push(id),
    warn: (msg) => calls.warnings.push(msg),
  };
  const inst = { id: 'inst1', containerName: 'woc-wx-inst1', volumeName: 'woc-data-inst1' };
  return { calls, container, deps, inst };
}

test('removeInstance(keep volume) aborts before force-remove when stop returns 403', async () => {
  const { calls, deps, inst } = makeHarness({
    stop: async () => {
      throw dockerErr(403, 'socket proxy forbidden');
    },
  });
  await assert.rejects(() => removeInstanceContainer(inst, false, deps), /socket proxy forbidden/);
  assert.equal(calls.stop.length, 1);
  assert.deepEqual(calls.stop[0], { t: 15 });
  assert.equal(calls.remove.length, 0, 'remove must NOT be called after unexpected stop failure');
  assert.equal(calls.removeVolume.length, 0);
  assert.equal(calls.deletedLogs.length, 0);
  assert.ok(calls.logs.some((l) => l.msg.includes('优雅停止失败')));
});

test('removeInstance(keep volume) aborts before force-remove when stop times out', async () => {
  const { calls, deps, inst } = makeHarness({
    stop: async () => {
      throw dockerErr(undefined, 'ETIMEDOUT stopping container');
    },
  });
  await assert.rejects(() => removeInstanceContainer(inst, false, deps), /ETIMEDOUT/);
  assert.equal(calls.stop.length, 1);
  assert.equal(calls.remove.length, 0, 'remove must NOT be called when stop times out');
  assert.equal(calls.deletedLogs.length, 0);
});

test('removeInstance(keep volume) proceeds cleanly when stop returns 304 or 404', async () => {
  for (const code of [304, 404]) {
    const { calls, deps, inst } = makeHarness({
      stop: async () => {
        throw dockerErr(code, `status ${code}`);
      },
    });
    await removeInstanceContainer(inst, false, deps);
    assert.equal(calls.stop.length, 1);
    assert.equal(calls.remove.length, 1);
    assert.equal(calls.removeVolume.length, 0);
    assert.equal(calls.deletedLogs.length, 0);
  }
});

test('removeInstance(purgeVolume=true) aborts before volume & log deletion on remove 409/403', async () => {
  for (const code of [409, 403]) {
    const { calls, deps, inst } = makeHarness({
      remove: async () => {
        throw dockerErr(code, `remove failed ${code}`);
      },
    });
    await assert.rejects(() => removeInstanceContainer(inst, true, deps), new RegExp(`remove failed ${code}`));
    assert.equal(calls.remove.length, 1);
    assert.equal(calls.removeVolume.length, 0, 'volume must NOT be removed when container removal failed');
    assert.equal(calls.deletedLogs.length, 0, 'instance log must NOT be deleted on failed remove');
  }
});

test('removeInstance(purgeVolume=true) keeps log when volume is in use (409), then succeeds on retry', async () => {
  let attempt = 0;
  const { calls, deps, inst } = makeHarness({
    remove: async () => {
      if (attempt === 1) throw dockerErr(404, 'no such container');
    },
    removeVolumeWithData: async () => {
      if (attempt === 0) throw dockerErr(409, 'volume is in use');
    },
  });

  // First attempt: container removed, volume still busy -> rejects & preserves log
  await assert.rejects(() => removeInstanceContainer(inst, true, deps), /volume is in use/);
  assert.equal(calls.remove.length, 1);
  assert.equal(calls.removeVolume.length, 1);
  assert.equal(calls.deletedLogs.length, 0, 'log must be preserved when volume removal fails');

  // Second attempt: container already gone (404), volume removal succeeds -> deletes log
  attempt = 1;
  await removeInstanceContainer(inst, true, deps);
  assert.equal(calls.remove.length, 2);
  assert.equal(calls.removeVolume.length, 2);
  assert.deepEqual(calls.deletedLogs, ['inst1']);
});

test('stopInstance propagates 403/timeout failures instead of returning false success', async () => {
  const { calls: c1, deps: d1, inst: i1 } = makeHarness({
    stop: async () => {
      throw dockerErr(403, 'forbidden');
    },
  });
  await assert.rejects(() => stopInstanceContainer(i1, d1), /forbidden/);
  assert.ok(c1.logs.some((l) => l.msg.includes('优雅停止失败')));

  const { calls: c2, deps: d2, inst: i2 } = makeHarness({
    stop: async () => {
      throw dockerErr(304, 'already stopped');
    },
  });
  await stopInstanceContainer(i2, d2);
  assert.equal(c2.stop.length, 1);

  const { calls: c3, deps: d3, inst: i3 } = makeHarness({});
  await stopInstanceContainer(i3, d3);
  assert.ok(c3.logs.some((l) => l.msg === '容器已停止'));
});

test('rebuild path stops gracefully and refuses to force-remove if stop fails with 403', async () => {
  const { calls, container, deps, inst } = makeHarness({
    stop: async () => {
      throw dockerErr(403, 'stop denied');
    },
  });
  await assert.rejects(() => removeExistingContainerForRebuild(inst.id, container, deps), /stop denied/);
  assert.equal(calls.stop.length, 1);
  assert.equal(calls.remove.length, 0, 'rebuild must NOT force-remove container when graceful stop fails');
});

test('rebuild path propagates non-404 remove errors and ignores 304/404', async () => {
  const h1 = makeHarness({
    remove: async () => {
      throw dockerErr(409, 'removal in progress');
    },
  });
  await assert.rejects(() => removeExistingContainerForRebuild(h1.inst.id, h1.container, h1.deps), /removal in progress/);

  const h2 = makeHarness({
    stop: async () => {
      throw dockerErr(304, 'already stopped');
    },
    remove: async () => {
      throw dockerErr(404, 'already removed');
    },
  });
  await removeExistingContainerForRebuild(h2.inst.id, h2.container, h2.deps);
  assert.equal(h2.calls.stop.length, 1);
  assert.equal(h2.calls.remove.length, 1);

  const outcome = await stopContainerGracefully(h2.container, h2.deps, h2.inst.id);
  assert.equal(outcome, 'already-stopped');
});
