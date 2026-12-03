"""Read file names from X11's active drag selection; never read file data."""
import ctypes as c
import json
import os
import select
import sys
import time
from urllib.parse import unquote, urlsplit

x = c.CDLL('libX11.so.6')
P, U, I = c.c_void_p, c.c_ulong, c.c_int
x.XOpenDisplay.argtypes = [c.c_char_p]; x.XOpenDisplay.restype = P
x.XDefaultRootWindow.argtypes = [P]; x.XDefaultRootWindow.restype = U
x.XInternAtom.argtypes = [P, c.c_char_p, I]; x.XInternAtom.restype = U
x.XCreateSimpleWindow.argtypes = [P, U, I, I, c.c_uint, c.c_uint, c.c_uint, U, U]; x.XCreateSimpleWindow.restype = U
x.XGetSelectionOwner.argtypes = [P, U]; x.XGetSelectionOwner.restype = U
x.XConvertSelection.argtypes = [P, U, U, U, U, U]
x.XFlush.argtypes = [P]; x.XPending.argtypes = [P]; x.XNextEvent.argtypes = [P, P]
x.XGetWindowProperty.argtypes = [P, U, U, c.c_long, c.c_long, I, U, c.POINTER(U), c.POINTER(I), c.POINTER(U), c.POINTER(U), c.POINTER(P)]
x.XFree.argtypes = [P]

display = x.XOpenDisplay(None)
if not display: raise SystemExit('display unavailable')
root = x.XDefaultRootWindow(display)
window = x.XCreateSimpleWindow(display, root, 0, 0, 1, 1, 0, 0, 0)
selection = x.XInternAtom(display, b'XdndSelection', 0)
target = x.XInternAtom(display, b'text/uri-list', 0)
prop = x.XInternAtom(display, b'WOC_FILE_DRAG', 0)
owner = 0
pending = False
last_heartbeat = time.monotonic()
print(json.dumps({'type': 'ready'}), flush=True)
while True:
    current = x.XGetSelectionOwner(display, selection)
    if current != owner:
        owner = current
        pending = bool(owner)
        if owner:
            x.XConvertSelection(display, selection, target, prop, window, 0)
            x.XFlush(display)
        else:
            print(json.dumps({'type': 'end'}), flush=True)
    while x.XPending(display):
        event = (c.c_long * 24)()
        x.XNextEvent(display, c.byref(event))
        if event[0] & 0xffffffff != 31 or not pending: continue
        pending = False
        typ, fmt, count, after, data = U(), I(), U(), U(), P()
        x.XGetWindowProperty(display, window, prop, 0, 65536, 1, 0, c.byref(typ), c.byref(fmt), c.byref(count), c.byref(after), c.byref(data))
        if not data.value: continue
        try:
            text = c.string_at(data, count.value).decode('utf-8', 'replace') if fmt.value == 8 and not after.value else ''
        finally: x.XFree(data)
        paths = []
        for line in text.splitlines():
            uri = urlsplit(line.strip())
            if uri.scheme != 'file' or uri.netloc not in ('', 'localhost'): continue
            path = os.path.realpath(unquote(uri.path))
            if path.startswith('/config/') and (os.path.isfile(path) or os.path.isdir(path)):
                paths.append({'path': path, 'name': os.path.basename(path), 'directory': os.path.isdir(path)})
            if len(paths) == 50: break
        if paths: print(json.dumps({'type': 'files', 'paths': paths}, ensure_ascii=False), flush=True)
    readable = select.select([sys.stdin], [], [], 0.05)[0]
    if readable and not os.read(sys.stdin.fileno(), 1): break
    if time.monotonic() - last_heartbeat >= 15:
        print(json.dumps({'type': 'keepalive'}), flush=True)
        last_heartbeat = time.monotonic()
