import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildBridge } from './bridge-fixture.mjs';

test('adapter watchdog bounds hangs and records whether submission might have started', { skip: process.platform !== 'win32' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-adapter-watchdog-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = path.join(root, 'adapter fixture.cjs');
  fs.writeFileSync(fixture, `
    const mode = process.argv[2];
    if (mode === 'quick') console.log(JSON.stringify({ state: 'Applied' }));
    else {
      if (mode === 'after') console.error('CLAUDE_ZH_SUBMITTING');
      setTimeout(() => {}, 10_000);
    }
  `);
  const command = `
    $ErrorActionPreference='Stop'
    [void][Reflection.Assembly]::LoadFrom($env:ZH_TEST_BRIDGE)
    $quick=[RuntimeWatcher]::RunAdapter($env:ZH_TEST_NODE,@($env:ZH_TEST_FIXTURE,'quick'),5000,{return $null})
    $before=[RuntimeWatcher]::RunAdapter($env:ZH_TEST_NODE,@($env:ZH_TEST_FIXTURE,'before'),1500,{return $null})
    $after=[RuntimeWatcher]::RunAdapter($env:ZH_TEST_NODE,@($env:ZH_TEST_FIXTURE,'after'),1500,{return $null})
    @{quick=$quick.state;before=$before;after=$after} | ConvertTo-Json -Compress
  `;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
    encoding: 'utf8', windowsHide: true, timeout: 8000,
    env: { ...process.env, ZH_TEST_NODE: process.execPath, ZH_TEST_FIXTURE: fixture, ZH_TEST_BRIDGE: buildBridge(root).native }
  });
  assert.equal(result.status, 0, result.error?.message ?? (result.stderr || result.stdout));
  const { quick, before, after } = JSON.parse(result.stdout.trim());
  assert.equal(quick, 'Applied');
  assert.equal(before.state, 'AdapterTimeout');
  assert.equal(before.scriptSubmitted, false);
  assert.equal(after.state, 'AdapterTimeout');
  assert.equal(after.scriptSubmitted, true);
});

test('Windows adapter compiles and refuses decoy UI targets in self-test without touching UI', { skip: process.platform !== 'win32' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-console-bridge-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const report = buildBridge(root);
  assert.equal(report.mode, 'BuildOnly');
  assert.equal(report.uiAttempted, false);
  const saved = JSON.parse(fs.readFileSync(report.report, 'utf8').replace(/^\uFEFF/, ''));
  assert.equal(saved.selfTest.state, 'SelfTestPassed');
  assert.ok(saved.selfTest.cases >= 117);
  assert.equal(saved.selfTest.uiActions, 0);
  assert.deepEqual(saved.events, []);
});
