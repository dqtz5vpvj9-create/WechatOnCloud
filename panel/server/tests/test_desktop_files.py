import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile


source = (Path(__file__).resolve().parents[1] / 'src' / 'desktop-files.ts').read_text(encoding='utf-8')
program = source.split('String.raw`', 1)[1].rsplit('`;', 1)[0]


class DesktopFilesTest(unittest.TestCase):
    def test_nested_files_zip_and_symlink_boundaries(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            root = base / 'Desktop'
            folder = root / '导出结果' / '私聊'
            folder.mkdir(parents=True)
            (folder / '聊天.json').write_text('{"messages":[]}', encoding='utf-8')
            (folder / '媒体').mkdir()
            (folder / '媒体' / '图.png').write_bytes(b'png-data')
            (base / 'secret.txt').write_text('secret', encoding='utf-8')
            (root / 'escape').symlink_to(base, target_is_directory=True)
            (folder / 'secret-link').symlink_to(base / 'secret.txt')
            def run(mode, path, ok=True):
                result = subprocess.run([sys.executable, '-c', program, str(root), mode, path], capture_output=True)
                self.assertEqual(result.returncode == 0, ok, result.stderr.decode(errors='replace'))
                return result.stdout
            entries = json.loads(run('list', ''))
            self.assertEqual([(x['name'], x['kind']) for x in entries], [('导出结果', 'directory')])
            entries = json.loads(run('list', '导出结果/私聊'))
            self.assertEqual({x['name'] for x in entries}, {'聊天.json', '媒体'})
            self.assertEqual(run('read', '导出结果/私聊/聊天.json'), b'{"messages":[]}')
            self.assertEqual(int(run('stat', '导出结果/私聊/聊天.json')), len(b'{"messages":[]}'))
            for path in ('../secret.txt', 'escape/secret.txt', '导出结果/私聊/secret-link', '/etc/passwd'):
                run('read', path, False)
            run('list', 'escape', False)
            with zipfile.ZipFile(io.BytesIO(run('zip', '导出结果'))) as archive:
                self.assertEqual(archive.testzip(), None)
                self.assertEqual(archive.read('导出结果/私聊/聊天.json'), b'{"messages":[]}')
                self.assertEqual(archive.read('导出结果/私聊/媒体/图.png'), b'png-data')
                self.assertFalse(any('secret' in name for name in archive.namelist()))


if __name__ == '__main__':
    unittest.main()
