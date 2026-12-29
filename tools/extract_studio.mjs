// Extract data from Studio's public JS bundles without executing downloaded code.
// stdout is reserved for the JSON {en, zh}; diagnostics go to stderr.
import { parse } from "acorn";
import { pathToFileURL } from "node:url";

const PAGE = "https://3d.hunyuan.tencent.com/studio/creation/concept";
const CJK = /[\u3400-\u9fff]/u;
const TIMEOUT = 15_000;
const MAX_BUNDLES = 12;

function attributes(tag) {
  const result = {};
  for (const match of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    result[match[1].toLowerCase()] = (match[2] ?? match[3] ?? match[4]).replace(/&amp;/g, "&");
  }
  return result;
}

export function bundleUrls(html, pageUrl) {
  const entries = [];
  for (const match of html.matchAll(/<(script|link)\b[^>]*>/gi)) {
    const a = attributes(match[0]);
    const script = match[1].toLowerCase() === "script";
    if (!script && !a.rel?.toLowerCase().split(/\s+/).includes("modulepreload")) continue;
    const value = script ? a.src : a.href;
    if (!value) continue;
    const url = new URL(value, pageUrl);
    if (!["http:", "https:"].includes(url.protocol) || !/\.m?js$/i.test(url.pathname)) continue;
    const priority = script && a.type?.toLowerCase() === "module" ? 0
      : script && /\/(?:main|index)[-_.]/i.test(url.pathname) ? 1
      : script ? 2 : 3;
    entries.push({ url: url.href, priority });
  }
  return [...new Set(entries.sort((a, b) => a.priority - b.priority).map(x => x.url))];
}

function keyOf(property) {
  if (property.type !== "Property" || property.kind !== "init" || property.method) return undefined;
  if (!property.computed && property.key.type === "Identifier") return property.key.name;
  if (property.key.type === "Literal" && ["string", "number"].includes(typeof property.key.value)) {
    return String(property.key.value);
  }
  return undefined;
}

function readData(node, bindings, active = new Set()) {
  if (!node) throw new Error("Missing static translation value");
  switch (node.type) {
    case "Identifier": {
      const defs = bindings.get(node.name);
      if (defs?.length !== 1 || active.has(node.name)) {
        throw new Error("Unresolved, ambiguous or cyclic translation binding: " + node.name);
      }
      active.add(node.name);
      try { return readData(defs[0], bindings, active); }
      finally { active.delete(node.name); }
    }
    case "Literal":
      if (node.value === null || ["string", "boolean", "number"].includes(typeof node.value)) return node.value;
      break;
    case "TemplateLiteral":
      if (node.expressions.length === 0) return node.quasis[0].value.cooked;
      break;
    case "UnaryExpression":
      if (node.operator === "-" && node.argument.type === "Literal" && typeof node.argument.value === "number") {
        return -node.argument.value;
      }
      break;
    case "ObjectExpression": {
      const result = Object.create(null);
      for (const prop of node.properties) {
        const key = keyOf(prop);
        if (key === undefined) throw new Error("Unsupported translation property: " + prop.type);
        if (Object.hasOwn(result, key)) throw new Error("Duplicate translation property: " + key);
        result[key] = readData(prop.value, bindings, active);
      }
      return result;
    }
    case "ArrayExpression":
      return node.elements.map(element => readData(element, bindings, active));
  }
  throw new Error("Non-static translation expression: " + node.type);
}

function collectPairs(zh, en) {
  let total = 0;
  let translated = 0;
  const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!object(zh) || !object(en)) throw new Error("Both locales must be objects");
  function visit(z, e) {
    if (object(z) && object(e)) {
      for (const k of Object.keys(z)) if (Object.hasOwn(e, k)) visit(z[k], e[k]);
    } else if (typeof z === "string" && typeof e === "string" && z.trim() && e.trim()) {
      total++;
      if (CJK.test(z) && z !== e) translated++;
    }
  }
  visit(zh, en);
  if (!total || !translated) throw new Error("No matching Chinese/English translation strings");
  return { total, translated };
}

export function extractStudio(source) {
  if (!source.includes("resources") || !source.includes("translation")) {
    throw new Error("i18n resource markers not found");
  }
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  // Resolve only direct module-level declarations. Never evaluate remote code.
  const bindings = new Map();
  for (const statement of ast.body) {
    const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const d of declaration.declarations) {
      if (d.id.type !== "Identifier" || !d.init) continue;
      const defs = bindings.get(d.id.name) ?? [];
      defs.push(d.init);
      bindings.set(d.id.name, defs);
    }
  }
  const stack = [ast];
  const found = [];
  const rejected = [];
  while (stack.length) {
    const node = stack.pop();
    if (node.type === "Property" && keyOf(node) === "resources") {
      try {
        const resources = readData(node.value, bindings);
        const en = resources?.en?.translation;
        const zh = resources?.zh?.translation;
        const stats = collectPairs(zh, en);
        found.push({ en, zh, ...stats });
      } catch (error) {
        rejected.push(error.message);
      }
    }
    for (const val of Object.values(node)) {
      if (Array.isArray(val)) {
        for (const child of val) if (child?.type) stack.push(child);
      } else if (val?.type) {
        stack.push(val);
      }
    }
  }
  if (found.length !== 1) {
    throw new Error(found.length ? "Ambiguous i18n resources: " + found.length
      : "i18n resources not found or invalid" + (rejected.length ? ": " + rejected.slice(0, 3).join("; ") : ""));
  }
  const { en, zh } = found[0];
  return { en, zh };
}

async function fetchText(url, fetcher) {
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetcher(url, {
        signal: AbortSignal.timeout(TIMEOUT),
        headers: { "User-Agent": "Mozilla/5.0", Accept: "*/*" },
      });
      if (!response.ok) {
        const error = new Error("HTTP " + response.status + " for " + url);
        if (!(response.status === 408 || response.status === 429 || response.status >= 500)) throw Object.assign(error, { permanent: true });
        throw error;
      }
      return { text: await response.text(), url: response.url || url };
    } catch (error) {
      last = error;
      if (error.permanent || attempt === 3) break;
      await new Promise(resolve => setTimeout(resolve, 300 * attempt));
    }
  }
  throw new Error("Fetch failed for " + url + ": " + last.message + (last.cause ? " (" + last.cause.message + ")" : ""));
}

export async function loadStudio({ page = PAGE, fetcher = fetch } = {}) {
  const html = await fetchText(page, fetcher);
  const candidates = bundleUrls(html.text, html.url);
  if (!candidates.length) throw new Error("No JS entry scripts found on Studio page: " + html.url);
  const errors = [];
  for (const url of candidates.slice(0, MAX_BUNDLES)) {
    try {
      const bundle = await fetchText(url, fetcher);
      const data = extractStudio(bundle.text);
      console.error("Studio translations extracted from " + bundle.url);
      return data;
    } catch (error) {
      errors.push(url + ": " + error.message);
    }
  }
  throw new Error("Studio translations not extracted from " + Math.min(candidates.length, MAX_BUNDLES)
    + " candidate bundle(s):\n" + errors.join("\n"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(JSON.stringify(await loadStudio()));
  } catch (error) {
    console.error("Studio extraction failed: " + error.message);
    process.exitCode = 1;
  }
}
