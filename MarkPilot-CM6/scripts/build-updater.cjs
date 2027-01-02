'use strict';
const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process'), crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const compiler = path.join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
const source = path.join(root, 'native/DesktopUpdate.cs');
const out = path.join(root, 'shell/native/desktop-update.exe');
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const inputs = { source: hash(source), compiler: hash(compiler), script: hash(__filename) };
const manifest = out + '.build.json';
if (fs.existsSync(out) && fs.existsSync(manifest)) {
  const prior = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  if (JSON.stringify(prior.inputs) === JSON.stringify(inputs) && hash(out) === prior.sha256) return;
}
cp.execFileSync(compiler, ['/nologo', '/optimize+', '/target:winexe', '/platform:x64', '/out:' + out, source],
  { cwd: root, windowsHide: true, stdio: 'inherit' });
const built = { file: path.relative(root, out), bytes: fs.statSync(out).size, sha256: hash(out), inputs };
fs.writeFileSync(manifest, JSON.stringify(built, null, 2) + '\n');
