import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sha256 } from '../lib/common.mjs';

export function buildBridge(root) {
  const payload = path.join(root, 'payload.js'), manifest = path.join(root, 'bundle.json');
  fs.writeFileSync(payload, 'inert build-only fixture');
  const catalog = path.join(root, 'catalog.json');
  fs.writeFileSync(catalog, '{"locale":"zh-Hans"}');
  fs.writeFileSync(manifest, JSON.stringify({ version: 2, locale: 'zh-Hans', payload,
    payloadSha256: sha256(fs.readFileSync(payload)), sourceExecutable: path.join(root, 'Claude.exe'),
    catalogFile: catalog, catalogSha256: sha256(fs.readFileSync(catalog)),
    successMarker: 'CLAUDE_ZH_APPLIED_' + 'a'.repeat(32) }));
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
    path.resolve('scripts/test-runtime-autoload.ps1'), '-Manifest', manifest, '-BuildDirectory', path.join(root, 'build')],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout.trim());
}
