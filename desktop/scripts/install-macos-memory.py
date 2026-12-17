#!/usr/bin/env python3
"""Build the Apple Silicon preview on this Mac. Pass --install to replace 云微.app."""
import argparse
import os
from pathlib import Path
import platform
import plistlib
import shutil
import signal
import subprocess
import tempfile
import time


DESKTOP = Path(__file__).resolve().parents[1]
TARGET = Path('/Applications/云微.app')
IDENTIFIER = 'cn.lixinrui.yunwei'
ARCH = 'aarch64-apple-darwin'
SOURCE = DESKTOP / 'src-tauri/target' / ARCH / 'release/bundle/macos/云微.app'


def run(*args, **kwargs):
    subprocess.run(args, cwd=DESKTOP, check=True, **kwargs)


def output(*args):
    return subprocess.check_output(args, cwd=DESKTOP, text=True).strip()


def synced_revision():
    if output('git', 'status', '--porcelain'):
        raise RuntimeError('Use a clean checkout with an upstream branch.')
    revision = output('git', 'rev-parse', 'HEAD')
    if revision != output('git', 'rev-parse', '@{u}'):
        raise RuntimeError('The local revision must match its upstream.')
    return revision


def validate(app, revision=None):
    if app.is_symlink() or not app.is_dir():
        raise RuntimeError(f'Unexpected app path: {app}')
    with (app / 'Contents/Info.plist').open('rb') as stream:
        info = plistlib.load(stream)
    if info.get('CFBundleIdentifier') != IDENTIFIER or info.get('CFBundleExecutable') != 'yunwei':
        raise RuntimeError('Unexpected bundle identity.')
    if revision is not None:
        if info.get('YunweiMemoryRevision') != revision:
            raise RuntimeError('Source revision changed during packaging.')
        if output('/usr/bin/lipo', '-archs', app / 'Contents/MacOS/yunwei') != 'arm64':
            raise RuntimeError('Expected a single arm64 slice.')
    run('/usr/bin/codesign', '--verify', '--deep', '--strict', app)


def installed_pids():
    executable = str(TARGET / 'Contents/MacOS/yunwei')
    rows = output('/bin/ps', '-axo', 'pid=,comm=').splitlines()
    pids = set()
    for row in rows:
        fields = row.strip().split(None, 1)
        if len(fields) == 2 and fields[1] == executable:
            pids.add(int(fields[0]))
    return pids


def stop_installed():
    for pid in installed_pids():
        if pid in installed_pids():
            os.kill(pid, signal.SIGTERM)
    deadline = time.monotonic() + 12
    while installed_pids():
        if time.monotonic() >= deadline:
            raise RuntimeError('Existing 云微 is still busy. The installed app is unchanged.')
        time.sleep(0.2)


def install(revision, check_memory=False, check_tray=False):
    if not TARGET.exists():
        raise RuntimeError('This updater requires an existing 云微.app.')
    validate(TARGET)
    # Stage and verify on the target volume. Never touch the user data directory.
    folder = Path(tempfile.mkdtemp(prefix='.yunwei-stage-', dir=TARGET.parent))
    remove_stage = True
    try:
        staged = folder / TARGET.name
        run('/usr/bin/ditto', SOURCE, staged)
        validate(staged, revision)
        if synced_revision() != revision:
            raise RuntimeError('Checkout changed during staging.')
        running = bool(installed_pids())
        # Darwin swaps the two complete directories atomically. The old app is
        # removed with this transaction directory only after successful startup.
        import ctypes
        swap = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True).renamex_np
        swap.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        swap.restype = ctypes.c_int

        def exchange():
            if swap(os.fsencode(TARGET), os.fsencode(staged), 0x00000002):  # RENAME_SWAP
                raise OSError(ctypes.get_errno(), 'Cannot exchange the two app bundles.')

        stop_installed()
        try:
            exchange()
        except OSError:
            if running:
                run('/usr/bin/open', '-gj', TARGET)
            raise
        remove_stage = False
        try:
            validate(TARGET, revision)
            if check_memory or check_tray:
                log_dir = Path.home() / 'Library/Logs' / IDENTIFIER
                log_dir.mkdir(parents=True, exist_ok=True)
                with tempfile.NamedTemporaryFile(prefix='window-', suffix='.log', dir=log_dir,
                                                 delete=False) as report:
                    print(f'Window state log: {report.name}', flush=True)
                flags = ['--memory-check'] if check_memory else []
                if check_tray:
                    flags.append('--check-tray')
                run('/usr/bin/open', '-g' if check_memory else '-gj', '--stdout', report.name, TARGET, '--args', *flags)
            else:
                run('/usr/bin/open', '-gj', TARGET)
            deadline = time.monotonic() + 12
            while not installed_pids() and time.monotonic() < deadline:
                time.sleep(0.2)
            started = installed_pids()
            if not started:
                raise RuntimeError('The updated app did not start.')
            time.sleep(8)
            if check_tray:
                if 'tray-check removed=true restored=true' not in Path(report.name).read_text():
                    raise RuntimeError('Menu bar recovery test failed.')
                print('Verified macOS menu bar item recovery.')
            if not started.intersection(installed_pids()):
                raise RuntimeError('The updated app exited at startup.')
        except BaseException:
            try:
                stop_installed()
            finally:
                exchange()
                remove_stage = True
            if running:
                run('/usr/bin/open', '-gj', TARGET)
            raise
        remove_stage = True
    finally:
        if remove_stage:
            shutil.rmtree(folder)
        else:
            print(f'Automatic rollback failed. Original app retained in {folder}.')
    print(f'Installed {TARGET} from {revision}.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--install', action='store_true')
    parser.add_argument('--check-memory', action='store_true',
                        help='After installation, record six window state samples over 115 seconds.')
    parser.add_argument('--check-tray', action='store_true',
                        help='Test native menu bar item removal and recovery once during startup.')
    args = parser.parse_args()
    if args.check_tray and not args.install:
        parser.error('--check-tray requires --install')
    if args.check_memory and not args.install:
        parser.error('--check-memory requires --install')
    if platform.system() != 'Darwin' or platform.machine() != 'arm64':
        parser.error('Build this preview on the target Apple Silicon Mac.')
    # Tauri uses Apple's recursive xattr during signing. A Python package of the
    # same name can precede it in the login PATH and lacks the recursive flag.
    os.environ['PATH'] = '/usr/bin:/bin:' + os.environ['PATH']
    os.environ.update(LC_ALL='en_US.UTF-8', MACOSX_DEPLOYMENT_TARGET='12.0',
                      CARGO_PROFILE_RELEASE_LTO='thin', CARGO_PROFILE_RELEASE_CODEGEN_UNITS='1',
                      CARGO_PROFILE_RELEASE_OPT_LEVEL='s', CARGO_PROFILE_RELEASE_STRIP='symbols')
    os.environ.setdefault('CARGO_BUILD_JOBS', '2')
    if output('git', 'status', '--porcelain'):
        parser.error('Use a separate clean checkout.')
    run('git', 'fetch', '--no-tags', 'origin')
    run('git', 'pull', '--ff-only')
    revision = synced_revision()
    run('npm', 'ci', '--no-audit', '--no-fund')
    run('node', '--test', 'scripts/memory.test.mjs')
    run('cargo', 'metadata', '--locked', '--format-version', '1', '--filter-platform', ARCH,
        '--manifest-path', 'src-tauri/Cargo.toml', stdout=subprocess.DEVNULL)
    # Only disable production updater artifact generation for this local build.
    # The installed client's update verification and login data remain intact.
    run('npm', 'run', 'build', '--', '--ci', '--target', ARCH, '--bundles', 'app',
        '--config', '{"bundle":{"createUpdaterArtifacts":false}}')
    run('/usr/bin/plutil', '-replace', 'YunweiMemoryRevision', '-string', revision,
        SOURCE / 'Contents/Info.plist')
    run('/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', SOURCE)
    validate(SOURCE, revision)
    if args.install:
        install(revision, args.check_memory, args.check_tray)


if __name__ == '__main__':
    main()
