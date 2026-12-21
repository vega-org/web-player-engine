import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

// Runs scripts/patch-libmedia.mjs against a pristine @libmedia/avplayer 1.3.1
// copy in a temp dir. The pristine source is, in order: $VEGA_LIBMEDIA_PRISTINE
// (an extracted package dir), the installed package if still unpatched, or
// `npm pack @libmedia/avplayer@1.3.1` (works offline from the npm cache).
const script = fileURLToPath(new URL('../scripts/patch-libmedia.mjs', import.meta.url));
const PATCHED_FILES = ['avplayer.js', '630.avplayer.js', '573.avplayer.js'];
const PRISTINE_SHA256 = {
  'avplayer.js': '641018eb119847468d9ab61779356cc837cd984d395f007de9f2e354f862cfa6',
  '630.avplayer.js': '98672a6df37c601b6419e963d128e58e87365c9b0e0d501bb0e68164a02f7d94',
  '573.avplayer.js': 'ffcedb0645e22f598bb5b9b322fa24cdd3dec51a7ad992061defd186a946974d',
};
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const isPristine = (pkg) => PATCHED_FILES.every((name) => {
  const file = path.join(pkg, 'dist', 'esm', name);
  return fs.existsSync(file) && sha256(file) === PRISTINE_SHA256[name];
});

function findPristine(tmp) {
  const candidates = [];
  if (process.env.VEGA_LIBMEDIA_PRISTINE) candidates.push(process.env.VEGA_LIBMEDIA_PRISTINE);
  try {
    candidates.push(path.resolve(path.dirname(fileURLToPath(import.meta.resolve('@libmedia/avplayer'))), '..', '..'));
  } catch {}
  for (const dir of candidates) if (isPristine(dir)) return dir;
  try {
    const packDir = path.join(tmp, 'pack');
    fs.mkdirSync(packDir);
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const name = execFileSync(npm, ['pack', '@libmedia/avplayer@1.3.1', '--silent', '--pack-destination', packDir], {encoding: 'utf8', shell: process.platform === 'win32', timeout: 60_000}).trim().split(/\r?\n/).pop();
    execFileSync('tar', ['-xzf', path.join(packDir, name), '-C', packDir]);
    const dir = path.join(packDir, 'package');
    if (isPristine(dir)) return dir;
  } catch {}
  return null;
}

const runPatch = (dist) => spawnSync(process.execPath, [script], {env: {...process.env, VEGA_LIBMEDIA_DIST: dist}, encoding: 'utf8'});
const snapshot = (dist) => Object.fromEntries(fs.readdirSync(dist).filter((name) => name.endsWith('.js')).map((name) => [name, sha256(path.join(dist, name))]));

test('patch-libmedia applies to pristine avplayer 1.3.1, is idempotent and emits valid JS', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-libmedia-patch-'));
  t.after(() => fs.rmSync(tmp, {recursive: true, force: true}));
  const pristine = findPristine(tmp);
  if (!pristine) return t.skip('pristine @libmedia/avplayer 1.3.1 is unavailable (set VEGA_LIBMEDIA_PRISTINE)');
  const pkg = path.join(tmp, 'avplayer');
  fs.cpSync(pristine, pkg, {recursive: true});
  const dist = path.join(pkg, 'dist', 'esm');

  const first = runPatch(dist);
  assert.equal(first.status, 0, first.stderr);
  const once = snapshot(dist);
  for (const name of PATCHED_FILES) assert.notEqual(once[name], PRISTINE_SHA256[name], `${name} was not patched`);

  const second = runPatch(dist);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(snapshot(dist), once, 'second run changed the output');

  for (const name of PATCHED_FILES) {
    const check = spawnSync(process.execPath, ['--check', path.join(dist, name)], {encoding: 'utf8'});
    assert.equal(check.status, 0, `${name}: ${check.stderr}`);
  }

  const avplayer = fs.readFileSync(path.join(dist, 'avplayer.js'), 'utf8');
  const count = (needle) => avplayer.split(needle).length - 1;
  assert.equal(count('async selectSubtitle(e,vegaRendition){'), 1);
  assert.equal(count('else if(!this.selectedSubtitleStream&&t&&3===n.f[15](t.codecpar)'), 1, 'lazy subtitle init branch duplicated');
  assert.equal(count('this.fire(Ae.CHANGING,[3,t.id,e]),try{'), 0);
  assert.equal(count('DemuxerThread.seek(t,this.currentTime,8)'), 0, 'loadExternalSubtitle seek ignores subtitle delay');
});
