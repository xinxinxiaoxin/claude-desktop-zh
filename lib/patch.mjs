import fs from 'node:fs';
import path from 'node:path';
import { filesBelow, LOCALES, localeValue, fileSha256 } from './common.mjs';
import { readAsar } from './asar.mjs';
import { parseCatalog } from './catalogs.mjs';

const ARRAY = /\[(?:"[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*",?){3,}\]/g;
const NAMES = '{"en-US":{name:"English (United States)",localName:"English (United States)"},';
const ASAR = 'ion-dist.asar';
const DIRECTORY = 'ion-dist';

function hasFrontend(resources) {
  return fs.existsSync(path.join(resources, DIRECTORY, 'i18n', 'en-US.json'))
    || fs.existsSync(path.join(resources, ASAR));
}
export function resourcesAt(source) {
  const root = path.resolve(source);
  const candidates = [path.join(root, 'resources'), path.join(root, 'Contents', 'Resources'), root];
  const resources = candidates.find(hasFrontend);
  if (!resources) throw new Error('No external ion-dist frontend found. This build layout is unsupported.');
  return resources;
}
export function frontendLayout(resources) {
  if (fs.existsSync(path.join(resources, DIRECTORY, 'i18n', 'en-US.json'))) return { kind: 'directory', path: path.join(resources, DIRECTORY) };
  if (fs.existsSync(path.join(resources, ASAR))) return { kind: 'asar', path: path.join(resources, ASAR) };
  throw new Error('No external ion-dist frontend found. This build layout is unsupported.');
}
// Recent packed clients keep English defaults in the UI code. A shipped
// locale still supplies the IDs and ICU parameters, never our fallback text.
function reference(layout, archive, prefix) {
  const key = prefix + 'en-US.json';
  if (!archive) return { messages: parseCatalog(fs.readFileSync(path.join(layout.path, key))), locale: 'en-US' };
  if (archive.entries.has(key)) return { messages: parseCatalog(archive.read(key)), locale: 'en-US' };
  const choices = archive.list(prefix).map(entry => entry.path.slice(prefix.length))
    .filter(name => /^[a-z]{2,3}-[A-Z0-9]{2,3}\.json$/.test(name) && !name.startsWith('zh-')).sort();
  const name = choices.includes('fr-FR.json') ? 'fr-FR.json' : choices[0];
  if (!name) throw new Error('Unsupported frontend: no reference language catalog for ' + prefix);
  return { messages: parseCatalog(archive.read(prefix + name)), locale: name.slice(0, -5) };
}

export function inspectFrontend(source, overrides = new Map()) {
  const resources = resourcesAt(source);
  const layout = frontendLayout(resources);
  const archive = layout.kind === 'asar' ? readAsar(layout.path) : null;
  try {
    const base = reference(layout, archive, 'i18n/');
    const dynamic = reference(layout, archive, 'i18n/dynamic/');
    let targets, targetError;
    try { targets = scanTargets(resources, overrides, archive, Boolean(archive)); }
    catch (error) { targetError = error.message; }
    const app = path.join(resources, 'app.asar');
    return {
      source: path.resolve(source), resources,
      platform: resources.includes(path.sep + 'Contents' + path.sep) ? 'macos' : 'windows',
      frontend: layout.kind, runtimeOnly: Boolean(archive),
      english: base.messages, dynamicEnglish: dynamic.messages,
      referenceLocales: { base: base.locale, dynamic: dynamic.locale },
      targets, targetError,
      asarSHA256: fs.existsSync(app) ? fileSha256(app) : null
    };
  } finally { archive?.close(); }
}

export function discoverPatchTargets(resources, overrides = new Map(), runtimeOnly = false) {
  const layout = frontendLayout(resources);
  const archive = layout.kind === 'asar' ? readAsar(layout.path) : null;
  try { return scanTargets(resources, overrides, archive, runtimeOnly); }
  finally { archive?.close(); }
}

function scanTargets(resources, overrides, archive, runtimeOnly) {
  const runtimes = [], selectors = [];
  // Check every file for duplicate anchors, but decode and retain only matches.
  function check(file, relative, data) {
    const runtime = data.includes('"spa:locale"') && data.includes('meta[name="i18n-catalogs"]');
    const selector = !runtimeOnly && data.includes(NAMES);
    if (!runtime && !selector) return;
    const target = { file, relative, text: data.toString('utf8') };
    if (runtime) runtimes.push(target);
    if (selector) selectors.push(target);
  }
  if (archive) {
    const scratch = Buffer.allocUnsafe(512 * 1024);
    for (const entry of archive.list('assets')) {
      if (!entry.path.endsWith('.js')) continue;
      const relative = path.posix.join(DIRECTORY, entry.path);
      check(null, relative, overrides.get(relative) ?? archive.read(entry.path, scratch));
    }
  } else {
    for (const file of filesBelow(path.join(resources, DIRECTORY, 'assets'))) {
      if (!file.endsWith('.js')) continue;
      const relative = path.relative(resources, file);
      check(file, relative, overrides.get(relative) ?? fs.readFileSync(file));
    }
  }
  if (runtimeOnly && runtimes.length === 1) return { runtime: runtimes[0] };
  if (runtimes.length !== 1 || selectors.length !== 1) throw new Error(`Unsupported frontend: expected one locale runtime and one selector, found ${runtimes.length}/${selectors.length}. No changes applied.`);
  return { runtime: runtimes[0], selector: selectors[0] };
}
export function patchRuntime(source, locale, locales) {
  localeValue(locale);
  if (!locales.includes(locale) || locales.some(l => !LOCALES.includes(l))) throw new Error('Selected catalog is unavailable.');
  let arrays = 0;
  let result = source.replace(ARRAY, text => {
    const names = JSON.parse(text);
    if (!names.includes('en-US') || !names.includes('pt-BR') || !names.includes('id-ID')) return text;
    arrays++;
    return JSON.stringify([...new Set([...names, ...locales])]);
  });
  if (arrays !== 2) throw new Error(`Language-array anchors changed: ${arrays}, expected 2.`);
  const listing = /function ([$\w]+)\(\)\{let e=\[\];try\{if\(typeof document<"u"\)\{let t=document\.querySelector\('meta\[name="i18n-catalogs"\]'\)/g;
  const listMatches = [...result.matchAll(listing)];
  if (listMatches.length !== 1) throw new Error('Catalog-list anchor changed.');
  const name = listMatches[0][1];
  const declaration = `function ${name}(){let e=[];`;
  result = result.replace(declaration, `function ${name}(){let e=${JSON.stringify(locales.map(l => [l, '3pzh', '3pzh']))};`);
  const loader = new RegExp('function ([$\\w]+)\\(e\\)\\{for\\(let\\[t,n,r\\]of ' + name.replace(/[$]/g, '\\$&') + '\\(\\)\\)if\\(t===e\\)return\\{base:');
  const match = result.match(loader);
  if (!match) throw new Error('Catalog-loader anchor changed.');
  const start = `function ${match[1]}(e){`;
  const routes = locales.map(l => `if(e===${JSON.stringify(l)})return{base:${JSON.stringify('/i18n/' + l + '.json')},dynamic:${JSON.stringify('/i18n/dynamic/' + l + '.json')}};`).join('');
  result = result.replace(start, start + routes);
  // Runs before this module's language initialization, in the copied local frontend.
  return `/* claude-desktop-3p-zh */try{localStorage.setItem("spa:locale",${JSON.stringify(locale)});localStorage.setItem("spa:locale-source","user_choice")}catch{};` + result;
}
export function patchSelector(source, locales) {
  if (source.split(NAMES).length - 1 !== 1) throw new Error('Language-name anchor changed.');
  const labels = locales.map(l => JSON.stringify(l) + ':' + JSON.stringify({ name: l === 'zh-Hans' ? 'Chinese (Simplified)' : 'Chinese (Traditional)', localName: l === 'zh-Hans' ? '中文（简体）' : '中文（繁體）' }) + ',').join('');
  return source.replace(NAMES, '{' + labels + NAMES.slice(1));
}
export function buildPatch(targets, locale, catalogs) {
  const locales = Object.keys(catalogs);
  const result = new Map([
    [targets.runtime.relative, Buffer.from(patchRuntime(targets.runtime.text, locale, locales))],
    [targets.selector.relative, Buffer.from(patchSelector(targets.selector.text, locales))],
  ]);
  for (const [language, catalog] of Object.entries(catalogs)) {
    result.set(path.join('ion-dist', 'i18n', language + '.json'), Buffer.from(JSON.stringify(catalog.base.messages)));
    result.set(path.join('ion-dist', 'i18n', 'dynamic', language + '.json'), Buffer.from(JSON.stringify(catalog.dynamic.messages)));
  }
  return result;
}
