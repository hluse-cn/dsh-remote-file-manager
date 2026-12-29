/** Host half: web-served file API over a configurable SSH connection. */
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, unlinkSync, mkdirSync, existsSync, readdirSync, statSync, readFileSync, rmSync, chmodSync, renameSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, sep, posix, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';

// Tool definitions are plain objects; defineTool() is only a type helper in DSH.
const defineTool = (def) => def;

/** Open a native file picker on the host and return the chosen path (Windows PowerShell). */
function pickFile() {
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms;',
    '$d = New-Object System.Windows.Forms.OpenFileDialog;',
    '$d.Title = "选择 SSH 私钥文件";',
    '$d.Filter = "所有文件 (*.*)|*.*";',
    '$d.InitialDirectory = [Environment]::GetFolderPath("UserProfile") + "\\.ssh";',
    'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }',
  ].join('\n');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-STA', '-Command', ps],
    { encoding: 'utf8', timeout: 120000, windowsHide: true });
  return out.trim();
}

/** Open a native folder picker on the host and return the chosen directory (Windows PowerShell). */
function pickDir() {
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms;',
    '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
    '$d.Description = "选择本地缓存目录";',
    '$d.ShowNewFolderButton = $true;',
    'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
  ].join('\n');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-STA', '-Command', ps],
    { encoding: 'utf8', timeout: 120000, windowsHide: true });
  return out.trim();
}

/**
 * Connection settings exposed in the plugin's Settings card.
 * mode: 'alias' uses an ~/.ssh/config alias; 'key' uses host+port+user+privateKey;
 * 'password' uses host+port+user+password (fed to ssh through a temporary askpass helper).
 */
export const Config = z.object({
  mode: z.string().default('alias').volatile(),
  sshTarget: z.string().default('hluse').volatile(),
  host: z.string().default('').volatile(),
  port: z.number().default(22).volatile(),
  user: z.string().default('root').volatile(),
  privateKey: z.string().default('').volatile(),
  // Secret role keeps the password out of settings form responses; only its presence is reported.
  password: z.string().role('secret').default('').volatile(),
  webroot: z.string().default('/home/wwwroot').volatile(),

  // Multiple servers: plain metadata list + a secret password map (id -> password).
  // When the list is empty the legacy single-connection fields above are used as one "default" server.
  servers: z.string().default('[]').volatile(),
  serverPasswords: z.string().role('secret').default('{}').volatile(),

  // Git: dynamic accounts + selected repos. Account metadata is plain; tokens are a secret map.
  repos: z.string().default('[]').volatile(),
  gitAccounts: z.string().default('[]').volatile(), // [{id,type,apiBase,username}]
  gitAccountTokens: z.string().role('secret').default('{}').volatile(), // {id: token}
  gitCache: z.string().default('').volatile(),
  serverCache: z.string().default('').volatile(), // separate local cache dir for server file browsing
  npmCache: z.string().default('').volatile(), // separate local cache dir for npm package browsing
  npmToken: z.string().role('secret').default('').volatile(), // optional npm token for private packages
  gitExe: z.string().default('').volatile(), // optional full path to git.exe when git is not on PATH
});

const GET = (ref, fallback) => (ref && typeof ref.get === 'function' ? ref.get() : ref) ?? fallback;

/** Build ssh argv + env from a connection spec object (already resolved values, no .get wrappers). */
function sshConnection(spec) {
  const mode = spec.mode || 'alias';
  const webroot = spec.webroot || '/home/wwwroot';
  let args, env = process.env;
  const port = Number(spec.port) || 22;
  const user = spec.user || 'root';

  if (mode === 'password') {
    const host = (spec.host || '').trim();
    if (!host) throw new Error('密码模式必须填写主机地址');
    if (!spec.password) throw new Error('密码模式必须填写密码');
    const tag = 'rfm-' + process.pid + '-' + Math.random().toString(36).slice(2);
    const pwFile = join(tmpdir(), tag + '.pw');
    const jsFile = join(tmpdir(), tag + '.cjs');
    const cmdFile = join(tmpdir(), tag + '.cmd');
    writeFileSync(pwFile, Buffer.from(spec.password, 'utf8').toString('base64'), { mode: 0o600 });
    writeFileSync(jsFile,
      "const fs=require('node:fs');process.stdout.write(Buffer.from(fs.readFileSync(" + JSON.stringify(pwFile) + ",'utf8').trim(),'base64').toString('utf8'));",
      { mode: 0o600 });
    writeFileSync(cmdFile, '@echo off\r\n"' + process.execPath + '" "' + jsFile + '"\r\n', { mode: 0o600 });
    env = { ...process.env, SSH_ASKPASS: cmdFile, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: ':0' };
    args = ['-o', 'ConnectTimeout=15', '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'NumberOfPasswordPrompts=1', '-o', 'PreferredAuthentications=password', '-o', 'PubkeyAuthentication=no',
      '-p', String(port), user + '@' + host];
    return { args, env, webroot, label: user + '@' + host + ':' + port,
      cleanup: () => { try { unlinkSync(cmdFile); } catch {} try { unlinkSync(jsFile); } catch {} try { unlinkSync(pwFile); } catch {} } };
  }

  if (mode === 'key') {
    const host = (spec.host || '').trim();
    if (!host) throw new Error('私钥模式必须填写主机地址');
    if (!spec.privateKey) throw new Error('私钥模式必须选择私钥文件');
    args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'StrictHostKeyChecking=accept-new', '-p', String(port)];
    args.push('-i', spec.privateKey, '-o', 'IdentitiesOnly=yes');
    args.push(user + '@' + host);
    return { args, env, webroot, label: user + '@' + host + ':' + port };
  }

  // Alias mode: must name a real alias, otherwise fail loudly.
  const alias = (spec.sshTarget || '').trim();
  if (!alias) throw new Error('别名模式必须填写 SSH 别名');
  args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', alias];
  return { args, env, webroot, label: alias };
}

/** Resolve volatile config refs into a plain spec object. */
function configSpec(config) {
  return {
    mode: GET(config.mode, 'alias'), sshTarget: GET(config.sshTarget, ''),
    host: GET(config.host, ''), port: GET(config.port, 22), user: GET(config.user, 'root'),
    privateKey: GET(config.privateKey, ''), password: GET(config.password, ''),
    webroot: GET(config.webroot, '/home/wwwroot'),
    servers: GET(config.servers, '[]'), serverPasswords: GET(config.serverPasswords, '{}'),
    repos: GET(config.repos, '[]'),
    gitAccounts: GET(config.gitAccounts, '[]'), gitAccountTokens: GET(config.gitAccountTokens, '{}'),
    gitCache: GET(config.gitCache, ''), serverCache: GET(config.serverCache, ''),
    npmCache: GET(config.npmCache, ''), npmToken: GET(config.npmToken, ''), gitExe: GET(config.gitExe, ''),
  };
}

/* ---------------- Multi-server support ---------------- */

/** Parse the server metadata list. Each entry: {id,name,mode,sshTarget,host,port,user,privateKey,webroot}. */
function serverList(spec) {
  let list = [];
  try { list = JSON.parse(spec.servers || '[]'); } catch {}
  if (!Array.isArray(list)) list = [];
  return list.filter(s => s && s.id).map(s => ({
    id: String(s.id), name: String(s.name || s.id),
    mode: String(s.mode || 'alias'), sshTarget: String(s.sshTarget || ''),
    host: String(s.host || ''), port: Number(s.port) || 22, user: String(s.user || 'root'),
    privateKey: String(s.privateKey || ''), webroot: String(s.webroot || '/home/wwwroot'),
  }));
}

/** Resolve the connection spec for a server id, or the legacy single connection when no id/empty list. */
function connectionFor(spec, id) {
  const list = serverList(spec);
  if (!id || list.length === 0) {
    return sshConnection(spec); // legacy single connection
  }
  const s = list.find(x => x.id === id);
  if (!s) throw new Error('未找到服务器: ' + id);
  let passwords = {};
  try { passwords = JSON.parse(spec.serverPasswords || '{}'); } catch {}
  const merged = {
    mode: s.mode, sshTarget: s.sshTarget, host: s.host, port: s.port, user: s.user,
    privateKey: s.privateKey, webroot: s.webroot,
    password: String(passwords[id] || ''),
  };
  return sshConnection(merged);
}

/* ---------------- Git support (read-only browser) ---------------- */

function gitCacheDir(spec) {
  const dir = (spec.gitCache || '').trim() || join(tmpdir(), 'rfm-git-cache');
  try { mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

/* ---------------- Server file cache (separate from Git cache) ---------------- */

/** Local cache root for server file browsing; independent of the Git cache. */
function serverCacheDir(spec) {
  const dir = (spec.serverCache || '').trim() || join(tmpdir(), 'rfm-server-cache');
  try { mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

/** Cache namespace for one server, so multiple servers never collide. */
function serverCacheNs(cacheRoot, serverId) {
  const key = String(serverId || 'default').replace(/[^\w.-]/g, '_');
  const dir = join(cacheRoot, key);
  try { mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

/** File holding the cached directory listing for one remote path. */
function serverCacheFile(ns, remotePath) {
  const safe = String(remotePath || '').replace(/[^\w.-]/g, '_').slice(0, 200) || '_root';
  return join(ns, safe + '.json');
}

function serverCacheRead(ns, remotePath) {
  try {
    const txt = readFileSync(serverCacheFile(ns, remotePath), 'utf8');
    const parsed = JSON.parse(txt);
    if (parsed && Array.isArray(parsed.items)) return parsed.items;
  } catch {}
  return null;
}

function serverCacheWrite(ns, remotePath, items) {
  try { writeFileSync(serverCacheFile(ns, remotePath), JSON.stringify({ t: Date.now(), items }), 'utf8'); } catch {}
}

function serverCacheInvalidate(ns) {
  try { rmSync(ns, { recursive: true, force: true }); } catch {}
  try { mkdirSync(ns, { recursive: true }); } catch {}
}

/** Extract the host from a git URL (https://host/..., git@host:...). */
function gitHost(url) {
  const m = String(url || '').match(/(?:https?:\/\/|git@)([^\/:]+)/i);
  return m ? m[1].toLowerCase() : '';
}

/* ---------------- npm registry support (read-only package browser) ---------------- */

/** Separate local cache root for npm package browsing. */
function npmCacheDir(spec) {
  const dir = (spec.npmCache || '').trim() || join(tmpdir(), 'rfm-npm-cache');
  try { mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

/** Default npm registry; overridable per-request. */
function npmRegistry(registryOverride) {
  const base = String(registryOverride || '').trim();
  return (base || 'https://registry.npmjs.org').replace(/\/$/, '');
}

/** npm package name from a repo url stored as "npm:<name>". */
function npmPkgName(url) {
  const m = String(url || '').match(/^npm:(.+)$/);
  return m ? m[1] : '';
}

/** Fetch JSON from an npm-style registry with optional token. */
async function npmFetch(url, token) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(url, { headers });
  const t = await r.text();
  let d;
  try { d = JSON.parse(t); } catch { throw new Error('npm registry 返回非 JSON: ' + t.slice(0, 160)); }
  if (!r.ok) throw new Error('npm registry 错误 ' + r.status + ': ' + (d.message || t.slice(0, 160)));
  return d;
}

/** Probe an exact package name in the registry (returns summary or null; 404 is normal). */
async function npmProbe(pkg, registry, token) {
  try {
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const r = await fetch(registry + '/' + encodeURIComponent(pkg).replace('%40', '@').replace('%2F', '/'), { headers });
    if (!r.ok) return null;
    const d = await r.json();
    return {
      name: d.name || pkg,
      version: d['dist-tags'] && d['dist-tags'].latest || '',
      description: d.description || '',
      author: (d.author && (d.author.name || d.author))
        || (d.publisher && (d.publisher.username || d.publisher.name))
        || (d.maintainers && d.maintainers[0] && d.maintainers[0].name)
        || (d._npmUser && d._npmUser.name)
        || '',
    };
  } catch { return null; }
}

/** List published versions of a package: [{version, distTag, latest, time}]. */
async function npmListVersions(pkg, registry, token) {
  const d = await npmFetch(registry + '/' + encodeURIComponent(pkg).replace('%40', '@').replace('%2F', '/'), token);
  const versions = d.versions || {};
  const latest = d['dist-tags'] && d['dist-tags'].latest;
  const times = d.time || {};
  const out = Object.keys(versions).map(v => ({
    version: v,
    latest: v === latest,
    time: times[v] || '',
    deprecated: !!(versions[v] && versions[v].deprecated),
    tarball: versions[v] && versions[v].dist && versions[v].dist.tarball,
  }));
  // Semver-ish descending: latest tag first, then by version string reverse (good enough for browsing).
  out.sort((a, b) => (a.latest === b.latest ? (a.version < b.version ? 1 : -1) : (a.latest ? -1 : 1)));
  return out;
}

/** Resolve a version's tarball URL (latest when no version given). */
async function npmResolveTarball(pkg, version, registry, token) {
  const d = await npmFetch(registry + '/' + encodeURIComponent(pkg).replace('%40', '@').replace('%2F', '/'), token);
  const v = version && d.versions && d.versions[version] ? version : (d['dist-tags'] && d['dist-tags'].latest);
  if (!v || !d.versions[v]) throw new Error('npm 包 ' + pkg + ' 没有版本 ' + (version || '(latest)'));
  return { version: v, tarball: d.versions[v].dist && d.versions[v].dist.tarball };
}

/** Parse accounts (metadata only; tokens stay in the separate secret map). */
function gitAccounts(spec) {
  let a = [];
  try { a = JSON.parse(spec.gitAccounts || '[]'); } catch {}
  if (!Array.isArray(a)) a = [];
  let tokens = {};
  try { tokens = JSON.parse(spec.gitAccountTokens || '{}'); } catch {}
  return a.filter(x => x && x.id).map(x => ({
    id: String(x.id), name: String(x.name || x.id), type: String(x.type || 'github'),
    apiBase: String(x.apiBase || ''), username: String(x.username || ''), hasToken: !!tokens[x.id],
  }));
}

/** Resolve an account's token from the secret map. */
function gitAccountToken(spec, id) {
  let tokens = {};
  try { tokens = JSON.parse(spec.gitAccountTokens || '{}'); } catch {}
  return String(tokens[id] || '');
}

/** Parse selected repo list. */
function gitRepos(spec) {
  let repos = [];
  try { repos = JSON.parse(spec.repos || '[]'); } catch {}
  if (!Array.isArray(repos)) repos = [];
  return repos.filter(r => r && r.id && r.url).map(r => ({
    id: String(r.id), name: String(r.name || r.id), url: String(r.url),
    branch: String(r.branch || ''), host: gitHost(r.url), accountId: String(r.accountId || ''),
  }));
}

/** Find an account by id (full record from config). */
function gitAccountById(spec, id) {
  let a = [];
  try { a = JSON.parse(spec.gitAccounts || '[]'); } catch {}
  return (Array.isArray(a) ? a : []).find(x => String(x && x.id) === String(id));
}

/**
 * List repositories from a platform API for one account.
 * Returns [{id,name,fullName,cloneUrl,branch,private}] or throws with a readable message.
 */
/**
 * Verify a token directly (type + token + optional apiBase) and return account identity + repos.
 * Used by the "add account" flow so the user only supplies a token.
 */
export async function gitVerifyToken(type, token, apiBase, username) {
  let url, headers = {}, userUrl, userHeaders = {}, userParser, parser;
  if (type === 'github') {
    url = 'https://api.github.com/user/repos?per_page=100&sort=updated';
    userUrl = 'https://api.github.com/user';
    if (token) { headers.Authorization = 'Bearer ' + token; userHeaders.Authorization = 'Bearer ' + token; }
    headers['User-Agent'] = userHeaders['User-Agent'] = 'dsh-remote-file-manager';
    userParser = j => ({ login: j.login, name: j.name });
    parser = j => j.map(r => ({ id: String(r.id), name: r.name, fullName: r.full_name, cloneUrl: r.clone_url, branch: r.default_branch, private: r.private }));
  } else if (type === 'gitee') {
    url = 'https://gitee.com/api/v5/user/repos?per_page=100&sort=pushed';
    userUrl = 'https://gitee.com/api/v5/user';
    if (token) { url += '&access_token=' + encodeURIComponent(token); userUrl += '?access_token=' + encodeURIComponent(token); }
    userParser = j => ({ login: j.login, name: j.name });
    // Gitee's repo list has no clone_url: use html_url (https clone URL) as the fallback.
    parser = j => j.map(r => ({ id: String(r.id), name: r.name, fullName: r.full_name, cloneUrl: r.clone_url || r.html_url, branch: r.default_branch, private: r.private }));
  } else if (type === 'gitlab') {
    const base = (apiBase || 'https://gitlab.com').replace(/\/$/, '');
    url = base + '/api/v4/projects?membership=true&per_page=100';
    userUrl = base + '/api/v4/user';
    if (token) { headers['PRIVATE-TOKEN'] = token; userHeaders['PRIVATE-TOKEN'] = token; }
    userParser = j => ({ login: j.username, name: j.name });
    parser = j => j.map(r => ({ id: String(r.id), name: r.name, fullName: r.path_with_namespace, cloneUrl: r.http_url_to_repo, branch: r.default_branch, private: r.visibility === 'private' }));
  } else if (type === 'gitea') {
    // Gitea self-hosted: /api/v1/user, /api/v1/user/repos. Token via Authorization: token <token>.
    const base = (apiBase || '').replace(/\/$/, '');
    if (!base) throw new Error('Gitea 需要填写服务器地址，例如 https://git.hluse.cn');
    url = base + '/api/v1/user/repos?limit=100&sort=updated';
    userUrl = base + '/api/v1/user';
    if (token) { headers.Authorization = 'token ' + token; userHeaders.Authorization = 'token ' + token; }
    userParser = j => ({ login: j.login, name: j.full_name || j.username || j.login });
    parser = j => (Array.isArray(j) ? j : []).map(r => ({
      id: String(r.id), name: r.name, fullName: r.full_name,
      cloneUrl: r.clone_url || (base + '/' + r.full_name + '.git'),
      branch: r.default_branch, private: !!r.private,
    }));
  } else if (type === 'npm') {
    // npm: verify token via whoami; list the account's published packages. Token optional for public search.
    const base = (apiBase || 'https://registry.npmjs.org').replace(/\/$/, '');
    const hint = String(username || apiBase || '').trim();
    let account = {}, repos = [], lastErr = '';
    if (token) {
      try {
        const d = await npmFetch(base + '/-/whoami', token);
        const uname = d.username || hint;
        account = { login: uname, name: 'npm:' + uname };
        const up = await npmFetch(base + '/-/user/' + encodeURIComponent(uname) + '/package', token);
        for (const name of Object.keys(up || {})) {
          repos.push({ id: name, name, fullName: name, cloneUrl: 'npm:' + name, branch: '', private: up[name] === 'write' ? false : true });
        }
      } catch (e) { lastErr = e.message; }
    }
    if (!repos.length && hint) {
      // Public fallback: search by author username.
      try {
        const q = hint.startsWith('author:') ? hint : 'author:' + hint;
        const d = await npmFetch(base + '/-/v1/search?text=' + encodeURIComponent(q) + '&size=100', '');
        for (const o of (d.objects || [])) {
          const name = o.package && o.package.name;
          if (!name) continue;
          repos.push({ id: name, name, fullName: name, cloneUrl: 'npm:' + name, branch: (o.package.version || ''), private: false });
        }
        if (!account.login) account = { login: hint.replace(/^author:/, ''), name: 'npm 账户' };
      } catch (e) { lastErr = lastErr || e.message; }
    }
    if (!account.login && !repos.length) throw new Error('npm 验证失败：' + (lastErr || '请填写 npm 用户名，或提供 token'));
    return { account: account || {}, repos, note: repos.length ? '' : '未找到包：请确认用户名，或用 token 列出你有权限的包' };
  } else if (type === 'cnb') {
    let base = (apiBase || 'https://api.cnb.cool').replace(/\/$/, '');
    if (base.includes('/api/')) base = base.slice(0, base.indexOf('/api/'));
    userUrl = base + '/user';
    if (token) { userHeaders.Authorization = 'Bearer ' + token; userHeaders.Accept = 'application/json'; }
    userParser = j => ({ login: j.username || j.login || j.name || j.slug, name: j.name || j.nickname });
    parser = j => (Array.isArray(j) ? j : (j.data || j.repos || j.list || [])).map(r => ({
      id: String(r.id || r.name || r.slug), name: r.name || r.slug, fullName: r.path || r.fullName || r.full_name || r.slug || r.name,
      cloneUrl: r.cloneUrl || r.clone_url || r.url || (r.web_url ? r.web_url + '.git' : (r.path ? 'https://cnb.cool/' + r.path + '.git' : '')), branch: r.defaultBranch || r.default_branch || '', private: r.visibility_level === 'Private' || !!r.private,
    }));
    // CNB: try multiple repo endpoint/auth variants.
    const candidates = [
      { u: base + '/user/repos?page=1&page_size=100', h: { Authorization: 'Bearer ' + token, Accept: 'application/json' } },
      { u: base + '/user/repos?page=1&page_size=100&access_token=' + encodeURIComponent(token), h: {} },
      { u: base + '/repos?page=1&page_size=100', h: { Authorization: 'Bearer ' + token } },
    ];
    let account = null, repos = [], lastErr = '';
    const fetchRetry = async (u, opts) => {
      let err;
      for (let i = 0; i < 3; i++) {
        try { return await fetch(u, opts); } catch (e) { err = e; await new Promise(r => setTimeout(r, 300 * (i + 1))); }
      }
      throw err;
    };
    try {
      const ur = await fetchRetry(userUrl, { headers: userHeaders });
      const ud = await ur.json();
      if (ur.ok) account = userParser(ud); else lastErr = ud.errmsg || ud.message || ('HTTP ' + ur.status);
    } catch (e) { lastErr = e.message; }
    for (const c of candidates) {
      try {
        const rr = await fetchRetry(c.u, { headers: c.h });
        const tt = await rr.text();
        let dd; try { dd = JSON.parse(tt); } catch { continue; }
        if (!rr.ok) { lastErr = dd.errmsg || dd.message || ('HTTP ' + rr.status); continue; }
        const items = parser(dd);
        if (Array.isArray(items)) { repos = items; break; }
      } catch (e) { lastErr = e.message; }
    }
    if (!account && !repos.length) throw new Error('CNB token 验证失败：' + (lastErr || '请检查 token 是否有效'));
    return { account: account || {}, repos, note: repos.length === 0 ? 'token 有效，但未返回仓库（可能需要给 token 授予仓库权限）' : '' };
  } else {
    throw new Error('未知的 Git 账户类型: ' + type);
  }

  const readJson = async (u, h) => {
    const r = await fetch(u, { headers: h });
    const t = await r.text();
    let d; try { d = JSON.parse(t); } catch { throw new Error('API 返回非 JSON: ' + t.slice(0, 200)); }
    if (!r.ok) throw new Error('API 错误 ' + r.status + ': ' + (d.message || d.errmsg || d.error || t.slice(0, 200)));
    return d;
  };
  let account = {}, repos = [];
  try { const ud = await readJson(userUrl, userHeaders); account = userParser(ud) || {}; } catch (e) { throw new Error('验证 token 失败：' + e.message); }
  const rd = await readJson(url, headers);
  repos = parser(rd);
  if (!Array.isArray(repos)) throw new Error('无法解析仓库列表');
  return { account, repos };
}

async function gitApiListRepos(spec, accountId) {
  const acc = gitAccountById(spec, accountId);
  if (!acc) throw new Error('未找到 Git 账户');
  const type = String(acc.type || 'github');
  const token = gitAccountToken(spec, accountId);
  const apiBase = (acc.apiBase || '').trim();
  const username = (acc.username || '').trim();

  let url, headers = {}, parser;
  if (type === 'github') {
    url = 'https://api.github.com/user/repos?per_page=100&sort=updated';
    if (token) headers.Authorization = 'Bearer ' + token;
    headers['User-Agent'] = 'dsh-remote-file-manager';
    parser = j => j.map(r => ({ id: String(r.id), name: r.name, fullName: r.full_name, cloneUrl: r.clone_url, branch: r.default_branch, private: r.private }));
  } else if (type === 'gitee') {
    url = 'https://gitee.com/api/v5/user/repos?per_page=100&sort=pushed';
    if (token) url += '&access_token=' + encodeURIComponent(token);
    // Gitee's repo list has no clone_url: use html_url (https clone URL) as the fallback.
    parser = j => j.map(r => ({ id: String(r.id), name: r.name, fullName: r.full_name, cloneUrl: r.clone_url || r.html_url, branch: r.default_branch, private: r.private }));
  } else if (type === 'gitlab') {
    const base = apiBase || 'https://gitlab.com';
    url = base.replace(/\/$/, '') + '/api/v4/projects?membership=true&per_page=100';
    if (token) headers['PRIVATE-TOKEN'] = token;
    parser = j => j.map(r => ({ id: String(r.id), name: r.name, fullName: r.path_with_namespace, cloneUrl: r.http_url_to_repo, branch: r.default_branch, private: r.visibility === 'private' }));
  } else if (type === 'gitea') {
    const base = (apiBase || '').replace(/\/$/, '');
    if (!base) throw new Error('Gitea 需要填写服务器地址，例如 https://git.hluse.cn');
    url = base + '/api/v1/user/repos?limit=100&sort=updated';
    if (token) headers.Authorization = 'token ' + token;
    parser = j => (Array.isArray(j) ? j : []).map(r => ({
      id: String(r.id), name: r.name, fullName: r.full_name,
      cloneUrl: r.clone_url || (base + '/' + r.full_name + '.git'),
      branch: r.default_branch, private: !!r.private,
    }));
  } else if (type === 'npm') {
    const base = (apiBase || 'https://registry.npmjs.org').replace(/\/$/, '');
    const hint = String(username || '').trim();
    let out = [];
    if (token) {
      try {
        const who = await npmFetch(base + '/-/whoami', token);
        const uname = who.username || hint;
        const up = await npmFetch(base + '/-/user/' + encodeURIComponent(uname) + '/package', token);
        out = Object.keys(up || {}).map(name => ({ id: name, name, fullName: name, cloneUrl: 'npm:' + name, branch: '', private: false }));
      } catch {}
    }
    if (!out.length && hint) {
      const q = hint.startsWith('author:') ? hint : 'author:' + hint;
      const d = await npmFetch(base + '/-/v1/search?text=' + encodeURIComponent(q) + '&size=100', '');
      out = (d.objects || []).map(o => ({ id: o.package.name, name: o.package.name, fullName: o.package.name, cloneUrl: 'npm:' + o.package.name, branch: o.package.version || '', private: false })).filter(x => x.name);
    }
    if (!out.length) throw new Error('未找到 npm 包（检查用户名 / token）');
    return out;
  } else if (type === 'cnb') {
    // CNB Open API: scan several endpoint/auth variants; the exact scheme is not officially documented.
    let base = (apiBase || 'https://api.cnb.cool').replace(/\/$/, '');
    if (base.includes('/api/')) base = base.slice(0, base.indexOf('/api/')); // only strip a path segment, not the api.cnb.cool hostname
    const candidates = [
      { u: base + '/user/repos?page=1&page_size=100', h: { Authorization: 'Bearer ' + token, Accept: 'application/json' } },
      { u: base + '/user/repos?page=1&page_size=100&access_token=' + encodeURIComponent(token), h: {} },
      { u: base + '/repos?page=1&page_size=100', h: { Authorization: 'Bearer ' + token } },
      { u: base + '/user', h: { Authorization: 'Bearer ' + token, Accept: 'application/json' } },
    ];
    parser = j => (Array.isArray(j) ? j : (j.data || j.repos || j.list || [])).map(r => ({
      id: String(r.id || r.name || r.slug), name: r.name || r.slug, fullName: r.path || r.fullName || r.slug || r.name,
      cloneUrl: r.cloneUrl || r.clone_url || r.url || (r.web_url ? r.web_url + '.git' : (r.path ? 'https://cnb.cool/' + r.path + '.git' : '')),
      branch: r.defaultBranch || r.default_branch || '', private: !!r.private,
    }));
    // Try each candidate until one returns a non-error JSON array (with retries for flaky network).
    let lastErr = '';
    const fetchRetry = async (u, opts) => {
      let err;
      for (let i = 0; i < 3; i++) {
        try { return await fetch(u, opts); } catch (e) { err = e; await new Promise(r => setTimeout(r, 300 * (i + 1))); }
      }
      throw err;
    };
    for (const c of candidates) {
      try {
        const rr = await fetchRetry(c.u, { headers: c.h });
        const tt = await rr.text();
        let dd;
        try { dd = JSON.parse(tt); } catch { continue; }
        if (!rr.ok) { lastErr = (dd.errmsg || dd.message || ('HTTP ' + rr.status)); continue; }
        const items = parser(dd);
        if (Array.isArray(items)) return items;
      } catch (e) { lastErr = e.message; }
    }
    throw new Error('CNB API 列仓库失败：' + (lastErr || '未找到可用端点，请检查 token 和 API 地址'));
  } else {
    throw new Error('未知的 Git 账户类型: ' + type);
  }

  // Use Node's fetch to call the platform API.
  const res = fetch(url, { headers });
  return Promise.resolve(res).then(async r => {
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { throw new Error('API 返回非 JSON: ' + text.slice(0, 200)); }
    if (!r.ok) throw new Error('API 错误 ' + r.status + ': ' + (data.message || data.errmsg || text.slice(0, 200)));
    const items = parser(data);
    if (!Array.isArray(items)) throw new Error('无法解析仓库列表');
    return items;
  });
}

/** Resolve the git executable: configured path, PATH, or common Windows/PortableGit locations. */
function gitBinary(spec) {
  const configured = (spec.gitExe || '').trim();
  const candidates = [
    configured, 'git',
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
    'D:\\Tools\\PortableGit\\cmd\\git.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      execFileSync(c, ['--version'], { timeout: 5000, windowsHide: true, stdio: 'ignore' });
      return c;
    } catch {}
  }
  throw new Error('找不到 git，请在设置里填写 git.exe 路径');
}

/** Which auth header style a URL/token needs. */
function authExtraHeader(url, token, username) {
  if (!token) return null;
  const u = url.toLowerCase();
  // Gitee HTTPS clone needs HTTP Basic with username:token (the `token <t>` header
  // works for the REST API but NOT for git-over-HTTP, which then asks for a Username).
  if (u.includes('gitee.com')) {
    const user = String(username || '').trim() || 'gitee';
    return 'Authorization: Basic ' + Buffer.from(user + ':' + token).toString('base64');
  }
  // CNB: Basic(cnb:token); GitHub / others: Bearer.
  if (u.includes('cnb.cool')) return 'Authorization: Basic ' + Buffer.from('cnb:' + token).toString('base64');
  return 'Authorization: Bearer ' + token;
}

/** Resolve a repo's account username from its accountId (needed by Gitee basic auth). */
function repoUsername(spec, repo) {
  const acc = gitAccountById(spec, repo && repo.accountId);
  return acc ? String(acc.username || '').trim() : '';
}

/** Run git with an optional secret extraheader (token never appears in the repo URL or on disk). */
function gitRun(args, url, token, cwd, spec, username) {
  // Without a token, allow the machine's own git credentials (credential manager / .git-credentials).
  // With a token, disable helpers so the secret header is the only auth used.
  const full = token ? ['-c', 'credential.helper=', ...args] : [...args];
  const header = authExtraHeader(url, token, username);
  if (header) full.splice(0, 0, '-c', 'http.extraHeader=' + header);
  let out = '', err = '';
  try {
    const r = execFileSync(gitBinary(spec), ['-c', 'core.quotepath=false', ...full], {
      cwd, encoding: 'utf8', timeout: 120000, windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      maxBuffer: 16 * 1024 * 1024,
    });
    out = r || '';
  } catch (e) {
    err = (e.stderr ? String(e.stderr) : String(e.message)) || '';
    out = e.stdout ? String(e.stdout) : '';
    if (err) {
      const low = err.toLowerCase();
      let hint = '';
      if (/credentials have expired|访问凭证已经过期|authentication failed|401|403/.test(low))
        hint = '\n\n提示：访问令牌可能已过期或权限不足，请在插件设置里重新验证该账户并更新 token。';
      else if (/could not read username|terminal prompts disabled/.test(low))
        hint = '\n\n提示：仓库需要认证但 token 未生效。请确认该账户的 token 已保存，并在设置里重新验证。';
      throw new Error(err.trim().slice(0, 500) + hint);
    }
  }
  return out;
}

/**
 * Remove a directory tree robustly on Windows: git objects are often read-only,
 * which makes Node's rmSync fail with EPERM. Make files writable first, then retry.
 */
function rmrf(dir) {
  if (!existsSync(dir)) return;
  const makeWritable = (d) => {
    try {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        const st = statSync(p);
        if (st.isDirectory()) makeWritable(p);
        else { try { chmodSync(p, 0o666); } catch {} }
      }
    } catch {}
  };
  makeWritable(dir);
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); return; } catch {}
  try { rmSync(dir, { recursive: true, force: true }); } catch (e) { throw new Error('删除失败（权限不足，可能被占用）：' + e.message); }
}

/** Recursively copy a directory tree (used when moving across disks). */
function copyDir(from, to) {
  mkdirSync(to, { recursive: true });
  for (const n of readdirSync(from)) {
    const src = join(from, n);
    const dst = join(to, n);
    const st = statSync(src);
    if (st.isDirectory()) copyDir(src, dst);
    else {
      try { chmodSync(src, 0o666); } catch {}
      writeFileSync(dst, readFileSync(src));
    }
  }
}

/**
 * Move a directory tree: same-volume rename (instant), cross-volume copy+delete.
 * Refuses to move a directory into itself. Returns {moved, from, to, bytes}.
 */
function moveDir(from, to) {
  if (!existsSync(from)) return { moved: false, reason: '源目录不存在' };
  const f = resolve(from), t = resolve(to);
  if (f === t) return { moved: false, reason: '源和目标相同' };
  if (t.startsWith(f + sep)) return { moved: false, reason: '目标目录不能位于源目录内部' };
  if (existsSync(t)) return { moved: false, reason: '目标目录已存在，未覆盖' };
  let bytes = 0;
  try {
    const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); const s = statSync(p); if (s.isDirectory()) walk(p); else bytes += s.size; } };
    walk(f);
  } catch {}
  try {
    renameSync(f, t); // same volume, preserves everything instantly
    return { moved: true, from: f, to: t, bytes };
  } catch {
    // Cross-volume or locked: copy then delete. If copy fails, leave source intact.
    try {
      copyDir(f, t);
      rmrf(f);
      return { moved: true, from: f, to: t, bytes, crossVolume: true };
    } catch (e) {
      try { rmSync(t, { recursive: true, force: true }); } catch {}
      return { moved: false, reason: '转移失败：' + e.message };
    }
  }
}

/** Download an npm tarball and extract it into dir (flat, stripping the leading package/). */
async function npmDownload(pkg, version, registry, token, dir) {
  const { version: ver, tarball } = await npmResolveTarball(pkg, version, registry, token);
  const marker = join(dir, '.npm-package.json');
  // Already cached this exact version?
  try {
    const m = JSON.parse(readFileSync(marker, 'utf8'));
    if (m.version === ver && existsSync(join(dir, 'package.json'))) return ver;
  } catch {}
  rmrf(dir);
  mkdirSync(dir, { recursive: true });
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(tarball, { headers });
  if (!r.ok) throw new Error('下载 npm tarball 失败: HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  const tgz = join(dir, '.pkg.tgz');
  writeFileSync(tgz, buf);
  try {
    execFileSync('tar', ['-xzf', tgz, '-C', dir, '--strip-components=1'], { timeout: 120000, windowsHide: true, stdio: 'pipe' });
  } catch (e) {
    // fallback: extract without strip then move package/* up
    try { execFileSync('tar', ['-xzf', tgz, '-C', dir], { timeout: 120000, windowsHide: true, stdio: 'pipe' });
      const sub = join(dir, 'package');
      if (existsSync(sub)) for (const n of readdirSync(sub)) {
        const src = join(sub, n), dst = join(dir, n);
        try { renameSync(src, dst); } catch { copyDir(src, dst); }
      }
      rmrf(sub);
    } catch (e2) { throw new Error('解压 npm 包失败: ' + (e2.stderr ? String(e2.stderr) : e2.message)); }
  }
  try { unlinkSync(tgz); } catch {}
  writeFileSync(marker, JSON.stringify({ pkg, version: ver, registry }), 'utf8');
  return ver;
}

/** Cache dir for one package (options: {pkg, version, registry, token}). */
async function npmEnsure(opts, spec) {
  const pkg = String(opts.pkg || '').trim();
  if (!pkg) throw new Error('缺少包名');
  const key = pkg.replace(/[^\w.-]/g, '_') + '__' + String(opts.version || 'latest').replace(/[^\w.-]/g, '_');
  const dir = join(npmCacheDir(spec), key);
  const registry = npmRegistry(opts.registry);
  const ver = await npmDownload(pkg, opts.version || '', registry, opts.token || '', dir);
  return { dir, version: ver };
}

/** Clone or update a repo into the local cache; return its working dir. */
function gitEnsure(repo, token, spec, force) {
  const username = repoUsername(spec, repo);
  const dir = join(gitCacheDir(spec), repo.id.replace(/[^\w.-]/g, '_'));
  const gitDir = join(dir, '.git');
  // Self-heal an incomplete/corrupt checkout (e.g. an interrupted clone left
  // objects/refs but no HEAD/config, which makes git report "not a git repository").
  if (existsSync(dir) && (!existsSync(join(gitDir, 'HEAD')) || !existsSync(join(gitDir, 'config')))) {
    try { rmrf(dir); } catch {}
  }
  if (!existsSync(gitDir)) {
    mkdirSync(dir, { recursive: true });
    const url = repo.url;
    const args = ['clone', '--depth', '1'];
    if (repo.branch) args.push('--branch', repo.branch);
    args.push(url, '.');
    gitRun(args, url, token, dir, spec, username);
  } else if (force) {
    const url = repo.url;
    // Find the branch currently checked out and refresh it from the remote.
    let branch = repo.branch || '';
    try { branch = gitRun(['rev-parse', '--abbrev-ref', 'HEAD'], url, '', dir, spec).trim(); } catch {}
    if (branch && branch !== 'HEAD') {
      gitRun(['fetch', '--depth', '1', 'origin', branch], url, token, dir, spec, username);
      gitRun(['reset', '--hard', 'FETCH_HEAD'], url, token, dir, spec, username);
    }
  }
  return dir;
}

/** List remote branches of a repo (uses ls-remote; does not require a full checkout). */
function gitBranches(repo, token, spec) {
  const url = repo.url;
  const out = gitRun(['ls-remote', '--heads', url], url, token, undefined, spec, repoUsername(spec, repo));
  const branches = [];
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*([0-9a-f]+)\s+refs\/heads\/(.+)$/);
    if (m) branches.push(m[2]);
  }
  return branches;
}

/** Switch the checkout to a branch (fetch it shallow, then create/reset the local branch). */
function gitCheckout(dir, repo, token, spec, branch) {
  if (!branch) throw new Error('未指定分支');
  const url = repo.url;
  const username = repoUsername(spec, repo);
  // Fetch the specific branch; in a shallow clone only the default branch exists locally,
  // so create/reset the local branch from FETCH_HEAD rather than checking out a local ref.
  gitRun(['fetch', '--depth', '1', 'origin', branch], url, token, dir, spec, username);
  gitRun(['checkout', '-B', branch, 'FETCH_HEAD'], url, token, dir, spec, username);
  return branch;
}

/** List one directory level inside a repo checkout. */
function gitList(dir, rel) {
  const base = resolve(dir);
  const target = resolve(base, rel || '.');
  if (target !== base && !target.startsWith(base + sep)) throw new Error('路径超出仓库范围');
  const out = [];
  for (const name of readdirSync(target)) {
    if (name === '.git') continue;
    const p = join(target, name);
    const st = statSync(p);
    out.push({
      name, type: st.isDirectory() ? 'dir' : 'file',
      size: st.isFile() ? st.size : 0,
      mtime: new Date(st.mtimeMs).toISOString().slice(0, 16).replace('T', ' '),
    });
  }
  out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'dir' ? -1 : 1)));
  return out;
}

/** Pass the script to remote bash over stdin to avoid multi-layer shell escaping. */
function sshRun(script, conn, timeoutMs) {
  return new Promise((resolve) => {
    const p = spawn('ssh', [...conn.args, 'bash', '-s'], { env: conn.env });
    let out = '', err = '', timedOut = false, timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try { p.kill(); } catch {}
      }, timeoutMs);
    }
    p.stdout.on('data', d => out += d);
    p.stderr.on('data', d => err += d);
    p.on('close', code => {
      if (timer) clearTimeout(timer);
      if (conn.cleanup) conn.cleanup();
      if (timedOut) err += (err ? '\n' : '') + '[命令超时（' + Math.round(timeoutMs / 1000) + ' 秒），已终止]';
      resolve({ out, err, code: timedOut ? -1 : code });
    });
    p.on('error', e => { if (timer) clearTimeout(timer); if (conn.cleanup) conn.cleanup(); resolve({ out: '', err: String(e), code: -1 }); });
    p.stdin.end(script);
  });
}

async function remote(cmd, conn) {
  const r = await sshRun(cmd, conn);
  if (r.code !== 0) throw new Error((r.err.trim() || `ssh exit ${r.code}`) + (r.err.trim() ? '' : ` (args: ${conn.args.join(' ')})`));
  return r.out;
}

function safePath(p, root) {
  // Path semantics are POSIX (the remote host is Linux); never use node:path.resolve
  // here — on Windows it turns "/home/wwwroot/x" into "C:\home\wwwroot\x".
  // `root` is only the DEFAULT STARTING directory, not an access boundary: the user
  // may browse any path the SSH account can read (e.g. /etc, /home, /var).
  const rootAbs = posix.resolve(String(root || '/'));
  if (typeof p !== 'string' || !p) return rootAbs;
  // Absolute paths are used as-is; relative paths resolve against the starting dir.
  // No containment check — remote permission checks are the only limit.
  return p.startsWith('/') ? posix.resolve(p) : posix.resolve(rootAbs, p);
}

function q(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

function json(res, obj, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

/* ---------------- interactive SSH terminal sessions (PTY) ---------------- */

const TERM_BUFFER_MAX = 512 * 1024;

/** Append raw terminal output to a bounded ring buffer. */
function termAppend(session, chunk) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
  if (!buf.length) return;
  session.buffer.push(buf);
  session.bufferedBytes += buf.length;
  session.totalBytes += buf.length;
  while (session.bufferedBytes > TERM_BUFFER_MAX && session.buffer.length > 0) {
    const first = session.buffer[0];
    const excess = session.bufferedBytes - TERM_BUFFER_MAX;
    if (excess >= first.length) {
      session.buffer.shift();
      session.bufferedBytes -= first.length;
      session.baseOffset += first.length;
    } else {
      session.buffer[0] = first.subarray(excess);
      session.bufferedBytes -= excess;
      session.baseOffset += excess;
    }
  }
}

/** Read buffered terminal output after a byte offset; returned data is base64. */
function termRead(session, offset) {
  const from = Math.max(Number(offset) || 0, session.baseOffset);
  if (from >= session.totalBytes) return { data: '', offset: session.totalBytes };
  let skip = from - session.baseOffset;
  const parts = [];
  for (const chunk of session.buffer) {
    if (skip >= chunk.length) { skip -= chunk.length; continue; }
    parts.push(skip > 0 ? chunk.subarray(skip) : chunk);
    skip = 0;
  }
  return { data: Buffer.concat(parts).toString('base64'), offset: session.totalBytes };
}

function termCleanup(session) {
  try { if (session.conn && session.conn.cleanup) session.conn.cleanup(); } catch {}
}

export function apply(ctx, config) {
  const termSessions = new Map();
  let termSeq = 0;

  ctx.inject(['settings'], (child) => child.effect(
    () => child.settings.configure({ auto: true }, ctx.fiber),
    'remote-file-manager.settings',
  ));

  // Tell the agent how to reuse the configured connections.
  ctx.inject(['systemPrompt'], (promptCtx) => promptCtx.effect(() => promptCtx.systemPrompt.section({
    name: 'remote-file-manager',
    text: 'Remote File Manager is configured in this profile with ready-to-use SSH servers, Git accounts and npm registries. Whenever a task involves a remote server / VPS / host, SSH, deploying, server files or logs, nginx/systemd/docker, Git repositories, or npm packages — even if the user never says "server" explicitly — call rfm_connections first to discover the configured connections, then use rfm_exec (run remote commands), rfm_server_files / rfm_server_write (files under webroot), and rfm_git_files. Prefer these over local ssh or guessing connection details. Never ask the user for host, IP, port, token, webroot, alias, or repo URL that rfm_connections can provide.',
  }), 'rfm.prompt'));

  // Agent tools: let chat tasks reuse the connections configured in this plugin.
  ctx.inject(['tools'], (toolCtx) => toolCtx.effect(() => {
    const spec = () => configSpec(config);

    // Shared server-file operation (list/read/write/mkdir/delete) using a selected SSH connection.
    const serverOp = async (action, path, content, serverId) => {
      const conn = connectionFor(spec(), serverId);
      const root = conn.webroot;
      if (action === 'list') {
        const dir = safePath(path || root, root);
        const out = await remote('python3 - ' + q(dir) + ' <<\'PY\'\nimport os,json,sys\nd=sys.argv[1] if len(sys.argv)>1 else "."\nfor n in sorted(os.listdir(d)):\n print(json.dumps({"name":n,"type":"dir" if os.path.isdir(os.path.join(d,n)) else "file"}))\nPY', conn);
        try {
          return out.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
        } catch { return out; }
      }
      if (action === 'read') {
        const p = safePath(path || '', root);
        return await remote('cat ' + q(p), conn);
      }
      if (action === 'write') {
        const p = safePath(path || '', root);
        const b64 = Buffer.from(String(content ?? ''), 'utf8').toString('base64');
        await remote('printf %s ' + q(b64) + ' | base64 -d > ' + q(p), conn);
        return 'written: ' + p;
      }
      throw new Error('unknown server action: ' + action);
    };

    toolCtx.tools.register(defineTool({
      name: 'rfm_connections',
      description: 'List the server and Git connections configured in the Remote File Manager plugin. Does not expose passwords or tokens. Use this first to learn which server/Git endpoints are available before doing file work.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute() {
        const s = spec();
        const lines = [];
        const servers = serverList(s);
        if (servers.length === 0) {
          const conn = sshConnection(s);
          lines.push('Server: [default] mode=' + s.mode + ' webroot=' + conn.webroot + ' target=' + (conn.label || s.sshTarget || s.host));
        } else {
          for (const sv of servers) {
            let label;
            try { label = connectionFor(s, sv.id).label; } catch { label = sv.mode === 'alias' ? sv.sshTarget : (sv.user + '@' + sv.host); }
            lines.push('Server: id=' + sv.id + ' name=' + sv.name + ' webroot=' + sv.webroot + ' target=' + label);
          }
        }
        lines.push('Git accounts: ' + gitAccounts(s).map(a => (a.name + '/' + a.type + (a.hasToken ? '(token)' : '(local creds)'))).join(', '));
        const repos = gitRepos(s);
        lines.push('Git repos: ' + repos.map(r => (r.name + (r.branch ? '@' + r.branch : '') + ' <- ' + r.url)).join('\n  '));
        return lines.join('\n');
      },
    }));

    toolCtx.tools.register(defineTool({
      name: 'rfm_server_files',
      description: 'Browse or read files on the configured remote server via SSH. Use rfm_connections first to see the webroot. Path is relative to webroot or absolute inside it.',
      parameters: {
        action: { type: 'string', required: true, enum: ['list', 'read'], description: 'list = list a directory; read = read a text file' },
        path: { type: 'string', description: 'Directory or file path (relative to webroot, or absolute under webroot). Empty = webroot.' },
        serverId: { type: 'string', description: 'Optional server id from rfm_connections. Omit to use the default/first server.' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        const r = await serverOp(args.action, args.path, undefined, args.serverId);
        return typeof r === 'string' ? r : JSON.stringify(r, null, 2);
      },
    }));

    toolCtx.tools.register(defineTool({
      name: 'rfm_server_write',
      description: 'Write a text file on the configured remote server via SSH. Path is relative to webroot or absolute inside it. Use with care.',
      parameters: {
        path: { type: 'string', required: true, description: 'File path (relative to webroot or absolute under webroot)' },
        content: { type: 'string', required: true, description: 'Full text content to write' },
        serverId: { type: 'string', description: 'Optional server id from rfm_connections. Omit to use the default/first server.' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        return await serverOp('write', args.path, args.content, args.serverId);
      },
    }));

    toolCtx.tools.register(defineTool({
      name: 'rfm_exec',
      description: 'Execute a shell command on a configured remote server via SSH and return stdout/stderr. Use rfm_connections first to pick a server id; omit serverId for the default connection. Use this for anything beyond simple file browsing: reading config outside webroot (e.g. /etc), inspecting logs, checking services/ports, nginx/systemd/docker operations. Commands run as the SSH user, so be careful with destructive commands.',
      parameters: {
        command: { type: 'string', required: true, description: 'Shell command to run on the remote host (bash -s).' },
        serverId: { type: 'string', description: 'Optional server id from rfm_connections. Omit to use the default/first server.' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        const conn = connectionFor(spec(), args.serverId);
        const r = await sshRun(String(args.command || ''), conn);
        const parts = [];
        if (r.out) parts.push(r.out.replace(/\n$/, ''));
        if (r.err) parts.push('[stderr] ' + r.err.replace(/\n$/, ''));
        parts.push('[exit ' + r.code + ']');
        return parts.join('\n');
      },
    }));

    toolCtx.tools.register(defineTool({
      name: 'rfm_git_files',
      description: 'Browse or read files in a configured Git repository (read-only). Use rfm_connections first to see available repo ids/urls.',
      parameters: {
        repoId: { type: 'string', required: true, description: 'Repository id from rfm_connections' },
        action: { type: 'string', required: true, enum: ['list', 'read'], description: 'list = list directory; read = read file' },
        path: { type: 'string', description: 'Path inside the repository. Empty = root.' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        const s = spec();
        const repos = gitRepos(s);
        const repo = repos.find(r => r.id === args.repoId || r.name === args.repoId);
        if (!repo) throw new Error('repo not found: ' + args.repoId);
        const dir = gitEnsure(repo, gitAccountToken(s, repo.accountId), s);
        if (args.action === 'list') return JSON.stringify(gitList(dir, String(args.path || '')), null, 2);
        const base = resolve(dir);
        const target = resolve(base, String(args.path || ''));
        if (target !== base && !target.startsWith(base + sep)) throw new Error('path outside repo');
        if (!statSync(target).isFile()) throw new Error('not a file');
        return readFileSync(target, 'utf8');
      },
    }));
  }, 'rfm.agent-tools'));

  ctx.inject(['webServer'], (web) => ctx.effect(() => {
    const route = {
      kind: 'exact',
      path: '/_remote_files',
      handler: async (req, res) => {
        try {
          const url = new URL(req.url, 'http://localhost');
          const action = url.searchParams.get('action') || '';
          // Static assets for the browser terminal (xterm.js UMD build + fit addon + css).
          if (req.method === 'GET' && action === 'asset') {
            const name = String(url.searchParams.get('name') || '');
            const types = {
              'xterm.js': 'application/javascript; charset=utf-8',
              'xterm.css': 'text/css; charset=utf-8',
              'addon-fit.js': 'application/javascript; charset=utf-8',
            };
            const type = types[name];
            const file = type ? join(dirname(fileURLToPath(import.meta.url)), 'assets', name) : '';
            if (!type || !existsSync(file)) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('not found'); return; }
            res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=86400' });
            res.end(readFileSync(file));
            return;
          }
          if (req.method !== 'POST') { json(res, { ok: false, error: 'method' }, 405); return; }
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const body = Buffer.concat(chunks).toString('utf8');
          let args = {};
          try { args = body ? JSON.parse(body) : {}; } catch { args = {}; }

          // Native file picker (no SSH needed). pickdir opens a folder picker for cache paths.
          if (action === 'pickfile' || action === 'pickdir') {
            const picked = action === 'pickdir' ? pickDir() : pickFile();
            json(res, { ok: true, path: picked });
            return;
          }

          // ---- Server file cache actions ----
          if (action === 'serverCacheInfo') {
            const sp = configSpec(config);
            const dir = serverCacheDir(sp);
            let bytes = 0, files = 0;
            try {
              const walk = (d) => { for (const n of readdirSync(d)) { const f = join(d, n); const s = statSync(f); if (s.isDirectory()) walk(f); else { bytes += s.size; files++; } } };
              walk(dir);
            } catch {}
            json(res, { ok: true, dir, files, bytes });
            return;
          }
          if (action === 'serverCacheClear') {
            const sp = configSpec(config);
            const dir = serverCacheDir(sp);
            rmrf(dir);
            mkdirSync(dir, { recursive: true });
            json(res, { ok: true, dir });
            return;
          }

          // Move an existing cache directory to a new location (same volume = instant rename,
          // cross volume = copy + delete). Called right before saving a new cache path.
          // args.kind = 'git' | 'server'; args.newPath = the new directory; args.oldPath optional.
          if (action === 'cacheMigrate') {
            const sp = configSpec(config);
            const kind = String(args.kind || 'server');
            const newPath = String(args.newPath || '').trim();
            if (!newPath) { json(res, { ok: false, error: '未填写新目录' }, 400); return; }
            const defaultDir = kind === 'git' ? join(tmpdir(), 'rfm-git-cache') : join(tmpdir(), 'rfm-server-cache');
            const oldPath = String(args.oldPath || (kind === 'git' ? sp.gitCache : sp.serverCache) || '').trim() || defaultDir;
            const result = moveDir(oldPath, newPath);
            json(res, { ok: true, ...result, kind, newPath });
            return;
          }

          // ---- npm package browser actions ----
          if (action === 'npmConfig') {
            const sp = configSpec(config);
            json(res, { ok: true, registry: npmRegistry(''), cacheDir: npmCacheDir(sp), hasToken: !!sp.npmToken });
            return;
          }
          if (action === 'npmSearch') {
            const sp = configSpec(config);
            const registry = npmRegistry(args.registry);
            const token = String(args.token || sp.npmToken || '');
            const q = String(args.query || '').trim();
            if (!q) { json(res, { ok: true, packages: [] }); return; }
            const ql = q.toLowerCase();
            // Exact package name (or scoped/prefixed variant) must always rank first, even for
            // low-download packages that npm's relevance search never returns on page 1.
            const probes = [];
            for (const cand of [q, '@' + q.replace(/^@/, '')]) {
              const p = await npmProbe(cand, registry, token);
              if (p) probes.push(p);
            }
            const d = await npmFetch(registry + '/-/v1/search?text=' + encodeURIComponent(q) + '&size=' + (Number(args.size) || 30), token);
            const searched = (d.objects || []).map(o => ({
              name: o.package && o.package.name, version: o.package && o.package.version,
              description: o.package && o.package.description,
              author: o.package && ((o.package.author && o.package.author.name)
                || (o.package.publisher && (o.package.publisher.username || o.package.publisher.name))
                || (o.package.maintainers && o.package.maintainers[0] && o.package.maintainers[0].name) || ''),
            })).filter(x => x.name);
            const seen = new Set();
            const packages = [];
            for (const p of probes) { if (!seen.has(p.name)) { seen.add(p.name); packages.push(p); } }
            for (const p of searched) {
              if (seen.has(p.name)) continue;
              seen.add(p.name);
              packages.push(p);
            }
            json(res, { ok: true, total: d.total, packages });
            return;
          }
          if (action === 'npmVersions') {
            const sp = configSpec(config);
            const registry = npmRegistry(args.registry);
            const versions = await npmListVersions(String(args.pkg || ''), registry, String(args.token || sp.npmToken || ''));
            json(res, { ok: true, versions });
            return;
          }
          if (action === 'npmLoad') {
            const sp = configSpec(config);
            const loaded = await npmEnsure({
              pkg: args.pkg, version: args.version, registry: args.registry, token: String(args.token || sp.npmToken || ''),
            }, sp);
            json(res, { ok: true, version: loaded.version, dir: loaded.dir });
            return;
          }
          if (action === 'npmList') {
            const sp = configSpec(config);
            const key = String(args.pkg || '').replace(/[^\w.-]/g, '_') + '__' + String(args.version || 'latest').replace(/[^\w.-]/g, '_');
            const dir = join(npmCacheDir(sp), key);
            json(res, { ok: true, items: gitList(dir, String(args.path || '')) });
            return;
          }
          if (action === 'npmRead') {
            const sp = configSpec(config);
            const key = String(args.pkg || '').replace(/[^\w.-]/g, '_') + '__' + String(args.version || 'latest').replace(/[^\w.-]/g, '_');
            const dir = join(npmCacheDir(sp), key);
            const base = resolve(dir);
            const target = resolve(base, String(args.path || ''));
            if (target !== base && !target.startsWith(base + sep)) throw new Error('路径超出范围');
            if (!existsSync(target) || !statSync(target).isFile()) throw new Error('不是文件');
            if (statSync(target).size > 2 * 1024 * 1024) throw new Error('文件超过 2MB，无法在线查看');
            json(res, { ok: true, content: readFileSync(target, 'utf8') });
            return;
          }
          if (action === 'npmCacheInfo') {
            const sp = configSpec(config);
            const dir = npmCacheDir(sp);
            let bytes = 0, files = 0;
            try { const walk = d => { for (const n of readdirSync(d)) { const f = join(d, n), s = statSync(f); if (s.isDirectory()) walk(f); else { bytes += s.size; files++; } } }; walk(dir); } catch {}
            json(res, { ok: true, dir, files, bytes });
            return;
          }
          if (action === 'npmCacheClear') {
            const sp = configSpec(config);
            const dir = npmCacheDir(sp);
            rmrf(dir); mkdirSync(dir, { recursive: true });
            json(res, { ok: true, dir });
            return;
          }

          // ---- Git (read-only) actions ----
          if (action === 'gitCacheInfo') {
            const sp = configSpec(config);
            const dir = gitCacheDir(sp);
            let repos = 0, bytes = 0;
            try {
              for (const name of readdirSync(dir)) {
                const p = join(dir, name);
                if (!statSync(p).isDirectory() || !existsSync(join(p, '.git'))) continue;
                repos++;
                const walk = (d) => { for (const n of readdirSync(d)) { const f = join(d, n); const s = statSync(f); if (s.isDirectory()) walk(f); else bytes += s.size; } };
                walk(p);
              }
            } catch {}
            json(res, { ok: true, dir, repos, bytes });
            return;
          }
          if (action === 'gitCacheClear') {
            const sp = configSpec(config);
            const dir = gitCacheDir(sp);
            rmrf(dir);
            mkdirSync(dir, { recursive: true });
            json(res, { ok: true, dir });
            return;
          }
          if (action === 'gitAccounts') {
            const sp = configSpec(config);
            json(res, { ok: true, accounts: gitAccounts(sp) });
            return;
          }
          if (action === 'gitVerify') {
            const result = await gitVerifyToken(String(args.type || 'github'), String(args.token || ''), String(args.apiBase || ''), String(args.username || ''));
            json(res, { ok: true, account: result.account, repos: result.repos, note: result.note || '' });
            return;
          }
          if (action === 'gitApiRepos') {
            const sp = configSpec(config);
            const repos = await gitApiListRepos(sp, args.id);
            json(res, { ok: true, repos });
            return;
          }
          if (action === 'gitSetToken') {
            // Merge a single account token into the secret map via the config editor, so other tokens survive.
            const entry = ctx.fiber && ctx.fiber.entry;
            const editor = ctx.get && ctx.get('configEditor');
            if (!entry || !editor) throw new Error('当前环境无法保存 Git token（缺少配置编辑器）');
            const id = String(args.id || '');
            if (!id) throw new Error('缺少账户 id');
            const current = configSpec(config);
            let tokens = {};
            try { tokens = JSON.parse(current.gitAccountTokens || '{}'); } catch {}
            if (args.token) tokens[id] = String(args.token);
            else delete tokens[id];
            await editor.edit(entry, cfg => ({ ...cfg, gitAccountTokens: JSON.stringify(tokens) }));
            json(res, { ok: true });
            return;
          }
          if (action === 'gitRepos') {
            const sp = configSpec(config);
            json(res, { ok: true, repos: gitRepos(sp) });
            return;
          }
          if (action === 'gitBranches') {
            const sp = configSpec(config);
            const repos = gitRepos(sp);
            const repo = repos.find(r => r.id === args.id);
            if (!repo) throw new Error('未找到仓库: ' + args.id);
            const branches = gitBranches(repo, gitAccountToken(sp, repo.accountId), sp);
            // Which branch is currently checked out?
            let current = repo.branch || '';
            const dir = join(gitCacheDir(sp), repo.id.replace(/[^\w.-]/g, '_'));
            if (existsSync(join(dir, '.git'))) {
              try { current = gitRun(['rev-parse', '--abbrev-ref', 'HEAD'], repo.url, '', dir, sp).trim(); } catch {}
            }
            json(res, { ok: true, branches, current });
            return;
          }
          if (action === 'gitCheckout') {
            const sp = configSpec(config);
            const repos = gitRepos(sp);
            const repo = repos.find(r => r.id === args.id);
            if (!repo) throw new Error('未找到仓库: ' + args.id);
            const branch = String(args.branch || '');
            const dir = gitEnsure(repo, gitAccountToken(sp, repo.accountId), sp);
            gitCheckout(dir, repo, gitAccountToken(sp, repo.accountId), sp, branch);
            json(res, { ok: true, branch });
            return;
          }
          if (action === 'gitSync') {
            const sp = configSpec(config);
            const repos = gitRepos(sp);
            const repo = repos.find(r => r.id === args.id);
            if (!repo) throw new Error('未找到仓库: ' + args.id);
            const dir = gitEnsure(repo, gitAccountToken(sp, repo.accountId), sp, true);
            json(res, { ok: true, id: repo.id, name: repo.name, branch: repo.branch || '默认' });
            return;
          }
          if (action === 'gitList') {
            const sp = configSpec(config);
            const repos = gitRepos(sp);
            const repo = repos.find(r => r.id === args.id);
            if (!repo) throw new Error('未找到仓库: ' + args.id);
            const dir = gitEnsure(repo, gitAccountToken(sp, repo.accountId), sp);
            const rel = String(args.path || '');
            json(res, { ok: true, id: repo.id, path: rel, items: gitList(dir, rel) });
            return;
          }
          if (action === 'gitRead') {
            const sp = configSpec(config);
            const repos = gitRepos(sp);
            const repo = repos.find(r => r.id === args.id);
            if (!repo) throw new Error('未找到仓库: ' + args.id);
            const dir = gitEnsure(repo, gitAccountToken(sp, repo.accountId), sp);
            const base = resolve(dir);
            const target = resolve(base, String(args.path || ''));
            if (target !== base && !target.startsWith(base + sep)) throw new Error('路径超出仓库范围');
            const st = statSync(target);
            if (!st.isFile()) throw new Error('不是文件');
            if (st.size > 2 * 1024 * 1024) throw new Error('文件超过 2MB，无法在线查看');
            const content = readFileSync(target, 'utf8');
            json(res, { ok: true, path: args.path, content });
            return;
          }

          // Saved config is the default. The test action may override it with the form's current values.
          const saved = configSpec(config);

          // List configured servers (metadata only, no secrets) + which is default.
          if (action === 'serversList') {
            json(res, { ok: true, servers: serverList(saved) });
            return;
          }
          // Merge a single server password into the secret map (like gitSetToken does for tokens).
          if (action === 'setServerPassword') {
            const entry = ctx.fiber && ctx.fiber.entry;
            const editor = ctx.get && ctx.get('configEditor');
            if (!entry || !editor) throw new Error('当前环境无法保存服务器密码（缺少配置编辑器）');
            const id = String(args.id || '');
            if (!id) throw new Error('缺少服务器 id');
            let pwds = {};
            try { pwds = JSON.parse(saved.serverPasswords || '{}'); } catch {}
            if (args.password) pwds[id] = String(args.password);
            else delete pwds[id];
            await editor.edit(entry, cfg => ({ ...cfg, serverPasswords: JSON.stringify(pwds) }));
            json(res, { ok: true });
            return;
          }

          let spec = saved;
          if ((action === 'test' || action === 'browseRemote') && args && args.spec) {
            spec = { ...saved, ...args.spec };
            // Password box left blank means "reuse the saved secret" (secrets never cross the wire).
            if (args.spec.useSavedPassword && !spec.password) spec.password = saved.password;
            // A selected server with a blank password reuses that server's saved secret.
            if (args.serverId && args.spec.useSavedPassword) {
              let pwds = {};
              try { pwds = JSON.parse(saved.serverPasswords || '{}'); } catch {}
              if (!spec.password) spec.password = String(pwds[args.serverId] || '');
            }
            delete spec.useSavedPassword;
          }
          const conn = ((action === 'test' || action === 'browseRemote') && args && args.spec && !args.serverId)
            ? sshConnection(spec)
            : connectionFor(saved, args.serverId);
          const root = conn.webroot;

          if (action === 'config') {
            json(res, {
              ok: true, mode: saved.mode, host: saved.host, port: saved.port, user: saved.user,
              privateKey: saved.privateKey, hasPassword: !!saved.password,
              sshTarget: saved.sshTarget, root: saved.webroot,
              servers: serverList(saved),
            });
          } else if (action === 'test') {
            // Connect using exactly the values shown in the form, so wrong/missing input fails.
            const r = await sshRun('test -d ' + q(root) + ' && echo ACCESSIBLE', conn);
            if (r.code !== 0 || !r.out.includes('ACCESSIBLE')) {
              if (conn.cleanup) conn.cleanup();
              throw new Error((r.err.trim() || ('ssh exit ' + r.code)) || '无法访问 ' + root);
            }
            if (conn.cleanup) conn.cleanup();
            json(res, { ok: true, label: conn.label, root });
          } else if (action === 'browseRemote') {
            // Directory picker for the default-directory field: list subdirs of a
            // remote path using the connection values currently in the form.
            let start = String(args.path || '').trim();
            if (!start) { try { start = (await sshRun('pwd', conn)).out.trim() || '/'; } catch { start = '/'; } }
            const dir = safePath(start, root);
            const py = [
              'import os,json,sys',
              'd=sys.argv[1]',
              'out=[]',
              'for n in sorted(os.listdir(d)):',
              ' p=os.path.join(d,n)',
              ' if os.path.isdir(p): out.append(n)',
              'print("\\n".join(json.dumps(x,ensure_ascii=False) for x in out))',
            ].join('\n');
            const out = await remote('python3 - ' + q(dir) + ' <<\'PY\'\n' + py + '\nPY', conn);
            const dirs = out.trim().split('\n').filter(Boolean).map(line => {
              try { return JSON.parse(line); } catch { return null; }
            }).filter(Boolean);
            if (conn.cleanup) conn.cleanup();
            json(res, { ok: true, path: dir, dirs });
          } else if (action === 'list') {
            // When no webroot is configured and no path was given, start at the
            // login user's home dir (what `pwd` resolves to on a fresh SSH session).
            let startRoot = root;
            if (!startRoot && !args.path) {
              try { startRoot = (await sshRun('pwd', conn)).out.trim() || '/'; } catch { startRoot = '/'; }
            }
            const dir = safePath(args.path, startRoot);
            const ns = serverCacheNs(serverCacheDir(saved), args.serverId);
            if (!args.refresh) {
              const cached = serverCacheRead(ns, dir);
              if (cached) { json(res, { ok: true, path: dir, items: cached, cached: true }); return; }
            }
            const py = [
              'import os,json,sys,datetime',
              'd=sys.argv[1]',
              'out=[]',
              'for n in os.listdir(d):',
              ' p=os.path.join(d,n)',
              ' st=os.stat(p)',
              ' t="dir" if os.path.isdir(p) else "file"',
              ' m=datetime.datetime.fromtimestamp(st.st_mtime).strftime("%Y-%m-%d %H:%M")',
              ' out.append({"name":n,"type":t,"size":st.st_size,"mtime":m})',
              'out.sort(key=lambda x:(x["type"]!="dir",x["name"].lower()))',
              'print("\\n".join(json.dumps(x,ensure_ascii=False) for x in out))',
            ].join('\n');
            const out = await remote('python3 - ' + q(dir) + ' <<\'PY\'\n' + py + '\nPY', conn);
            const items = out.trim().split('\n').filter(Boolean).map(line => {
              try { return JSON.parse(line); } catch { return null; }
            }).filter(Boolean);
            serverCacheWrite(ns, dir, items);
            json(res, { ok: true, path: dir, items });
          } else if (action === 'read') {
            const path = safePath(args.path, root);
            const out = await remote(`if [ -f ${q(path)} ]; then cat ${q(path)}; else echo '__NOFILE__'; fi`, conn);
            if (out === '__NOFILE__\n' || out === '__NOFILE__') throw new Error('not a file');
            json(res, { ok: true, path, content: out });
          } else if (action === 'write') {
            const path = safePath(args.path, root);
            const content = String(args.content ?? '');
            const b64 = Buffer.from(content, 'utf8').toString('base64');
            await remote(`printf %s ${q(b64)} | base64 -d > ${q(path)} && echo OK`, conn);
            serverCacheInvalidate(serverCacheNs(serverCacheDir(saved), args.serverId));
            json(res, { ok: true, path });
          } else if (action === 'delete') {
            const path = safePath(args.path, root);
            if (path === '/' || path === root) throw new Error('cannot delete root');
            await remote(`rm -rf ${q(path)}`, conn);
            serverCacheInvalidate(serverCacheNs(serverCacheDir(saved), args.serverId));
            json(res, { ok: true, path });
          } else if (action === 'mkdir') {
            const path = safePath(args.path, root);
            await remote(`mkdir -p ${q(path)}`, conn);
            serverCacheInvalidate(serverCacheNs(serverCacheDir(saved), args.serverId));
            json(res, { ok: true, path });
          } else if (action === 'termOpen') {
            // Real interactive terminal: spawn ssh -tt inside a local PTY (via DSH's
            // subprocess service when available) and keep the session alive until closed.
            const cols = Math.max(20, Math.min(400, Number(args.cols) || 80));
            const rows = Math.max(5, Math.min(200, Number(args.rows) || 24));
            const id = 'term_' + Date.now().toString(36) + '_' + (++termSeq);
            const sub = ctx.get && ctx.get('subprocess');
            let sshExe = 'ssh';
            try { if (sub && typeof sub.resolveExecutable === 'function') sshExe = await sub.resolveExecutable('ssh'); } catch {}
            const argv = ['-tt', ...conn.args];
            const env = { ...conn.env, TERM: 'xterm-256color' };
            const cwd = homedir();
            const session = {
              id, conn, cols, rows, buffer: [], bufferedBytes: 0, baseOffset: 0, totalBytes: 0,
              closed: false, exitCode: null, error: '', handle: null, proc: null, cleaned: false,
            };
            const finish = (code) => {
              session.closed = true;
              if (typeof code === 'number') session.exitCode = code;
              if (!session.cleaned) { session.cleaned = true; termCleanup(session); }
            };
            if (sub && typeof sub.spawnTerminal === 'function') {
              const handle = await sub.spawnTerminal({
                argv: [sshExe, ...argv], cwd, env, rows, cols, terminalType: 'xterm-256color', graceMs: 3000,
              });
              session.handle = handle;
              handle.output.on('data', chunk => termAppend(session, chunk));
              handle.output.on('error', () => {});
              handle.done.then(
                outcome => finish(outcome && typeof outcome.exitCode === 'number' ? outcome.exitCode : (outcome && outcome.code != null ? outcome.code : null)),
                err => { session.error = String(err && err.message || err); finish(null); },
              );
            } else {
              const p = spawn(sshExe, argv, { cwd, env, windowsHide: true });
              session.proc = p;
              p.stdout.on('data', chunk => termAppend(session, chunk));
              p.stderr.on('data', chunk => termAppend(session, chunk));
              p.on('close', code => finish(code));
              p.on('error', err => { session.error = String(err && err.message || err); finish(null); });
            }
            termSessions.set(id, session);
            json(res, { ok: true, id });
          } else if (action === 'termInput') {
            const session = termSessions.get(String(args.id || ''));
            if (!session) throw new Error('终端会话不存在或已关闭');
            if (session.closed) throw new Error('终端已断开');
            const data = String(args.data || '');
            if (data) {
              if (session.handle) await session.handle.write(data);
              else if (session.proc && session.proc.stdin) session.proc.stdin.write(data);
            }
            json(res, { ok: true });
          } else if (action === 'termResize') {
            const session = termSessions.get(String(args.id || ''));
            if (!session) { json(res, { ok: true }); return; }
            const cols = Math.max(20, Math.min(400, Number(args.cols) || session.cols));
            const rows = Math.max(5, Math.min(200, Number(args.rows) || session.rows));
            session.cols = cols; session.rows = rows;
            try { if (session.handle) await session.handle.resize(cols, rows); } catch {}
            json(res, { ok: true });
          } else if (action === 'termPoll') {
            const session = termSessions.get(String(args.id || ''));
            if (!session) { json(res, { ok: true, data: '', offset: 0, closed: true, exitCode: null, error: '终端会话不存在或已关闭' }); return; }
            const out = termRead(session, args.offset);
            json(res, { ok: true, data: out.data, offset: out.offset, closed: session.closed, exitCode: session.exitCode, error: session.error || '' });
          } else if (action === 'termClose') {
            const id = String(args.id || '');
            const session = termSessions.get(id);
            if (session) {
              termSessions.delete(id);
              try { if (session.handle) await session.handle.terminate(); else if (session.proc) session.proc.kill(); } catch {}
              if (!session.cleaned) { session.cleaned = true; termCleanup(session); }
            }
            json(res, { ok: true });
          } else if (action === 'termExec') {
            // Remote terminal: run one command on the selected server, keep the working
            // directory between commands (the script prints a marker with its final PWD).
            const cmd = String(args.command || '').trim();
            const startCwd = String(args.cwd || '').trim() || root || '';
            if (!cmd) { json(res, { ok: true, output: '', cwd: startCwd, exitCode: 0 }); return; }
            const script = [
              'cd ' + q(startCwd) + ' 2>/dev/null || cd "$HOME" 2>/dev/null || true',
              '{',
              cmd,
              '} 2>&1',
              '__rfm_rc=$?',
              'printf "\\n__RFM_CWD__%s\\n" "$PWD"',
              'exit $__rfm_rc',
            ].join('\n');
            const r = await sshRun(script, conn, 120000);
            let output = r.out || '';
            let cwd = '';
            const idx = output.lastIndexOf('__RFM_CWD__');
            if (idx >= 0) {
              const rest = output.slice(idx + '__RFM_CWD__'.length);
              const nl = rest.indexOf('\n');
              cwd = (nl >= 0 ? rest.slice(0, nl) : rest).trim();
              output = output.slice(0, idx).replace(/\n$/, '');
            }
            if (r.err && r.err.trim()) output += (output ? '\n' : '') + r.err.trim();
            json(res, { ok: true, output, cwd: cwd || startCwd, exitCode: r.code });
          } else {
            json(res, { ok: false, error: 'unknown action' }, 400);
          }
        } catch (e) {
          json(res, { ok: false, error: String(e && e.message || e) }, 500);
        }
      },
    };
    const dispose = web.webServer.register(route);
    return () => {
      if (typeof dispose === 'function') dispose();
      for (const s of termSessions.values()) {
        try { if (s.handle) s.handle.terminate(); else if (s.proc) s.proc.kill(); } catch {}
        if (!s.cleaned) { s.cleaned = true; termCleanup(s); }
      }
      termSessions.clear();
    };
  }));
}
