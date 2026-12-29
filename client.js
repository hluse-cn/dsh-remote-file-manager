// Client half: a remote-files sidebar tab backed by the Host's /_remote_files route.
window.__ModuleLoader__.load({
  id: 'dsh-remote-file-manager',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback } = React;

    const DEFAULT_ROOT = '/home/wwwroot';

    async function api(action, args) {
      const res = await fetch('/_remote_files?action=' + encodeURIComponent(action), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(args || {}),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      return data;
    }

    function fmtSize(n) {
      if (!n) return '';
      if (n < 1024) return n + ' B';
      if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
      return (n / 1048576).toFixed(1) + ' MB';
    }

    // ---------------- interactive remote terminal (xterm.js over PTY-backed SSH) ----------------
    let xtermPromise = null;
    function loadXterm() {
      if (window.Terminal && window.FitAddon && window.FitAddon.FitAddon) return Promise.resolve();
      if (xtermPromise) return xtermPromise;
      xtermPromise = new Promise((resolve, reject) => {
        const base = '/_remote_files?action=asset&name=';
        if (!document.querySelector('link[data-rfm-xterm]')) {
          const link = document.createElement('link');
          link.rel = 'stylesheet'; link.href = base + 'xterm.css';
          link.dataset.rfmXterm = '1';
          document.head.appendChild(link);
        }
        const loadScript = (name) => new Promise((res, rej) => {
          const s = document.createElement('script');
          s.src = base + name;
          s.async = false;
          s.onload = () => res();
          s.onerror = () => rej(new Error('加载终端组件失败：' + name));
          document.head.appendChild(s);
        });
        loadScript('xterm.js')
          .then(() => loadScript('addon-fit.js'))
          .then(() => {
            if (!window.Terminal) throw new Error('终端组件未初始化');
            resolve();
          })
          .catch(reject);
      });
      xtermPromise.catch(() => { xtermPromise = null; });
      return xtermPromise;
    }

    function RemoteTerminal({ serverId }) {
      const hostRef = React.useRef(null);
      const sessionRef = React.useRef('');
      const [error, setError] = useState('');
      const [status, setStatus] = useState('连接中…');

      useEffect(() => {
        let disposed = false;
        let pollTimer = null;
        let ro = null;
        let term = null;
        let offset = 0;
        let onResizeWin = null;

        const start = async () => {
          try {
            await loadXterm();
            if (disposed) return;
            const el = hostRef.current;
            if (!el) return;
            term = new window.Terminal({
              cursorBlink: true,
              fontSize: 12,
              fontFamily: 'ui-monospace, Consolas, Monaco, monospace',
              theme: {
                background: '#1e1e1e', foreground: '#d4d4d4', cursor: '#d4d4d4',
                selectionBackground: '#264f78',
              },
              scrollback: 2000,
            });
            const fit = new window.FitAddon.FitAddon();
            term.loadAddon(fit);
            term.open(el);
            try { fit.fit(); } catch {}
            const r = await api('termOpen', { serverId: serverId || undefined, cols: term.cols || 80, rows: term.rows || 24 });
            if (disposed) { api('termClose', { id: r.id }).catch(() => {}); return; }
            sessionRef.current = r.id;
            setStatus('');

            term.onData((data) => {
              if (!sessionRef.current) return;
              api('termInput', { id: sessionRef.current, data }).catch(() => {});
            });
            term.onResize(({ cols, rows }) => {
              if (!sessionRef.current) return;
              api('termResize', { id: sessionRef.current, cols, rows }).catch(() => {});
            });

            const doFit = () => { try { fit.fit(); } catch {} };
            if (typeof ResizeObserver !== 'undefined') {
              ro = new ResizeObserver(doFit);
              ro.observe(el);
            }
            onResizeWin = () => doFit();
            window.addEventListener('resize', onResizeWin);

            const poll = async () => {
              if (disposed) return;
              const id = sessionRef.current;
              if (!id) return;
              try {
                const p = await api('termPoll', { id, offset });
                if (disposed) return;
                offset = p.offset || offset;
                if (p.data) {
                  const raw = atob(p.data);
                  const bin = new Uint8Array(raw.length);
                  for (let i = 0; i < raw.length; i++) bin[i] = raw.charCodeAt(i);
                  term.write(bin);
                }
                if (p.closed) {
                  const code = (p.exitCode === null || p.exitCode === undefined) ? '' : ('，退出码 ' + p.exitCode);
                  term.write('\r\n\x1b[90m[连接已断开' + code + ']\x1b[0m\r\n');
                  setStatus('已断开');
                  return;
                }
                if (p.error) {
                  term.write('\r\n\x1b[31m' + p.error + '\x1b[0m\r\n');
                  setStatus('已断开');
                  return;
                }
              } catch (e) {
                if (!disposed) { setError(String(e && e.message || e)); setStatus('连接失败'); }
                return;
              }
              pollTimer = setTimeout(poll, 80);
            };
            poll();
          } catch (e) {
            if (!disposed) { setError(String(e && e.message || e)); setStatus('连接失败'); }
          }
        };
        start();

        return () => {
          disposed = true;
          if (pollTimer) clearTimeout(pollTimer);
          if (ro) { try { ro.disconnect(); } catch {} }
          if (onResizeWin) window.removeEventListener('resize', onResizeWin);
          const id = sessionRef.current;
          if (id) api('termClose', { id }).catch(() => {});
          if (term) { try { term.dispose(); } catch {} }
        };
      }, [serverId]);

      return h('div', { className: 'rfm-term' },
        error ? h('div', { className: 'rfm-msg', role: 'alert' }, error) : null,
        h('div', { className: 'rfm-term-host', ref: hostRef }),
        status ? h('div', { className: 'rfm-term-status' }, status) : null,
      );
    }

    const css = `
.rfm-app{display:flex;flex-direction:column;height:100%;min-height:0}
.rfm-app-body{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.rfm-settings-app{height:auto;min-height:0}
.rfm-settings-scroll{overflow-y:auto;overflow-x:hidden;max-height:70vh}
.rfm-settings-scroll .rfm-settings{max-width:none;padding-bottom:24px}
.rfm-subtabs{display:flex;gap:4px;padding:8px;border-bottom:1px solid var(--dsw-alias-border-l2);flex:0 0 auto}
.rfm-subtab{background:transparent;color:var(--dsw-alias-label-secondary);border:1px solid transparent;border-radius:6px;padding:6px 12px;cursor:pointer;font:inherit}
.rfm-subtab.active{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}
.rfm-root{box-sizing:border-box;display:flex;flex-direction:column;height:100%;min-height:0;font-size:13px;color:var(--dsw-alias-label-primary)}
.rfm-conn{padding:6px 10px;color:var(--dsw-alias-label-secondary);font-size:11px;border-bottom:1px solid var(--dsw-alias-border-l1);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rfm-bar{display:flex;gap:6px;align-items:center;padding:8px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.rfm-path{flex:1;min-width:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:5px 8px;font:inherit}
.rfm-btn{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:5px 9px;cursor:pointer;font:inherit}
.rfm-btn:hover{background:var(--dsw-alias-bg-layer-3)}
.rfm-btn.pri{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-on-color);border-color:transparent}
.rfm-btn.danger{color:var(--dsw-alias-state-error-primary)}
.rfm-list{flex:1;overflow:auto;padding:4px 0}
.rfm-row{display:flex;align-items:center;gap:8px;padding:6px 10px;cursor:pointer;border-bottom:1px solid var(--dsw-alias-border-l2)}
.rfm-row:hover{background:var(--dsw-alias-bg-layer-2)}
.rfm-ic{width:18px;text-align:center}
.rfm-name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rfm-meta{color:var(--dsw-alias-label-tertiary);font-size:11px}
.rfm-acts{display:flex;gap:4px}
.rfm-acts .rfm-btn{padding:2px 7px;font-size:11px}
.rfm-editor{position:absolute;inset:0;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base);z-index:2}
.rfm-editor .rfm-bar{flex:0 0 auto}
.rfm-editor textarea{flex:1;width:100%;resize:none;border:0;outline:0;padding:12px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:13px/1.6 ui-monospace,Consolas,Monaco,monospace}
.rfm-msg{padding:6px 10px;color:var(--dsw-alias-state-error-primary);font-size:12px;min-height:0}
.rfm-term{display:flex;flex-direction:column;flex:1;min-height:0;gap:6px;padding:8px}
.rfm-term-host{flex:1;min-height:0;width:100%;overflow:hidden;box-sizing:border-box;padding:4px;background:#1e1e1e;border:1px solid var(--dsw-alias-border-l1);border-radius:6px}
.rfm-term-host .xterm{height:100%}
.rfm-term-status{padding:0 2px;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.rfm-settings{max-width:620px;padding:8px 4px;font-size:13px;color:var(--dsw-alias-label-primary)}
.rfm-settings h2{margin:0 0 6px;font-size:17px}
.rfm-settings-desc{margin:0 0 18px;color:var(--dsw-alias-label-secondary)}
.rfm-field{display:flex;flex-direction:column;gap:6px;margin-bottom:16px}
.rfm-field>span{font-weight:500}
.rfm-field input{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:8px 10px;font:inherit}
.rfm-field small{color:var(--dsw-alias-label-tertiary)}
.rfm-inputrow{display:flex;gap:6px;align-items:center}
.rfm-inputrow input{flex:1;min-width:0}
select.rfm-select{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:6px 28px 6px 10px;font:inherit;cursor:pointer;appearance:none;-webkit-appearance:none;background-image:url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'><path d='M3 4.5 6 7.5 9 4.5' fill='none' stroke='%23888' stroke-width='1.4' stroke-linecap='round' stroke-linejoin='round'/></svg>");background-repeat:no-repeat;background-position:right 9px center}
select.rfm-select:hover{border-color:var(--dsw-alias-border-l3);background-color:var(--dsw-alias-bg-layer-2)}
select.rfm-select:focus{outline:none;border-color:var(--dsw-alias-button-primary-fill)}
.rfm-row2{display:flex;gap:12px}
.rfm-row2 .rfm-field{flex:1;min-width:0}
.rfm-actions{display:flex;gap:8px;align-items:center}
.rfm-modal{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45)}
.rfm-modal-box{box-sizing:border-box;width:min(560px,90vw);max-height:80vh;display:flex;flex-direction:column;gap:10px;padding:16px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;box-shadow:0 8px 32px rgba(0,0,0,.3)}
.rfm-modal-box h3{margin:0}
.rfm-modal-box .rfm-list{max-height:50vh;min-height:120px;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:6px}
.rfm-settings-msg{margin-left:10px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.rfm-settings-msg.ok{color:var(--dsw-alias-state-success-primary)}
.rfm-settings-msg.err{color:var(--dsw-alias-state-error-primary)}
.rfm-hintbox{margin:0 0 16px;padding:10px 12px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;color:var(--dsw-alias-label-secondary);font:12px/1.6 ui-monospace,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
.rfm-git-ro{flex:1;width:100%;resize:none;border:0;outline:0;padding:12px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:13px/1.6 ui-monospace,Consolas,monospace}
.rfm-repos{width:100%;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:8px 10px;font:12px/1.5 ui-monospace,Consolas,monospace;resize:vertical}
.rfm-settings h3{margin:18px 0 8px;font-size:14px}
.rfm-git-account,.rfm-git-repo{display:flex;align-items:center;gap:8px;padding:8px 10px;margin-bottom:4px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:6px}
.rfm-git-account .rfm-name,.rfm-git-repo .rfm-name{flex:1;min-width:0}
`;
    const TAG = 'dsh-remote-file-manager/rfm.css';
    if (typeof document !== 'undefined' && !document.querySelector('style[data-plugin-css=' + JSON.stringify(TAG) + ']')) {
      const s = document.createElement('style');
      s.dataset.plugin = 'dsh-remote-file-manager';
      s.dataset.pluginCss = TAG;
      s.textContent = css;
      document.head.appendChild(s);
    }

    function RemoteFilesBody() {
      const [servers, setServers] = useState([]);
      const [activeServer, setActiveServer] = useState('');
      const [root, setRoot] = useState(DEFAULT_ROOT);
      const [target, setTarget] = useState('');
      const [path, setPath] = useState(DEFAULT_ROOT);
      const [items, setItems] = useState([]);
      const [error, setError] = useState('');
      const [editing, setEditing] = useState(null);
      const [content, setContent] = useState('');
      const [loading, setLoading] = useState(false);
      const [fromCache, setFromCache] = useState(false);
      // Remote terminal state
      const [termOpen, setTermOpen] = useState(false);

      const serverRoot = (s) => (s && s.webroot) || DEFAULT_ROOT;
      const serverLabel = (s) => s.mode === 'alias'
        ? (s.sshTarget || s.name)
        : ((s.user || 'root') + '@' + (s.host || '') + ':' + (s.port || 22));

      const load = useCallback(async (p, sid, refresh) => {
        setLoading(true); setError('');
        try {
          const r = await api('list', { path: p, serverId: sid || undefined, refresh: !!refresh });
          setPath(r.path); setItems(r.items); setFromCache(!!r.cached);
        } catch (e) { setError(e.message); }
        setLoading(false);
      }, []);

      useEffect(() => {
        // Load connection settings + server list, then list the configured root.
        Promise.all([api('config', {}), api('serversList', {})]).then(([c, sl]) => {
          const list = (sl && sl.servers) || [];
          setServers(list);
          if (list.length) {
            const first = list[0];
            setActiveServer(first.id);
            const r0 = serverRoot(first);
            setRoot(r0); load(r0, first.id);
            setTarget(first.name + ' · ' + serverLabel(first));
          } else {
            if (c && c.root) { setRoot(c.root); load(c.root, ''); }
            else load(DEFAULT_ROOT, '');
            if (c) {
              const label = c.mode === 'alias'
                ? (c.sshTarget || 'hluse')
                : ((c.user || 'root') + '@' + (c.host || '') + ':' + (c.port || 22));
              setTarget(label);
            }
          }
        }).catch(() => load(DEFAULT_ROOT, ''));
      }, [load]);

      const switchServer = (id) => {
        const s = servers.find(x => x.id === id);
        if (!s) return;
        setActiveServer(id);
        const r0 = serverRoot(s);
        setRoot(r0); setPath(r0);
        setTarget(s.name + ' · ' + serverLabel(s));
        // Switching servers invalidates any terminal session state.
        setTermOpen(false);
        load(r0, id);
      };

      const go = (p) => { load(p || root, activeServer); };
      const up = () => {
        // No access boundary: walk all the way up to "/" (root is only a starting dir).
        if (path === '/' || path === '') return;
        const i = path.replace(/\/$/, '').lastIndexOf('/');
        go(i <= 0 ? '/' : path.replace(/\/$/, '').slice(0, i));
      };
      const openDir = (name) => go(path.replace(/\/$/, '') + '/' + name);

      const sid = () => activeServer || undefined;
      const openFile = async (name) => {
        const p = path.replace(/\/$/, '') + '/' + name;
        try {
          const r = await api('read', { path: p, serverId: sid() });
          setEditing(p); setContent(r.content); setError('');
        } catch (e) { setError(e.message); }
      };
      const save = async () => {
        try { await api('write', { path: editing, content, serverId: sid() }); setEditing(null); load(path, activeServer); }
        catch (e) { setError(e.message); }
      };
      const doDelete = async (name) => {
        if (!window.confirm('删除 ' + name + ' ?')) return;
        try { await api('delete', { path: path.replace(/\/$/, '') + '/' + name, serverId: sid() }); load(path, activeServer); }
        catch (e) { setError(e.message); }
      };
      const doMkdir = async () => {
        const name = window.prompt('新目录名称：');
        if (!name) return;
        try { await api('mkdir', { path: path.replace(/\/$/, '') + '/' + name, serverId: sid() }); load(path, activeServer); }
        catch (e) { setError(e.message); }
      };

      return h('div', { className: 'rfm-root' },
        h('div', { className: 'rfm-bar' },
          servers.length ? h('select', { className: 'rfm-select', value: activeServer, onChange: e => switchServer(e.target.value), title: '切换服务器' },
            servers.map(s => h('option', { key: s.id, value: s.id }, s.name + '（' + serverLabel(s) + '）'))) : null,
          h('button', { className: 'rfm-btn' + (termOpen ? ' pri' : ''), onClick: () => setTermOpen(v => !v), title: termOpen ? '返回文件列表' : '打开远程终端' }, termOpen ? '返回文件' : '终端'),
        ),
        termOpen ? h(RemoteTerminal, { serverId: activeServer || undefined }) : h(React.Fragment, null,
          h('div', { className: 'rfm-conn' }, '服务器：' + (target || '—') + '  ·  ' + root),
          h('div', { className: 'rfm-bar' },
            h('input', { className: 'rfm-path', value: path, onChange: e => setPath(e.target.value),
              onKeyDown: e => { if (e.key === 'Enter') go(e.target.value); }, spellCheck: false }),
            h('button', { className: 'rfm-btn', onClick: () => go(path) }, '前往'),
            h('button', { className: 'rfm-btn', onClick: () => load(path, activeServer, true), title: '忽略本地缓存，从服务器重新拉取' }, '刷新'),
            h('button', { className: 'rfm-btn', onClick: up }, '↑ 上级'),
            h('button', { className: 'rfm-btn', onClick: doMkdir }, '新建目录'),
          ),
          fromCache ? h('div', { className: 'rfm-conn' }, '来自本地缓存 · 点「刷新」获取服务器最新内容') : null,
          error ? h('div', { className: 'rfm-msg', role: 'alert' }, error) : null,
          h('div', { className: 'rfm-list' },
            loading ? h('div', { className: 'rfm-meta' }, '加载中…') : null,
            path !== '/' && path !== '' ? h('div', { className: 'rfm-row', onClick: up },
              h('span', { className: 'rfm-ic' }, '📁'), h('span', { className: 'rfm-name' }, '..')) : null,
            items.map(it => h('div', { className: 'rfm-row', key: it.name,
              onClick: () => it.type === 'dir' ? openDir(it.name) : openFile(it.name),
              onDoubleClick: () => it.type === 'file' ? openFile(it.name) : null },
              h('span', { className: 'rfm-ic' }, it.type === 'dir' ? '📁' : '📄'),
              h('span', { className: 'rfm-name', title: it.name }, it.name),
              h('span', { className: 'rfm-meta' }, it.type === 'dir' ? '' : fmtSize(it.size)),
              h('span', { className: 'rfm-meta' }, it.mtime || ''),
              h('span', { className: 'rfm-acts' },
                h('button', { className: 'rfm-btn danger', onClick: e => { e.stopPropagation(); doDelete(it.name); } }, '删除'),
              ),
            )),
          ),
          editing !== null ? h('div', { className: 'rfm-editor' },
            h('div', { className: 'rfm-bar' },
              h('button', { className: 'rfm-btn', onClick: () => setEditing(null) }, '← 返回'),
              h('span', { className: 'rfm-name' }, editing),
              h('button', { className: 'rfm-btn pri', onClick: save }, '保存'),
            ),
            h('textarea', { value: content, onChange: e => setContent(e.target.value), spellCheck: false }),
          ) : null,
        ),
      );
    }

    // ---------------- Git repository browser (read-only) ----------------
    function GitBrowser() {
      const [repos, setRepos] = useState([]);
      const [active, setActive] = useState(null);
      const [path, setPath] = useState('');
      const [items, setItems] = useState([]);
      const [file, setFile] = useState(null);
      const [content, setContent] = useState('');
      const [error, setError] = useState('');
      const [loading, setLoading] = useState(false);
      const [branches, setBranches] = useState([]);
      const [currentBranch, setCurrentBranch] = useState('');
      const [cacheDir, setCacheDir] = useState('');

      const loadRepos = useCallback(async () => {
        try {
          const r = await api('gitRepos', {});
          if (!r.ok) throw new Error(r.error);
          setRepos(r.repos || []);
        } catch (e) { setError(e.message); }
        try { const c = await api('gitCacheInfo', {}); if (c.ok) setCacheDir(c.dir || ''); } catch {}
      }, []);

      useEffect(() => { loadRepos(); }, [loadRepos]);

      const openRepo = async (id) => {
        setActive(id); setPath(''); setError(''); setLoading(true);
        try {
          const r = await api('gitList', { id, path: '' });
          if (!r.ok) throw new Error(r.error);
          setItems(r.items || []); setFile(null);
          // Load branch list for this repo.
          try {
            const b = await api('gitBranches', { id });
            if (b.ok) { setBranches(b.branches || []); setCurrentBranch(b.current || ''); }
          } catch {}
        } catch (e) { setError(e.message); }
        setLoading(false);
      };

      const switchBranch = async (branch) => {
        if (!active || !branch) return;
        setLoading(true); setError('');
        try {
          const r = await api('gitCheckout', { id: active, branch });
          if (!r.ok) throw new Error(r.error);
          setCurrentBranch(branch); setPath('');
          const l = await api('gitList', { id: active, path: '' });
          if (l.ok) setItems(l.items || []);
        } catch (e) { setError(e.message); }
        setLoading(false);
      };

      const openDir = async (name) => {
        const p = (path ? path + '/' : '') + name;
        setLoading(true); setError('');
        try {
          const r = await api('gitList', { id: active, path: p });
          if (!r.ok) throw new Error(r.error);
          setPath(p); setItems(r.items || []); setFile(null);
        } catch (e) { setError(e.message); }
        setLoading(false);
      };

      const up = async () => {
        const i = path.lastIndexOf('/');
        const p = i < 0 ? '' : path.slice(0, i);
        setLoading(true);
        try {
          const r = await api('gitList', { id: active, path: p });
          if (!r.ok) throw new Error(r.error);
          setPath(p); setItems(r.items || []); setFile(null);
        } catch (e) { setError(e.message); }
        setLoading(false);
      };

      const openFile = async (name) => {
        const p = (path ? path + '/' : '') + name;
        setLoading(true); setError('');
        try {
          const r = await api('gitRead', { id: active, path: p });
          if (!r.ok) throw new Error(r.error);
          setFile(p); setContent(r.content || '');
        } catch (e) { setError(e.message); }
        setLoading(false);
      };

      const sync = async () => {
        if (!active) return;
        setLoading(true); setError('');
        try {
          const r = await api('gitSync', { id: active });
          if (!r.ok) throw new Error(r.error);
          const l = await api('gitList', { id: active, path });
          if (!l.ok) throw new Error(l.error);
          setItems(l.items || []);
        } catch (e) { setError(e.message); }
        setLoading(false);
      };

      if (file !== null) {
        return h('div', { className: 'rfm-root' },
          h('div', { className: 'rfm-bar' },
            h('button', { className: 'rfm-btn', onClick: () => setFile(null) }, '← 返回'),
            h('span', { className: 'rfm-name' }, file),
          ),
          h('textarea', { className: 'rfm-git-ro', value: content, readOnly: true, spellCheck: false }),
        );
      }

      return h('div', { className: 'rfm-root' },
        h('div', { className: 'rfm-bar' },
          h('select', { className: 'rfm-select', value: active || '', onChange: e => e.target.value && openRepo(e.target.value) },
            h('option', { value: '' }, '选择 Git 仓库…'),
            repos.map(r => h('option', { key: r.id, value: r.id }, r.name + (r.host ? '（' + r.host + '）' : ''))),
          ),
          active && branches.length ? h('select', { className: 'rfm-select', value: currentBranch || '',
            onChange: e => switchBranch(e.target.value), title: '切换分支' },
            branches.map(b => h('option', { key: b, value: b }, b)),
          ) : null,
          active ? h('button', { className: 'rfm-btn', onClick: sync, disabled: loading, title: '从远程仓库拉取最新代码到本地缓存（只读浏览用）' }, '拉取最新') : null,
        ),
        cacheDir ? h('div', { className: 'rfm-conn', title: cacheDir }, '本地缓存目录：' + cacheDir) : null,
        error ? h('div', { className: 'rfm-msg' }, error) : null,
        active ? h('div', { className: 'rfm-bar' },
          h('button', { className: 'rfm-btn', onClick: up }, '↑ 上级'),
          h('span', { className: 'rfm-name' }, path || '(仓库根目录)'),
        ) : null,
        h('div', { className: 'rfm-list' },
          loading ? h('div', { className: 'rfm-meta' }, '加载中…') : null,
          !active && !loading ? h('div', { className: 'rfm-meta', style: { padding: 16 } }, '请先在上方选择一个 Git 仓库，或在设置里添加仓库。') : null,
          active && path ? h('div', { className: 'rfm-row', onClick: up },
            h('span', { className: 'rfm-ic' }, '📁'), h('span', { className: 'rfm-name' }, '..')) : null,
          items.map(it => h('div', { className: 'rfm-row', key: it.name,
            onClick: () => it.type === 'dir' ? openDir(it.name) : openFile(it.name) },
            h('span', { className: 'rfm-ic' }, it.type === 'dir' ? '📁' : '📄'),
            h('span', { className: 'rfm-name', title: it.name }, it.name),
            h('span', { className: 'rfm-meta' }, it.type === 'dir' ? '' : fmtSize(it.size)),
          )),
        ),
      );
    }

    // Settings: manage Git platforms (one token each) and repo list.
    const TYPES = [
      { value: 'github', label: 'GitHub' },
      { value: 'gitee', label: 'Gitee' },
      { value: 'cnb', label: 'CNB' },
      { value: 'gitea', label: 'Gitea / 自建' },
      { value: 'gitlab', label: 'GitLab / 自建' },
    ];

    function GitSettings(props) {
      const form = props.form;
      const [accounts, setAccounts] = useState([]);
      const [repos, setRepos] = useState([]);
      const [gitExe, setGitExe] = useState('');
      const [gitCache, setGitCache] = useState('');
      const [gitCacheOriginal, setGitCacheOriginal] = useState('');
      const [msg, setMsg] = useState('');
      const [busy, setBusy] = useState(false);
      // new account form
      const [naType, setNaType] = useState('github');
      const [naName, setNaName] = useState('');
      const [naToken, setNaToken] = useState('');
      const [naApi, setNaApi] = useState('');
      const [naUser, setNaUser] = useState('');
      // per-account repo discovery
      const [listed, setListed] = useState(null); // {accountId, repos:[...]}
      const [listing, setListing] = useState(false);
      const [editingId, setEditingId] = useState(null);
      // token-only verification flow
      const [verified, setVerified] = useState(null); // {account, repos, picked:{}}
      const [verifying, setVerifying] = useState(false);
      // cache
      const [cacheInfo, setCacheInfo] = useState(null);
      const [clearing, setClearing] = useState(false);

      const loadCache = useCallback(async () => {
        try { const r = await api('gitCacheInfo', {}); if (r.ok) setCacheInfo(r); } catch {}
      }, []);

      const clearCache = async () => {
        if (!window.confirm('确定删除所有 Git 仓库的本地缓存副本？下次浏览仓库会重新拉取。')) return;
        setClearing(true); setMsg('');
        try {
          const r = await api('gitCacheClear', {});
          setMsg(r.ok ? '✓ 缓存已清理' : ('清理失败：' + r.error));
          await loadCache();
        } catch (e) { setMsg('清理失败：' + e.message); }
        setClearing(false);
      };

      const load = useCallback(async () => {
        try {
          const a = await api('gitAccounts', {});
          if (a.ok) setAccounts(a.accounts || []);
          const r = await api('gitRepos', {});
          if (r.ok) setRepos(r.repos || []);
          if (form) {
            const v = form.getSnapshot().value || {};
            setGitExe(v.gitExe || ''); setGitCache(v.gitCache || ''); setGitCacheOriginal(v.gitCache || '');
          }
          await loadCache();
        } catch (e) { setMsg(e.message); }
      }, [form, loadCache]);

      useEffect(() => { load(); }, [load]);

      // Verify token only; account name + repos come back automatically.
      const verifyToken = async () => {
        if (!naToken.trim()) { setMsg('请先填写 token'); return; }
        setVerifying(true); setMsg(''); setVerified(null);
        try {
          const r = await api('gitVerify', { type: naType, token: naToken.trim(), apiBase: naApi.trim() });
          if (!r.ok) throw new Error(r.error);
          const login = r.account && (r.account.login || r.account.name);
          if (login && !naName.trim()) setNaName(String(login));
          setVerified({ account: r.account || {}, repos: r.repos || [], picked: {}, note: r.note || '' });
          if (r.note) setMsg(r.note);
        } catch (e) { setMsg('验证失败: ' + e.message); }
        setVerifying(false);
      };

      // Save account + selected repos in one go.
      const saveVerified = async () => {
        if (!form || !verified) return;
        setBusy(true); setMsg('');
        const id = editingId || ('acct_' + Date.now().toString(36));
        const acc = {
          id, type: naType, name: naName.trim() || String(verified.account.login || verified.account.name || id),
          apiBase: naApi.trim(), username: String(verified.account.login || ''),
        };
        const nextAccounts = editingId ? accounts.map(a => a.id === editingId ? acc : a) : [...accounts, acc];
        const picked = verified.repos.filter((r, i) => verified.picked[i]);
        const nextRepos = [...repos];
        for (const r of picked) {
          const rid = (r.fullName || r.name || 'repo').replace(/[^\w.-]/g, '_');
          if (!nextRepos.some(x => x.id === rid)) {
            nextRepos.push({ id: rid, name: r.name, url: r.cloneUrl, branch: r.branch || '', accountId: id });
          }
        }
        try {
          const ok = await form.mutate([
            { op: 'set', path: ['gitAccounts'], value: JSON.stringify(nextAccounts) },
            { op: 'set', path: ['repos'], value: JSON.stringify(nextRepos) },
          ]);
          if (!ok) { setMsg('保存失败'); setBusy(false); return; }
          const tr = await api('gitSetToken', { id, token: naToken.trim() });
          setMsg('✓ 已保存账户和 ' + picked.length + ' 个仓库' + (tr.ok ? '' : '（token 保存失败：' + tr.error + '）'));
          setAccounts(nextAccounts); setRepos(nextRepos);
          setVerified(null); setNaToken(''); setNaName(''); setNaApi(''); setNaUser(''); setEditingId(null);
          await load();
        } catch (e) { setMsg('保存失败: ' + (e && e.message || e)); }
        setBusy(false);
      };

      const startEdit = (a) => {
        setEditingId(a.id); setNaType(a.type); setNaName(a.name || '');
        setNaApi(a.apiBase || ''); setNaUser(a.username || ''); setNaToken('');
        setMsg('正在编辑账户「' + (a.name || a.id) + '」，token 留空表示保留原值。');
      };
      const cancelEdit = () => {
        setEditingId(null); setNaName(''); setNaToken(''); setNaApi(''); setNaUser(''); setMsg('');
      };

      const addAccount = async () => {
        if (!form) return;
        if (!naName.trim()) { setMsg('请填写账户名称'); return; }
        setBusy(true); setMsg('');
        const id = editingId || ('acct_' + Date.now().toString(36));
        const acc = { id, type: naType, name: naName.trim(), apiBase: naApi.trim(), username: naUser.trim() };
        const next = editingId ? accounts.map(a => a.id === editingId ? acc : a) : [...accounts, acc];
        try {
          const ok = await form.mutate([{ op: 'set', path: ['gitAccounts'], value: JSON.stringify(next) }]);
          if (!ok) { setMsg('保存失败'); setBusy(false); return; }
          // Token goes through the Host so it merges into the secret map without clobbering other tokens.
          if (naToken.trim()) {
            const tr = await api('gitSetToken', { id, token: naToken.trim() });
            if (!tr.ok) setMsg('账户已保存，但 token 保存失败：' + tr.error);
          }
          setMsg(editingId ? '✓ 账户已更新' : '✓ 账户已添加');
          setAccounts(next); cancelEdit();
          await load();
        } catch (e) { setMsg('保存失败: ' + (e && e.message || e)); }
        setBusy(false);
      };

      const delAccount = async (id) => {
        if (!form || !window.confirm('删除这个账户？')) return;
        const next = accounts.filter(a => a.id !== id);
        try {
          const ok = await form.mutate([{ op: 'set', path: ['gitAccounts'], value: JSON.stringify(next) }]);
          setMsg(ok ? '已删除（token 仍保留，可复用）' : '删除失败');
          if (ok) { setAccounts(next); setListed(null); await load(); }
        } catch (e) { setMsg('删除失败: ' + e.message); }
      };

      const listRepos = async (id) => {
        setListing(true); setMsg(''); setListed(null);
        try {
          const r = await api('gitApiRepos', { id });
          if (!r.ok) throw new Error(r.error);
          setListed({ accountId: id, repos: r.repos || [] });
        } catch (e) { setMsg('列仓库失败: ' + e.message); }
        setListing(false);
      };

      const addRepo = async (r) => {
        if (!form) return;
        const acc = accounts.find(a => a.id === listed.accountId);
        if (!acc) { setMsg('添加失败：找不到该仓库所属的账户，请先刷新账户列表'); return; }
        if (!r.cloneUrl) { setMsg('添加失败：该仓库没有可用的克隆地址（cloneUrl 为空）'); return; }
        const id = (r.fullName || r.name || 'repo').replace(/[^\w.-]/g, '_');
        if (repos.some(x => x.id === id)) { setMsg('已在列表中'); return; }
        const next = [...repos, { id, name: r.name, url: r.cloneUrl, branch: r.branch || '', accountId: acc.id }];
        try {
          const ok = await form.mutate([{ op: 'set', path: ['repos'], value: JSON.stringify(next) }]);
          setMsg(ok ? '✓ 已添加仓库：' + r.name : '保存失败（Host 拒绝了写入，请查看配置是否被锁定）');
          if (ok) { setRepos(next); await load(); }
        } catch (e) { setMsg('保存失败: ' + e.message); }
      };

      const delRepo = async (id) => {
        if (!form) return;
        const next = repos.filter(x => x.id !== id);
        try {
          const ok = await form.mutate([{ op: 'set', path: ['repos'], value: JSON.stringify(next) }]);
          if (ok) { setRepos(next); setMsg('已移除'); }
        } catch (e) { setMsg('移除失败: ' + e.message); }
      };

      const saveMisc = async () => {
        if (!form) return;
        setBusy(true); setMsg('');
        try {
          let migrated = '';
          if (gitCache.trim() !== gitCacheOriginal.trim()) {
            const m = await api('cacheMigrate', { kind: 'git', newPath: gitCache.trim(), oldPath: gitCacheOriginal || undefined });
            migrated = m.moved
              ? ('✓ 旧缓存已转移（' + (m.bytes / 1048576).toFixed(1) + ' MB）')
              : ('⚠ 缓存转移未完成：' + (m.reason || '未知') + '（下次会重新拉取）');
          }
          const ok = await form.mutate([
            { op: 'set', path: ['gitExe'], value: gitExe },
            { op: 'set', path: ['gitCache'], value: gitCache },
          ]);
          if (ok) { setGitCacheOriginal(gitCache); await loadCache(); }
          setMsg((ok ? '✓ 已保存' : '保存失败') + (migrated ? ' · ' + migrated : ''));
        } catch (e) { setMsg('保存失败: ' + e.message); }
        setBusy(false);
      };

      const pickGitCache = async () => {
        try {
          const r = await fetch('/_remote_files?action=pickdir', { method: 'POST',
            headers: { 'content-type': 'application/json' }, body: '{}' });
          const d = await r.json();
          if (d && d.ok && d.path) setGitCache(d.path);
        } catch (e) { setMsg('选择目录失败: ' + (e && e.message || e)); }
      };

      if (!form) return h('section', { className: 'rfm-settings' }, h('p', null, '当前环境无法读取 Git 配置。'));

      return h('section', { className: 'rfm-settings' },
        h('h2', null, 'Git 仓库'),
        h('p', { className: 'rfm-settings-desc' }, '先添加 Git 账户（选类型 + token），再从账户自动列出仓库并挑选。token 不会显示。'),

        h('h3', null, '已添加账户'),
        ...accounts.map(a => h('div', { className: 'rfm-git-account', key: a.id },
          h('span', null, a.name + '（' + (TYPES.find(t => t.value === a.type) || {}).label + '）' + (a.hasToken ? ' · 有token' : ' · 用本机凭据')),
          h('button', { className: 'rfm-btn', onClick: () => listRepos(a.id), disabled: listing }, '列出仓库'),
          h('button', { className: 'rfm-btn', onClick: () => startEdit(a) }, '编辑'),
          h('button', { className: 'rfm-btn danger', onClick: () => delAccount(a.id) }, '删除'),
        )),
        accounts.length === 0 ? h('p', { className: 'rfm-meta' }, '还没有账户，请在下面添加。') : null,

        h('h3', null, editingId ? '编辑账户（只需重填 token 验证）' : '添加账户（只需 token）'),
        h('div', { className: 'rfm-row2' },
          h('label', { className: 'rfm-field' },
            h('span', null, '类型'),
            h('select', { value: naType, onChange: e => setNaType(e.target.value), className: 'rfm-select' },
              TYPES.map(t => h('option', { key: t.value, value: t.value }, t.label))),
          ),
          h('label', { className: 'rfm-field' },
            h('span', null, 'Token（secret，不回显；账户名和仓库自动获取）'),
            h('input', { type: 'password', value: naToken, placeholder: '粘贴个人访问令牌', onChange: e => setNaToken(e.target.value) }),
          ),
        ),
        (naType === 'gitlab' || naType === 'cnb' || naType === 'gitea') ? h('label', { className: 'rfm-field' },
          h('span', null, '服务器地址（自建 Git 必填）'),
          h('input', { value: naApi,
            placeholder: naType === 'gitea' ? 'https://git.hluse.cn' : (naType === 'gitlab' ? 'https://gitlab.com' : 'https://api.cnb.cool'),
            onChange: e => setNaApi(e.target.value) }),
        ) : null,
        h('label', { className: 'rfm-field' },
          h('span', null, '账户名称（可选，留空自动用 token 识别的登录名）'),
          h('input', { value: naName, placeholder: '自动识别', onChange: e => setNaName(e.target.value) }),
        ),
        h('div', { className: 'rfm-actions' },
          h('button', { className: 'rfm-btn', onClick: verifyToken, disabled: verifying }, verifying ? '验证中…' : '验证并列出仓库'),
          editingId ? h('button', { className: 'rfm-btn', onClick: cancelEdit }, '取消编辑') : null,
        ),

        verified ? h('div', null,
          h('p', { className: 'rfm-meta' }, '识别为：' + (verified.account.login || verified.account.name || '未知') + ' · 找到 ' + verified.repos.length + ' 个仓库'),
          h('p', { className: 'rfm-meta' }, '勾选要加入的仓库：'),
          ...verified.repos.map((r, i) => h('label', { className: 'rfm-git-repo', key: i },
            h('input', { type: 'checkbox', checked: !!verified.picked[i],
              onChange: e => setVerified(prev => ({ ...prev, picked: { ...prev.picked, [i]: e.target.checked } })) }),
            h('span', { className: 'rfm-name' }, r.fullName || r.name),
            h('span', { className: 'rfm-meta' }, r.private ? '私有' : '公开'),
          )),
          h('button', { className: 'rfm-btn pri', onClick: saveVerified, disabled: busy }, busy ? '保存中…' : '保存账户和勾选的仓库'),
        ) : null,

        listed ? h('div', null,
          h('h3', null, '账户下的仓库（点「添加」选入）'),
          h('p', { className: 'rfm-meta' }, '找到 ' + listed.repos.length + ' 个仓库'),
          listed.repos.length === 0 ? h('p', { className: 'rfm-meta' }, '没有找到仓库，或 token 无效/权限不足。') : null,
          ...listed.repos.map(r => {
            const rid = (r.fullName || r.name || 'repo').replace(/[^\w.-]/g, '_');
            const chosen = repos.some(x => x.id === rid);
            return h('div', { className: 'rfm-git-repo', key: r.id },
              h('span', { className: 'rfm-name' }, r.fullName || r.name),
              h('span', { className: 'rfm-meta' }, r.private ? '私有' : '公开'),
              chosen
                ? h('span', { className: 'rfm-meta' }, '✓ 已选')
                : h('button', { className: 'rfm-btn', onClick: () => addRepo(r) }, '添加'),
            );
          }),
        ) : null,

        h('h3', null, '已选仓库'),
        ...repos.map(r => {
          const acc = accounts.find(a => a.id === r.accountId);
          const owner = acc ? (acc.name + '（' + (TYPES.find(t => t.value === acc.type) || {}).label + '）') : (r.host ? '未知账户（' + r.host + '）' : '未知账户');
          return h('div', { className: 'rfm-git-repo', key: r.id },
            h('span', { className: 'rfm-name' }, r.name + (r.branch ? '（' + r.branch + '）' : '')),
            h('span', { className: 'rfm-meta' }, owner),
            h('button', { className: 'rfm-btn danger', onClick: () => delRepo(r.id) }, '移除'),
          );
        }),
        repos.length === 0 ? h('p', { className: 'rfm-meta' }, '还没有选仓库。') : null,

        h('h3', null, '高级选项'),
        h('label', { className: 'rfm-field' },
          h('span', null, 'git.exe 路径（可选）'),
          h('input', { value: gitExe, placeholder: '自动探测', onChange: e => setGitExe(e.target.value) }),
          h('small', null, '留空自动探测；改完点下方「保存 git.exe」。'),
        ),
        h('button', { className: 'rfm-btn', onClick: async () => {
          if (!form) return;
          try { const ok = await form.mutate([{ op: 'set', path: ['gitExe'], value: gitExe }]); setMsg(ok ? '✓ git.exe 已保存' : '保存失败'); }
          catch (e) { setMsg('保存失败: ' + e.message); }
        } }, '保存 git.exe'),

        h('h3', null, 'Git 本地缓存目录（独立于服务器缓存）'),
        h('label', { className: 'rfm-field' },
          h('span', null, '缓存目录（留空用系统临时目录 rfm-git-cache）'),
          h('div', { className: 'rfm-inputrow' },
            h('input', { value: gitCache, placeholder: '例如 D:\\HLuse\\.cache\\git', onChange: e => setGitCache(e.target.value), spellCheck: false }),
            h('button', { type: 'button', className: 'rfm-btn', onClick: pickGitCache }, '浏览…'),
          ),
          h('small', null, '改目录后点「保存缓存目录」，旧缓存会自动转移到新目录；不同则下次重新拉取。'),
        ),
        h('div', { className: 'rfm-actions' },
          h('button', { className: 'rfm-btn', onClick: saveMisc, disabled: busy }, busy ? '保存中…' : '保存缓存目录'),
          h('button', { className: 'rfm-btn danger', onClick: clearCache, disabled: clearing }, clearing ? '清理中…' : '清理缓存'),
        ),
        h('p', { className: 'rfm-meta' }, cacheInfo
          ? ('缓存 ' + cacheInfo.repos + ' 个仓库 · ' + (cacheInfo.bytes / 1048576).toFixed(1) + ' MB · ' + cacheInfo.dir)
          : '读取缓存信息…'),
        msg ? h('span', { className: 'rfm-settings-msg' }, msg) : null,
      );
    }

    const NS = 'remoteFiles';
    const dict = {
      zh: {
        title: '远程文件管理', guideTitle: '远程文件管理', guideDesc: '管理服务器与 Git 仓库文件',
        nav: '远程文件管理', sectionTitle: '远程文件管理', sectionDesc: '配置 SSH 连接，供侧栏「远程文件」标签页使用。',
        sshTarget: 'SSH 目标', sshHint: '~/.ssh/config 别名或 user@host，需先配好免密登录',
        webroot: '默认目录', webrootHint: '打开插件时默认进入的目录。可浏览服务器上任意有权限的路径，不限于此目录；留空则从登录用户的 home 目录开始。',
        save: '保存', saved: '已保存', saving: '保存中…', saveFail: '保存失败', loading: '加载中…',
      },
      en: {
        title: 'Remote files', guideTitle: 'Remote files', guideDesc: 'Browse and edit server files',
        nav: 'Remote files', sectionTitle: 'Remote file manager', sectionDesc: 'Configure the SSH connection used by the Remote files sidebar tab.',
        sshTarget: 'SSH target', sshHint: 'An ~/.ssh/config alias or user@host; passwordless login must be set up first',
        webroot: 'Default directory', webrootHint: 'Directory to open by default. You can browse any path the SSH user can access, not limited to this one; leave empty to start at the login home directory.',
        save: 'Save', saved: 'Saved', saving: 'Saving…', saveFail: 'Save failed', loading: 'Loading…',
      },
    };

    const SETTINGS_NS = 'remoteFilesSettings';
    const settingsDict = {
      zh: dict.zh, en: dict.en,
    };

    // Folder icon matching the plugin's icon.svg (blue folder), used in the Settings nav.
    // Two sub-tabs inside one panel: server files / Git repositories.
    // ---------------- npm package browser (read-only, with version switch) ----------------
    function NpmBrowser() {
      const [query, setQuery] = useState('');
      const [results, setResults] = useState([]);
      const [searched, setSearched] = useState(false);
      const [pkg, setPkg] = useState('');
      const [versions, setVersions] = useState([]);
      const [version, setVersion] = useState('');
      const [path, setPath] = useState('');
      const [items, setItems] = useState([]);
      const [file, setFile] = useState(null);
      const [content, setContent] = useState('');
      const [error, setError] = useState('');
      const [loading, setLoading] = useState(false);
      const [loadedDir, setLoadedDir] = useState('');

      const search = async () => {
        if (!query.trim()) return;
        setLoading(true); setError(''); setSearched(true);
        try {
          const r = await api('npmSearch', { query: query.trim() });
          if (!r.ok) throw new Error(r.error);
          setResults(r.packages || []);
        } catch (e) { setError(e.message); }
        setLoading(false);
      };

      const openPkg = async (name, ver) => {
        setLoading(true); setError(''); setPkg(name); setFile(null); setPath('');
        try {
          const vr = await api('npmVersions', { pkg: name });
          if (!vr.ok) throw new Error(vr.error);
          const list = vr.versions || [];
          setVersions(list);
          const chosen = ver || (list.find(v => v.latest) || list[0] || {}).version || '';
          setVersion(chosen);
          if (chosen) await loadPkg(name, chosen);
        } catch (e) { setError(e.message); }
        setLoading(false);
      };

      const loadPkg = async (name, ver) => {
        setLoading(true); setError('');
        try {
          const lr = await api('npmLoad', { pkg: name, version: ver });
          if (!lr.ok) throw new Error(lr.error);
          setLoadedDir(lr.dir);
          setVersion(lr.version || ver);
          const dir = await api('npmList', { pkg: name, version: lr.version || ver, path: '' });
          if (!dir.ok) throw new Error(dir.error);
          setItems(dir.items || []); setPath('');
        } catch (e) { setError(e.message); }
        setLoading(false);
      };

      const switchVersion = async (v) => { setVersion(v); await loadPkg(pkg, v); };

      const openDir = async (name) => {
        const p = (path ? path + '/' : '') + name;
        setLoading(true); setError('');
        try { const r = await api('npmList', { pkg, version, path: p }); if (!r.ok) throw new Error(r.error); setPath(p); setItems(r.items || []); }
        catch (e) { setError(e.message); }
        setLoading(false);
      };
      const up = async () => {
        const i = path.lastIndexOf('/'); const p = i < 0 ? '' : path.slice(0, i);
        setLoading(true); setError('');
        try { const r = await api('npmList', { pkg, version, path: p }); if (!r.ok) throw new Error(r.error); setPath(p); setItems(r.items || []); }
        catch (e) { setError(e.message); }
        setLoading(false);
      };
      const openFile = async (name) => {
        const p = (path ? path + '/' : '') + name;
        setLoading(true); setError('');
        try { const r = await api('npmRead', { pkg, version, path: p }); if (!r.ok) throw new Error(r.error); setFile(p); setContent(r.content || ''); }
        catch (e) { setError(e.message); }
        setLoading(false);
      };

      if (file !== null) {
        return h('div', { className: 'rfm-root' },
          h('div', { className: 'rfm-bar' },
            h('button', { className: 'rfm-btn', onClick: () => setFile(null) }, '← 返回'),
            h('span', { className: 'rfm-name' }, pkg + '@' + version + ' · ' + file),
          ),
          h('textarea', { className: 'rfm-git-ro', value: content, readOnly: true, spellCheck: false }),
        );
      }

      return h('div', { className: 'rfm-root' },
        h('div', { className: 'rfm-bar' },
          h('input', { className: 'rfm-path', value: query, placeholder: '搜索 npm 包，例如 dsh-remote-file-manager',
            onChange: e => setQuery(e.target.value), onKeyDown: e => { if (e.key === 'Enter') search(); }, spellCheck: false }),
          h('button', { className: 'rfm-btn pri', onClick: search, disabled: loading }, loading ? '搜索中…' : '搜索'),
        ),
        error ? h('div', { className: 'rfm-msg' }, error) : null,

        !pkg ? h('div', { className: 'rfm-list' },
          searched && !loading && results.length === 0 ? h('div', { className: 'rfm-meta', style: { padding: 16 } }, '没有找到匹配的包') : null,
          results.map(p => h('div', { className: 'rfm-row', key: p.name, onClick: () => openPkg(p.name, p.version) },
            h('span', { className: 'rfm-ic' }, '📦'),
            h('span', { className: 'rfm-name', title: p.description || p.name }, p.name + '（' + p.version + '）'),
            h('span', { className: 'rfm-meta' }, p.author || ''),
          )),
        ) : h('div', { className: 'rfm-root' },
          h('div', { className: 'rfm-bar' },
            h('button', { className: 'rfm-btn', onClick: () => { setPkg(''); setVersions([]); } }, '← 返回搜索'),
            h('span', { className: 'rfm-name' }, pkg),
            versions.length ? h('select', { className: 'rfm-select', value: version, onChange: e => switchVersion(e.target.value), title: '切换版本' },
              versions.map(v => h('option', { key: v.version, value: v.version }, v.version + (v.latest ? '（latest）' : '') + (v.deprecated ? '（已弃用）' : ''))),
            ) : null,
          ),
          loadedDir ? h('div', { className: 'rfm-conn', title: loadedDir }, '本地缓存：' + loadedDir) : null,
          h('div', { className: 'rfm-bar' },
            h('button', { className: 'rfm-btn', onClick: up }, '↑ 上级'),
            h('span', { className: 'rfm-name' }, path || '(包根目录)'),
          ),
          h('div', { className: 'rfm-list' },
            loading ? h('div', { className: 'rfm-meta' }, '加载中…') : null,
            path ? h('div', { className: 'rfm-row', onClick: up }, h('span', { className: 'rfm-ic' }, '📁'), h('span', { className: 'rfm-name' }, '..')) : null,
            items.map(it => h('div', { className: 'rfm-row', key: it.name,
              onClick: () => it.type === 'dir' ? openDir(it.name) : openFile(it.name) },
              h('span', { className: 'rfm-ic' }, it.type === 'dir' ? '📁' : '📄'),
              h('span', { className: 'rfm-name', title: it.name }, it.name),
              h('span', { className: 'rfm-meta' }, it.type === 'dir' ? '' : fmtSize(it.size)),
            )),
          ),
        ),
      );
    }

    function NpmSettings(props) {
      const form = props.form;
      const [registry, setRegistry] = useState('https://registry.npmjs.org');
      const [npmCache, setNpmCache] = useState('');
      const [cacheInfo, setCacheInfo] = useState(null);
      const [token, setToken] = useState('');
      const [hasToken, setHasToken] = useState(false);
      const [msg, setMsg] = useState('');
      const [busy, setBusy] = useState(false);

      const loadCache = useCallback(async () => {
        try { const r = await api('npmCacheInfo', {}); if (r.ok) setCacheInfo(r); } catch {}
      }, []);

      useEffect(() => {
        api('npmConfig', {}).then(r => { if (r.ok) { setRegistry(r.registry || 'https://registry.npmjs.org'); setHasToken(!!r.hasToken); } }).catch(() => {});
        loadCache();
      }, [loadCache]);

      useEffect(() => {
        if (!form) return;
        const sync = () => { const v = form.getSnapshot().value || {}; setNpmCache(v.npmCache || ''); };
        sync(); return form.subscribe(sync);
      }, [form]);

      const pickCache = async () => {
        try { const r = await fetch('/_remote_files?action=pickdir', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); const d = await r.json(); if (d && d.ok && d.path) setNpmCache(d.path); }
        catch (e) { setMsg('选择目录失败: ' + (e && e.message || e)); }
      };

      const save = async () => {
        if (!form) { setMsg('当前环境无法读取配置'); return; }
        setBusy(true); setMsg('');
        try {
          const ops = [{ op: 'set', path: ['npmCache'], value: npmCache }];
          if (token.trim()) ops.push({ op: 'set', path: ['npmToken'], value: token.trim() });
          const ok = await form.mutate(ops);
          setMsg(ok ? '✓ 已保存（token 留空表示沿用原值）' : '保存失败');
          if (ok) { setToken(''); await loadCache(); }
        } catch (e) { setMsg('保存失败: ' + e.message); }
        setBusy(false);
      };

      const clearCache = async () => {
        if (!window.confirm('确定清空 npm 包缓存？')) return;
        try { await api('npmCacheClear', {}); setMsg('✓ npm 缓存已清空'); await loadCache(); }
        catch (e) { setMsg('清理失败: ' + e.message); }
      };

      return h('section', { className: 'rfm-settings' },
        h('h2', null, 'npm 包浏览'),
        h('p', { className: 'rfm-settings-desc' }, '在侧栏「npm 包」标签页搜索并只读浏览 registry 上的包，可切换版本。公开包无需 token。'),
        h('label', { className: 'rfm-field' },
          h('span', null, 'Registry 地址'),
          h('input', { value: registry, placeholder: 'https://registry.npmjs.org', onChange: e => setRegistry(e.target.value), spellCheck: false }),
          h('small', null, '当前仅用于显示；实际查询走默认 registry。可填 https://registry.npmmirror.com（国内镜像）。'),
        ),
        h('label', { className: 'rfm-field' },
          h('span', null, 'Token（可选，私有包用；secret，不回显）'),
          h('input', { type: 'password', value: token, placeholder: hasToken ? '已保存，留空沿用' : '粘贴 npm token', onChange: e => setToken(e.target.value) }),
        ),
        h('h3', null, 'npm 本地缓存目录'),
        h('label', { className: 'rfm-field' },
          h('span', null, '缓存目录（留空用系统临时目录 rfm-npm-cache）'),
          h('div', { className: 'rfm-inputrow' },
            h('input', { value: npmCache, placeholder: '例如 D:\\cache\\npm', onChange: e => setNpmCache(e.target.value), spellCheck: false }),
            h('button', { type: 'button', className: 'rfm-btn', onClick: pickCache }, '浏览…'),
          ),
        ),
        h('div', { className: 'rfm-actions' },
          h('button', { className: 'rfm-btn pri', onClick: save, disabled: busy }, busy ? '保存中…' : '保存'),
          h('button', { className: 'rfm-btn danger', onClick: clearCache }, '清理缓存'),
        ),
        h('p', { className: 'rfm-meta' }, cacheInfo ? ('实际目录：' + cacheInfo.dir + ' · ' + cacheInfo.files + ' 个文件 · ' + (cacheInfo.bytes / 1048576).toFixed(1) + ' MB') : '读取缓存信息…'),
        msg ? h('span', { className: 'rfm-settings-msg' }, msg) : null,
      );
    }

    function SubTabs({ view, onChange }) {
      const tab = (key, label) => h('button', {
        className: 'rfm-subtab' + (view === key ? ' active' : ''),
        onClick: () => onChange(key),
      }, label);
      return h('div', { className: 'rfm-subtabs' },
        tab('server', '🖥️ 服务器'),
        tab('git', '📦 Git 仓库'),
        tab('npm', '📦 npm 包'),
      );
    }

    // Unified sidebar body: one tab, with an internal view switch.
    function AppBody() {
      const [view, setView] = useState('server');
      return h('div', { className: 'rfm-app' },
        h(SubTabs, { view, onChange: setView }),
        h('div', { className: 'rfm-app-body' },
          view === 'server' ? h(RemoteFilesBody) : (view === 'git' ? h(GitBrowser) : h(NpmBrowser)),
        ),
      );
    }

    // Unified settings body: one settings entry, with an internal view switch.
    function SettingsBody(props) {
      const [view, setView] = useState('server');
      return h('div', { className: 'rfm-app rfm-settings-app' },
        h(SubTabs, { view, onChange: setView }),
        h('div', { className: 'rfm-app-body rfm-settings-scroll' },
          view === 'server' ? h(RemoteFilesSettings, props) : (view === 'git' ? h(GitSettings, props) : h(NpmSettings, props)),
        ),
      );
    }

    function RemoteFilesIcon(props) {
      const size = (props && props.size) || 16;
      return h('svg', { width: size, height: size, viewBox: '0 0 36 36', 'aria-hidden': true },
        h('rect', { x: 4, y: 8, width: 28, height: 22, rx: 3, fill: '#2b6cb0' }),
        h('path', { d: 'M4 13h28', stroke: '#90cdf4', 'stroke-width': 1.5 }),
        h('circle', { cx: 9, cy: 10.5, r: 1, fill: '#fff' }),
        h('circle', { cx: 13, cy: 10.5, r: 1, fill: '#fff' }),
      );
    }

    // Chinese labels are hardcoded so they always show, regardless of locale wiring.
    const L = {
      sectionTitle: '远程文件管理',
      sectionDesc: '配置 SSH 连接，供侧栏「远程文件」标签页使用。保存后打开标签页即可生效。',
      authMode: '认证方式',
      modeAlias: '别名（~/.ssh/config）', modeKey: '私钥', modePassword: '账号密码',
      sshTarget: 'SSH 别名',
      sshHint: '填写本机 ~/.ssh/config 里配置的别名（如 hluse）。配置方法：在 ~/.ssh/config 中添加 "Host hluse\\n  HostName 你的服务器IP\\n  User root\\n  IdentityFile ~/.ssh/你的私钥"，并把公钥放到服务器 ~/.ssh/authorized_keys，即可免密连接。',
      host: '主机地址（必填）', hostHint: '必填。服务器 IP 或域名。',
      port: '端口（必填）', user: '用户名（必填）',
      privateKey: '私钥路径（必填）', privateKeyHint: '必填。本机私钥文件绝对路径，可点「浏览」选择。私钥须与服务器上 authorized_keys 里的公钥配对。',
      browse: '浏览…', browseRemote: '浏览服务器…',
      password: '密码（必填）', passwordHint: '必填。留空表示沿用已保存的密码。密码不会显示在界面上。',
      webroot: '默认目录', webrootHint: '可选。打开插件时默认进入的目录。可浏览服务器上任意有权限的目录，不限于此；留空则从登录用户的 home 目录开始。',
      save: '保存', saved: '✓ 已保存', saving: '保存中…', saveFail: '保存失败',
      loading: '配置加载中…', noForm: '当前环境无法读取配置（缺少 configForms 服务）。',
      test: '测试连接', testing: '测试中…', testOk: '✓ 连接成功', testFail: '✗ 连接失败',
    };

    // Settings section: full SSH connection config, persisted via configForms.
    // The renderer spreads `inject` values onto props, so form arrives directly on props.
    function RemoteFilesSettings(props) {
      const form = props.form;
      const [snap, setSnap] = useState(form ? form.getSnapshot() : null);
      const [f, setF] = useState({
        name: '', mode: 'alias', sshTarget: 'hluse', host: '', port: 22, user: 'root',
        privateKey: '', password: '', webroot: '/home/wwwroot',
      });
      const [msg, setMsg] = useState('');
      const [testMsg, setTestMsg] = useState('');
      const [testOk, setTestOk] = useState(false);
      const [busy, setBusy] = useState(false);
      const [testing, setTesting] = useState(false);
      // Remote directory picker state (for the default-directory field).
      const [pickerOpen, setPickerOpen] = useState(false);
      const [pickerPath, setPickerPath] = useState('/');
      const [pickerDirs, setPickerDirs] = useState([]);
      const [pickerMsg, setPickerMsg] = useState('');
      const [pickerLoading, setPickerLoading] = useState(false);

      // Multi-server management state. List entries are plain metadata; passwords go via the Host.
      const [servers, setServers] = useState([]);
      const [editingServer, setEditingServer] = useState(null);
      const [srvPwd, setSrvPwd] = useState('');
      const [serverCache, setServerCache] = useState('');
      const [serverCacheOriginal, setServerCacheOriginal] = useState('');
      const [cacheInfo, setCacheInfo] = useState(null);
      const [clearingCache, setClearingCache] = useState(false);

      const loadCacheInfo = useCallback(async () => {
        try { const r = await api('serverCacheInfo', {}); if (r.ok) setCacheInfo(r); } catch {}
      }, []);

      useEffect(() => {
        api('serversList', {}).then(r => { if (r.ok) setServers(r.servers || []); }).catch(() => {});
        loadCacheInfo();
      }, [loadCacheInfo]);

      useEffect(() => {
        if (!form) return;
        const sync = () => {
          const v = form.getSnapshot().value || {};
          setServerCache(v.serverCache || ''); setServerCacheOriginal(v.serverCache || '');
        };
        sync();
        return form.subscribe(sync);
      }, [form]);

      const saveServerCache = async () => {
        if (!form) return;
        try {
          let migrated = '';
          if (serverCache.trim() !== serverCacheOriginal.trim()) {
            const m = await api('cacheMigrate', { kind: 'server', newPath: serverCache.trim(), oldPath: serverCacheOriginal || undefined });
            migrated = m.moved
              ? ('✓ 旧缓存已转移（' + (m.bytes / 1048576).toFixed(1) + ' MB）')
              : ('⚠ 缓存转移未完成：' + (m.reason || '未知') + '（下次会重新拉取）');
          }
          const ok = await form.mutate([{ op: 'set', path: ['serverCache'], value: serverCache }]);
          if (ok) { setServerCacheOriginal(serverCache); await loadCacheInfo(); }
          setMsg((ok ? '✓ 服务器缓存目录已保存' : L.saveFail) + (migrated ? ' · ' + migrated : ''));
        } catch (e) { setMsg('保存失败: ' + e.message); }
      };

      const pickServerCache = async () => {
        try {
          const r = await fetch('/_remote_files?action=pickdir', { method: 'POST',
            headers: { 'content-type': 'application/json' }, body: '{}' });
          const d = await r.json();
          if (d && d.ok && d.path) setServerCache(d.path);
        } catch (e) { setMsg('选择目录失败: ' + (e && e.message || e)); }
      };

      const clearServerCacheDir = async () => {
        if (!window.confirm('确定清空服务器文件缓存？（不影响 Git 缓存）')) return;
        setClearingCache(true);
        try { await api('serverCacheClear', {}); setMsg('✓ 服务器缓存已清空'); await loadCacheInfo(); }
        catch (e) { setMsg('清理失败: ' + e.message); }
        setClearingCache(false);
      };

      const saveServers = async (list) => {
        if (!form) return false;
        const ok = await form.mutate([{ op: 'set', path: ['servers'], value: JSON.stringify(list) }]);
        if (ok) setServers(list);
        return ok;
      };

      const addServer = async () => {
        const id = editingServer || ('srv_' + Date.now().toString(36));
        const entry = {
          id, name: f.name || f.sshTarget || f.host || id,
          mode: f.mode, sshTarget: f.sshTarget, host: f.host,
          port: Number(f.port) || 22, user: f.user,
          privateKey: f.privateKey, webroot: f.webroot || '/home/wwwroot',
        };
        const list = editingServer ? servers.map(s => s.id === id ? entry : s) : [...servers, entry];
        const ok = await saveServers(list);
        if (ok && srvPwd) { await api('setServerPassword', { id, password: srvPwd }); }
        setMsg(ok ? (editingServer ? '✓ 服务器已更新' : '✓ 服务器已添加') : L.saveFail);
        if (ok) { setEditingServer(null); setSrvPwd(''); }
      };

      const editServer = (s) => {
        setEditingServer(s.id); setSrvPwd('');
        setF({
          name: s.name, mode: s.mode, sshTarget: s.sshTarget, host: s.host,
          port: s.port, user: s.user, privateKey: s.privateKey, password: '', webroot: s.webroot,
        });
      };

      const delServer = async (id) => {
        if (!window.confirm('删除这个服务器配置？（密码也会清除）')) return;
        const ok = await saveServers(servers.filter(s => s.id !== id));
        if (ok) await api('setServerPassword', { id, password: '' });
        setMsg(ok ? '已删除' : '删除失败');
      };

      const testServer = async () => {
        setTesting(true); setTestMsg('');
        try {
          const spec = collect();
          const r = await fetch('/_remote_files?action=test', { method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ spec, useSavedPassword: !f.password,
              serverId: editingServer || undefined }) });
          const d = await r.json();
          setTestOk(!!(d && d.ok));
          setTestMsg(d && d.ok ? (L.testOk + '（' + d.label + ' · ' + d.root + '）')
            : (L.testFail + (d && d.error ? '：' + d.error : '')));
        } catch (e) { setTestOk(false); setTestMsg(L.testFail + ': ' + (e && e.message || e)); }
        setTesting(false);
      };

      useEffect(() => {
        if (!form) return;
        const sync = () => {
          const s = form.getSnapshot();
          setSnap(s);
          const v = s.value || {};
          setF(prev => ({
            name: prev.name || '', mode: v.mode || 'alias', sshTarget: v.sshTarget || 'hluse', host: v.host || '',
            port: v.port || 22, user: v.user || 'root', privateKey: v.privateKey || '',
            password: '', // never echo a saved password back into the input
            webroot: v.webroot || '/home/wwwroot',
          }));
        };
        sync();
        return form.subscribe(sync);
      }, [form]);

      const set = (k, v) => setF(prev => ({ ...prev, [k]: v }));

      const pickKey = async () => {
        try {
          const r = await fetch('/_remote_files?action=pickfile', { method: 'POST',
            headers: { 'content-type': 'application/json' }, body: '{}' });
          const d = await r.json();
          if (d && d.ok && d.path) set('privateKey', d.path);
        } catch (e) { setMsg('选择文件失败: ' + (e && e.message || e)); }
      };

      // Remote directory picker: browse directories on the server described by the form.
      const browseRemote = async (p) => {
        setPickerLoading(true); setPickerMsg('');
        try {
          const r = await fetch('/_remote_files?action=browseRemote', { method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: p, spec: collect() }) });
          const d = await r.json();
          if (!d.ok) throw new Error(d.error);
          setPickerPath(d.path); setPickerDirs(d.dirs || []);
        } catch (e) { setPickerMsg('浏览失败: ' + (e && e.message || e)); }
        setPickerLoading(false);
      };
      const openPicker = () => {
        setPickerOpen(true);
        browseRemote(f.webroot && f.webroot !== '/home/wwwroot' ? f.webroot : '');
      };
      const pickerUp = () => {
        const i = pickerPath.replace(/\/$/, '').lastIndexOf('/');
        browseRemote(i <= 0 ? '/' : pickerPath.replace(/\/$/, '').slice(0, i));
      };

      const collect = () => {
        const out = {
          mode: f.mode, sshTarget: f.sshTarget || 'hluse', host: f.host || '',
          port: Number(f.port) || 22, user: f.user || 'root', privateKey: f.privateKey || '',
          webroot: f.webroot || '/home/wwwroot',
        };
        if (f.password) out.password = f.password; // only write when the user typed one
        return out;
      };

      const save = async () => {
        if (!form) return;
        setBusy(true); setMsg('');
        try {
          // SettingsPathOpView requires path as an array of segments.
          const ops = Object.entries(collect()).map(([field, value]) => ({ op: 'set', path: [field], value }));
          const ok = await form.mutate(ops);
          setMsg(ok ? L.saved : L.saveFail);
        } catch (e) { setMsg(L.saveFail + ': ' + (e && e.message || e)); }
        setBusy(false);
      };

      const test = async () => {
        setTesting(true); setTestMsg('');
        try {
          // Send exactly what is currently in the form (including unsaved edits and a typed password).
          const spec = collect();
          // If the password box is empty, ask the Host to reuse the saved secret.
          spec.useSavedPassword = !f.password;
          const r = await fetch('/_remote_files?action=test', { method: 'POST',
            headers: { 'content-type': 'application/json' }, body: JSON.stringify({ spec }) });
          const d = await r.json();
          setTestOk(!!(d && d.ok));
          setTestMsg(d && d.ok
            ? (L.testOk + '（' + d.label + ' · ' + d.root + '）')
            : (L.testFail + (d && d.error ? '：' + d.error : '')));
        } catch (e) { setTestOk(false); setTestMsg(L.testFail + ': ' + (e && e.message || e)); }
        setTesting(false);
      };

      if (!form) return h('section', { className: 'rfm-settings' }, h('p', null, L.noForm));

      const field = (label, key, placeholder, hint, type, button) => h('label', { className: 'rfm-field' },
        h('span', null, label),
        h('div', { className: 'rfm-inputrow' },
          h('input', { type: type || 'text', value: f[key], placeholder: placeholder || '',
            onChange: e => set(key, e.target.value), spellCheck: false }),
          button ? h('button', { type: 'button', className: 'rfm-btn', onClick: button.onClick }, button.label) : null,
        ),
        hint ? h('small', null, hint) : null,
      );

      return h('section', { className: 'rfm-settings' },
        h('h2', null, L.sectionTitle),
        h('p', { className: 'rfm-settings-desc' }, L.sectionDesc),

        // ---- Multi-server list ----
        h('h3', null, '服务器列表（多台可在这里添加，添加后在侧栏下拉框切换）'),
        ...servers.map(s => h('div', { className: 'rfm-git-account', key: s.id },
          h('span', { className: 'rfm-name' }, s.name + '（' + (s.mode === 'alias' ? s.sshTarget : (s.user + '@' + s.host)) + ' · ' + s.webroot + '）'),
          h('button', { className: 'rfm-btn', onClick: () => editServer(s) }, '编辑'),
          h('button', { className: 'rfm-btn danger', onClick: () => delServer(s.id) }, '删除'),
        )),
        servers.length === 0 ? h('p', { className: 'rfm-meta' }, '还没有添加服务器。下方表单填好后点「添加为服务器」，或直接用「保存」作为默认单台连接。') : null,

        h('h3', null, editingServer ? '编辑服务器（密码留空表示保留原值）' : '默认连接 / 新服务器'),
        h('label', { className: 'rfm-field' },
          h('span', null, '名称 / 备注'),
          h('input', { value: f.name || '', placeholder: '例如 生产服务器', onChange: e => set('name', e.target.value) }),
        ),
        h('label', { className: 'rfm-field' },
          h('span', null, L.authMode),
          h('select', { value: f.mode, onChange: e => set('mode', e.target.value), className: 'rfm-select' },
            h('option', { value: 'alias' }, L.modeAlias),
            h('option', { value: 'key' }, L.modeKey),
            h('option', { value: 'password' }, L.modePassword),
          ),
        ),
        f.mode === 'alias' ? h('div', null,
          field(L.sshTarget, 'sshTarget', 'hluse', '~/.ssh/config 里配置的别名，例如 hluse。'),
          h('pre', { className: 'rfm-hintbox' },
            '# 在 ~/.ssh/config 中添加：\n' +
            'Host hluse\n' +
            '  HostName 你的服务器IP\n' +
            '  User root\n' +
            '  IdentityFile ~/.ssh/你的私钥\n\n' +
            '# 并把公钥内容追加到服务器的 ~/.ssh/authorized_keys\n' +
            '# 配好后此处填 hluse，点「测试连接」验证。'),
        ) : null,
        f.mode !== 'alias' ? field(L.host, 'host', '例如 192.0.2.1', L.hostHint) : null,
        f.mode !== 'alias' ? h('div', { className: 'rfm-row2' },
          field(L.port, 'port', '22', '', 'number'),
          field(L.user, 'user', 'root', ''),
        ) : null,
        f.mode === 'key' ? field(L.privateKey, 'privateKey', '例如 C:\\Users\\me\\.ssh\\id_ed25519', L.privateKeyHint, 'text', { label: L.browse, onClick: pickKey }) : null,
        f.mode === 'password' ? field(L.password, 'password', '请输入密码', L.passwordHint, 'password') : null,
        field(L.webroot, 'webroot', '/home/wwwroot', L.webrootHint, 'text', { label: L.browseRemote, onClick: openPicker }),
        h('div', { className: 'rfm-actions' },
          h('button', { className: 'rfm-btn pri', onClick: save, disabled: busy }, busy ? L.saving : L.save),
          h('button', { className: 'rfm-btn', onClick: addServer, disabled: busy }, editingServer ? '更新服务器' : '添加为服务器'),
          h('button', { className: 'rfm-btn', onClick: test, disabled: testing }, testing ? L.testing : L.test),
          h('button', { className: 'rfm-btn', onClick: testServer, disabled: testing }, '测试选中服务器'),
        ),
        f.mode === 'password' || editingServer ? h('label', { className: 'rfm-field' },
          h('span', null, '密码（添加/编辑服务器时用；留空保留原密码）'),
          h('input', { type: 'password', value: srvPwd, placeholder: '留空保留原密码', onChange: e => setSrvPwd(e.target.value) }),
        ) : null,
        h('h3', null, '服务器文件本地缓存目录（独立于 Git 缓存）'),
        h('label', { className: 'rfm-field' },
          h('span', null, '缓存目录（留空用系统临时目录 rfm-server-cache）'),
          h('div', { className: 'rfm-inputrow' },
            h('input', { value: serverCache, placeholder: '例如 D:\\HLuse\\.cache\\server-files', onChange: e => setServerCache(e.target.value), spellCheck: false }),
            h('button', { type: 'button', className: 'rfm-btn', onClick: pickServerCache }, '浏览…'),
          ),
          h('small', null, '更改后需点「保存缓存目录」并在侧栏刷新缓存才生效。'),
        ),
        h('div', { className: 'rfm-actions' },
          h('button', { className: 'rfm-btn', onClick: saveServerCache }, '保存缓存目录'),
          h('button', { className: 'rfm-btn danger', onClick: clearServerCacheDir, disabled: clearingCache }, clearingCache ? '清理中…' : '清理服务器缓存'),
        ),
        h('p', { className: 'rfm-meta' }, cacheInfo
          ? ('实际目录：' + cacheInfo.dir + ' · ' + cacheInfo.files + ' 个文件 · ' + (cacheInfo.bytes / 1048576).toFixed(1) + ' MB')
          : '读取缓存信息…'),
        msg ? h('span', { className: 'rfm-settings-msg' }, msg) : null,
        testMsg ? h('span', { className: 'rfm-settings-msg ' + (testOk ? 'ok' : 'err') }, testMsg) : null,
        snap && snap.status === 'unavailable' ? h('span', { className: 'rfm-settings-msg' }, L.loading) : null,
        pickerOpen ? h('div', { className: 'rfm-modal' },
          h('div', { className: 'rfm-modal-box' },
            h('h3', null, '选择服务器上的默认目录'),
            h('div', { className: 'rfm-bar' },
              h('button', { className: 'rfm-btn', onClick: pickerUp }, '↑ 上级'),
              h('span', { className: 'rfm-name' }, pickerPath || '/'),
            ),
            pickerMsg ? h('div', { className: 'rfm-msg', role: 'alert' }, pickerMsg) : null,
            h('div', { className: 'rfm-list' },
              pickerLoading ? h('div', { className: 'rfm-meta' }, '加载中…') : null,
              pickerDirs.map(d => h('div', { className: 'rfm-row', key: d,
                onClick: () => browseRemote(pickerPath.replace(/\/$/, '') + '/' + d) },
                h('span', { className: 'rfm-ic' }, '📁'),
                h('span', { className: 'rfm-name' }, d),
              )),
              !pickerLoading && !pickerDirs.length && !pickerMsg ? h('div', { className: 'rfm-meta' }, '（此目录没有子目录）') : null,
            ),
            h('div', { className: 'rfm-actions' },
              h('button', { className: 'rfm-btn pri', onClick: () => { set('webroot', pickerPath); setPickerOpen(false); } }, '选此目录'),
              h('button', { className: 'rfm-btn', onClick: () => setPickerOpen(false) }, '取消'),
            ),
          ),
        ) : null,
      );
    }

    return {
      inject: ['slots', 'sidebarRightTabs', 'locale', 'configForms'],
      apply(ctx) {
        const id = 'dsh-remote-file-manager';
        ctx.effect(() => ctx.locale.register(NS, dict), 'rfm.locale');
        const t = ctx.locale.bind(NS);
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id,
          kind: 'remote-files',
          priority: 'extension',
          title: () => t('title'),
          guide: [{ id: 'open', order: 30, title: () => t('guideTitle'), description: () => t('guideDesc') }],
        }), 'rfm.type');
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab', key: id,
        }, AppBody)), 'rfm.body');

        // Settings entry, shown in the left navigation under WorkBuddy.
        ctx.effect(() => ctx.locale.register(SETTINGS_NS, settingsDict), 'rfm.settings.locale');
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'remote-files',
          order: 40,
          label: () => ctx.locale.bind(SETTINGS_NS)('nav'),
          locale: SETTINGS_NS,
          inject: () => ({
            form: ctx.configForms && ctx.configForms.get ? ctx.configForms.get('remote-file-manager') : undefined,
            t: ctx.locale.bind(SETTINGS_NS),
          }),
        }, SettingsBody)), 'rfm.settings.section');
        ctx.effect(() => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon', id: 'remote-files',
        }, RemoteFilesIcon)), 'rfm.settings.icon');
      },
    };
  },
});
