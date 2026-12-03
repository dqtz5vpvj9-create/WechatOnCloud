#!/usr/bin/python3
"""Start the file desktop on demand and reclaim it after idle timeout."""
import asyncio
import os
import signal
import subprocess
import sys
import time

IDLE_SECONDS = max(60, int(os.environ.get('WOC_FILE_IDLE_SECONDS', '900')))


def stop_child(proc):
    if proc is None:
        return
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        for _ in range(50):
            if proc.poll() is not None:
                break
            time.sleep(0.1)
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                pass
    else:
        try:
            proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            pass


async def main():
    child = None
    active_conns = 0
    last_activity = time.monotonic()
    stopping = asyncio.Event()

    async def relay(reader, writer):
        nonlocal last_activity
        while data := await reader.read(65536):
            last_activity = time.monotonic()
            writer.write(data)
            await writer.drain()
        if writer.can_write_eof():
            writer.write_eof()

    async def handle(reader, writer):
        nonlocal child, active_conns, last_activity
        upstream = None
        active_conns += 1
        last_activity = time.monotonic()
        try:
            if child is not None and child.poll() is not None:
                stop_child(child)
                child = None
            if child is None:
                # No await before assigning: concurrent clients share one launch.
                print('[file-screen] cold-starting Xvnc :3 desktop', file=sys.stderr, flush=True)
                child = subprocess.Popen(
                    ['dbus-run-session', '--', '/bin/sh', '/usr/local/bin/woc-file-screen'],
                    start_new_session=True)
            for _ in range(120):
                if child is None or child.poll() is not None:
                    return
                try:
                    remote, upstream = await asyncio.open_connection('127.0.0.1', 16903)
                    break
                except ConnectionRefusedError:
                    await asyncio.sleep(0.1)
            else:
                return
            tasks = [asyncio.create_task(relay(reader, upstream)),
                     asyncio.create_task(relay(remote, writer))]
            try:
                await asyncio.gather(*tasks)
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
        except (ConnectionError, OSError):
            pass
        finally:
            active_conns = max(0, active_conns - 1)
            last_activity = time.monotonic()
            writer.close()
            if upstream is not None:
                upstream.close()

    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stopping.set)

    async with await asyncio.start_server(handle, '127.0.0.1', 6903):
        while not stopping.is_set():
            if child is not None:
                if child.poll() is not None:
                    print('[file-screen] desktop process exited; returning to cold standby', file=sys.stderr, flush=True)
                    stop_child(child)
                    child = None
                elif active_conns == 0 and (time.monotonic() - last_activity) >= IDLE_SECONDS:
                    print(f'[file-screen] idle for {IDLE_SECONDS}s with 0 connections; reclaiming desktop', file=sys.stderr, flush=True)
                    await asyncio.to_thread(stop_child, child)
                    child = None
            try:
                await asyncio.wait_for(stopping.wait(), timeout=5)
            except asyncio.TimeoutError:
                pass

    if child is not None:
        stop_child(child)


asyncio.run(main())
