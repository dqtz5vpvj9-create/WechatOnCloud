#!/usr/bin/python3
"""Release cached pages of closed, cold WeFlow history mirrors on the Docker host."""
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import time


def open_files():
    identities = set()
    for proc in Path('/proc').glob('[0-9]*'):
        try:
            for fd in (proc / 'fd').iterdir():
                try:
                    info = fd.stat()
                    if stat.S_ISREG(info.st_mode):
                        identities.add((info.st_dev, info.st_ino))
                except FileNotFoundError:
                    continue
        except (FileNotFoundError, ProcessLookupError):
            continue
    return identities


def release(root):
    now = time.time()
    lease = root / 'data/consumers/desktop'
    try:
        if now - lease.stat().st_mtime < 120:
            return
    except FileNotFoundError:
        pass
    mirror = root / 'data/bridge/xwechat_files'
    candidates = []
    for path in mirror.glob('*/db_storage/message/message_*.db'):
        if not re.fullmatch(r'message_[0-9]+\.db', path.name) or path.resolve() != path:
            continue
        info = path.stat()
        if info.st_size >= 16 * 1024**2 and max(info.st_atime, info.st_mtime) < now - 3600:
            candidates.append(path)
    if not candidates:
        return
    busy = open_files()
    for path in candidates:
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NOATIME)
        except FileNotFoundError:
            continue
        try:
            info = os.fstat(fd)
            if ((info.st_dev, info.st_ino) in busy or info.st_nlink != 1
                    or max(info.st_atime, info.st_mtime) >= now - 3600):
                continue
            os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
        finally:
            os.close(fd)


if __name__ == '__main__':
    ids = subprocess.check_output(['docker', 'ps', '-q', '--filter',
                                   'name=^/woc-weflow-bridge-'], text=True).split()
    if ids:
        for container in json.loads(subprocess.check_output(['docker', 'inspect', *ids])):
            for mount in container['Mounts']:
                if mount['Destination'] == '/config/weflow':
                    release(Path(mount['Source']).resolve())
