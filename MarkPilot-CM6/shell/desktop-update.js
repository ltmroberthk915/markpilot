'use strict';
// Only the main process may choose the origin, version, file or installation directory.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');

const repo = 'ltmroberthk915/markpilot';
const endpoint = 'https://api.github.com/repos/' + repo + '/releases/latest';
const sumsURL = 'https://github.com/' + repo + '/releases/latest/download/SHA256SUMS.txt';
const stable = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const maxBytes = 512 * 1024 * 1024;
const invalid = () => new Error('invalid-update');

function newer(version, current, portable) {
  if (!stable.test(version) || !stable.test(current)) throw invalid();
  const installed = current.split('.').map(Number);
  const diff = version.split('.').map((part, i) => Number(part) - installed[i]).find(n => n !== 0);
  if (!diff || diff < 0) return null;
  const name = portable ? 'markpilot-' + version + '-portable.exe' : 'markpilot-Setup-' + version + '.exe';
  const url = 'https://github.com/' + repo + '/releases/download/v' + version + '/' + name;
  return { version, name, url };
}

function selectSetup(release, current, portable = false) {
  if (!release || release.draft !== false || release.prerelease !== false ||
      !release.tag_name?.startsWith('v')) throw invalid();
  const target = newer(release.tag_name.slice(1), current, portable);
  if (!target) return null;
  const { name, url } = target;
  const asset = release.assets?.find(item => item.name === name);
  if (!asset || asset.state !== 'uploaded' || asset.browser_download_url !== url ||
      !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > maxBytes ||
      !/^sha256:[0-9a-f]{64}$/.test(asset.digest)) throw invalid();
  return { ...target, size: asset.size, sha256: asset.digest.slice(7) };
}

async function latest(fetch, current, signal, portable) {
  const options = { signal, credentials: 'omit', cache: 'no-store' };
  const res = await fetch(endpoint, { ...options, redirect: 'error',
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'MarkPilot/' + current } });
  if (res.status === 200) return selectSetup(await res.json(), current, portable);
  // Unauthenticated API limits are shared by an entire network. GitHub serves
  // the release's own checksum file separately on the official downloads host.
  if (![403, 429].includes(res.status)) throw new Error('network');
  const sums = await fetch(sumsURL, options);
  if (sums.status !== 200) throw new Error('network');
  let text = '';
  for await (const chunk of sums.body) {
    text += chunk.toString('utf8');
    if (text.length > 8192) throw invalid();
  }
  const pattern = portable ? /^([0-9a-f]{64}) +markpilot-(\d+\.\d+\.\d+)-portable\.exe\r?$/gm :
    /^([0-9a-f]{64}) +markpilot-Setup-(\d+\.\d+\.\d+)\.exe\r?$/gm;
  const matches = [...text.matchAll(pattern)];
  if (matches.length !== 1) throw invalid();
  const target = newer(matches[0][2], current, portable);
  return target && { ...target, sha256: matches[0][1] };
}

async function verified(body, asset, signal, progress, output) {
  const hash = crypto.createHash('sha256');
  let received = 0;
  const meter = new Transform({
    transform(chunk, encoding, done) {
      received += chunk.length;
      if (received > (asset.size || maxBytes)) return done(invalid());
      hash.update(chunk);
      if (asset.size) progress(Math.floor(received * 100 / asset.size));
      done(null, output ? chunk : undefined);
    }
  });
  await pipeline(body, meter, ...output ? [output] : [], { signal });
  return received > 0 && (!asset.size || received === asset.size) && hash.digest('hex') === asset.sha256;
}

// Electron net.fetch does not reliably expose Response.url. Check the target of
// each redirect before following it, without sharing cookies or app credentials.
function fetchRelease(net, url, options) {
  if (url === endpoint) return net.fetch(url, options);
  return new Promise((resolve, reject) => {
    const request = net.request({ url, redirect: 'manual', credentials: 'omit' });
    const abort = () => { reject(invalid()); request.abort(); };
    let hops = 0;
    request.on('redirect', (_status, method, target) => {
      if (++hops > 4 || method !== 'GET' ||
          !/^https:\/\/(?:github\.com|(?:release-assets|objects)\.githubusercontent\.com)\//.test(target)) return abort();
      request.followRedirect();
    });
    request.on('error', reject);
    request.on('response', body => resolve({ status: body.statusCode, body }));
    options.signal.addEventListener('abort', abort, { once: true });
    request.once('close', () => options.signal.removeEventListener('abort', abort));
    request.end();
  });
}

async function download(fetch, dir, asset, signal, progress) {
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, asset.name);
  const existing = await fsp.lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) {
    if (!existing.isFile()) throw invalid();
    if ((asset.size ? existing.size === asset.size : existing.size <= maxBytes) &&
        await verified(fs.createReadStream(file), asset, signal, () => {})) return file;
    await fsp.unlink(file);
  }
  signal.throwIfAborted();
  const res = await fetch(asset.url, { signal, credentials: 'omit', cache: 'no-store' });
  if (res.status !== 200 || !res.body) throw new Error('network');
  const size = Number(res.body.headers?.['content-length']);
  if (!asset.size && Number.isSafeInteger(size) && size > 0 && size <= maxBytes) asset.size = size;
  const temp = file + '.' + crypto.randomUUID() + '.part';
  try {
    const ok = await verified(res.body, asset, signal, progress, fs.createWriteStream(temp, { flags: 'wx' }));
    signal.throwIfAborted();
    if (!ok) throw invalid();
    await fsp.rename(temp, file);
    return file;
  } finally {
    await fsp.unlink(temp).catch(() => {});
  }
}

// Run the helper outside the installation and NSIS extraction directories.
// Verify its packaged identity again at the destination before starting it.
function launchInstall(asset, dir, current, portable, restart) {
  const folder = path.dirname(asset.file);
  const { sha256 } = require('./native/desktop-update.exe.build.json');
  const helper = path.join(folder, 'mp-updater-' + sha256 + '.exe');
  try {
    const source = path.join(__dirname, 'native/desktop-update.exe').replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);
    if (!fs.existsSync(helper)) fs.copyFileSync(source, helper, fs.constants.COPYFILE_EXCL);
    if (!fs.lstatSync(helper).isFile() || crypto.createHash('sha256').update(fs.readFileSync(helper)).digest('hex') !== sha256) return;
    const child = spawn(helper, [], {
      cwd: folder, detached: true, windowsHide: true, stdio: 'ignore',
      env: { ...process.env, MP_UPDATE_PID: String(process.pid), MP_UPDATE_DIR: dir,
        MP_UPDATE_PORTABLE: portable || '', MP_UPDATE_STUB: String(process.ppid), MP_UPDATE_RESTART: restart ? '1' : '0',
        MP_UPDATE_FROM: current, MP_UPDATE_TO: asset.version, MP_UPDATE_FILE: asset.file, MP_UPDATE_HASH: asset.sha256 }
    });
    child.on('error', () => {});
    child.unref();
  } catch { /* Never block a normal quit if the cache is read-only. */ }
}

function createUpdater({ current, dir, fetch, notify, install, automatic, portable = false }) {
  let state = { phase: 'idle' }, job, ready, available, scheduled = false;
  const status = () => ({ ...state, current, automatic, scheduled, canInstall: !!install });
  function show(next) {
    state = next;
    notify(status());
    return status();
  }
  async function check(confirmed = false) {
    if (job || ready) return status();
    const active = job = new AbortController();
    const { signal } = active;
    let timeout = setTimeout(() => active.abort(), 20000);
    if (!confirmed) show({ phase: 'checking' });
    try {
      const asset = confirmed ? available : await latest(fetch, current, signal, portable);
      if (job !== active) return status();
      if (!asset) return show({ phase: 'current' });
      if (!install) return show({ phase: 'external', version: asset.version });
      available = asset;
      if (!automatic && !confirmed) return show({ phase: 'available', version: asset.version });
      clearTimeout(timeout);
      timeout = setTimeout(() => active.abort(), 15 * 60000);
      const progress = percent => {
        if (job === active && state.percent !== percent) show({ phase: 'downloading', version: asset.version, percent });
      };
      progress(0);
      const file = await download(fetch, dir, asset, signal, progress);
      if (job !== active) return status();
      ready = { ...asset, file };
      scheduled = automatic || confirmed;
      return show({ phase: 'ready', version: asset.version });
    } catch (error) {
      if (job !== active) return status();
      return show({ phase: error.message === 'invalid-update' ? 'invalid' : 'failed' });
    } finally {
      clearTimeout(timeout);
      if (job === active) job = null;
      active.abort();
    }
  }
  return {
    status, check: () => check(),
    start() {
      // Only remove interrupted transfers from earlier launches.
      void fsp.readdir(dir).then(files => {
        for (const name of files) {
          if (/^markpilot-(?:Setup-)?\d+\.\d+\.\d+(?:-portable)?\.exe\.[a-f0-9-]{36}\.part$/.test(name)) {
            void fsp.unlink(path.join(dir, name)).catch(() => {});
          }
        }
      }).catch(() => {});
      if (automatic) void check();
    },
    mode(value) {
      if (automatic === value) return;
      automatic = value;
      scheduled = !!ready && automatic;
      if (!automatic && job) {
        job.abort();
        job = null;
        return show({ phase: 'idle' });
      }
      show(state);
      if (automatic) void check();
    },
    update() {
      if (state.phase === 'available') return check(true);
      if (ready) scheduled = true;
      return show(state);
    },
    quit(restart = false) {
      job?.abort();
      job = null;
      if (ready && scheduled) {
        scheduled = false;
        install(ready, restart);
      }
    }
  };
}

module.exports = { createUpdater, selectSetup, launchInstall, fetchRelease };
