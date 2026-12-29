import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tools import build_dict as bd


class BuildDictionaryTests(unittest.TestCase):
    def test_child_stderr_is_inherited_and_stdout_is_parsed(self):
        data = {"zh": {"hello": "你好"}, "en": {"hello": "Hello"}}
        with patch.object(bd.subprocess, "run", return_value=subprocess.CompletedProcess(
            [], 0, stdout=json.dumps(data)
        )) as run:
            self.assertEqual(bd.load_studio(), data)
        self.assertEqual(run.call_args.kwargs["stdout"], subprocess.PIPE)
        self.assertNotIn("stderr", run.call_args.kwargs)
        self.assertTrue(run.call_args.kwargs["check"])
        self.assertGreater(run.call_args.kwargs["timeout"], 0)

    def test_nonzero_child_exit_fails_and_keeps_stderr_visible(self):
        with patch.object(bd.subprocess, "run", side_effect=subprocess.CalledProcessError(1, ["node"])):
            with self.assertRaises(subprocess.CalledProcessError):
                bd.load_studio()

    def test_invalid_or_empty_locales_fail(self):
        for output in ("not json", "{}", '{"en":{},"zh":{}}', '{"en":{"x":"Hello"},"zh":{"y":"你好"}}'):
            with self.subTest(output=output), patch.object(
                bd.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, stdout=output)
            ):
                with self.assertRaises(RuntimeError):
                    bd.load_studio()

    def test_failed_extraction_leaves_all_generated_files_untouched(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            (root / "src").mkdir()
            paths = [root / "src" / name for name in (
                "dict.js", "i18n-ru.js", "overrides.js", "hints-data.js"
            )]
            for p in paths:
                p.write_bytes(b"known good")
            bundles = [{"navigation": {"x": "你好"}}, {"navigation": {"x": "Hello"}}]
            with patch.object(bd, "ROOT", root), patch.object(
                bd, "get", return_value='<script src="https://example.test/index__abc.js">'
            ), patch.object(bd, "extract_bundles", return_value=bundles), patch.object(
                bd, "load_studio", side_effect=RuntimeError("Studio failed")
            ):
                with self.assertRaisesRegex(RuntimeError, "Studio failed"):
                    bd.main()
            self.assertEqual([p.read_bytes() for p in paths], [b"known good"] * 4)

    def test_shrink_guard_and_unchanged_output(self):
        with self.assertRaisesRegex(RuntimeError, "Refusing dictionary shrink"):
            bd.guard_count("studio", 74, 100)
        bd.guard_count("studio", 75, 100)
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "dict.js"
            content = bd.render("// generated", "__HYRU_DICT", {"exact": {"你好": "Hello"}})
            bd.write_outputs({path: content})
            before = path.stat().st_mtime_ns
            bd.write_outputs({path: content})
            self.assertEqual(path.stat().st_mtime_ns, before)
            self.assertEqual(bd.previous_data(path, "__HYRU_DICT")["exact"]["你好"], "Hello")


if __name__ == "__main__":
    unittest.main()
