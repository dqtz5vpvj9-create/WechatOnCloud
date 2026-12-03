// Runs inside the instance. Every path component is opened relative to the
// desktop with O_NOFOLLOW; links cannot escape the shared desktop directory.
export const DESKTOP_FILES_PROGRAM = String.raw`
import os, sys, json, stat, zipfile, shutil
root, mode, relative = sys.argv[1:4]
parts = relative.split('/') if relative else []
if any(not p or p in ('.', '..') or '\\' in p or '\x00' in p for p in parts):
    raise ValueError('invalid path')
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
fd = os.open(root, flags)
try:
    for part in parts[:-1] if mode in ('stat', 'read') else parts:
        nxt = os.open(part, flags, dir_fd=fd)
        os.close(fd)
        fd = nxt
    if mode == 'list':
        result = []
        with os.scandir(fd) as entries:
            for entry in entries:
                try:
                    info = entry.stat(follow_symlinks=False)
                    kind = 'directory' if stat.S_ISDIR(info.st_mode) else 'file' if stat.S_ISREG(info.st_mode) else None
                    if kind:
                        result.append({'name': entry.name, 'kind': kind, 'size': info.st_size, 'mtime': int(info.st_mtime)})
                except FileNotFoundError:
                    pass
        print(json.dumps(result, ensure_ascii=False))
    elif mode in ('stat', 'read'):
        if not parts: raise ValueError('file required')
        item = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        try:
            info = os.fstat(item)
            if not stat.S_ISREG(info.st_mode): raise ValueError('not a file')
            if mode == 'stat': print(info.st_size)
            else:
                with os.fdopen(item, 'rb', closefd=False) as inp:
                    shutil.copyfileobj(inp, sys.stdout.buffer, 1024 * 1024)
        finally: os.close(item)
    elif mode == 'zip':
        if not parts: raise ValueError('directory required')
        with zipfile.ZipFile(sys.stdout.buffer, 'w', zipfile.ZIP_DEFLATED, allowZip64=True) as archive:
            def add_dir(current, prefix):
                archive.writestr(prefix + '/', b'')
                with os.scandir(current) as entries:
                    for entry in entries:
                        if entry.is_symlink(): continue
                        if entry.is_dir(follow_symlinks=False):
                            child = os.open(entry.name, flags, dir_fd=current)
                            try: add_dir(child, prefix + '/' + entry.name)
                            finally: os.close(child)
                        elif entry.is_file(follow_symlinks=False):
                            child = os.open(entry.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=current)
                            try:
                                if not stat.S_ISREG(os.fstat(child).st_mode): raise ValueError('not a file')
                                with os.fdopen(child, 'rb', closefd=False) as source, archive.open(prefix + '/' + entry.name, 'w', force_zip64=True) as target:
                                    shutil.copyfileobj(source, target, 1024 * 1024)
                            finally: os.close(child)
            add_dir(fd, parts[-1])
    else: raise ValueError('invalid operation')
finally: os.close(fd)
`;
