"""Reuse immutable private base pages and fetch only appended committed WAL bytes.

All live access is ordinary byte I/O. SQL may open only the returned private
snapshot. Changed base files, WAL generations and invalid caches rebuild safely.
"""
import fcntl
import hashlib
import json
import mmap
import os
from pathlib import Path
import re
import shutil
import struct
import tempfile
import time
import threading
from collections import OrderedDict

from weflow_source_snapshot import SnapshotBusy, _checksum, source_state, validate_wal


def cache_stat(path):
    st = path.stat()
    # Creating/removing a private hard link changes ctime, not file contents.
    return [st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns]


def state_token(state):
    return json.dumps([state[0], state[1], state[2].hex()], separators=(',', ':'))


def valid_index(header):
    return (len(header) == 100 and header[:48] == header[48:96]
            and struct.unpack_from('<I', header)[0] == 3007000 and header[12] == 1
            and _checksum(header[:40]) == struct.unpack_from('<II', header, 40))


def checkpoint_only(previous, current):
    """An unchanged committed index, or its immediately following TRUNCATE."""
    try:
        main, wal, encoded = json.loads(previous)
        old, new = bytes.fromhex(encoded), current[2]
        if not (valid_index(old) and valid_index(new) and wal and current[1]
                and list(current[0][:2]) == main[:2] and list(current[1][:2]) == wal[:2]
                and int.from_bytes(old[16:20], 'little') > 0):
            return False
        if old[:96] == new[:96]:
            return True
        return (new[16:20] == bytes(4) and old[8:16] == new[8:16]
                and old[20:32] == new[20:32] and next_generation(old, new))
    except (TypeError, ValueError, IndexError):
        return False


def next_generation(old, new):
    return ((int.from_bytes(old[32:36], 'big') + 1) % 2**32
            == int.from_bytes(new[32:36], 'big'))


class RecentWal:
    """Bounded RAM buffer for committed WALs that may rotate between syncs."""
    def __init__(self):
        self.frames = OrderedDict()
        self.lock = threading.Lock()
        self.bytes_read = 0

    def sample(self, path):
        state = source_state(path)
        shm = state[2]
        if not state[0] or state[0][2] < 8*1024**2 or not state[1] or not valid_index(shm):
            return
        frames = int.from_bytes(shm[16:20], 'little')
        if not frames:
            return
        size = int.from_bytes(shm[14:16], 'little')
        size = 65536 if size == 1 else size
        end = 32 + frames * (24 + size)
        if size not in (512,1024,2048,4096,8192,16384,32768,65536) or end > min(8*1024**2, state[1][2]):
            return
        identity = tuple(cache_stat(Path(str(path)+'-shm'))[:2])
        key = (str(path), state[0][:2], state[1][:2], identity, shm[32:40])
        with self.lock:
            previous = self.frames.get(key)
        if previous and previous[0][:96] == shm[:96]:
            return
        with Path(str(path)+'-wal').open('rb') as stream:
            data = stream.read(end)
        with self.lock:
            self.bytes_read += len(data)
        if len(data) != end or data[16:24] != shm[32:40] or source_state(path) != state:
            return
        with self.lock:
            self.frames[key] = (shm, data)
            self.frames.move_to_end(key)
            while sum(len(v[1]) for v in self.frames.values()) > 24*1024**2:
                self.frames.popitem(last=False)

    def previous(self, path, state, meta, old):
        key = (str(path), state[0][:2], state[1][:2], tuple(meta['shmIdentity']), old[32:40])
        with self.lock:
            return self.frames.get(key)

    def take_bytes_read(self):
        with self.lock:
            amount, self.bytes_read = self.bytes_read, 0
            return amount


def advance_base(entry, meta, source, before, metrics, recent):
    """Bring a private base up to the last captured commit using its validated WAL."""
    old = bytes.fromhex(meta.get('index', ''))
    new = before[2]
    if not (valid_index(old) and valid_index(new) and before[1]
            and meta.get('walIdentity') == list(before[1][:2])
            and meta['main'][:2] == list(before[0][:2])
            and meta.get('shmIdentity') == cache_stat(Path(str(source) + '-shm'))[:2]):
        return False
    # All frames of this generation will overlay the base during snapshot open.
    if old[32:40] == new[32:40]:
        return int.from_bytes(new[16:20], 'little') >= int.from_bytes(old[16:20], 'little')
    if not next_generation(old, new):
        return False
    # Every commit since our snapshot must be present in the new WAL.
    # Missing even one commit in the previous generation forces a full rebuild.
    nframes = int.from_bytes(new[16:20], 'little')
    count = 0
    if nframes:
        with Path(str(source) + '-wal').open('rb') as f:
            h = f.read(32)
            if len(h) != 32 or h[16:24] != new[32:40]:
                return False
            size = int.from_bytes(h[8:12], 'big')
            if size not in (512,1024,2048,4096,8192,16384,32768,65536):
                return False
            if 32 + nframes * (size + 24) > before[1][2]:
                return False
            previous_frame = None
            for i in range(nframes):
                f.seek(32 + i * (size + 24))
                frame = f.read(24)
                if len(frame) != 24 or frame[8:16] != h[16:24]:
                    return False
                if frame[4:8] != bytes(4) and frame[:8] == previous_frame:
                    return False
                count += int(frame[4:8] != bytes(4))
                previous_frame = frame[:8]
            metrics['sourceWalBytesRead'] += 32 + nframes * 24
    commits_since = (int.from_bytes(new[8:12], 'little') - int.from_bytes(old[8:12], 'little')) % 2**32
    if commits_since < count:
        return False
    prior = entry / 'wal'
    if not meta.get('walEnd'):
        cached = b''
    else:
        if cache_stat(prior) != meta['walStat']:
            return False
        # Keep peak allocations bounded inside the 512 MiB worker.
        if prior.stat().st_size > 32 * 1024**2:
            return False
        cached = prior.read_bytes()
        if validate_wal(cached, old) != len(cached):
            return False
    data = cached
    if commits_since > count:
        # WCDB often rewrites the WAL header at checkpoint and leaves the
        # previous generation's frames after it. Recover only a proven chain.
        header = bytes.fromhex(meta.get('walHeader', ''))
        if len(header) != 32 or header[16:24] != old[32:40] or before[1][2] > 32 * 1024**2:
            return False
        prefix = cached or header
        observed = recent.previous(source, before, meta, old) if recent else None
        if observed and observed[1].startswith(prefix):
            candidate = observed[1]
            end = validate_wal(candidate, observed[0])
        else:
            with Path(str(source) + '-wal').open('rb') as stream:
                tail = stream.read(before[1][2])
            metrics['sourceWalBytesRead'] += len(tail)
            candidate = prefix + tail[len(prefix):]
            end = validate_wal(candidate, b'')
        if end <= len(prefix):
            return False
        size = int.from_bytes(header[8:12], 'big')
        extra = commit_count(candidate, len(prefix), end, size)
        if extra != commits_since - count:
            return False
        data = candidate[:end]
    if not data:
        return old[16:20] == bytes(4)
    base = entry / 'base'
    if base.stat().st_nlink != 1:
        return False
    size = int.from_bytes(data[8:12], 'big')
    pages = int.from_bytes(data[-size-20:-size-16], 'big')
    if not pages or pages * size > max(before[0][2], base.stat().st_size, len(data)) + len(data):
        return False
    (entry / 'state.json').unlink()
    base.chmod(0o600)
    try:
        with base.open('r+b') as out:
            for offset in range(32, len(data), size + 24):
                page = int.from_bytes(data[offset:offset+4], 'big')
                if page <= pages:
                    out.seek((page - 1) * size)
                    out.write(data[offset+24:offset+24+size])
            out.truncate(pages * size)
    finally:
        base.chmod(0o400)
    return True


def commit_count(data, start, end, size):
    count = 0
    previous = None if start == 32 else data[start-size-24:start-size-16]
    for offset in range(start, end, size + 24):
        marker = data[offset:offset+8]
        if marker[4:] != bytes(4):
            if marker == previous:  # ambiguous SQLite sector-padding frame
                return -1
            count += 1
        previous = marker
    return count


class SnapshotCache:
    def __init__(self, root, max_bytes=768 * 1024 * 1024, recent=None):
        self.recent = recent
        if Path(root).is_symlink():
            raise ValueError('Snapshot cache must not be a symlink')
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.root.chmod(0o700)
        self.max_bytes = max_bytes

    def _remove(self, entry):
        if entry.parent != self.root or not re.fullmatch(r'[a-f0-9]{64}', entry.name) or entry.is_symlink():
            raise ValueError('Invalid cache cleanup target')
        if entry.exists():
            shutil.rmtree(entry)

    def _entry(self, source):
        return self.root / hashlib.sha256(str(source).encode()).hexdigest()

    def _budget(self, keep):
        entries = []
        for entry in self.root.iterdir():
            if entry.is_symlink() or not entry.is_dir() or not re.fullmatch(r'[a-f0-9]{64}', entry.name):
                continue
            size = sum(p.stat().st_size for p in entry.iterdir() if p.is_file())
            entries.append((entry.stat().st_mtime_ns, entry, size))
        total = sum(x[2] for x in entries)
        for _, entry, size in sorted(entries):
            if total <= self.max_bytes:
                break
            if entry == keep:
                continue
            self._remove(entry)
            total -= size
        if total > self.max_bytes:
            self._remove(keep)  # Snapshot hard links stay valid after eviction.

    def capture(self, source, scratch, attempts=8, store_cache=True):
        source = Path(source).resolve(strict=True)
        scratch = Path(scratch).resolve()
        if self.root == source or self.root in source.parents or scratch == source or scratch in source.parents:
            raise ValueError('Live source must be outside private cache/scratch')
        scratch.mkdir(parents=True, exist_ok=True, mode=0o700)
        with (self.root / '.lock').open('a') as lock:
            os.chmod(lock.name, 0o600)
            fcntl.flock(lock, fcntl.LOCK_EX)
            self._budget(None)
            return self._capture(source, scratch, attempts, store_cache)

    def _capture(self, source, scratch, attempts, store_cache):
        entry = self._entry(source)
        last_error = 'Source changed during incremental capture'
        for _ in range(attempts):
            folder = Path(tempfile.mkdtemp(prefix='snapshot-', dir=scratch))
            dest = folder / source.name
            wal_dest = Path(str(dest) + '-wal')
            metrics = {'baseReused': False, 'sourceDbBytesRead': 0, 'sourceWalBytesRead': 0}
            try:
                if entry.is_symlink():
                    raise ValueError('Cache entry must not be a symlink')
                before = source_state(source)
                metadata = None
                try:
                    meta = entry / 'state.json'
                    if meta.stat().st_size < 16384:
                        metadata = json.loads(meta.read_text())
                    base_valid = (metadata and not (entry / 'base').is_symlink()
                                  and cache_stat(entry / 'base')[:2] != list(before[0][:2])
                                  and metadata['version'] == 1 and metadata['source'] == str(source)
                                  and cache_stat(entry / 'base') == metadata['baseStat']
                                  and (metadata.get('rawMain', metadata['main']) == list(before[0])
                                       or advance_base(entry, metadata, source, before, metrics, self.recent)))
                except (OSError, ValueError, KeyError, TypeError):
                    base_valid = False
                if base_valid:
                    os.link(entry / 'base', dest)
                    metrics['baseReused'] = True
                else:
                    shutil.copyfile(source, dest)
                    metrics['sourceDbBytesRead'] = source.stat().st_size
                wal_source = Path(str(source) + '-wal')
                try:
                    with wal_source.open('rb') as src:
                        header = src.read(32)
                        metrics['sourceWalBytesRead'] += len(header)
                        reused = False
                        if base_valid and metadata.get('walHeader') == header.hex() and len(before[2]) >= 100:
                            old_end = metadata.get('walEnd', 0)
                            if len(header) == 32 and old_end >= 32:
                                page_size = struct.unpack_from('>I', header, 8)[0]
                                mx = struct.unpack_from('<I', before[2], 16)[0]
                                end = 32 + mx * (page_size + 24)
                                if end >= old_end and cache_stat(entry / 'wal') == metadata['walStat']:
                                    src.seek(old_end - (page_size + 24))
                                    boundary = src.read(24)
                                    metrics['sourceWalBytesRead'] += len(boundary)
                                    if boundary.hex() == metadata.get('lastFrame'):
                                        shutil.copyfile(entry / 'wal', wal_dest)
                                        src.seek(old_end)
                                        with wal_dest.open('ab') as out:
                                            remaining = end - old_end
                                            while remaining:
                                                block = src.read(min(remaining, 1024 * 1024))
                                                if not block:
                                                    raise SnapshotBusy('Incomplete committed WAL tail')
                                                out.write(block)
                                                metrics['sourceWalBytesRead'] += len(block)
                                                remaining -= len(block)
                                        reused = True
                        if not reused:
                            src.seek(0)
                            with wal_dest.open('wb') as out:
                                if valid_index(before[2]) and len(header) == 32:
                                    frames = int.from_bytes(before[2][16:20], 'little')
                                    size = int.from_bytes(header[8:12], 'big')
                                    remaining = 32 + frames * (24 + size)
                                    if remaining > before[1][2]:
                                        raise SnapshotBusy('Incomplete committed WAL')
                                    while remaining:
                                        block = src.read(min(remaining, 1024 * 1024))
                                        if not block:
                                            raise SnapshotBusy('Incomplete WAL during copy')
                                        out.write(block)
                                        remaining -= len(block)
                                else:
                                    shutil.copyfileobj(src, out, 1024 * 1024)
                            metrics['sourceWalBytesRead'] += wal_dest.stat().st_size
                except FileNotFoundError:
                    pass
                after = source_state(source)
                if before != after:
                    raise SnapshotBusy('Source changed during incremental capture')
                end = 0
                if wal_dest.exists() and wal_dest.stat().st_size:
                    with wal_dest.open('rb') as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as wal:
                        end = validate_wal(wal, before[2])
                        header_hex = bytes(wal[:32]).hex()
                        page_size = struct.unpack_from('>I', wal, 8)[0] if end else 0
                        boundary = bytes(wal[end - page_size - 24:end - page_size]).hex() if end else ''
                    with wal_dest.open('r+b') as f:
                        f.truncate(end)
                else:
                    validate_wal(b'', before[2])
                    header_hex = boundary = ''
                if not end:
                    wal_dest.unlink(missing_ok=True)
                if store_cache and (dest.stat().st_size + end) <= self.max_bytes:
                    entry.mkdir(exist_ok=True, mode=0o700)
                    if not base_valid:
                        # Immutable raw base; readers get private hard links and
                        # must use SQLite mode=ro. SQL never opens this cache path.
                        new_base = entry / 'base.new'
                        new_base.unlink(missing_ok=True)
                        os.link(dest, new_base)
                        new_base.chmod(0o400)
                        new_base.replace(entry / 'base')
                    if end:
                        shutil.copyfile(wal_dest, entry / 'wal.new')
                        (entry / 'wal.new').chmod(0o600)
                        (entry / 'wal.new').replace(entry / 'wal')
                    else:
                        (entry / 'wal').unlink(missing_ok=True)
                    state = {'version': 1, 'source': str(source), 'main': list(before[0]),
                             'rawMain': (metadata.get('rawMain', metadata['main']) if base_valid else list(before[0])),
                             'index': before[2].hex(),
                             'shmIdentity': cache_stat(Path(str(source) + '-shm'))[:2] if before[2] else None,
                             'walIdentity': list(before[1][:2]) if before[1] else None,
                             'baseStat': cache_stat(entry / 'base'), 'walHeader': header_hex,
                             'walEnd': end, 'lastFrame': boundary,
                             'walStat': cache_stat(entry / 'wal') if end else None}
                    temp = entry / 'state.new'
                    temp.write_text(json.dumps(state)); temp.chmod(0o600); temp.replace(entry / 'state.json')
                    os.utime(entry, None)
                    self._budget(entry)
                return folder, dest, after, metrics
            except (SnapshotBusy, FileNotFoundError, KeyError, TypeError, ValueError) as exc:
                last_error = str(exc)
                shutil.rmtree(folder)
                self._remove(entry)
                time.sleep(0.05)
            except BaseException:
                shutil.rmtree(folder)
                raise
        raise SnapshotBusy(last_error)
