"""Unit tests for the InfoPlist.strings parser/updater."""

from __future__ import annotations

import codecs
import plistlib
import unittest

import ipa_fixtures  # noqa: F401  (puts python/ on sys.path)

from ios_cloak.core import parse_strings, update_strings_file

UPDATES = {"CFBundleDisplayName": "New", "CFBundleName": "New"}


class ParseStringsTests(unittest.TestCase):
    def test_comments_bare_keys_and_escapes(self):
        text = (
            "// header\n/* block\n comment */\n"
            'CFBundleName = "A\\tB\\n\\"C\\" \\\\ \\U00e9";\n'
            '"key with spaces"="v" ;\n'
            '"NoSemicolonAtEnd" = "z"'
        )
        self.assertEqual(parse_strings(text), {
            "CFBundleName": 'A\tB\n"C" \\ é',
            "key with spaces": "v",
            "NoSemicolonAtEnd": "z",
        })

    def test_shorthand_and_braces(self):
        self.assertEqual(parse_strings('{ "Hello"; "a" = "b"; }'), {"Hello": "Hello", "a": "b"})

    def test_syntax_errors(self):
        for bad in ('"a" = ', '"a" "b";', '/* never closed', '"a" = "b" "c";'):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                parse_strings(bad)


class UpdateStringsTests(unittest.TestCase):
    def test_text_update_only_existing_keys(self):
        src = '/* c */\n"CFBundleDisplayName" = "Old";\n"Other" = "Keep";\n'.encode()
        out, changed = update_strings_file(src, UPDATES)
        self.assertEqual(changed, ["CFBundleDisplayName"])
        self.assertEqual(out.decode(), '/* c */\n"CFBundleDisplayName" = "New";\n"Other" = "Keep";\n')

    def test_no_matching_keys_returns_original(self):
        src = '"Other" = "Keep";\n'.encode("utf-16")
        out, changed = update_strings_file(src, UPDATES)
        self.assertEqual((out, changed), (src, []))

    def test_shorthand_entry_is_expanded(self):
        out, changed = update_strings_file(b'"CFBundleName";\n', UPDATES)
        self.assertEqual(changed, ["CFBundleName"])
        self.assertEqual(parse_strings(out.decode()), {"CFBundleName": "New"})

    def test_duplicate_keys_all_updated(self):
        src = b'"CFBundleName" = "a";\n"CFBundleName" = "b";\n'
        out, _ = update_strings_file(src, UPDATES)
        self.assertEqual(out, b'"CFBundleName" = "New";\n"CFBundleName" = "New";\n')

    def test_special_characters_escaped(self):
        value = 'Quote " Backslash \\ Newline \n Tab \t Emoji 🎉'
        out, _ = update_strings_file(b'"CFBundleName" = "x";', {"CFBundleName": value})
        self.assertEqual(parse_strings(out.decode()), {"CFBundleName": value})

    def test_utf8_bom_preserved(self):
        src = codecs.BOM_UTF8 + '"CFBundleName" = "x";'.encode()
        out, _ = update_strings_file(src, UPDATES)
        self.assertEqual(out, codecs.BOM_UTF8 + b'"CFBundleName" = "New";')

    def test_utf16_variants_preserved(self):
        text = '"CFBundleName" = "x";\n'
        expected = '"CFBundleName" = "New";\n'
        cases = [
            (codecs.BOM_UTF16_LE + text.encode("utf-16-le"),
             codecs.BOM_UTF16_LE + expected.encode("utf-16-le")),
            (codecs.BOM_UTF16_BE + text.encode("utf-16-be"),
             codecs.BOM_UTF16_BE + expected.encode("utf-16-be")),
            (text.encode("utf-16-le"), expected.encode("utf-16-le")),
            (text.encode("utf-16-be"), expected.encode("utf-16-be")),
        ]
        for src, want in cases:
            with self.subTest(src=src[:4]):
                self.assertEqual(update_strings_file(src, UPDATES)[0], want)

    def test_binary_and_xml_plists_keep_format(self):
        table = {"CFBundleName": "x", "NSCameraUsageDescription": "cam"}
        for fmt, magic in ((plistlib.FMT_BINARY, b"bplist00"), (plistlib.FMT_XML, b"<?xml")):
            with self.subTest(fmt=fmt):
                out, changed = update_strings_file(plistlib.dumps(table, fmt=fmt), UPDATES)
                self.assertTrue(out.startswith(magic))
                self.assertEqual(changed, ["CFBundleName"])
                self.assertEqual(plistlib.loads(out),
                                 {"CFBundleName": "New", "NSCameraUsageDescription": "cam"})


if __name__ == "__main__":
    unittest.main()
