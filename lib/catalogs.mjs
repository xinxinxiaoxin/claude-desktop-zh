import fs from 'node:fs';
import path from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { LOCALES, localeValue, readJSON, writeJSON, sha256 } from './common.mjs';

const catalogLimit = 40 * 1024 * 1024;

function validateCatalog(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Catalog must be a JSON object.');
  const keys = Object.keys(value);
  if (!keys.length || keys.some(k => k === '__proto__' || k === 'constructor' || k === 'prototype' || typeof value[k] !== 'string')) throw new Error('Catalog must contain string messages with safe keys.');
  return value;
}
export function parseCatalog(data) {
  if (data.length > catalogLimit) throw new Error('Catalog is larger than 40 MiB.');
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return validateCatalog(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')));
}
// Extract arguments while distinguishing plural/select bodies from arguments.
// This is a compatibility check, not a complete ICU syntax validator.
export function placeholders(message) {
  if (!message.includes('{')) return '';
  const names = new Set();
  function text(start, nested = false) {
    let i = start;
    while (i < message.length) {
      if (message[i] === "'" && /[{}']/.test(message[i + 1] ?? '')) {
        if (message[i + 1] === "'") { i += 2; continue; }
        const end = message.indexOf("'", i + 1); i = end < 0 ? message.length : end + 1; continue;
      }
      if (message[i] === '}' && nested) return i + 1;
      if (message[i] !== '{') { i++; continue; }
      const head = message.slice(i + 1).match(/^\s*([\w$.-]+)\s*([,}])/);
      if (!head) { i++; continue; }
      names.add(head[1]); i += 1 + head[0].length;
      if (head[2] === '}') continue;
      const type = message.slice(i).match(/^\s*([a-zA-Z]+)\s*([,}])/);
      if (!type) throw new Error('Malformed ICU argument.');
      i += type[0].length;
      if (type[2] === '}') continue;
      if (!['select', 'plural', 'selectordinal'].includes(type[1])) {
        const end = message.indexOf('}', i); if (end < 0) throw new Error('Unclosed ICU argument.'); i = end + 1; continue;
      }
      while (i < message.length) {
        const space = message.slice(i).match(/^\s*(?:offset:\s*\d+\s*)?/)[0]; i += space.length;
        if (message[i] === '}') { i++; break; }
        const option = message.slice(i).match(/^(?:=?[\w.-]+)\s*\{/);
        if (!option) throw new Error('Malformed ICU option.');
        i = text(i + option[0].length, true);
      }
    }
    if (nested) throw new Error('Unclosed ICU submessage.');
    return i;
  }
  text(0); return [...names].sort().join('|');
}
export function mergeCatalog(english, translated) {
  const messages = Object.create(null), fallback = [], mismatches = [];
  let matched = 0;
  const keys = Object.keys(english);
  for (const key of keys) {
    const message = english[key];
    if (!Object.hasOwn(translated, key) || !translated[key].trim()) { messages[key] = message; fallback.push(key); }
    else {
      let compatible = false;
      try { compatible = placeholders(message) === placeholders(translated[key]); } catch { /* Use English when comparison is inconclusive. */ }
      if (!compatible) { messages[key] = message; mismatches.push(key); }
      else { messages[key] = translated[key]; matched++; }
    }
  }
  return { messages, matched, total: keys.length, coverage: matched / keys.length, fallback, mismatches };
}
export function saveCatalog(directory, locale, kind, data, provenance) {
  localeValue(locale);
  if (!['base', 'dynamic'].includes(kind)) throw new Error('Catalog kind must be base or dynamic.');
  const messages = parseCatalog(data);
  const keys = Object.keys(messages).length;
  if (kind === 'base' && keys < 1000) throw new Error('Base catalog must contain at least 1,000 messages.');
  const digest = sha256(JSON.stringify(messages)), folder = path.join(directory, locale, kind);
  writeJSON(path.join(folder, digest + '.json'), messages);
  const summary = { locale, kind, sha256: digest, keys };
  writeJSON(path.join(folder, digest + '.meta.json'), { ...summary, importedAt: new Date().toISOString(), ...provenance });
  return summary;
}
export function bundledResource(name) {
  const packed = /^(frontend|desktop)-/.test(name);
  return new URL('../vendor/javaht/resources/' + name + (packed ? '.br' : ''), import.meta.url);
}
export function readBundledResource(file) {
  const bytes = fs.readFileSync(file);
  return String(file).endsWith('.br') ? brotliDecompressSync(bytes, { maxOutputLength: catalogLimit }) : bytes;
}
export function bundledCatalogFiles(locale) {
  const language = localeValue(locale) === 'zh-Hans' ? 'zh-CN' : 'zh-TW';
  return {
    base: bundledResource('frontend-' + language + '.json'),
    dynamic: bundledResource('dynamic-' + language + '.json')
  };
}
export function bundledCatalog(file, english) {
  const bytes = readBundledResource(file);
  return { ...mergeCatalog(english, parseCatalog(bytes)), sha256: sha256(bytes) };
}
export function bestCatalog(directory, locale, kind, english) {
  const folder = path.join(directory, localeValue(locale), kind);
  if (!fs.existsSync(folder)) return null;
  let best = null;
  for (const name of fs.readdirSync(folder).sort()) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const data = parseCatalog(fs.readFileSync(path.join(folder, name)));
    if (sha256(JSON.stringify(data)) !== name.slice(0, -5)) throw new Error('Catalog hash mismatch: ' + name);
    const merged = mergeCatalog(english, data);
    if (!best || merged.matched > best.matched) best = { ...merged, sha256: name.slice(0, -5) };
  }
  return best;
}
export async function fetchCatalog(directory, locale, kind, url) {
  localeValue(locale);
  const target = new URL(url);
  const expected = kind === 'dynamic' ? `/i18n/dynamic/${locale}.json` : `/i18n/${locale}.json`;
  if (target.origin !== 'https://claude.ai' || target.pathname !== expected || target.username || target.password) throw new Error('Only the corresponding official claude.ai catalog URL is accepted.');
  const bytes = await downloadJSON(target, {
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
      accept: 'application/json, text/plain, */*',
      'accept-language': 'zh-CN,zh;q=0.9',
      referer: 'https://claude.ai/'
    }
  });
  return saveCatalog(directory, locale, kind, bytes, { source: 'official-download', url: target.href });
}
async function downloadJSON(target, options) {
  const response = await fetch(target, options);
  if (!response.ok) throw new Error(`${target instanceof URL ? "Official" : "Community"} catalog returned HTTP ${response.status}.`);
  const length = Number(response.headers.get('content-length'));
  if (length > catalogLimit) throw new Error('Catalog download too large.');
  const chunks = []; let size = 0;
  for await (const chunk of response.body) { size += chunk.length; if (size > catalogLimit) throw new Error('Catalog download too large.'); chunks.push(chunk); }
  return Buffer.concat(chunks);
}

export function runtimeCatalogFile(directory, locale) {
  return path.join(directory, 'runtime-javaht', localeValue(locale) + '.json');
}
export function readRuntimeCatalogs(directory, locale) {
  const file = runtimeCatalogFile(directory, locale);
  if (!fs.existsSync(file)) return {};
  const { base, dynamic, sha256: digest } = readJSON(file);
  const serialized = JSON.stringify({ base, dynamic });
  if (digest !== sha256(serialized)) throw new Error('Runtime catalog hash mismatch.');
  const large = Buffer.byteLength(serialized) > catalogLimit;
  for (const catalog of [base, dynamic]) {
    if (!catalog) continue;
    if (large && Buffer.byteLength(JSON.stringify(catalog)) > catalogLimit) {
      throw new Error('Catalog is larger than 40 MiB.');
    }
    validateCatalog(catalog);
  }
  return { base, dynamic };
}
export function saveRuntimeCatalogs(directory, locale, data) {
  const catalogs = { base: data.base, dynamic: data.dynamic ?? readRuntimeCatalogs(directory, locale).dynamic };
  writeJSON(runtimeCatalogFile(directory, locale), { ...catalogs, sha256: sha256(JSON.stringify(catalogs)) });
}
export async function downloadRuntimeCatalogs(locale) {
  const language = localeValue(locale) === 'zh-Hans' ? 'zh-CN' : 'zh-TW';
  const url = 'https://raw.githubusercontent.com/javaht/claude-desktop-zh-cn/main/resources/';
  const options = { redirect: 'error', signal: AbortSignal.timeout(90_000) };
  async function get(kind) {
    const bytes = await downloadJSON(url + kind + '-' + language + '.json', options);
    return parseCatalog(bytes);
  }
  // The dynamic catalog is optional. Keep its last known copy on download failure.
  const [base, dynamic] = await Promise.all([get('frontend'), get('dynamic').catch(() => undefined)]);
  return { base, dynamic };
}
export function availableLocales(directory) {
  return LOCALES.filter(locale => fs.existsSync(path.join(directory, locale, 'base')));
}
