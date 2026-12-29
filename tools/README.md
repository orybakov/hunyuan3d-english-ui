# Dictionary maintenance

The Studio bundle is discovered from the live HTML, not a hardcoded filename.
Translation objects are parsed with Acorn and interpreted as static data; do not
execute a downloaded JavaScript bundle. The main site's existing JSON extractor
is separate. The extractor intentionally fails on ambiguous/non-static resources.

Run from the repository root (Node 22, Python 3.12):

```sh
npm ci --prefix tools --ignore-scripts --no-audit --no-fund
node --test tools/tests/extract_studio.test.mjs
python3 -m unittest discover -s tools/tests -p 'test_*.py'
python3 tools/build_dict.py
git diff --stat -- src/
```

Studio diagnostics are written to stderr. Standard output is JSON only. The build
stages generated files after both apps and translation counts have been validated;
it refuses a drop exceeding 25% of previous dictionary/Russian section counts.
If a legitimate upstream deletion crosses that threshold, inspect and approve the
change manually rather than weakening the guard automatically. Edit
`tools/i18n_ru.json` or `tools/overrides_en.json`, not generated files in `src/`.

The weekly workflow runs regression tests before network retrieval and creates
a dictionary PR only on success. Pull requests touching the tooling run offline
tests with read-only permissions.
