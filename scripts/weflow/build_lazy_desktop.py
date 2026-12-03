"""Build a Linux 6.3.1 archive with an optional API-only startup.

Preserve vendor resources and local fixes. Refuse unknown startup sequences.
"""
import hashlib
import json
from pathlib import Path
import shutil
import struct
import sys


def replace_once(text, old, new):
    if text.count(old) != 1:
        raise ValueError('Unexpected WeFlow build: ' + old[:64])
    return text.replace(old, new)


def transform(text):
    text = replace_once(text, 'i=n&&e3();i||(c3()', '''i=n&&e3();
const wocLazy=n&&process.platform==="linux"&&process.env.WOC_WEFLOW_LAZY_UI==="1";
function wocShowWindow(){
    if(!P3||P3.isDestroyed()) P3=o3();
    else {P3.show();P3.focus()}
}
wocLazy||i||(c3()''')
    text = replace_once(text, 'Q4(),P3=o3({autoShow:!1});',
                        'Q4(),P3=wocLazy?null:o3({autoShow:!1});')
    a = text.index('if(l3(70,`正在准备主窗口')
    b = text.index('_M.start(),VV.start()', a)
    original = text[a+3:b-1]
    return text[:a]+'''if(wocLazy){
    const fs=require("node:fs");
    const timer=setInterval(()=>{
        if(!fs.existsSync("/tmp/woc-weflow-consumer-desktop"))return;
        wocShowWindow();
        clearInterval(timer);
    },300);
    timer.unref();
    if(b4)b4.on("click",wocShowWindow);
}else{'''+original+'}if('+text[b:]


def build(source, output):
    with source.open('rb') as src:
        _, header_len, _, json_len = struct.unpack('<4I', src.read(16))
        header = json.loads(src.read(json_len))
        data_start = 8 + header_len
        entry = header['files']['dist-electron']['files']['main.js']
        src.seek(data_start + int(entry['offset']))
        script = transform(src.read(entry['size']).decode()).encode()
        entry['offset'] = str(source.stat().st_size-data_start)
        entry['size'] = len(script)
        if 'integrity' in entry:
            integrity = entry['integrity']
            assert integrity['algorithm'] == 'SHA256'
            block = integrity['blockSize']
            integrity['hash'] = hashlib.sha256(script).hexdigest()
            integrity['blocks'] = [hashlib.sha256(script[i:i+block]).hexdigest()
                                   for i in range(0,len(script),block)]
        encoded = json.dumps(header,separators=(',',':'),ensure_ascii=False).encode()
        padded = (len(encoded)+3)//4*4
        with output.open('xb') as out:
            out.write(struct.pack('<4I',4,8+padded,4+padded,len(encoded)))
            out.write(encoded)
            out.write(bytes(padded-len(encoded)))
            src.seek(data_start)
            shutil.copyfileobj(src,out,1024*1024)
            out.write(script)


if __name__ == '__main__':
    build(Path(sys.argv[1]),Path(sys.argv[2]))
