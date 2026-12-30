import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { sha256 } from '../lib/common.mjs';
import { runtimeSourceBinding } from '../lib/discover.mjs';
import { createRuntimeHost } from '../integrations/magpie/runtime-host.mjs';
import { buildBridge } from './bridge-fixture.mjs';

test('watcher retries before submission, remembers each HWND, and handles a reopened window or a reused PID',
  { skip: process.platform !== 'win32' }, t => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-window-poll-'));
    t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
    const { native } = buildBridge(scratch);
    const run = (...options) => {
      const result = spawnSync('powershell.exe', ['-NoProfile','-NonInteractive','-File',
        path.resolve('test/window-watch-fixture.ps1'), native, ...options],
        { windowsHide: true, encoding: 'utf8', timeout: 10000 });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      return JSON.parse(result.stdout);
    };
    const later = [
      '2/202/setup/FocusChangedBeforeExecute', '3/202/setup/Applied',
      '5/202/setup/Applied', '6/101/main/Applied', '6/202/setup/Applied'
    ];
    assert.deepEqual(run(), ['0/101/main/FocusChanged', '1/101/main/Applied', ...later]);
    assert.deepEqual(run('-ExistingProcess'), later);
    assert.deepEqual(run('-PreviouslyApplied'), later);
    assert.deepEqual(run('-Timeouts'), [
      '0/101/main/AdapterTimeout', '1/101/main/AdapterTimeout', '2/202/setup/AdapterTimeout',
      '5/202/setup/Applied', '6/101/main/Applied', '6/202/setup/Applied'
    ]);
  });

test('parent-bound watcher stops naturally when registry changes, with an inert app and no UI attempts',
  { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-owner-'));
    const registry = path.join(root, 'plugins.json'), payload = path.join(root, 'payload.js'), manifest = path.join(root, 'bundle.json');
    const stop = path.join(root, 'stop');
    fs.writeFileSync(registry, '{"plugins":[]}');
    fs.utimesSync(registry, new Date('2000-01-01T00:00:00Z'), new Date('2000-01-01T00:00:00Z'));
    fs.writeFileSync(payload, 'inert fixture; never sent to any application');
    fs.writeFileSync(manifest, JSON.stringify({ version: 1, locale: 'zh-Hans', payload,
      sourceExecutable: path.join(root, 'nonexistent-app', 'Claude.exe'), payloadSha256: sha256(fs.readFileSync(payload)),
      successMarker: 'CLAUDE_ZH_APPLIED_' + 'c'.repeat(32) }));
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', path.resolve('scripts/test-runtime-autoload.ps1'),
      '-Manifest', manifest, '-BuildDirectory', path.join(root, 'build'), '-Watch', '-WatchSeconds', '10',
      '-ParentProcessId', String(process.pid), '-ParentExecutable', process.execPath, '-ParentStartedBefore', new Date().toISOString(),
      '-RegistryFile', registry, '-RegistrySha256', sha256(fs.readFileSync(registry)), '-StopFile', stop],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    t.after(() => { if (child.exitCode === null) fs.writeFileSync(stop, 'Test cleanup: normal stop.'); });
    let announce;
    const watching = new Promise(resolve => { announce = resolve; });
    child.stdout.on('data', chunk => { stdout += chunk; if (stdout.includes('Watching original Claude')) announce(); });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const closed = new Promise(resolve => child.once('close', code => resolve(code)));
    const start = await Promise.race([watching.then(() => true), closed.then(() => false)]);
    assert.equal(start, true, stderr || stdout);
    const otherBuild = path.join(root, 'contender-build');
    const contender = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
      path.resolve('scripts/test-runtime-autoload.ps1'), '-Manifest', manifest, '-BuildDirectory', otherBuild, '-Watch'],
      { windowsHide: true, encoding: 'utf8', timeout: 10000 });
    assert.match(contender.stderr, /already owns this application/);
    assert.equal(contender.status, 32);
    assert.equal(fs.existsSync(otherBuild), false);
    fs.writeFileSync(registry, '{"plugins":[],"changed":true}');
    assert.equal(await closed, 0, stderr || stdout);
    const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    const report = JSON.parse(fs.readFileSync(result.report, 'utf8').replace(/^\uFEFF/, ''));
    assert.equal(report.parentBound, true);
    assert.deepEqual(report.events, []); // No executable at the fixture path can match a running app.
    assert.equal(report.selfTest.uiActions, 0);
    assert.ok(report.finishedAt);
    fs.rmSync(root, { recursive: true, force: true });
  });

test('host transfers ownership to the compiled watcher and revokes it on preference changes',
  { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-监听-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
    const registry = path.join(root, 'plugins.json'), preferenceFile = path.join(root, 'preferences.json');
    fs.writeFileSync(registry, JSON.stringify({ plugins: [{ spec: process.cwd() }] }));
    fs.utimesSync(registry, new Date(0), new Date(0));
    fs.writeFileSync(preferenceFile, '{}');
    const profile = path.join(root, 'profile');
    const id = 'a'.repeat(36);
    fs.mkdirSync(path.join(profile, 'configLibrary'), { recursive: true });
    fs.writeFileSync(path.join(profile, 'claude_desktop_config.json'), '{"deploymentMode":"3p"}');
    fs.writeFileSync(path.join(profile, 'configLibrary', '_meta.json'), JSON.stringify({ appliedId: id }));
    fs.writeFileSync(path.join(profile, 'configLibrary', id + '.json'), '{"inferenceProvider":"gateway"}');
    fs.writeFileSync(path.join(profile, 'developer_settings.json'), '{"allowDevTools":true}');
    const sourceExecutable = path.join(root, 'Claude.exe');
    fs.writeFileSync(sourceExecutable, 'fixture');
    const cutoff = '639000000000000001';
    let probes = 0;
    const controller = {
      runtimeConfiguration: () => ({ cwd: process.cwd(), executable: process.execPath, cli: path.resolve('bin/claude-3p-zh.mjs') }),
      runtimeSource: async () => { probes++; return runtimeSourceBinding(root); },
      prepareRuntime: async payload => {
        fs.writeFileSync(payload, 'fixture');
        const automationManifest = payload + '.json';
        fs.writeFileSync(automationManifest, JSON.stringify({ version: 1, locale: 'zh-Hans', payload, sourceExecutable,
          payloadSha256: sha256('fixture'), successMarker: 'CLAUDE_ZH_APPLIED_' + 'd'.repeat(32) }));
        return { automationManifest, profileDirectory: profile };
      }
    };
    const children = [];
    const host = createRuntimeHost({ directory: root }, {}, controller, {
      runtimeDirectory: path.join(root, 'runtime'), preferenceFile, skipClaudeStartedThrough: cutoff, pollIntervalMs: 100,
      spawn: (...args) => { const child = spawn(...args); children.push(child); return child; }
    });
    async function waitFor(check) {
      for (let i = 0; i < 250; i++) {
        if (check()) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.fail(JSON.stringify(host.state()));
    }
    try {
      await host.start();
      await waitFor(() => host.state().state === 'watching' && children[0].exitCode === 0);
      assert.equal(children.length, 2);
      assert.equal(path.basename(children[1].spawnfile), 'RuntimeConsoleBridge.exe');
      assert.equal(host.state().setupState, 'RuntimeSetupReady');
      assert.equal(probes, 2, 'unchanged files use in-process revision checks');
      const bridge = path.join(host.state().reportDirectory, 'bridge');
      const file = path.join(bridge, fs.readdirSync(bridge)[0], 'result.json');
      fs.writeFileSync(preferenceFile, '{"locale":"zh-Hant"}');
      await waitFor(() => children[1].exitCode === 0);
      const report = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(report.skipClaudeStartedThrough, cutoff);
      assert.deepEqual(report.events, []);
      assert.ok(report.finishedAt);
    } finally { await host.stopped(); }
  });
