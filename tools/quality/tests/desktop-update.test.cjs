'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { selectSetup, createUpdater, fetchRelease } = require('../../../MarkPilot-CM6/shell/desktop-update');
const data = Buffer.from('test installer');
const url = 'https://github.com/ltmroberthk915/markpilot/releases/download/v3.10.0/markpilot-Setup-3.10.0.exe';
const asset = { state: 'uploaded', name: 'markpilot-Setup-3.10.0.exe', browser_download_url: url,
  size: data.length, digest: 'sha256:' + createHash('sha256').update(data).digest('hex') };
const release = { tag_name: 'v3.10.0', prerelease: false, draft: false, assets: [asset] };

function fixture(t, automatic = false, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-updates-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [], changes = [], installs = [];
  const updater = createUpdater({ current: '3.9.9', automatic, dir, notify: s => changes.push(s),
    fetch: async (uri, options) => {
      calls.push(uri);
      assert.equal(options.credentials, 'omit');
      if (uri === url) return { status: 200, body: Readable.from([data]) };
      assert.match(uri, /^https:\/\/api\.github\.com\/repos\/ltmroberthk915\/markpilot\/releases\/latest$/);
      return { status: 200, json: async () => release };
    },
    install: item => installs.push(item), ...overrides });
  return { updater, dir, calls, changes, installs };
}

test('stable desktop versions compare numerically and never downgrade or cross channels', () => {
  assert.equal(selectSetup(release, '3.9.9').version, '3.10.0');
  for (const version of ['3.10.0','4.0.0']) assert.equal(selectSetup(release, version), null);
  for (const patch of [{ draft: true }, { prerelease: true }, { tag_name: 'v3.10.0-pre' },
    { tag_name: 'dsh-markdown-editor-typora-v2.2.3' }, { assets: [] }]) {
    assert.throws(() => selectSetup({ ...release, ...patch }, '3.9.9'));
  }
  for (const patch of [{ name: '../app.exe' }, { state: 'failed' }, { browser_download_url: 'https://example.org/x' },
    { size: 0 }, { size: 2 ** 30 }, { digest: null }]) {
    assert.throws(() => selectSetup({ ...release, assets: [{ ...asset, ...patch }] }, '3.9.9'));
  }
});

test('manual mode checks without downloading and handles installation after confirmation', async t => {
  for (const schedule of [false, true]) {
    const { updater, calls, installs } = fixture(t);
    updater.start();
    assert.deepEqual(calls, []);
    const result = await updater.check();
    assert.equal(result.phase, 'available');
    assert.equal(result.scheduled, false);
    assert.equal(calls.length, 1);
    if (schedule) {
      const ready = await updater.update();
      assert.equal(ready.phase, 'ready');
      assert.equal(ready.scheduled, true);
      assert.equal(calls.length, 2);
    }
    assert.equal(installs.length, 0);
    updater.quit();
    updater.quit();
    assert.equal(installs.length, Number(schedule));
  }
});

test('automatic mode joins duplicate checks and only installs verified data at exit', {timeout: 5000}, async t => {
  const { updater, dir, calls, installs } = fixture(t, true);
  fs.writeFileSync(path.join(dir, asset.name), Buffer.alloc(data.length));
  const ready = new Promise(resolve => {
    const poll = setInterval(() => {
      if (updater.status().phase === 'ready') { clearInterval(poll); resolve(); }
    }, 5);
    t.after(() => clearInterval(poll));
  });
  updater.start();
  assert.equal(updater.status().phase, 'checking');
  await updater.check();
  await ready;
  assert.equal(calls.length, 2);
  assert.equal(installs.length, 0);
  updater.quit();
  assert.deepEqual(fs.readFileSync(installs[0].file), data);
});

test('switching to manual disarms a cached update, and cancels in-flight requests', async t => {
  const { updater, dir, installs, calls } = fixture(t, true);
  fs.writeFileSync(path.join(dir, asset.name), data);
  assert.equal((await updater.check()).scheduled, true);
  assert.equal(calls.length, 1);
  updater.mode(false);
  updater.quit();
  assert.deepEqual(installs, []);
  let signal;
  const pending = fixture(t, true, { fetch: (_, options) => {
    signal = options.signal;
    return new Promise((_, reject) => signal.addEventListener('abort', reject));
  } });
  const job = pending.updater.check();
  pending.updater.mode(false);
  assert(signal.aborted);
  assert.equal((await job).phase, 'idle');
});

test('unpackaged builds only check, partial and mismatched downloads leave nothing installable', async t => {
  const portable = fixture(t, true, { install: null });
  assert.equal((await portable.updater.check()).phase, 'external');
  assert.equal(portable.calls.length, 1);
  for (const bytes of [data.subarray(1), Buffer.concat([data, data]), Buffer.alloc(data.length)]) {
    const { updater, dir, installs } = fixture(t, true, { fetch: async uri => uri === url ?
      { status: 200, body: Readable.from([bytes]) } : { status: 200, json: async () => release } });
    assert.equal((await updater.check()).phase, 'invalid');
    updater.quit();
    assert.deepEqual(installs, []);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});

test('rate limit fallback checks official release sums and Electron string content-length', async t => {
  const fetch = async uri => {
    if (uri.startsWith('https://api.github.com/')) return { status: 403 };
    if (uri === url) {
      const body = Readable.from([data]);
      body.headers = { 'content-length': String(data.length) };
      return { status: 200, body };
    }
    assert.equal(uri, 'https://github.com/ltmroberthk915/markpilot/releases/latest/download/SHA256SUMS.txt');
    const sums = asset.digest.slice(7) + '  ' + asset.name + '\r\n';
    return { status: 200, body: Readable.from([Buffer.from(sums)]) };
  };
  const { updater } = fixture(t, true, { fetch });
  assert.equal((await updater.check()).phase, 'ready');
});

test('portable updates select the portable asset and can restart after a verified download', async t => {
  const name = 'markpilot-3.10.0-portable.exe';
  const uri = url.replace(asset.name, name);
  const bundle = { ...release, assets: [asset, { ...asset, name, browser_download_url: uri }] };
  assert.equal(selectSetup(bundle, '3.9.9', true).url, uri);
  assert.equal(selectSetup(bundle, '3.9.9').url, url);
  let installed;
  const { updater } = fixture(t, false, {
    portable: true, install: (item, restart) => { installed = { name: item.name, restart }; },
    fetch: async target => {
      if (target === uri) return { status: 200, body: Readable.from([data]) };
      if (target.endsWith('SHA256SUMS.txt')) return { status: 200, body: Readable.from([
        asset.digest.slice(7) + '  ' + asset.name + '\n' + asset.digest.slice(7) + '  ' + name + '\n']) };
      return { status: 429 };
    }
  });
  assert.equal((await updater.check()).phase, 'available');
  assert.equal((await updater.update()).phase, 'ready');
  assert.equal(installed, undefined);
  updater.quit(true);
  assert.deepEqual(installed, { name, restart: true });
});

test('asset redirects stay on GitHub HTTPS and have a finite hop limit', async () => {
  for (const dest of ['https://github.com.evil.example/file', 'http://github.com/file',
    'https://release-assets.githubusercontent.com/file']) {
    const req = new EventEmitter();
    let followed = 0;
    req.abort = () => {};
    req.followRedirect = () => { followed++; req.end(); };
    req.end = () => req.emit('redirect', 302, 'GET', dest);
    await assert.rejects(fetchRelease({ request: () => req }, url, { signal: new AbortController().signal }));
    assert.equal(followed, dest.includes('release-assets.') ? 4 : 0);
  }
});
