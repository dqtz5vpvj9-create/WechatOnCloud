export interface LifecycleContainer {
  stop(opts?: { t?: number }): Promise<unknown>;
  remove(opts?: { force?: boolean }): Promise<unknown>;
}

export interface LifecycleStopDeps {
  stopGraceSec: number;
  appendInstanceLog(instId: string, msg: string): void;
  warn(msg: string): void;
}

export interface LifecycleDeps extends LifecycleStopDeps {
  getContainer(name: string): LifecycleContainer;
  removeVolumeWithData(volumeName: string): Promise<void>;
  deleteInstanceLog(instId: string): void;
}

export function isDockerNotFound(e: any): boolean {
  return Number(e?.statusCode) === 404;
}

export function isDockerAlreadyStopped(e: any): boolean {
  return Number(e?.statusCode) === 304;
}

/**
 * Gracefully stop a container.
 * Only ignores 304 (already stopped) and 404 (already removed);
 * any unexpected failure (403, timeout, 5xx, transport error) is logged and rethrown
 * so callers never fall through into force-remove while the app is still running.
 */
export async function stopContainerGracefully(
  c: LifecycleContainer,
  deps: LifecycleStopDeps,
  instId?: string,
): Promise<'stopped' | 'already-stopped' | 'not-found'> {
  try {
    await c.stop({ t: deps.stopGraceSec });
    return 'stopped';
  } catch (e: any) {
    const code = Number(e?.statusCode);
    if (code === 304) return 'already-stopped';
    if (code === 404) return 'not-found';
    if (instId) deps.appendInstanceLog(instId, `[lifecycle] 优雅停止失败（status=${code || '?'}）：${e?.message || e}`);
    deps.warn(`[docker] stopGracefully failed (status=${code || '?'}): ${e?.message || e}`);
    throw e;
  }
}

/**
 * Stop an instance container. Propagates unexpected Docker errors instead of returning false success.
 */
export async function stopInstanceContainer(
  inst: { id: string; containerName: string },
  deps: Pick<LifecycleDeps, 'stopGraceSec' | 'getContainer' | 'appendInstanceLog' | 'warn'>,
): Promise<void> {
  const c = deps.getContainer(inst.containerName);
  const outcome = await stopContainerGracefully(c, deps, inst.id);
  if (outcome === 'stopped') {
    deps.appendInstanceLog(inst.id, '容器已停止');
  }
}

/**
 * Remove an instance container (and optionally its volume).
 * - When keeping the volume (!purgeVolume), graceful stop MUST succeed (or return 304/404)
 *   before force-removing the container.
 * - Any non-404 container removal error propagates immediately without touching volumes or logs.
 * - When purgeVolume is true, any non-404 volume removal error propagates without deleting logs.
 * - Persistent logs are deleted only after container and volume reach the target removed state.
 */
export async function removeInstanceContainer(
  inst: { id: string; containerName: string; volumeName: string },
  purgeVolume: boolean,
  deps: LifecycleDeps,
): Promise<void> {
  const c = deps.getContainer(inst.containerName);
  if (!purgeVolume) {
    await stopContainerGracefully(c, deps, inst.id);
  }
  try {
    await c.remove({ force: true });
  } catch (e: any) {
    if (!isDockerNotFound(e)) {
      const code = Number(e?.statusCode);
      deps.appendInstanceLog(inst.id, `[lifecycle] 删除容器失败（status=${code || '?'}）：${e?.message || e}`);
      throw e;
    }
  }
  if (purgeVolume) {
    try {
      await deps.removeVolumeWithData(inst.volumeName);
    } catch (e: any) {
      if (!isDockerNotFound(e)) {
        const code = Number(e?.statusCode);
        deps.appendInstanceLog(inst.id, `[lifecycle] 删除数据卷失败（status=${code || '?'}）：${e?.message || e}`);
        throw e;
      }
    }
    deps.deleteInstanceLog(inst.id);
  }
}

/**
 * Stop and remove an existing container prior to recreating it during rebuild/upgrade/self-heal.
 * Propagates unexpected stop or remove failures so a live container is never force-killed on stop failure.
 */
export async function removeExistingContainerForRebuild(
  instId: string,
  existing: LifecycleContainer,
  deps: LifecycleStopDeps,
): Promise<void> {
  await stopContainerGracefully(existing, deps, instId);
  try {
    await existing.remove({ force: true });
  } catch (e: any) {
    if (!isDockerNotFound(e)) {
      const code = Number(e?.statusCode);
      deps.appendInstanceLog(instId, `[lifecycle] 重建前删除旧容器失败（status=${code || '?'}）：${e?.message || e}`);
      throw e;
    }
  }
}
