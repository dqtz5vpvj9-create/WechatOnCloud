"""Maintain the isolated file screen alongside its existing WeChat container."""
import hashlib
import json
import os
import subprocess
import sys
import time

instance = os.environ.get('WOC_FILE_SCREEN_INSTANCE', 'ad22dcbaa6')
if len(instance) < 6 or not all(c in '0123456789abcdef' for c in instance):
    raise SystemExit('invalid instance id')
parent = 'woc-wx-' + instance
sidecar = 'woc-files-' + instance
image = os.environ.get('WOC_FILE_SCREEN_IMAGE', 'weflow-local/file-screen:on-demand-20261130')
nginx = os.path.join(os.path.dirname(os.path.realpath(__file__)), 'nginx.conf')
marker = 'woc.file-screen.instance'

_last_synced = None


def docker(*args, check=True):
    return subprocess.run(['docker', *args], capture_output=True, text=True, check=check)


def inspect(name):
    result = docker('inspect', name, check=False)
    return json.loads(result.stdout)[0] if result.returncode == 0 else None


def file_sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        h.update(f.read())
    return h.hexdigest()


def sync_nginx():
    docker('cp', nginx, parent + ':/tmp/woc-file-screen-nginx.conf')
    script = r'''set -eu
src=/tmp/woc-file-screen-nginx.conf
dst=/etc/nginx/conf.d/woc-file-screen.conf
if [ -f "$dst" ] && cmp -s "$src" "$dst"; then exit 0; fi
backup=/tmp/woc-file-screen-nginx-previous.conf
if [ -f "$dst" ]; then cp "$dst" "$backup"; else rm -f "$backup"; fi
cp "$src" "$dst"
if nginx -t >/dev/null 2>&1; then nginx -s reload; else
  if [ -f "$backup" ]; then cp "$backup" "$dst"; else rm -f "$dst"; fi
  exit 1
fi'''
    docker('exec', '-u', 'root', parent, 'sh', '-c', script)


def reconcile():
    global _last_synced
    main = inspect(parent)
    current = inspect(sidecar)
    if current and (current['Config'].get('Labels') or {}).get(marker) != instance:
        raise RuntimeError('file screen container name is already in use')
    if not main or not main['State']['Running']:
        if current:
            docker('rm', '-f', sidecar)
        _last_synced = None
        return
    recreated = False
    if current:
        labels = current['Config'].get('Labels') or {}
        if (
            labels.get('woc.file-screen.parent') != main['Id']
            or labels.get('woc.file-screen.started') != main['State']['StartedAt']
            or current['Config'].get('Image') != image
            or not current['State']['Running']
        ):
            docker('rm', '-f', sidecar)
            current = None
    if not current:
        owner = docker('exec', parent, 'stat', '-c', '%u:%g', '/config').stdout.strip()
        if owner != '1000:1000':
            raise RuntimeError('unsupported config ownership')
        docker('run', '-d', '--name', sidecar, '--network', 'container:' + parent, '--volumes-from', parent,
               '--user', owner, '--label', marker + '=' + instance, '--label', 'woc.file-screen.parent=' + main['Id'],
               '--label', 'woc.file-screen.started=' + main['State']['StartedAt'], image)
        recreated = True
    state_key = (main['Id'], main['State']['StartedAt'], file_sha256(nginx))
    if recreated or _last_synced != state_key:
        sync_nginx()
        _last_synced = state_key


if __name__ == '__main__':
    if '--once' in sys.argv:
        reconcile()
    else:
        while True:
            try:
                reconcile()
            except Exception as exc:
                _last_synced = None
                print('file screen supervisor:', type(exc).__name__, str(exc)[:200], file=sys.stderr, flush=True)
            time.sleep(10)
