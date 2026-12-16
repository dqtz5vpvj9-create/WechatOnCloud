"""Ownership and footprint tests with synthetic process groups."""
import ctypes
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch


path = Path(__file__).with_name('measure-macos-memory.py')
spec = importlib.util.spec_from_file_location('memory', path)
memory = importlib.util.module_from_spec(spec)
spec.loader.exec_module(memory)


class Ownership(unittest.TestCase):
    rows = {
        10: memory.APP,
        11: '/WebKit/com.apple.WebKit.WebContent',
        12: '/WebKit/com.apple.WebKit.Networking',
        13: '/WebKit/com.apple.WebKit.GPU',
        14: '/WebKit/com.apple.WebKit.WebContent',
        15: '/Other App.app/Contents/MacOS/yunwei',
        16: '/WebKit/com.apple.WebKit.WebContent',
    }

    @staticmethod
    def owner(pid):
        return 10 if pid in (11, 12, 13, 16) else 15

    @staticmethod
    def read(pid, flavor, pointer):
        row = ctypes.cast(pointer, ctypes.POINTER(memory.Usage)).contents
        row.start = 1000 + pid
        row.footprint = pid * 1024
        row.resident = pid * 8192
        return 0

    def sample(self, owner, usage):
        listing = ''.join(f'{pid}  {exe}\n' for pid, exe in self.rows.items())
        with patch.object(memory.subprocess, 'check_output', return_value=listing):
            return memory.sample(owner, usage)

    def test_includes_all_owned_views_and_excludes_other_webkit_processes(self):
        result = self.sample(self.owner, self.read)
        self.assertEqual([10, 11, 12, 13, 16], [p['pid'] for p in result['processes']])
        self.assertEqual((10 + 11 + 12 + 13 + 16) * 1024, result['footprint_bytes'])

    def test_ambiguous_owner_and_empty_browser_group_are_rejected(self):
        with self.assertRaises(RuntimeError):
            memory.select({**self.rows, 17: memory.APP}, self.owner)
        with self.assertRaises(RuntimeError):
            memory.select(self.rows, lambda _: 0)

    def test_owner_change_or_lost_sample_cannot_silently_lower_the_total(self):
        seen = set()

        def reassigned(pid):
            if pid in seen:
                return 15
            seen.add(pid)
            return self.owner(pid)

        with self.assertRaisesRegex(RuntimeError, 'changed'):
            self.sample(reassigned, self.read)
        with self.assertRaisesRegex(RuntimeError, 'Incomplete'):
            self.sample(self.owner, lambda pid, v, p: -1 if pid == 12 else self.read(pid, v, p))


if __name__ == '__main__':
    unittest.main()
