import { test } from "node:test";
import assert from "node:assert/strict";
import { bundleUrls, extractStudio, loadStudio } from "../extract_studio.mjs";

const page = "https://3d.hunyuan.tencent.com/studio/creation/concept";
const legacy = 'const E={common:{hello:"Hello",braces:"literal { }",nested:"say \\"hi\\""}}; i.init({resources:{en:{translation:E},zh:{translation:{common:{hello:"你好",braces:"括号 { }",nested:"引号"}}}}});';
const reordered = 'const Z={common:{hello:"你好"}},E={common:{hello:"Hello"}}; i.init({"resources":{"zh":{"translation":Z},"en":{"translation":E}}});';
const inline = 'i.init({ resources: { en: { translation: { hello: "Hello" } }, zh: { translation: { hello: "你好" } } } });';

test("legacy index, current main and future entry names are discovered without hash assumptions", () => {
  for (const name of ["index-old.js", "main-CKaW8FTZ.js", "app.next.v2.mjs"]) {
    assert.deepEqual(bundleUrls("<script type='module' src='//cdn.example/assets/" + name + "?v=1'></script>", page), ["https://cdn.example/assets/" + name + "?v=1"]);
  }
  assert.deepEqual(bundleUrls('<link rel="modulepreload" href="/assets/chunk.js"><script src="../app.js" type="module"></script><script src="/other.js"></script>', page), [
    "https://3d.hunyuan.tencent.com/studio/app.js",
    "https://3d.hunyuan.tencent.com/other.js",
    "https://3d.hunyuan.tencent.com/assets/chunk.js",
  ]);
});

test("extract legacy nested literals, escaped quotes and brackets", () => {
  const x = extractStudio(legacy);
  assert.equal(x.en.common.nested, 'say "hi"');
  assert.equal(x.zh.common.braces, "括号 { }");
});

test("extract reversed locales, quoted keys and identifiers", () => {
  const x = extractStudio(reordered);
  assert.equal(x.zh.common.hello, "你好");
  assert.equal(x.en.common.hello, "Hello");
});

test("extract inline locale objects", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(extractStudio(inline))), { en: {hello:"Hello"}, zh:{hello:"你好"} });
});

test("reject non-static expressions without executing them", () => {
  assert.throws(() => extractStudio('i.init({resources:{en:{translation:{hello:evil()}},zh:{translation:{hello:"你好"}}}})'), /Non-static translation expression/);
});

test("reject no matching keys, missing or ambiguous resources", () => {
  assert.throws(() => extractStudio("const x=1"), /markers/);
  assert.throws(() => extractStudio('i.init({resources:{en:{translation:{x:"Hello"}},zh:{translation:{y:"你好"}}}})'), /No matching/);
  assert.throws(() => extractStudio(inline + inline), /Ambiguous/);
});

test("live loader falls back to another discovered script, follows redirects and keeps JSON clean", async () => {
  const seen = [];
  const output = await loadStudio({page, fetcher: async url => {
    seen.push(url);
    if (url === page) return {ok:true, url:"https://cdn.example/new/page", text:async()=>'<script type="module" src="entry.js"></script><link rel="modulepreload" href="lang.js">'};
    if (url.endsWith("entry.js")) return {ok:true, url, text:async()=>"const x=1;"};
    return {ok:true, url, text:async()=>inline};
  }});
  assert.equal(output.en.hello, "Hello");
  assert.deepEqual(seen, [page, "https://cdn.example/new/entry.js", "https://cdn.example/new/lang.js"]);
});

test("HTTP errors and missing script report actionable context", async () => {
  await assert.rejects(loadStudio({page, fetcher: async()=>({ok:false,status:404})}), /HTTP 404.*studio/);
  await assert.rejects(loadStudio({page, fetcher: async()=>({ok:true,url:page,text:async()=>"<html>Moved</html>"})}), /No JS entry scripts/);
  await assert.rejects(loadStudio({page, fetcher: async url=>({ok:true,url,text:async()=>url===page?'<script src="/app.js"></script>':"bad content"})}), /app\.js: i18n resource markers not found/);
});

test("transient HTTP error is retried and a permanent error fails", async () => {
  let tries = 0;
  const x = await loadStudio({page, fetcher: async url => {
    if (url === page && ++tries === 1) return {ok:false,status:503};
    return {ok:true,url,text:async()=>url===page?'<script type="module" src="/entry.js"></script>':inline};
  }});
  assert.equal(tries, 2);
  assert.equal(x.zh.hello, "你好");
});
