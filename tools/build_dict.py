#!/usr/bin/env python3
"""Собирает словарь zh -> en из бандла сайта + ручного словаря.

Запуск: python3 tools/build_dict.py   (качает актуальный index.js с сайта)
Результат: src/dict.js
"""
import json
import re
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SITE = "https://3d.hunyuan.tencent.com/"
CJK = re.compile(r"[\u4e00-\u9fff]")
UA = {"User-Agent": "Mozilla/5.0"}


def get(url):
    return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60).read().decode("utf-8")


def flat(d, p=""):
    out = {}
    for k, v in d.items():
        if isinstance(v, dict):
            out.update(flat(v, p + k + "."))
        else:
            out[p + k] = v
    return out


def extract_bundles(js):
    found = []
    for m in re.finditer(r"JSON\.parse\('((?:[^'\\]|\\.)*)'\)", js):
        # снимаем экранирование JS-строки ('...'), затем это обычный JSON
        raw = m.group(1).encode("utf-8").decode("unicode_escape").encode("latin1").decode("utf-8")
        try:
            d = json.loads(raw)
        except Exception:
            continue
        if isinstance(d, dict) and {"common", "navigation", "creation"} <= set(d):
            found.append(d)
    return found


def load_studio():
    # Keep stdout machine-readable but inherit stderr so CI sees the actual Node error.
    result = subprocess.run(
        ["node", str(ROOT / "tools/extract_studio.mjs")],
        stdout=subprocess.PIPE, text=True, encoding="utf-8", check=True, timeout=180,
    )
    try:
        studio = json.loads(result.stdout)
    except json.JSONDecodeError as exc:
        raise RuntimeError("Studio extractor did not return valid JSON") from exc
    if not isinstance(studio, dict) or any(
        not isinstance(studio.get(lang), dict) or not studio[lang] for lang in ("en", "zh")
    ):
        raise RuntimeError("Studio extractor returned missing or empty locales")
    zh, en = flat(studio["zh"]), flat(studio["en"])
    if not any(
        isinstance(value, str) and CJK.search(value)
        and isinstance(en.get(key), str) and en[key].strip() and en[key] != value
        for key, value in zh.items()
    ):
        raise RuntimeError("Studio extractor returned no matching Chinese/English strings")
    return studio


def render(comment, variable, data):
    return comment + "\nwindow." + variable + " = " + json.dumps(
        data, ensure_ascii=False, indent=0
    ) + ";\n"


def previous_data(path, variable):
    if not path.exists():
        return {}
    content = path.read_text("utf-8")
    prefix = "window." + variable + " = "
    if prefix not in content:
        raise RuntimeError(f"Unexpected generated file format: {path.name}")
    return json.loads(content.split(prefix, 1)[1].strip().removesuffix(";"))


def guard_count(label, current, previous):
    # A dramatic loss usually indicates upstream parsing trouble, not a genuine translation update.
    if previous >= 20 and current * 4 < previous * 3:
        raise RuntimeError(f"Refusing dictionary shrink: {label}: {previous} -> {current} (review upstream manually)")


def write_outputs(outputs):
    # Prepare each file in its own directory, then replace only after all generation/validation succeeds.
    staged = []
    try:
        for path, content in outputs.items():
            if path.exists() and path.read_text("utf-8") == content:
                continue
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=path.parent, delete=False
            ) as file:
                temp = Path(file.name)
                staged.append((temp, path))
                file.write(content)
            temp.chmod(path.stat().st_mode & 0o777 if path.exists() else 0o644)
        for temp, path in staged:
            temp.replace(path)
    finally:
        for temp, _ in staged:
            temp.unlink(missing_ok=True)


def main():
    html = get(SITE)
    m = re.search(r'src="([^"]*/index__\w+\.js)"', html)
    if not m:
        sys.exit("index.js not found on the page")
    bundles = extract_bundles(get(m.group(1)))
    zh = next(b for b in bundles if CJK.search(json.dumps(b["navigation"], ensure_ascii=False)))
    en = next(b for b in bundles if b is not zh)
    # Extract both apps before generating or writing any files.
    studio = load_studio()
    outputs = {}
    ov_path = ROOT / "tools/overrides_en.json"
    ov = json.loads(ov_path.read_text("utf-8")) if ov_path.exists() else {}
    outputs[ROOT / "src/overrides.js"] = render(
        "// Сгенерировано tools/build_dict.py из tools/overrides_en.json",
        "__HYRU_OVERRIDES", ov,
    )

    # подсказки: {label: {ru: {d, r}, en: {d, r}}}
    hints = {}
    for lang in ("ru", "en"):
        for k, v in json.loads((ROOT / f"tools/hints_{lang}.json").read_text("utf-8")).items():
            hints.setdefault(k, {})[lang] = {kk: vv for kk, vv in v.items() if vv}
    pairs = [(flat(zh), {**flat(en), **ov.get("main", {})})]

    # приложение /studio — отдельная сборка, наборы — объектные литералы
    pairs.append((flat(studio["zh"]), {**flat(studio["en"]), **ov.get("studio", {})}))

    exact, patterns = {}, []
    for fz, fe in pairs:
        for key, zv in fz.items():
            ev = fe.get(key)
            if not isinstance(zv, str) or not isinstance(ev, str) or not CJK.search(zv):
                continue
            if "{{" in zv:
                patterns.append([zv, ev])
            else:
                exact.setdefault(zv.strip(), ev.strip())

    # extra — авто-выжимка из захардкоженных строк, manual — ручные правки (имеют приоритет)
    manual = json.loads((ROOT / "tools/extra_zh_en.json").read_text("utf-8"))
    manual.update(json.loads((ROOT / "tools/manual_zh_en.json").read_text("utf-8")))
    for zv, ev in manual.items():
        (patterns.append([zv, ev]) if "{{" in zv else exact.__setitem__(zv.strip(), ev.strip()))

    out = ROOT / "src/dict.js"
    prior_dict = previous_data(out, "__HYRU_DICT")
    guard_count("exact", len(exact), len(prior_dict.get("exact", {})))
    guard_count("patterns", len(patterns), len(prior_dict.get("patterns", [])))
    outputs[out] = render(
        "// Сгенерировано tools/build_dict.py — не редактировать вручную",
        "__HYRU_DICT", {"exact": exact, "patterns": patterns},
    )

    # Russian UI: tools/i18n_ru.json = {main: {key: ru}, studio: {key: ru}, dict: {zh: ru}, patterns: [[zh, ru]]}
    ru_path = ROOT / "tools/i18n_ru.json"
    ru = json.loads(ru_path.read_text("utf-8")) if ru_path.exists() else {}
    en2ru = {}
    out_ru = {"main": {}, "studio": {}, "exact": {}, "patterns": []}
    for app, (fz, fe) in zip(("main", "studio"), pairs):
        for key, rv in ru.get(app, {}).items():
            ev = fe.get(key)
            if isinstance(ev, str) and isinstance(rv, str) and rv.strip():
                out_ru[app][key] = rv
                en2ru.setdefault(ev.strip(), rv.strip())
    for zv, rv in ru.get("dict", {}).items():
        if zv in exact and rv.strip():
            out_ru["exact"][zv] = rv
            en2ru.setdefault(exact[zv], rv.strip())
    known = {zv for zv, _ in patterns}
    out_ru["patterns"] = [[zv, rv] for zv, rv in ru.get("patterns", []) if zv in known]
    ru_out = ROOT / "src/i18n-ru.js"
    prior_ru = previous_data(ru_out, "__HYRU_RU")
    for section in ("main", "studio", "exact", "patterns"):
        guard_count("ru." + section, len(out_ru[section]), len(prior_ru.get(section, [])))
    outputs[ru_out] = render(
        "// Сгенерировано tools/build_dict.py из tools/i18n_ru.json",
        "__HYRU_RU", out_ru,
    )

    # подсказки ищутся и по русской надписи (alt) — для русского интерфейса
    for label, h in hints.items():
        if en2ru.get(label):
            h["alt"] = en2ru[label]
    outputs[ROOT / "src/hints-data.js"] = render(
        "// Сгенерировано tools/build_dict.py из tools/hints_{ru,en}.json",
        "__HYRU_HINTS", hints,
    )
    write_outputs(outputs)
    print(f"exact={len(exact)} patterns={len(patterns)} -> {out}")
    print("ru: " + ", ".join(f"{k}={len(v)}" for k, v in out_ru.items()))
    print(f"hints={len(hints)} with ru label={sum('alt' in h for h in hints.values())}")


if __name__ == "__main__":
    main()
