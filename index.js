// ─── AKAZA-MD STARTUP REPAIR ────────────────────────────────────────────────
// The panel runs `node index.js`. A bad .update used to replace index.js with a
// small loader (or only 3-4 files), and then the bot stayed offline.
// This entry installs the FULL bot build first, then runs it in the SAME
// process, so the panel never marks the server offline.
// It never touches node_modules, session, data, config.js, settings.js or .env.
'use strict';

const fs      = require('fs');
const path    = require('path');
const https   = require('https');
const http    = require('http');
const { pathToFileURL } = require('url');
const { spawnSync } = require('child_process');

const ROOT = __dirname;
const TARGET_VERSION = 'latest';
// The update link lives here, in index.js.
// Every new build is uploaded to GladdyKing/AKAZA-MD1 -> public/k-main.zip,
// so this link always points at the newest build.
const ZIP_URLS = [
  'https://akaza-md.vercel.app/k-main.zip',
];

const PRESERVE = new Set([
  'node_modules', '.git', 'session', 'data', 'tmp', 'temp',
  'config.js', 'settings.js', '.env', 'auth_info_baileys',
]);

function log(msg) { console.log('[AKAZA-START] ' + msg); }

// ── download with redirects ───────────────────────────────────────────────────
function download(url, dest, visited) {
  visited = visited || new Set();
  return new Promise((resolve, reject) => {
    if (visited.has(url) || visited.size > 6) return reject(new Error('Too many redirects'));
    visited.add(url);
    const client = url.startsWith('https://') ? https : http;
    const req = client.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 AKAZA-MD' } }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
        const next = new URL(res.headers.location, url).toString();
        res.resume();
        return download(next, dest, visited).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const file = fs.createWriteStream(dest);
      res.pipe(file);
      file.on('finish', () => file.close(() => resolve(true)));
      file.on('error', err => { try { file.close(() => {}); } catch (e) {} fs.unlink(dest, () => reject(err)); });
    });
    req.on('error', err => fs.unlink(dest, () => reject(err)));
    req.setTimeout(60000, () => { req.destroy(new Error('Download timeout')); });
  });
}

// A link may point to a text file that holds the real zip link.
async function resolveZipUrl(url) {
  if (!/update\.txt$/i.test(url)) return url;
  const buf = [];
  const client = url.startsWith('https://') ? https : http;
  return new Promise((resolve, reject) => {
    client.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 AKAZA-MD' } }, res => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      res.on('data', c => buf.push(c));
      res.on('end', () => {
        const text = Buffer.concat(buf).toString('utf8').trim().split(/\s+/)[0];
        if (!/^https?:\/\//i.test(text)) return reject(new Error('No zip link in index'));
        resolve(text);
      });
    }).on('error', reject);
  });
}

function extract(zipPath, outDir) {
  const tries = [
    'unzip -o "' + zipPath + '" -d "' + outDir + '"',
    '7z x -y "' + zipPath + '" -o"' + outDir + '"',
    'busybox unzip -o "' + zipPath + '" -d "' + outDir + '"',
  ];
  for (const cmd of tries) {
    const r = spawnSync(cmd, { shell: true, stdio: 'ignore' });
    if (r.status === 0) return true;
  }
  return false;
}

function isFullBot(dir) {
  try {
    return fs.existsSync(path.join(dir, 'lib', 'api.js')) &&
           fs.existsSync(path.join(dir, 'lib', 'framework.js')) &&
           fs.lstatSync(path.join(dir, 'plugins')).isDirectory() &&
           fs.statSync(path.join(dir, 'index.js')).size > 20000;
  } catch (e) { return false; }
}

function copyInto(src, dest) {
  let n = 0;
  for (const entry of fs.readdirSync(src)) {
    if (PRESERVE.has(entry)) continue;
    const s = path.join(src, entry);
    const d = path.join(dest, entry);
    if (fs.lstatSync(s).isDirectory()) {
      if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
      n += copyInto(s, d);
    } else { fs.copyFileSync(s, d); n++; }
  }
  return n;
}

function versionOf(root) {
  try {
    const v = fs.readFileSync(path.join(root, 'lib', 'version.js'), 'utf8');
    const vm = v.match(/VERSION\s*=\s*"([^"]+)"/);
    if (vm) return vm[1];
  } catch (e) {}
  try {
    const s = fs.readFileSync(path.join(root, 'settings.js'), 'utf8');
    const sm = s.match(/version:\s*["']([^"']+)["']/);
    if (sm) return sm[1];
  } catch (e) {}
  return null;
}

// true when a is OLDER than b (for example 1.11.0 < 1.12.2)
function isOlder(a, b) {
  if (!a || !b) return false;
  const pa = String(a).split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x < y) return true;
    if (x > y) return false;
  }
  return false;
}

function syncVersion(srcRoot) {
  try {
    const v = versionOf(srcRoot);
    if (!v) return null;
    const local = path.join(ROOT, 'settings.js');
    if (!fs.existsSync(local)) return v;
    let cur = fs.readFileSync(local, 'utf8');
    if (/version\s*:\s*["']/.test(cur)) {
      cur = cur.replace(/version\s*:\s*["'][^"']*["']/, 'version:        "' + v + '"');
      fs.writeFileSync(local, cur);
    }
    return v;
  } catch (e) { return null; }
}

function haveDeps() {
  const need = ['@hapi/boom', 'sharp', 'axios'];
  for (const name of need) {
    try { require.resolve(name, { paths: [ROOT] }); } catch (e) { return false; }
  }
  return true;
}

// Run the installed bot inside THIS process, so the panel keeps it online.
async function startBot() {
  log('Starting the bot...');
  await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
}

async function main() {
  const tmp = path.join(ROOT, 'tmp');
  const zipPath = path.join(tmp, 'akaza-install.zip');
  const extractDir = path.join(tmp, 'akaza-install');

  if (!fs.existsSync(tmp)) fs.mkdirSync(tmp, { recursive: true });

  const installed = versionOf(ROOT);
  let lastErr = null;
  for (const raw of ZIP_URLS) {
    try {
      const url = await resolveZipUrl(raw);
      log('Downloading the newest bot build, please wait...');
      await download(url, zipPath);
      if (!fs.existsSync(zipPath) || fs.statSync(zipPath).size < 50000) throw new Error('Zip is too small');

      if (fs.existsSync(extractDir)) fs.rmSync(extractDir, { recursive: true, force: true });
      fs.mkdirSync(extractDir, { recursive: true });
      if (!extract(zipPath, extractDir)) throw new Error('Cannot unzip (no unzip, 7z or busybox)');

      const entries = fs.readdirSync(extractDir);
      const srcRoot = (entries.length === 1 && fs.lstatSync(path.join(extractDir, entries[0])).isDirectory())
        ? path.join(extractDir, entries[0]) : extractDir;

      if (!isFullBot(srcRoot)) throw new Error('Zip is not the full bot (lib/ or plugins/ missing)');

      const zipVer = versionOf(srcRoot);
      if (isOlder(zipVer, installed)) {
        log('The hosted build is older (' + zipVer + '). Keeping ' + installed + '.');
        try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch (e) {}
        try { fs.rmSync(zipPath, { force: true }); } catch (e) {}
        return startBot();
      }

      const n = copyInto(srcRoot, ROOT);
      const ver = syncVersion(srcRoot);
      try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch (e) {}
      try { fs.rmSync(zipPath, { force: true }); } catch (e) {}
      log('Installed ' + n + ' files (version ' + (ver || TARGET_VERSION) + ').');

      if (!haveDeps()) {
        log('Installing dependencies, please wait...');
        const r = spawnSync('npm', ['install', '--legacy-peer-deps'], { cwd: ROOT, stdio: 'inherit', shell: true });
        if (r.status !== 0) log('npm install returned an error, starting anyway.');
      }
      return startBot();
    } catch (err) {
      lastErr = err;
      log('Source failed: ' + err.message);
      try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch (e) {}
      try { fs.rmSync(zipPath, { force: true }); } catch (e) {}
    }
  }

  log('Could not install the bot build.');
  log('Last error: ' + (lastErr ? lastErr.message : 'unknown'));
  log('Fix: press Start again, or run the install command in the console.');
  process.exit(1);
}

main();
