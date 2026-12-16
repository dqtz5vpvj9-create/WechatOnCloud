#!/usr/bin/env python3
"""Read physical memory of the installed app and only its WebKit XPC services."""
import argparse
import ctypes
import json
from pathlib import Path
import platform
import subprocess
import time


APP = '/Applications/云微.app/Contents/MacOS/yunwei'


class Usage(ctypes.Structure):
    # <sys/resource.h>, rusage_info_v0.
    _fields_ = [('uuid', ctypes.c_uint8 * 16)] + [
        (field, ctypes.c_uint64) for field in (
            'user', 'system', 'idle_wakeups', 'interrupt_wakeups', 'pageins', 'wired',
            'resident', 'footprint', 'start', 'exit')]


def select(rows, owner):
    main = [pid for pid, exe in rows.items() if exe == APP]
    if len(main) != 1:
        raise RuntimeError('Expected a single installed 云微 process.')
    # WebKit processes are children of launchd. Following PPIDs misses them,
    # and summing WebKit by name incorrectly includes Safari and other apps.
    webkit = {pid: Path(exe).name for pid, exe in rows.items()
              if Path(exe).name.startswith('com.apple.WebKit.') and owner(pid) == main[0]}
    if not webkit:
        raise RuntimeError('Missing WebKit ownership information. Retry after startup.')
    return main[0], {main[0]: 'yunwei', **webkit}


def sample(owner, usage):
    listing = subprocess.check_output(['/bin/ps', '-axo', 'pid=,comm='], text=True)
    rows = [line.split(None, 1) for line in listing.splitlines()]
    main, processes = select({int(row[0]): row[1] for row in rows if len(row) == 2}, owner)
    stats = []
    for pid, name in processes.items():
        data = Usage()
        if usage(pid, 0, ctypes.byref(data)) or data.exit or not data.start:
            raise RuntimeError(f'Incomplete physical memory reading for {name}, PID {pid}.')
        if pid != main and owner(pid) != main:
            raise RuntimeError('WebKit process changed during measurement.')
        stats.append(dict(pid=pid, name=name, start=data.start, footprint_bytes=data.footprint,
                          interrupt_wakeups=data.interrupt_wakeups, idle_wakeups=data.idle_wakeups))
    return dict(time=time.strftime('%Y-%m-%dT%H:%M:%S%z'), processes=stats,
                footprint_bytes=sum(s['footprint_bytes'] for s in stats))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--duration', type=int, default=0, help='Observe for this many seconds')
    parser.add_argument('--interval', type=int, default=5)
    args = parser.parse_args()
    if platform.system() != 'Darwin' or args.duration < 0 or args.interval < 1:
        parser.error('Run on macOS with a non-negative duration and a positive interval.')
    # Diagnostic-only OS API. Reject unavailable ownership information instead
    # of falling back to a misleading reading of the Rust process alone.
    owner = ctypes.CDLL('/usr/lib/libSystem.B.dylib').responsibility_get_pid_responsible_for_pid
    owner.argtypes = [ctypes.c_int]
    owner.restype = ctypes.c_int
    usage = ctypes.CDLL('/usr/lib/libproc.dylib').proc_pid_rusage
    usage.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.POINTER(Usage)]
    usage.restype = ctypes.c_int
    identity = None
    deadline = time.monotonic() + args.duration
    while True:
        measure = sample(owner, usage)
        app = measure['processes'][0]
        current = (app['pid'], app['start'])
        if identity is not None and identity != current:
            raise RuntimeError('云微 restarted during the observation.')
        identity = current
        print(json.dumps(measure), flush=True)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(args.interval, remaining))


if __name__ == '__main__':
    main()
