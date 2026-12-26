import { api, apiGet, apiPost, TOKEN, VERSION } from './api.js';
import {
  h, toast, openModal, confirmDialog, contextMenu, copyText, downloadBlob, downloadText,
  formatBytes, formatNumber, formatMs, timeAgo, debounce, escapeHtml, openDrawer, closeDrawer,
} from './dom.js';
import { icon } from './icons.js';
import { Grid, gridToCSV, timestampToDate } from './grid.js';
import { SQLEditor } from './editor.js';
import { formatSQL } from './sql_format.js';
import { openAssistant, closeAssistantForConnection, adoptAssistantSession } from './ai.js';
import { setLang, getLang, translateTree } from './i18n.js';

const $ = (sel) => document.querySelector(sel);
let detailSeq = 0;

const S = {
  version: VERSION,
  connections: [],
  multiSelect: false,
  selectedConns: new Set(),
  settings: { theme: 'dark', language: 'en', pageSize: 200, maxRows: 1000, fontSize: 13, fontFamily: 'system', background: '', defaultSort: true, fullHistory: false, dbBrowserOnClick: true },
  tabs: [],
  activeId: null,
  seq: 0,
  conns: new Map(),
  tableDetails: new Map(),
  search: '',
};

const KEYWORDS = `
SELECT FROM WHERE INSERT INTO VALUES UPDATE SET DELETE CREATE TABLE ALTER DROP TRUNCATE
JOIN INNER LEFT RIGHT FULL OUTER CROSS ON USING AS AND OR NOT NULL IS IN BETWEEN LIKE
GROUP BY ORDER HAVING LIMIT OFFSET UNION ALL DISTINCT CASE WHEN THEN ELSE END EXISTS
PRIMARY KEY FOREIGN REFERENCES UNIQUE INDEX CONSTRAINT DEFAULT AUTO_INCREMENT COMMENT
ENGINE CHARSET COLLATE SHOW DATABASES TABLES COLUMNS INDEXES VIEW TRIGGER PROCEDURE
FUNCTION EVENT DESCRIBE EXPLAIN ANALYZE BEGIN START TRANSACTION COMMIT ROLLBACK
GRANT REVOKE USER IDENTIFIED PASSWORD WITH OPTION LOCK UNLOCK READ WRITE IF CALL USE
DATABASE SCHEMA TEMPORARY REPLACE IGNORE ASC DESC OVER WINDOW RECURSIVE
`.trim().split(/\s+/);

/* ------------------------------------------------------------------ */
/* bootstrap                                                          */
/* ------------------------------------------------------------------ */

async function init() {
  bindStaticIcons();
  bindChrome();
  applyTheme(S.settings.theme);
  try {
    const state = await apiGet('/api/state');
    S.connections = state.connections || [];
    S.settings = Object.assign(S.settings, state.settings || {});
    setLang(S.settings.language || 'en');
    applyTheme(S.settings.theme);
    applyFontSettings();
    applyBackground();
    document.getElementById('version-chip').textContent = 'v' + (state.app?.version || VERSION);
  } catch (err) {
    setLang('en');
    toast('无法连接 NavMini 服务：' + err.message, 'err', 8000);
  }
  translateTree(document.body);
  renderTree();
  openWelcome();
  translateTree(document.body);
  bindShortcuts();
  window.__navmini.openSettings = openSettings;
}

function bindStaticIcons() {
  $('#btn-new-connection').innerHTML = icon('plus');
  $('#btn-multi-conn').innerHTML = icon('check');
  $('#btn-refresh-tree').innerHTML = icon('refresh');
  $('#btn-new-query').innerHTML = icon('plus');
  $('#btn-monitor').innerHTML = icon('activity');
  $('#btn-settings-top').innerHTML = icon('settings');
  $('#btn-ai').innerHTML = icon('sparkles');
  $('#btn-about').innerHTML = icon('info');
  $('#btn-theme').innerHTML = icon('moon');
  $('.search-icon').innerHTML = icon('search');
}

function bindChrome() {
  $('#btn-new-connection').addEventListener('click', () => openConnectionDialog());
  $('#btn-multi-conn').addEventListener('click', () => toggleConnMultiSelect());
  $('#btn-refresh-tree').addEventListener('click', refreshTree);
  $('#btn-new-query').addEventListener('click', () => newQueryFromContext());
  $('#btn-monitor').addEventListener('click', () => openMonitor());
  $('#btn-ai').addEventListener('click', () => openAIAssistantFromActive());
  $('#btn-about').addEventListener('click', openAbout);
  $('#btn-settings').addEventListener('click', openSettings);
  $('#btn-settings-top').addEventListener('click', () => openSettings());
  $('#btn-history').addEventListener('click', openHistory);
  $('#btn-saved').addEventListener('click', () => openSavedQueries());
  $('#btn-export-connections').addEventListener('click', openExportConnections);
  $('#btn-theme').addEventListener('click', toggleTheme);
  $('#tree-search').addEventListener('input', debounce((e) => { S.search = e.target.value.trim(); renderTree(); }, 120));
  bindSidebarResize();
}

function applyFontSettings() {
  const family = S.settings.fontFamily || 'system';
  const ui = family === 'mono'
    ? 'ui-monospace, "SF Mono", Menlo, Consolas, monospace'
    : family === 'serif'
      ? 'Georgia, "Times New Roman", "Songti SC", serif'
      : '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", "PingFang SC", "Microsoft YaHei", sans-serif';
  document.documentElement.style.setProperty('--ui', ui);
  for (const tab of S.tabs) if (tab.editor) applyEditorFont(tab.editor);
}

function applyBackground() {
  const bg = S.settings.background || '';
  if (bg) {
    document.body.style.setProperty('--bg-image', `url("/api/background?v=${encodeURIComponent(bg)}")`);
    document.body.classList.add('has-bg');
  } else {
    document.body.style.removeProperty('--bg-image');
    document.body.classList.remove('has-bg');
  }
}

function applyTheme(theme) {
  if (theme !== 'light') theme = 'dark';
  S.settings.theme = theme;
  document.documentElement.dataset.theme = theme;
  const btn = $('#btn-theme');
  if (btn) btn.innerHTML = icon(theme === 'dark' ? 'moon' : 'sun');
}

async function toggleTheme() {
  applyTheme(S.settings.theme === 'dark' ? 'light' : 'dark');
  try { await apiPost('/api/settings', S.settings); } catch { /* non-fatal */ }
}

/* ------------------------------------------------------------------ */
/* connection state helpers                                           */
/* ------------------------------------------------------------------ */

function connById(id) { return S.connections.find((c) => c.id === id); }

function connState(id) {
  if (!S.conns.has(id)) {
    S.conns.set(id, {
      sessionId: null, connected: false, server: null, databases: null, objects: new Map(),
      openDbs: new Set(), expanded: false, loading: false, opening: null, error: null, loadingObjects: new Set(),
    });
  }
  return S.conns.get(id);
}

async function openSession(connId, database = '') {
  return apiPost('/api/session/open', { connectionId: connId, database });
}

async function ensureTreeSession(connId) {
  const cs = connState(connId);
  if (cs.sessionId) return cs.sessionId;
  if (!cs.opening) {
    cs.opening = openSession(connId).then((v) => {
      cs.sessionId = v.id;
      cs.connected = true;
      cs.server = v.server;
      return v.id;
    }).finally(() => { cs.opening = null; });
  }
  return cs.opening;
}

async function ensureTabSession(tab) {
  if (tab.sessionId) return tab.sessionId;
  if (tab.opening) return tab.opening;
  tab.opening = openSession(tab.connId).then((v) => {
    tab.sessionId = v.id;
    tab.server = v.server;
    const cs = connState(tab.connId);
    cs.connected = true;
    renderTree();
    return v.id;
  }).finally(() => { tab.opening = null; });
  return tab.opening;
}

function isConnectionLostError(err) {
  if (err && err.code === 'DB_CONN_LOST') return true;
  const msg = (err && err.message) || '';
  return /connection is already closed|invalid connection|bad connection|broken pipe|connection reset|use of closed network connection|unexpected eof|network is unreachable|no route to host|connection refused|i\/o timeout|connection timed out|server has gone away|lost connection to mysql server|mysql server has gone away/i.test(msg);
}

function isSessionExpiredError(err) {
  if (err && (err.code === 'SESSION_EXPIRED' || err.code === 'SESSION_REQUIRED')) return true;
  const msg = (err && err.message) || '';
  return /session not found|session is closed/i.test(msg);
}

function isStaleSession(err) {
  // The server tags expired sessions/connection loss with stable codes; the
  // message checks remain as a fallback for older builds.
  return isConnectionLostError(err) || isSessionExpiredError(err);
}

function adoptSharedSession(connId, view) {
  if (!view || !view.id) return view;
  const cs = connState(connId);
  cs.sessionId = view.id;
  cs.connected = true;
  cs.server = view.server;
  cs.opening = null;
  cs.error = null;
  for (const tab of S.tabs) {
    if (tab.connId === connId && tab.sessionId) tab.sessionId = view.id;
  }
  adoptAssistantSession(connId, view.id);
  // Metadata read before a network failure may be stale; reload lazily.
  cs.objects.clear();
  for (const key of [...S.tableDetails.keys()]) {
    if (key.startsWith(connId + '|')) S.tableDetails.delete(key);
  }
  renderTree();
  if (activeTab()?.connId === connId) updateStatusForTab(activeTab());
  return view.id;
}

const reconnectPromises = new Map();
const refreshPromises = new Map();

async function reconnectSharedSession(connId, database = '') {
  if (reconnectPromises.has(connId)) return reconnectPromises.get(connId);
  const p = (async () => {
    const view = await apiPost('/api/session/reconnect', { connectionId: connId, database: database || '' });
    return adoptSharedSession(connId, view);
  })();
  reconnectPromises.set(connId, p);
  try { return await p; } finally {
    if (reconnectPromises.get(connId) === p) reconnectPromises.delete(connId);
  }
}

async function refreshSharedSession(connId, database = '') {
  if (refreshPromises.has(connId)) return refreshPromises.get(connId);
  const p = (async () => {
    const view = await apiPost('/api/session/open', { connectionId: connId, database: database || '' });
    return adoptSharedSession(connId, view);
  })();
  refreshPromises.set(connId, p);
  try { return await p; } finally {
    if (refreshPromises.get(connId) === p) refreshPromises.delete(connId);
  }
}

async function withTabSession(tab, fn, opts = {}) {
  let sid = await ensureTabSession(tab);
  let retried = false;
  for (;;) {
    try {
      return await fn(sid);
    } catch (err) {
      if (!isStaleSession(err) || retried) throw err;
      const lost = isConnectionLostError(err);
      // DB_CONN_LOST: the socket/request may have reached MySQL before it
      // dropped. Reconnect automatically, but only re-run a potentially
      // mutating operation after the user confirms (or when it is a read).
      const newSid = lost
        ? await reconnectSharedSession(tab.connId, tab.db || '')
        : await refreshSharedSession(tab.connId, tab.db || '');
      const mayWrite = !!opts.confirmRetry;
      if (lost && mayWrite) {
        const ok = await confirmDialog({
          title: '连接已重新建立',
          message: '连接因网络异常中断，本次操作的结果可能已经生效。<br><span class="faint">建议先刷新确认数据；是否仍要重新执行本次操作？</span>',
          confirmText: '重试操作',
          danger: true,
        });
        if (!ok) {
          const e = new Error('连接已重新建立；本次操作未重试，请刷新确认后手动操作');
          e.code = 'RETRY_CANCELLED';
          throw e;
        }
        return await fn(newSid);
      }
      sid = newSid;
      retried = true;
    }
  }
}


async function withTreeSession(connId, fn, database = '') {
  let retried = false;
  for (;;) {
    try {
      return await fn(await ensureTreeSession(connId));
    } catch (err) {
      if (!isStaleSession(err) || retried) throw err;
      if (isConnectionLostError(err)) await reconnectSharedSession(connId, database || '');
      else await refreshSharedSession(connId, database || '');
      retried = true;
    }
  }
}

function setStatus(connText, dbText, message, rowsText) {
  $('#status-conn').textContent = connText || '未连接';
  $('#status-db').textContent = dbText || '';
  if (message !== undefined) $('#status-message').textContent = message || '';
  if (rowsText !== undefined) $('#status-rows').textContent = rowsText || '';
}

function updateStatusForTab(tab) {
  if (!tab) return setStatus('未连接', '', '', '');
  const conn = connById(tab.connId);
  const name = conn ? conn.name : (tab.server?.version ? 'MySQL' : '未连接');
  setStatus(name, tab.db || '', '', '');
}

/* ------------------------------------------------------------------ */
/* sidebar / tree                                                     */
/* ------------------------------------------------------------------ */

function tableCacheKey(connId, db, table) { return `${connId}|${db}|${table}`; }

async function refreshDatabase(connId, dbName) {
  const cs = connState(connId);
  try {
    const objs = await withTreeSession(connId, (sid) => apiGet(`/api/objects?session=${encodeURIComponent(sid)}&db=${encodeURIComponent(dbName)}`), dbName);
    cs.objects.set(dbName, objs);
    for (const key of [...S.tableDetails.keys()]) {
      if (key.startsWith(`${connId}|${dbName}|`)) S.tableDetails.delete(key);
    }
    for (const tab of S.tabs) {
      if (tab.kind === 'table' && tab.connId === connId && tab.db === dbName) {
        tab.detail = null;
        loadTableDetail(tab);
      }
    }
    renderTree();
    toast(`已刷新 ${dbName} 的结构`, 'ok', 2200);
  } catch (err) { toast(err.message, 'err', 5000); }
}

async function refreshTableDetail(connId, db, table) {
  S.tableDetails.delete(tableCacheKey(connId, db, table));
  let tab = S.tabs.find((t) => t.kind === 'table' && t.connId === connId && t.db === db && t.table === table);
  if (!tab) tab = openTable(connId, db, table);
  else {
    activateTab(tab.id);
    tab.detail = null;
    await loadTableDetail(tab);
    loadTableRows(tab);
  }
}

function refreshTree() {
  S.tableDetails.clear();
  for (const cs of S.conns.values()) {
    cs.databases = null;
    cs.objects.clear();
    cs.openDbs.clear();
  }
  renderTree();
}

function matches(text, q) { return (text || '').toLowerCase().includes(q); }

function toggleConnMultiSelect(force) {
  S.multiSelect = typeof force === 'boolean' ? force : !S.multiSelect;
  if (!S.multiSelect) S.selectedConns.clear();
  document.querySelector('#btn-multi-conn')?.classList.toggle('primary', S.multiSelect);
  renderTree();
}

function toggleConnSelection(id) {
  if (!S.multiSelect) return;
  if (S.selectedConns.has(id)) S.selectedConns.delete(id);
  else S.selectedConns.add(id);
  renderTree();
}

function buildConnBulkBar() {
  const all = S.connections.length > 0 && S.connections.every((c) => S.selectedConns.has(c.id));
  const allBox = h('input', { type: 'checkbox', checked: all });
  allBox.addEventListener('change', () => {
    S.selectedConns.clear();
    if (allBox.checked) for (const c of S.connections) S.selectedConns.add(c.id);
    renderTree();
  });
  const del = h('button', { class: 'btn sm danger', disabled: !S.selectedConns.size }, `删除${S.selectedConns.size ? ` (${S.selectedConns.size})` : ''}`);
  del.addEventListener('click', deleteSelectedConnections);
  return h('div', { class: 'conn-bulk' },
    h('label', { class: 'check' }, allBox, h('span', {}, '全选')),
    h('span', { class: 'faint' }, `${S.selectedConns.size} / ${S.connections.length}`),
    h('span', { class: 'spacer' }),
    del,
    h('button', { class: 'btn sm', onClick: () => toggleConnMultiSelect(false) }, '退出'),
  );
}

async function deleteSelectedConnections() {
  const ids = [...S.selectedConns];
  if (!ids.length) return;
  const names = S.connections.filter((c) => ids.includes(c.id)).map((c) => c.name);
  const ok = await confirmDialog({
    title: '批量删除连接',
    message: `确定删除选中的 <b>${ids.length}</b> 个连接？<br><span class="faint">${escapeHtml(names.join(', '))}</span><br>仅删除本地配置，不影响数据库。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await apiPost('/api/connections/delete-bulk', { ids });
    for (const id of ids) {
      const cs = S.conns.get(id);
      if (cs?.sessionId) apiPost('/api/session/close', { session: cs.sessionId }).catch(() => {});
      S.conns.delete(id);
    }
    for (const t of [...S.tabs]) if (ids.includes(t.connId)) closeTab(t.id);
    S.selectedConns.clear();
    await reloadConnections();
    renderTree();
    toast(`已删除 ${ids.length} 个连接`, 'ok');
  } catch (err) { toast(err.message, 'err', 6000); }
}

function renderTree() {
  const tree = $('#tree');
  const scrollTop = tree.scrollTop;
  tree.innerHTML = '';
  const q = S.search.toLowerCase();
  if (S.multiSelect) tree.append(buildConnBulkBar());
  const hit = (conn) => {
    const cs = connState(conn.id);
    return !q || matches(conn.name, q) || matches(conn.host, q) || matches(conn.user, q) || matches(conn.group, q);
  };
  const rendered = S.connections.filter(hit);
  const connected = rendered.filter((conn) => { const cs = connState(conn.id); return !!(cs.connected || cs.sessionId); });
  const others = rendered.filter((conn) => { const cs = connState(conn.id); return !(cs.connected || cs.sessionId); });
  if (!S.connections.length) {
    tree.append(h('div', { class: 'tree-empty', style: { padding: '18px 10px' } }, '还没有连接，点击 + 新建'));
    tree.append(h('button', { class: 'btn sm', style: { margin: '0 12px' }, onClick: () => openConnectionDialog() }, '新建连接'));
  } else if (!rendered.length) {
    tree.append(h('div', { class: 'tree-empty', style: { padding: '18px 10px' } }, '没有匹配的连接'));
  } else {
    tree.append(h('div', { class: 'tree-group-head' }, h('span', {}, '已连接数据源'), h('span', { class: 'tree-group-count' }, String(connected.length))));
    if (!connected.length) tree.append(h('div', { class: 'tree-group-empty' }, '暂无已连接数据源'));
    for (const conn of connected) tree.append(renderConnNode(conn, connState(conn.id), q, true));
    if (others.length) {
      tree.append(h('div', { class: 'tree-group-head' }, h('span', {}, '其他数据源'), h('span', { class: 'tree-group-count' }, String(others.length))));
      for (const conn of others) tree.append(renderConnNode(conn, connState(conn.id), q, true));
    }
  }
  tree.scrollTop = scrollTop;
}

function renderConnNode(conn, cs, q, connHit) {
  const node = h('div', { class: 'tree-node' });
  const open = cs.expanded || (q && connHit);
  const caret = h('span', { class: 'node-caret' + (open ? ' open' : ''), html: icon('chevron-right') });
  const connected = !!(cs.connected || cs.sessionId);
  const checked = S.selectedConns.has(conn.id);
  const cb = S.multiSelect ? h('input', { type: 'checkbox', class: 'conn-check', checked }) : null;
  if (cb) {
    cb.addEventListener('click', (e) => e.stopPropagation());
    cb.addEventListener('change', () => toggleConnSelection(conn.id));
  }
  const row = h('div', { class: 'node-row ' + (connected ? 'conn-on' : 'conn-off') + (checked ? ' conn-checked' : ''), style: { '--depth': 0 }, title: `${conn.user}@${conn.host}:${conn.port}` },
    ...(cb ? [cb] : []),
    caret,
    h('span', { class: 'node-icon conn ' + (connected ? 'connected' : 'disconnected'), html: icon('database') }),
    h('span', { class: 'node-name' }, conn.name),
    h('span', { class: 'node-meta' }, cs.databases ? `${cs.databases.length} 个库` : (cs.server ? '已连接' : '')),
    h('span', { class: 'row-actions' },
      h('button', { class: 'btn ghost sm icon', title: '新建查询', html: icon('terminal'), onClick: (e) => { e.stopPropagation(); openQuery(conn.id, conn.database || '', ''); } }),
      h('button', { class: 'btn ghost sm icon', title: '编辑连接', html: icon('pencil'), onClick: (e) => { e.stopPropagation(); openConnectionDialog(conn); } }),
    ),
  );
  row.addEventListener('click', () => {
    if (S.multiSelect) toggleConnSelection(conn.id);
    else toggleConn(conn.id);
  });
  row.addEventListener('dblclick', () => { if (!S.multiSelect) openQuery(conn.id, conn.database || '', ''); });
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    contextMenu(e.clientX, e.clientY, [
      { label: '新建查询', icon: 'terminal', action: () => openQuery(conn.id, conn.database || '', '') },
      { label: '刷新', icon: 'refresh', action: () => {
        cs.databases = null; cs.objects.clear();
        for (const key of [...S.tableDetails.keys()]) if (key.startsWith(`${conn.id}|`)) S.tableDetails.delete(key);
        renderTree();
      } },
      ...(connected ? [{ label: '断开链接', icon: 'link', action: () => disconnectConnection(conn) }] : []),
      { sep: true },
      { label: '编辑连接', icon: 'pencil', action: () => openConnectionDialog(conn) },
      { label: '删除连接', icon: 'trash', danger: true, action: () => deleteConnection(conn) },
    ]);
  });
  if (S.activeTabConn === conn.id) row.classList.add('selected');
  node.append(row);

  if (open) {
    if (cs.loading || cs.opening) {
      node.append(h('div', { class: 'tree-loading' }, h('span', { class: 'spinner' }), '正在连接…'));
    } else if (cs.error) {
      node.append(h('div', { class: 'tree-empty', style: { color: 'var(--red)' } }, cs.error));
    } else if (cs.databases) {
      for (const db of cs.databases) {
        node.append(renderDbNode(conn, cs, db));
      }
      if (!cs.databases.length) node.append(h('div', { class: 'tree-empty' }, '没有数据库'));
    }
  }
  return node;
}

function renderDbNode(conn, cs, db) {
  const wrap = h('div', { class: 'tree-node' });
  const open = cs.openDbs.has(db.name);
  const objects = cs.objects.get(db.name);
  const row = h('div', { class: 'node-row', style: { '--depth': 1 }, title: db.collation || db.name },
    h('span', { class: 'node-caret' + (open ? ' open' : ''), html: icon('chevron-right') }),
    h('span', { class: 'node-icon db', html: icon('database') }),
    h('span', { class: 'node-name' }, db.name),
    h('span', { class: 'node-meta' }, db.tables ? formatNumber(db.tables) : ''),
  );
  row.addEventListener('click', () => {
    if (S.settings.dbBrowserOnClick === false) toggleDb(conn.id, db.name);
    else openTableBrowser(conn.id, db.name);
  });
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    contextMenu(e.clientX, e.clientY, [
      { label: '新建查询', icon: 'terminal', action: () => openQuery(conn.id, db.name, '') },
      { label: '刷新库结构', icon: 'refresh', action: () => refreshDatabase(conn.id, db.name) },
      { label: '快速导出…', icon: 'download', action: () => openDatabaseExport(conn.id, db.name) },
      { label: '复制库名', icon: 'copy', action: () => copyText(db.name) },
    ]);
  });
  wrap.append(row);

  if (open && objects) {
    const tables = objects.filter((o) => o.type !== 'VIEW');
    const views = objects.filter((o) => o.type === 'VIEW');
    if (tables.length) {
      wrap.append(h('div', { class: 'tree-section', style: { '--depth': 2 } }, `表 · ${tables.length}`));
      for (const t of tables) wrap.append(renderTableNode(conn, db, t));
    }
    if (views.length) {
      wrap.append(h('div', { class: 'tree-section', style: { '--depth': 2 } }, `视图 · ${views.length}`));
      for (const v of views) wrap.append(renderTableNode(conn, db, v));
    }
    if (!tables.length && !views.length) wrap.append(h('div', { class: 'tree-empty', style: { '--depth': 2 } }, '没有对象'));
  } else if (open) {
    wrap.append(h('div', { class: 'tree-loading', style: { '--depth': 2 } }, h('span', { class: 'spinner' }), '加载对象…'));
  }
  return wrap;
}

function renderTableNode(conn, db, obj) {
  const isView = obj.type === 'VIEW';
  const row = h('div', { class: 'node-row', style: { '--depth': 2 }, title: `${obj.name}${obj.engine ? ' · ' + obj.engine : ''}` },
    h('span', { class: 'node-caret leaf' }),
    h('span', { class: 'node-icon ' + (isView ? 'view' : 'table'), html: icon(isView ? 'view' : 'table') }),
    h('span', { class: 'node-name' }, obj.name),
    h('span', { class: 'node-meta' }, obj.engine || ''),
  );
  row.addEventListener('click', () => openTable(conn.id, db.name, obj.name));
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    contextMenu(e.clientX, e.clientY, [
      { label: '打开数据', icon: 'table', action: () => openTable(conn.id, db.name, obj.name) },
      { label: '刷新表结构', icon: 'refresh', action: () => refreshTableDetail(conn.id, db.name, obj.name) },
      { label: '新建查询', icon: 'terminal', action: () => openQuery(conn.id, db.name, `SELECT * FROM ${ident(db.name)}.${ident(obj.name)} LIMIT 100;`) },
      { sep: true },
      { label: '导出 CSV', icon: 'download', action: () => exportTableFromTree(conn.id, db.name, obj.name) },
      { label: '快速备份到当前库…', icon: 'save', action: () => backupTableFromTree(conn.id, db.name, obj.name) },
      { sep: true },
      { label: '复制名称', icon: 'copy', action: () => copyText(obj.name) },
    ]);
  });
  return row;
}

async function toggleConn(connId) {
  const cs = connState(connId);
  cs.expanded = !cs.expanded;
  S.activeTabConn = connId;
  renderTree();
  if (!cs.expanded || cs.databases) return;
  cs.loading = true;
  cs.error = null;
  renderTree();
  try {
    cs.databases = await withTreeSession(connId, (sid) => apiGet('/api/databases?session=' + encodeURIComponent(sid)));
    if (!cs.sessionId) cs.sessionId = connState(connId).sessionId;
  } catch (err) {
    cs.error = err.message;
    cs.expanded = false;
  } finally {
    cs.loading = false;
    renderTree();
  }
}

function closeTableDrawer() {
  S.tableDrawer = null;
  document.querySelector('#table-drawer')?.classList.add('hidden');
}

async function openTableDrawer(connId, dbName) {
  S.tableDrawer = { connId, dbName, query: '' };
  const cs = connState(connId);
  // Do not expand this database in the left tree. With thousands of tables a
  // full tree re-render would block the UI before the drawer even appears.
  renderTableDrawer();
  if (cs.objects.has(dbName) || cs.loadingObjects.has(dbName)) return;
  cs.loadingObjects.add(dbName);
  try {
    const objects = await withTreeSession(connId, (sid) => apiGet(`/api/objects?session=${encodeURIComponent(sid)}&db=${encodeURIComponent(dbName)}`), dbName);
    cs.objects.set(dbName, objects);
  } catch (err) {
    toast(`加载 ${dbName} 失败：${err.message}`, 'err', 5000);
  } finally {
    cs.loadingObjects.delete(dbName);
    renderTableDrawer();
  }
}

function renderTableDrawer() {
  const el = document.querySelector('#table-drawer');
  if (!el) return;
  const state = S.tableDrawer;
  if (!state) { el.classList.add('hidden'); return; }
  el.classList.remove('hidden');
  const conn = connById(state.connId);
  const cs = connState(state.connId);
  const objects = cs.objects.get(state.dbName);
  el.innerHTML = '';
  el.append(h('div', { class: 'drawer-head' },
    h('span', { class: 'drawer-icon', html: icon('database') }),
    h('div', { class: 'drawer-title' }, h('strong', {}, state.dbName), h('span', {}, conn ? conn.name : '')),
    h('button', { class: 'btn ghost sm icon', title: '刷新表', html: icon('refresh'), onClick: async () => {
      cs.objects.delete(state.dbName);
      for (const key of [...S.tableDetails.keys()]) if (key.startsWith(`${state.connId}|${state.dbName}|`)) S.tableDetails.delete(key);
      renderTableDrawer();
      if (cs.loadingObjects.has(state.dbName)) return;
      cs.loadingObjects.add(state.dbName);
      try {
        const sid = await ensureTreeSession(state.connId);
        const next = await apiGet(`/api/objects?session=${encodeURIComponent(sid)}&db=${encodeURIComponent(state.dbName)}`);
        cs.objects.set(state.dbName, next);
      } catch (err) { toast(err.message, 'err', 5000); }
      finally { cs.loadingObjects.delete(state.dbName); renderTableDrawer(); }
    } }),
    h('button', { class: 'btn ghost sm icon', title: '关闭', html: icon('x'), onClick: closeTableDrawer }),
  ));
  const search = h('input', { class: 'input', placeholder: '搜索表 / 视图', value: state.query || '', spellcheck: 'false' });
  const list = h('div', { class: 'drawer-list' });
  const paint = () => {
    list.innerHTML = '';
    if (!objects) { list.append(h('div', { class: 'drawer-empty' }, h('span', { class: 'spinner' }), '加载对象…')); return; }
    const q = (state.query || '').toLowerCase();
    const match = (o) => !q || o.name.toLowerCase().includes(q);
    const tables = objects.filter((o) => o.type !== 'VIEW' && match(o));
    const views = objects.filter((o) => o.type === 'VIEW' && match(o));
    const active = activeTab();
    if (!tables.length && !views.length) {
      list.append(h('div', { class: 'drawer-empty' }, q ? '没有匹配的表' : '没有对象'));
      return;
    }
    if (tables.length) {
      list.append(h('div', { class: 'drawer-section' }, `表 · ${tables.length}`));
      for (const t of tables) {
        const selected = active?.kind === 'table' && active.db === state.dbName && active.table === t.name;
        list.append(h('button', { class: 'drawer-item' + (selected ? ' selected' : ''), onClick: () => openTable(state.connId, state.dbName, t.name) },
          h('span', { class: 'drawer-item-icon', html: icon('table') }),
          h('span', { class: 'drawer-item-name' }, t.name),
          h('span', { class: 'drawer-item-meta' }, t.engine || '')));
      }
    }
    if (views.length) {
      list.append(h('div', { class: 'drawer-section' }, `视图 · ${views.length}`));
      for (const v of views) {
        list.append(h('button', { class: 'drawer-item', onClick: () => openTable(state.connId, state.dbName, v.name) },
          h('span', { class: 'drawer-item-icon', html: icon('view') }),
          h('span', { class: 'drawer-item-name' }, v.name)));
      }
    }
  };
  search.addEventListener('input', debounce(() => { state.query = search.value; paint(); }, 90));
  search.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeTableDrawer(); });
  const searchBtn = h('button', { class: 'btn ghost sm icon', title: '搜索表', html: icon('search') });
  searchBtn.addEventListener('click', () => search.focus());
  el.append(h('div', { class: 'drawer-search' }, h('span', { class: 'search-icon' }), search, searchBtn), list);
  paint();
}

function openTableBrowser(connId, dbName) {
  const existing = S.tabs.find((t) => t.kind === 'browser' && t.connId === connId && t.db === dbName);
  if (existing) { activateTab(existing.id); return existing; }
  const tab = addTab('browser', { connId, db: dbName, title: dbName });
  tab.browserView = 'all';
  tab.browserQuery = '';
  tab.browserLoading = true;
  buildTableBrowserTab(tab);
  return tab;
}

function buildTableBrowserTab(tab) {
  const root = h('div', { class: 'tb' });
  const cs = connState(tab.connId);
  const title = h('div', { class: 'tb-title' }, h('span', { class: 'tb-db-icon', html: icon('database') }),
    h('div', {}, h('strong', {}, tab.db), h('span', {}, connById(tab.connId)?.name || '')));
  const refresh = h('button', { class: 'btn ghost sm icon', title: '刷新', html: icon('refresh') });
  const head = h('div', { class: 'tb-head' }, title, h('span', { class: 'flex-1' }), refresh);
  const nav = h('div', { class: 'tb-nav' });
  const search = h('input', { class: 'input', placeholder: '搜索表 / 视图', spellcheck: 'false' });
  const searchBtn = h('button', { class: 'btn ghost sm icon', title: '搜索表', html: icon('search') });
  const body = h('div', { class: 'tb-body' });
  const tabBar = h('div', { class: 'tb-tabs' },
    ...[['all', '全部'], ['table', '表'], ['view', '视图']].map(([key, label]) => {
      const b = h('button', { class: 'tt-subtab', 'data-view': key }, label);
      b.addEventListener('click', () => { tab.browserView = key; paint(); });
      return b;
    }));
  const paint = () => {
    const objects = cs.objects.get(tab.db);
    tabBar.querySelectorAll('.tt-subtab').forEach((b) => b.classList.toggle('active', b.dataset.view === tab.browserView));
    body.innerHTML = '';
    if (tab.browserLoading || !objects) {
      body.append(h('div', { class: 'drawer-empty' }, h('span', { class: 'spinner' }), '加载对象…'));
      return;
    }
    const q = (tab.browserQuery || '').toLowerCase();
    const match = (o) => !q || o.name.toLowerCase().includes(q);
    const tables = objects.filter((o) => o.type !== 'VIEW' && match(o));
    const views = objects.filter((o) => o.type === 'VIEW' && match(o));
    const showTables = tab.browserView === 'all' || tab.browserView === 'table';
    const showViews = tab.browserView === 'all' || tab.browserView === 'view';
    const active = activeTab();
    const section = (label, rows, iconName) => {
      if (!rows.length) return;
      body.append(h('div', { class: 'tb-section' }, `${label} · ${rows.length}`));
      for (const o of rows) {
        const selected = active?.kind === 'table' && active.connId === tab.connId && active.db === tab.db && active.table === o.name;
        body.append(h('button', { class: 'tb-item' + (selected ? ' selected' : ''), onClick: () => openTable(tab.connId, tab.db, o.name) },
          h('span', { class: 'tb-item-icon', html: icon(iconName) }),
          h('span', { class: 'tb-item-name' }, o.name),
          h('span', { class: 'tb-item-meta' }, o.engine || '')));
      }
    };
    if (showTables) section('表', tables, 'table');
    if (showViews) section('视图', views, 'view');
    if ((showTables && tables.length) || (showViews && views.length)) return;
    body.append(h('div', { class: 'drawer-empty' }, q ? '没有匹配的表' : '没有对象'));
  };
  search.addEventListener('input', debounce(() => { tab.browserQuery = search.value; paint(); }, 90));
  searchBtn.addEventListener('click', () => search.focus());
  search.addEventListener('keydown', (e) => { if (e.key === 'Escape') search.value = ''; });
  tabBar.append(h('span', { class: 'flex-1' }), h('span', { class: 'tb-search-wrap' }, h('span', { class: 'search-icon' }), search, searchBtn));
  root.append(head, h('div', { class: 'tb-nav-row' }, tabBar), body);
  tab.el.append(root);
  tab.browserPaint = paint;

  const load = async (force = false) => {
    if (!force && cs.objects.has(tab.db)) { tab.browserLoading = false; paint(); return; }
    if (cs.loadingObjects.has(tab.db)) { paint(); return; }
    tab.browserLoading = true;
    paint();
    cs.loadingObjects.add(tab.db);
    try {
      const objects = await withTreeSession(tab.connId, (sid) => apiGet(`/api/objects?session=${encodeURIComponent(sid)}&db=${encodeURIComponent(tab.db)}`), tab.db);
      cs.objects.set(tab.db, objects);
    } catch (err) { toast(`加载 ${tab.db} 失败：${err.message}`, 'err', 5000); }
    finally {
      tab.browserLoading = false;
      cs.loadingObjects.delete(tab.db);
      paint();
    }
  };
  tab.onActivate = () => { if (!cs.objects.has(tab.db) && !tab.browserLoading) load(); else paint(); };
  refresh.addEventListener('click', async () => {
    cs.objects.delete(tab.db);
    for (const key of [...S.tableDetails.keys()]) if (key.startsWith(`${tab.connId}|${tab.db}|`)) S.tableDetails.delete(key);
    await load(true);
  });
  load();
}

async function toggleDb(connId, dbName, forceLoad = false) {
  const cs = connState(connId);
  if (cs.openDbs.has(dbName)) {
    cs.openDbs.delete(dbName);
    renderTree();
    return;
  }
  cs.openDbs.add(dbName);
  cs.expanded = true;
  renderTree();
  if (cs.objects.has(dbName) && !forceLoad) return;
  try {
    const objs = await withTreeSession(connId, (sid) => apiGet(`/api/objects?session=${encodeURIComponent(sid)}&db=${encodeURIComponent(dbName)}`), dbName);
    cs.objects.set(dbName, objs);
  } catch (err) {
    toast(`加载 ${dbName} 失败：${err.message}`, 'err', 5000);
  }
  renderTree();
}

async function disconnectConnection(conn) {
  const ok = await confirmDialog({
    title: '断开链接',
    message: `确定断开 <code>${escapeHtml(conn.name)}</code> 的连接？<br><span class="faint">不会删除连接配置，稍后可再次点击连接。</span>`,
    confirmText: '断开链接',
    danger: true,
  });
  if (!ok) return;
  try {
    const cs = connState(conn.id);
    const tabs = S.tabs.filter((t) => t.connId === conn.id);
    for (const tab of tabs) {
      if (tab.sessionId) apiPost('/api/session/close', { session: tab.sessionId }).catch(() => {});
      tab.sessionId = null;
      tab.opening = null;
      tab.server = null;
      if (tab.running) tab.running = false;
    }
    if (cs.sessionId) apiPost('/api/session/close', { session: cs.sessionId }).catch(() => {});
    closeAssistantForConnection(conn.id);
    if (S.tableDrawer?.connId === conn.id) closeTableDrawer();
    cs.sessionId = null;
    cs.connected = false;
    cs.server = null;
    cs.databases = null;
    cs.objects.clear();
    cs.openDbs.clear();
    cs.loadingObjects.clear();
    cs.expanded = false;
    cs.loading = false;
    cs.opening = null;
    cs.error = null;
    renderTree();
    if (S.activeTabConn === conn.id) updateStatusForTab(activeTab());
    toast('连接已断开', 'ok');
  } catch (err) { toast(err.message, 'err', 5000); }
}

async function deleteConnection(conn) {
  const ok = await confirmDialog({
    title: '删除连接',
    message: `确定删除 <code>${escapeHtml(conn.name)}</code>？仅删除本地保存的连接配置，不会影响数据库。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await apiPost('/api/connections/delete', { id: conn.id });
    const cs = S.conns.get(conn.id);
    if (cs?.sessionId) apiPost('/api/session/close', { session: cs.sessionId }).catch(() => {});
    S.conns.delete(conn.id);
    if (S.tableDrawer?.connId === conn.id) closeTableDrawer();
    await reloadConnections();
    renderTree();
    toast('连接已删除', 'ok');
  } catch (err) {
    toast(err.message, 'err', 5000);
  }
}

async function reloadConnections() {
  const state = await apiGet('/api/state');
  S.connections = state.connections || [];
  S.settings = Object.assign(S.settings, state.settings || {});
  const ids = new Set(S.connections.map((c) => c.id));
  for (const id of [...S.selectedConns]) if (!ids.has(id)) S.selectedConns.delete(id);
}

/* ------------------------------------------------------------------ */
/* tabs                                                               */
/* ------------------------------------------------------------------ */

function tabIcon(kind) {
  return { query: 'code', table: 'table', browser: 'database', monitor: 'activity', welcome: 'bolt' }[kind] || 'file';
}

function activeTab() { return S.tabs.find((t) => t.id === S.activeId) || null; }

function addTab(kind, props = {}) {
  const tab = Object.assign({ id: 't' + (++S.seq), kind, title: '', el: document.createElement('div') }, props);
  tab.el.className = 'pane';
  tab.el.dataset.tab = tab.id;
  $('#workspace').append(tab.el);
  S.tabs.push(tab);
  activateTab(tab.id);
  return tab;
}

function activateTab(id) {
  S.activeId = id;
  for (const t of S.tabs) t.el.classList.toggle('active', t.id === id);
  renderTabs();
  const tab = activeTab();
  if (tab) {
    S.activeTabConn = tab.connId || null;
    updateStatusForTab(tab);
    if (tab.onActivate) setTimeout(() => tab.onActivate(), 0);
    renderTree();
  }
  $('#tabs').scrollTo({ left: 99999 });
}

function renderTabs() {
  const host = $('#tabs');
  host.innerHTML = '';
  for (const tab of S.tabs) {
    const close = h('button', { class: 'tab-close', title: '关闭 (⌘W)', html: icon('x') });
    close.addEventListener('click', (e) => { e.stopPropagation(); closeTab(tab.id); });
    const node = h('div', { class: 'tab' + (tab.id === S.activeId ? ' active' : ''), title: tab.title, role: 'tab' },
      h('span', { class: 'tab-ico', html: icon(tabIcon(tab.kind)) }),
      h('span', { class: 'tab-title' }, tab.title),
      close,
    );
    node.addEventListener('click', () => activateTab(tab.id));
    node.addEventListener('auxclick', (e) => { if (e.button === 1) closeTab(tab.id); });
    node.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      contextMenu(e.clientX, e.clientY, [
        { label: '关闭', icon: 'x', action: () => closeTab(tab.id) },
        { label: '关闭其他标签', icon: 'x', action: () => closeOtherTabs(tab.id) },
      ]);
    });
    host.append(node);
  }
}

function closeOtherTabs(keepId) {
  for (const t of [...S.tabs]) if (t.id !== keepId) closeTab(t.id, true);
}

async function closeTab(id, silent = false) {
  const idx = S.tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const tab = S.tabs[idx];
  if (tab.running && tab.queryId && tab.sessionId) {
    apiPost('/api/query/cancel', { session: tab.sessionId, queryId: tab.queryId }).catch(() => {});
  }
  if (tab.sessionId) apiPost('/api/session/close', { session: tab.sessionId }).catch(() => {});
  if (tab.dispose) tab.dispose();
  tab.el.remove();
  S.tabs.splice(idx, 1);
  if (S.activeId === id) {
    const next = S.tabs[Math.min(idx, S.tabs.length - 1)];
    if (next) activateTab(next.id);
    else { S.activeId = null; openWelcome(); }
  }
  renderTabs();
  if (!silent) updateStatusForTab(activeTab());
}

/* ------------------------------------------------------------------ */
/* welcome                                                            */
/* ------------------------------------------------------------------ */

function openWelcome() {
  const existing = S.tabs.find((t) => t.kind === 'welcome');
  if (existing) {
    activateTab(existing.id);
    renderWelcome(existing);
    return existing;
  }
  const tab = addTab('welcome', { title: '欢迎' });
  renderWelcome(tab);
  return tab;
}

function renderWelcome(tab) {
  tab.el.innerHTML = '';
  const card = h('div', { class: 'welcome-card' });
  card.append(
    h('div', { class: 'welcome-hero' },
      h('div', { class: 'welcome-logo' }),
      h('div', {},
        h('h1', { class: 'welcome-title' }, 'NavMini'),
        h('p', { class: 'welcome-sub' }, '一个受某软件启发的轻量 MySQL 工作台 · Go + 原生 WebView'),
      ),
    ),
  );
  const quick = h('div', { class: 'welcome-panel' }, h('h3', {}, '快速连接'));
  if (!S.connections.length) {
    quick.append(h('div', { class: 'welcome-empty' }, '还没有保存任何连接。'));
    quick.append(h('button', { class: 'btn primary sm', style: { marginTop: '8px' }, onClick: () => openConnectionDialog() }, '新建连接'));
  } else {
    for (const conn of S.connections.slice(0, 6)) {
      const row = h('div', { class: 'recent-conn' },
        h('span', { class: 'node-icon', html: icon('database') }),
        h('span', { class: 'name' }, conn.name),
        h('span', { class: 'meta' }, `${conn.user}@${conn.host}:${conn.port}`),
      );
      row.addEventListener('click', () => openQuery(conn.id, conn.database || '', ''));
      quick.append(row);
    }
  }
  const shortcuts = h('div', { class: 'welcome-panel' }, h('h3', {}, '快捷键'));
  const rows = [
    ['运行全部 / 运行选中', '⌘ ↩ / ⇧⌘ ↩'],
    ['新建查询', '⌘ T'],
    ['新建连接', '⌘ N'],
    ['关闭标签页', '⌘ W'],
    ['自动补全', '⌃ Space'],
  ];
  for (const [label, keys] of rows) shortcuts.append(h('div', { class: 'shortcut-row' }, h('span', {}, label), h('span', { class: 'kbd' }, keys)));

  card.append(h('div', { class: 'welcome-grid' }, quick, shortcuts));
  card.append(h('p', { class: 'faint', style: { marginTop: '18px', fontSize: '11.5px', lineHeight: '1.7' } },
    '提示：单击左侧表名打开数据浏览器；在结果网格中右键可复制单元格/整行。SQL 编辑器支持 ⌘↩ 执行与表/列名补全。'));
  tab.el.append(h('div', { class: 'welcome' }, card));
}

/* ------------------------------------------------------------------ */
/* query tab                                                          */
/* ------------------------------------------------------------------ */

function activeSQLContext() {
  const tab = activeTab();
  if (!tab || tab.kind !== 'query') return {};
  let selectedSQL = '';
  try { selectedSQL = tab.editor?.getSelection?.().text || ''; } catch { /* editor not ready */ }
  return {
    sql: tab.editor?.value || tab.sql || '',
    selectedSQL,
    error: tab.error || '',
    database: tab.db || '',
  };
}

function openAIAssistantFromActive() {
  const tab = activeTab();
  const connId = tab?.connId || S.connections[0]?.id;
  if (!connId) { toast('请先选择连接', 'warn'); openConnectionDialog(); return; }
  const conn = connById(connId);
  openAssistant({
    connId,
    db: tab?.db || conn?.database || '',
    selectedTable: tab?.kind === 'table' ? tab.table : '',
    getSQLContext: activeSQLContext,
  });
}

function askAIForRow(tab, row) {
  const r = tab.rowsData;
  if (!r || !r.rows[row]) return;
  const obj = {};
  for (let i = 0; i < r.columns.length; i++) obj[r.columns[i].name] = r.rows[row][i];
  openAssistant({ connId: tab.connId, db: tab.db, selectedTable: tab.table, selectedRow: obj, getSQLContext: activeSQLContext });
}

function newQueryFromContext() {
  const tab = activeTab();
  const connId = tab?.connId || S.connections[0]?.id;
  if (!connId) { toast('请先新建一个连接', 'warn'); openConnectionDialog(); return; }
  const db = tab?.db || connById(connId)?.database || '';
  openQuery(connId, db, '');
}

function openQuery(connId, db = '', sql = '') {
  const conn = connById(connId);
  if (!conn) { toast('连接不存在', 'err'); return null; }
  const count = S.tabs.filter((t) => t.kind === 'query').length + 1;
  const tab = addTab('query', { connId, db: db || conn.database || '', title: `查询 ${count}` });
  buildQueryTab(tab, sql);
  return tab;
}

function buildQueryTab(tab, initialSQL) {
  const conn = connById(tab.connId);
  tab.sql = initialSQL || tab.sql || '';
  tab.results = [];
  tab.error = '';
  tab.activeResult = 0;
  tab.running = false;
  tab.maxRows = S.settings.maxRows;

  const root = h('div', { class: 'qt' });
  const dbSel = h('select', { class: 'sel', title: '当前数据库' }, h('option', { value: '' }, '（未选择数据库）'));
  const runBtn = h('button', { class: 'btn primary sm', html: icon('play') + '<span>运行</span>' });
  const runSelBtn = h('button', { class: 'btn sm', title: '运行选中 (⇧⌘↩)', html: icon('play') + '<span>选中</span>' });
  const stopBtn = h('button', { class: 'btn sm danger', disabled: true, html: icon('stop') + '<span>停止</span>' });
  const explainBtn = h('button', { class: 'btn sm', title: 'EXPLAIN 当前语句', html: icon('activity') + '<span>解释</span>' });
  const beautifyBtn = h('button', { class: 'btn sm', title: '美化 SQL（优先美化选中内容，不改变结构）', html: icon('sparkles') + '<span>美化</span>' });
  const limitSel = h('select', { class: 'sel', title: '每次最多返回的行数' },
    ...[100, 500, 1000, 5000].map((n) => h('option', { value: String(n) }, `${n} 行`)));
  limitSel.value = String(tab.maxRows);

  // Loading a .sql file into the editor covers the "import a script" case;
  // running it goes through the normal multi-statement path.
  const sqlFile = h('input', { type: 'file', accept: '.sql,.txt', class: 'hidden' });
  const openSqlBtn = h('button', { class: 'btn sm', title: '打开 .sql 文件' }, '打开 .sql');
  openSqlBtn.addEventListener('click', () => sqlFile.click());
  sqlFile.addEventListener('change', async () => {
    const file = sqlFile.files && sqlFile.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      tab.editor.setValue(text);
      tab.sql = text;
      toast(`已载入 ${file.name}（${text.length} 字符）`, 'ok', 2600);
    } catch (err) {
      toast(err.message, 'err', 5000);
    }
    sqlFile.value = '';
  });
  const toolbar = h('div', { class: 'qt-toolbar' },
    h('span', { class: 'conn-chip' }, h('span', { class: 'dot' }), conn?.name || '连接'),
    dbSel,
    h('span', { class: 'spacer' }),
    runBtn, runSelBtn, stopBtn, explainBtn, beautifyBtn,
    openSqlBtn, sqlFile,
    h('button', { class: 'btn sm', onClick: () => saveCurrentQuery(tab) }, '保存'),
    h('button', { class: 'btn sm', onClick: () => openSavedQueries(tab.connId) }, '已保存'),
    h('span', { class: 'spacer' }),
    h('span', { class: 'faint', style: { fontSize: '11px' } }, '最大行数'), limitSel,
  );

  const editorHost = h('div', { class: 'editor-shell' });
  const splitter = h('div', { class: 'splitter', title: '拖动调整编辑区高度' });
  const resultArea = h('div', { class: 'result-area' });
  const resultTabs = h('div', { class: 'result-tabs' });
  const resultBody = h('div', { class: 'result-body' });
  resultArea.append(resultTabs, resultBody);

  root.append(toolbar, editorHost, splitter, resultArea);
  tab.el.append(root);

  tab.dbSel = dbSel;
  tab.resultTabsEl = resultTabs;
  tab.resultBodyEl = resultBody;
  tab.runBtn = runBtn;
  tab.stopBtn = stopBtn;

  tab.editor = new SQLEditor(editorHost, {
    value: tab.sql,
    onChange: (v) => { tab.sql = v; },
    onRun: (selectionOnly) => runQuery(tab, selectionOnly),
    complete: (word, value, pos) => completionsFor(tab, word, value, pos),
  });
  applyEditorFont(tab.editor);
  setTimeout(() => tab.editor.focus(), 40);

  dbSel.addEventListener('change', () => {
    tab.db = dbSel.value;
    updateStatusForTab(tab);
  });
  runBtn.addEventListener('click', () => runQuery(tab, false));
  runSelBtn.addEventListener('click', () => runQuery(tab, true));
  stopBtn.addEventListener('click', () => cancelQuery(tab));
  explainBtn.addEventListener('click', () => explainQuery(tab));
  beautifyBtn.addEventListener('click', () => {
    const ed = tab.editor;
    if (!ed) return;
    const sel = ed.getSelection();
    const selected = sel.text.trim().length > 0;
    const source = selected ? sel.text : ed.value;
    if (!source.trim()) { toast('没有可美化的 SQL', 'warn', 2200); return; }
    let formatted;
    try { formatted = formatSQL(source); } catch (err) { toast('美化失败：' + err.message, 'err', 5000); return; }
    if (formatted === source) { toast('SQL 已保持原样（含优化器 Hint 或无需调整）', 'warn', 2600); return; }
    const start = selected ? sel.start : 0;
    const end = selected ? sel.end : ed.value.length;
    ed.replaceRange(start, end, formatted);
    tab.sql = ed.value;
    toast(selected ? '已美化选中 SQL（结构未改变）' : 'SQL 已美化（结构未改变）', 'ok', 2400);
  });
  limitSel.addEventListener('change', () => { tab.maxRows = Number(limitSel.value); });

  bindVerticalSplitter(splitter, editorHost, root);

  tab.populate = async () => {
    try {
      const sid = await ensureTabSession(tab);
      const dbs = await apiGet('/api/databases?session=' + encodeURIComponent(sid));
      tab.dbList = dbs;
      const current = tab.db || connById(tab.connId)?.database || '';
      dbSel.innerHTML = '';
      dbSel.append(h('option', { value: '' }, '（未选择数据库）'));
      for (const db of dbs) dbSel.append(h('option', { value: db.name }, db.name));
      if (current && dbs.some((d) => d.name === current)) dbSel.value = current;
      else if (dbs.length) { tab.db = dbs[0].name; dbSel.value = dbs[0].name; }
      else { tab.db = ''; }
      updateStatusForTab(tab);
    } catch (err) {
      toast(err.message, 'err', 6000);
    }
  };
  tab.populate();
  renderQueryResults(tab);
}

function applyEditorFont(editor) {
  const size = S.settings.fontSize || 13;
  const family = S.settings.fontFamily === 'serif'
    ? 'Georgia, "Times New Roman", serif'
    : S.settings.fontFamily === 'mono'
      ? 'ui-monospace, "SF Mono", Menlo, Consolas, monospace'
      : 'var(--mono)';
  editor.ta.style.fontSize = size + 'px';
  editor.pre.style.fontSize = size + 'px';
  editor.ta.style.fontFamily = family;
  editor.pre.style.fontFamily = family;
  editor.ta.style.lineHeight = '1.55';
  editor.pre.style.lineHeight = '1.55';
}

function setRunning(tab, running) {
  tab.running = running;
  tab.runBtn.disabled = running;
  tab.stopBtn.disabled = !running;
}

async function runQuery(tab, selectionOnly) {
  if (tab.running) return;
  const sql = selectionOnly ? tab.editor.getSelection().text : tab.editor.value;
  if (!sql.trim()) { toast('没有可执行的 SQL', 'warn', 2200); return; }
  await executeSQL(tab, sql);
}

async function explainQuery(tab) {
  if (tab.running) return;
  let sql = tab.editor.getSelection().text || tab.editor.value;
  sql = sql.trim();
  if (!sql) return;
  if (!/^\s*(select|with|insert|update|delete|replace)\b/i.test(sql)) {
    toast('EXPLAIN 仅适用于 SELECT / INSERT / UPDATE / DELETE', 'warn');
    return;
  }
  await executeSQL(tab, 'EXPLAIN ' + sql);
}

async function executeSQL(tab, sql) {
  setRunning(tab, true);
  const queryId = 'q' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  tab.queryId = queryId;
  setStatus(connById(tab.connId)?.name, tab.db, '执行中…', '');
  try {
    const res = await withTabSession(tab, (sid) => apiPost('/api/query', {
      session: sid, sql, database: tab.db || '', maxRows: tab.maxRows, queryId,
    }), { confirmRetry: true });
    tab.results = res.results || [];
    tab.error = res.error || '';
    tab.duration = res.duration;
    tab.activeResult = 0;
    renderQueryResults(tab);
    const rows = tab.results.reduce((a, r) => a + (r.rowCount || 0), 0);
    const affected = tab.results.reduce((a, r) => a + (r.affected || 0), 0);
    setStatus(connById(tab.connId)?.name, tab.db, `${formatMs(res.duration)} · ${rows ? rows + ' 行' : affected + ' 行受影响'}`, tab.error ? '有错误' : '');
    if (res.error) toast(res.error.split('\n')[0], 'err', 7000);
  } catch (err) {
    tab.results = [];
    tab.error = err.message;
    renderQueryResults(tab);
    setStatus(connById(tab.connId)?.name, tab.db, '执行失败', '');
    toast(err.message, 'err', 7000);
  } finally {
    setRunning(tab, false);
  }
}

async function cancelQuery(tab) {
  if (!tab.running || !tab.sessionId || !tab.queryId) return;
  try {
    const res = await apiPost('/api/query/cancel', { session: tab.sessionId, queryId: tab.queryId });
    if (res && res.cancelled === false) {
      toast('无法取消：会话没有可用的线程 ID，请等待查询结束或重连', 'warn', 5000);
    } else {
      toast('已请求取消查询', 'info', 2200);
    }
  } catch (err) {
    toast(err.message, 'err', 4000);
  }
}

function renderQueryResults(tab) {
  const tabsEl = tab.resultTabsEl;
  const bodyEl = tab.resultBodyEl;
  tabsEl.innerHTML = '';
  bodyEl.innerHTML = '';

  const entries = [];
  (tab.results || []).forEach((rs, i) => {
    if (rs.columns && rs.columns.length) entries.push({ kind: 'grid', rs, key: 'r' + i });
  });
  entries.push({ kind: 'msg', key: 'msg' });
  if (tab.activeResult == null || tab.activeResult >= entries.length) tab.activeResult = 0;
  tab.entries = entries;

  entries.forEach((entry, i) => {
    const btn = h('button', { class: 'result-tab' + (i === tab.activeResult ? ' active' : '') },
      entry.kind === 'grid' ? `结果 ${entry.rs.index}` : '消息',
      entry.kind === 'grid' ? h('span', { class: 'count' }, `${entry.rs.rowCount} 行`) : null,
    );
    btn.addEventListener('click', () => { tab.activeResult = i; renderQueryResults(tab); });
    tabsEl.append(btn);
  });
  tabsEl.append(h('span', { class: 'flex-1' }));

  if (tab.error) bodyEl.append(h('div', { class: 'error-banner' }, tab.error));
  const entry = entries[tab.activeResult];
  if (!entry) return;
  if (entry.kind === 'grid') {
    const rs = entry.rs;
    // When the SELECT reads a single table and projects its primary key, the
    // server reports that key so the result grid can edit, delete and generate
    // SQL for a row exactly like the table browser.
    const editable = !!(rs.primaryKey && rs.primaryKey.length);
    tabsEl.append(h('button', { class: 'btn sm', style: { marginLeft: '8px' }, title: '导出全部结果到 Excel', html: icon('download') + '<span>Excel</span>', onClick: () => exportQueryXLSX(tab, entry) }));
    tabsEl.append(h('button', { class: 'btn sm', title: '查看当前单元格完整内容', html: icon('file') + '<span>详情</span>', onClick: () => {
      const sel = tab.queryGrid?.selected;
      if (!sel || sel.row < 0 || sel.col < 0) { toast('请先选择一个单元格', 'warn', 2400); return; }
      openCellDetail(tab, sel.row, sel.col);
    } }));
    if (editable) {
      tabsEl.append(h('button', { class: 'btn sm', title: '删除选中行', html: icon('trash') + '<span>删除行</span>', onClick: () => {
        const sel = tab.queryGrid?.selected;
        if (!sel || sel.row < 0) { toast('请先选择一行', 'warn', 2400); return; }
        queryDeleteRow(tab, rs, sel.row);
      } }));
      tabsEl.append(h('button', { class: 'btn sm', title: '生成当前行的 SQL', html: icon('terminal') + '<span>生成 SQL</span>', onClick: () => {
        const sel = tab.queryGrid?.selected;
        if (!sel || sel.row < 0) { toast('请先选择一行', 'warn', 2400); return; }
        queryRowSQL(tab, rs, sel.row, 'update');
      } }));
    }
    const host = h('div', { style: { flex: '1', minHeight: '0' } });
    bodyEl.append(host);
    const grid = new Grid(host, {
      sortable: false,
      emptyText: '查询没有返回数据',
      onDetail: (row, col) => openCellDetail(tab, row, col),
      onSelect: (row, col) => refreshOpenDetail(tab, row, col),
      onConvertTimestamp: (row, col) => convertCellTimestamp(tab.queryGrid, row, col),
      onEdit: (row, col, value) => queryUpdateCell(tab, rs, row, col, value),
      onDeleteRow: (row) => queryDeleteRow(tab, rs, row),
      onGenerateSQL: (row, kind) => queryRowSQL(tab, rs, row, kind),
      canEdit: () => editable,
    });
    tab.queryGrid = grid;
    tab.currentRS = rs;
    grid.setData({ columns: rs.columns, rows: rs.rows, pk: rs.primaryKey || [], editable });
    if (editable) {
      bodyEl.append(h('div', { class: 'pager' }, h('span', { class: 'faint' }, `可直接编辑/删除（行标识：${rs.primaryKey.join(', ')}）`)));
    }
    if (entry.rs.hasMore) {
      // The server capped the result; offer the next page instead of leaving
      // the user with a silently short table.
      const more = h('button', { class: 'btn sm' }, '继续取下一页');
      more.addEventListener('click', async () => {
        more.disabled = true;
        try {
          const res = await withTabSession(tab, (sid) => apiPost('/api/query', {
            session: sid, sql: entry.rs.statement, database: tab.db,
            maxRows: S.settings.maxRows, offset: (entry.rs.offset || 0) + entry.rs.rowCount,
          }), { confirmRetry: true });
          const next = (res.results || [])[0];
          if (next && next.rows) {
            entry.rs.rows = entry.rs.rows.concat(next.rows);
            entry.rs.rowCount = entry.rs.rows.length;
            entry.rs.hasMore = !!next.hasMore;
            entry.rs.offset = next.offset || entry.rs.offset;
          } else {
            entry.rs.hasMore = false;
          }
          renderQueryResults(tab);
        } catch (err) {
          toast(err.message, 'err', 6000);
          more.disabled = false;
        }
      });
      bodyEl.append(h('div', { class: 'pager' }, h('span', {}, `已显示 ${entry.rs.rowCount} 行，还有更多`), h('span', { class: 'spacer' }), more));
    }
    if (entry.rs.truncated) {
      bodyEl.append(h('div', { class: 'pager' }, h('span', {}, `已显示前 ${entry.rs.rowCount} 行（达到上限），请增加最大行数或使用 LIMIT。`)));
    }
  } else {
    bodyEl.append(renderMessages(tab));
  }
}

function renderMessages(tab) {
  const list = h('div', { class: 'message-list' });
  if (!tab.results.length && !tab.error) {
    list.append(h('div', { class: 'empty-state compact' }, h('span', { html: icon('terminal') }), h('h3', {}, '还没有执行结果'), h('p', {}, '按 ⌘↩ 运行 SQL，结果将显示在这里。')));
    return list;
  }
  tab.results.forEach((rs) => {
    const line = rs.columns?.length
      ? `${rs.rowCount} 行返回${rs.truncated ? '（截断）' : ''}`
      : (rs.message || `${rs.affected} 行受影响`);
    list.append(h('div', { class: 'message-row ok' },
      h('span', { class: 'idx' }, String(rs.index)),
      h('span', { class: 'msg', title: rs.statement }, firstLine(rs.statement) + ' — ' + line),
      h('span', { class: 'time' }, formatMs(rs.durationMs)),
    ));
  });
  if (tab.error) {
    list.append(h('div', { class: 'message-row err' }, h('span', { class: 'idx' }, '!'), h('span', { class: 'msg' }, tab.error)));
  }
  return list;
}

function firstLine(text) {
  if (!text) return '';
  const line = text.trim().split('\n')[0];
  return line.length > 110 ? line.slice(0, 110) + '…' : line;
}

async function completionsFor(tab, word, value, pos) {
  const items = [];
  const lower = word.toLowerCase();
  for (const kw of KEYWORDS) {
    if (kw.toLowerCase().startsWith(lower)) items.push({ label: kw, kind: 'keyword' });
  }
  const conn = connById(tab.connId);
  let objects = [];
  if (conn && tab.db) {
    const cs = connState(conn.id);
    if (!cs.objects.has(tab.db)) {
      try {
        const list = await withTreeSession(conn.id, (sid) => apiGet(`/api/objects?session=${encodeURIComponent(sid)}&db=${encodeURIComponent(tab.db)}`), tab.db);
        cs.objects.set(tab.db, list);
      } catch { /* ignore */ }
    }
    objects = cs.objects.get(tab.db) || [];
    for (const o of objects) {
      if (o.name.toLowerCase().startsWith(lower)) items.push({ label: o.name, kind: 'table', detail: o.type === 'VIEW' ? 'view' : 'table' });
    }
  }
  for (const table of referencedTables(value)) {
    for (const col of await columnsFor(tab, table)) {
      if (col.name.toLowerCase().startsWith(lower)) items.push({ label: col.name, kind: 'column', detail: table });
    }
  }
  const seen = new Set();
  return items.filter((it) => {
    const k = it.kind + ':' + it.label;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function referencedTables(sql) {
  const out = new Set();
  const re = /\b(?:from|join|update|into)\s+`?([A-Za-z0-9_$]+)`?/gi;
  let m;
  while ((m = re.exec(sql)) !== null) out.add(m[1]);
  return [...out].slice(0, 4);
}

const columnCache = new Map();

async function columnsFor(tab, table) {
  const key = tab.connId + '/' + tab.db + '/' + table;
  if (columnCache.has(key)) return columnCache.get(key);
  try {
    const sid = await ensureTabSession(tab);
    const detail = await apiGet(`/api/table?session=${encodeURIComponent(sid)}&db=${encodeURIComponent(tab.db)}&table=${encodeURIComponent(table)}`);
    const cols = detail.columns || [];
    columnCache.set(key, cols);
    return cols;
  } catch {
    return [];
  }
}

function bindVerticalSplitter(splitter, editorShell, root) {
  splitter.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = editorShell.getBoundingClientRect().height;
    const onMove = (ev) => {
      const hNew = Math.max(90, Math.min(root.clientHeight - 140, startH + ev.clientY - startY));
      editorShell.style.height = hNew + 'px';
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}

function bindSidebarResize() {
  const grip = $('#sidebar-resizer');
  grip.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = $('#sidebar').getBoundingClientRect().width;
    const onMove = (ev) => {
      const w = Math.max(210, Math.min(460, startW + ev.clientX - startX));
      document.documentElement.style.setProperty('--sidebar-w', w + 'px');
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}

function bindShortcuts() {
  window.addEventListener('keydown', (e) => {
    const meta = e.metaKey || e.ctrlKey;
    if (!meta) return;
    const key = e.key.toLowerCase();
    if (key === 'enter') return;
    if (key === 't') { e.preventDefault(); newQueryFromContext(); }
    else if (key === 'n') { e.preventDefault(); openConnectionDialog(); }
    else if (key === 'w') { e.preventDefault(); const t = activeTab(); if (t) closeTab(t.id); }
    else if (key === 'k') { e.preventDefault(); openHistory(); }
    else if (key === ',') { e.preventDefault(); openSettings(); }
  });
}

function ident(name) {
  return '`' + String(name).replaceAll('`', '``') + '`';
}

/* ------------------------------------------------------------------ */
/* table tab                                                          */
/* ------------------------------------------------------------------ */

function openTable(connId, db, table) {
  const existing = S.tabs.find((t) => t.kind === 'table' && t.connId === connId && t.db === db && t.table === table);
  if (existing) { activateTab(existing.id); return existing; }
  const tab = addTab('table', { connId, db, table, title: table });
  buildTableTab(tab);
  return tab;
}

function buildTableTab(tab) {
  tab.view = 'data';
  tab.page = 0;
  tab.pageSize = S.settings.pageSize;
  tab.order = [];
  tab.filters = [];
  tab.detail = null;
  tab.rowsData = null;
  tab.loadingRows = false;
  tab.rowsError = '';
  tab.loadSeq = 0;
  tab.timestampDisplay = false;
  tab.filterOpen = true;
  tab.sortCleared = false;
  tab.structureEditing = false;
  tab.structureDraft = [];

  const root = h('div', { class: 'tt' });
  const title = h('div', { class: 'tt-title' },
    h('span', { class: 'name' }, tab.table),
    h('span', { class: 'path' }, tab.db),
  );
  const badges = h('div', { class: 'tt-badges' });
  const actions = h('div', { class: 'tt-actions' });
  const head = h('div', { class: 'tt-head' }, title, badges, actions);
  const subtabs = h('div', { class: 'tt-subtabs' });
  const content = h('div', { class: 'tt-content' });
  root.append(head, subtabs, content);
  tab.el.append(root);
  tab.badgesEl = badges;
  tab.actionsEl = actions;
  tab.contentEl = content;
  tab.subtabsEl = subtabs;

  for (const [key, label] of [['data', '数据'], ['structure', '结构'], ['ddl', 'DDL']]) {
    const b = h('button', { class: 'tt-subtab' + (key === tab.view ? ' active' : '') }, label);
    b.dataset.view = key;
    b.addEventListener('click', () => { tab.view = key; renderSubtabs(tab); renderTableContent(tab); });
    subtabs.append(b);
  }

  renderTableActions(tab);
  renderTableContent(tab);
  loadTableDetail(tab);
  loadTableRows(tab);
}

function renderSubtabs(tab) {
  tab.subtabsEl.querySelectorAll('.tt-subtab').forEach((b) => b.classList.toggle('active', b.dataset.view === tab.view));
}

function showDetailPanel(title, text, meta = '') {
  document.getElementById('cell-detail')?.remove();
  const body = h('pre', { class: 'detail-body' }, text || '');
  const head = h('div', { class: 'detail-head' },
    h('span', { class: 'title' }, title),
    h('span', { class: 'meta' }, meta),
    h('span', { class: 'flex-1' }),
    h('button', { class: 'btn ghost sm icon', title: '复制', html: icon('copy'), onClick: () => copyText(text || '') }),
    h('button', { class: 'btn ghost sm icon', title: '关闭', html: icon('x'), onClick: () => panel.remove() }),
  );
  const resizer = h('div', { class: 'detail-resizer' });
  const panel = h('div', { class: 'detail-panel', id: 'cell-detail' }, resizer, head, body);
  document.body.append(panel);
  panel.querySelector('.detail-head .btn:last-child')?.addEventListener('click', () => { detailSeq++; });
  resizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const move = (ev) => { panel.style.height = Math.max(140, Math.min(window.innerHeight * 0.75, window.innerHeight - ev.clientY)) + 'px'; };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
}

function refreshOpenDetail(tab, row, col) {
  if (document.getElementById('cell-detail')) openCellDetail(tab, row, col);
}

async function openCellDetail(tab, row, col) {
  const seq = ++detailSeq;
  const grid = tab.kind === 'query' ? tab.queryGrid : tab.grid;
  const columns = grid?.columns || [];
  const values = grid?.rows?.[row];
  if (!values || !columns[col]) return;
  const column = columns[col].name;
  let text = values[col] === null || values[col] === undefined ? '' : String(values[col]);
  let meta = '';
  const title = `${tab.table || 'query'}.${column} · row ${row + 1}`;
  showDetailPanel(title, text || '(NULL)', '加载中…');
  const r = tab.rowsData;
  if (tab.kind === 'table' && r && r.primaryKey?.length) {
    const pk = {};
    for (const key of r.primaryKey) {
      const idx = r.columns.findIndex((c) => c.name === key);
      pk[key] = r.rows[row]?.[idx] === null ? null : String(r.rows[row]?.[idx]);
    }
    try {
      const res = await withTabSession(tab, (sid) => apiPost('/api/cell', { session: sid, database: tab.db, table: tab.table, column, pk }));
      text = res.null ? '' : res.value;
      meta = res.bytes ? `${formatBytes(res.bytes)} · full value` : '';
    } catch (err) {
      meta = `详情读取失败：${err.message}（显示当前行值）`;
    }
  }
  try {
    if (text.trim().startsWith('{') || text.trim().startsWith('[')) {
      text = JSON.stringify(JSON.parse(text), null, 2);
    }
  } catch { /* keep the raw text when it is not valid JSON */ }
  // Query results are capped at 1 MiB per cell; fetch the full value on demand.
  if (tab.kind === 'query' && tab.currentRS && typeof values[col] === 'string' && values[col].endsWith('…')) {
    try {
      const res = await withTabSession(tab, (sid) => apiPost('/api/query/cell', {
        session: sid, sql: tab.currentRS.statement, row, column,
      }));
      text = res.null ? '' : res.value;
      meta = res.bytes ? `${formatBytes(res.bytes)} · full value` : '';
    } catch (err) {
      meta = `完整值读取失败：${err.message}（显示截断值）`;
    }
  }
  if (seq !== detailSeq) return;
  showDetailPanel(title, text || '(NULL)', meta);
}

function convertCellTimestamp(grid, row, col) {
  if (!grid || !grid.rows?.[row]) return;
  const raw = grid.rows[row][col];
  const date = timestampToDate(raw);
  if (!date) { toast('当前单元格不是 10~16 位时间戳', 'warn', 2500); return; }
  grid.setCellDisplay(row, col, date);
  toast('已转换为日期（仅显示，不修改数据库）', 'ok', 2600);
}

function renderTableActions(tab) {
  const host = tab.actionsEl;
  host.innerHTML = '';
  const isView = tab.detail?.type === 'VIEW' || tab.rowsData?.type === 'VIEW';
  const refresh = h('button', { class: 'btn ghost sm icon', title: '刷新', html: icon('refresh'), onClick: () => {
    S.tableDetails.delete(tableCacheKey(tab.connId, tab.db, tab.table));
    loadTableDetail(tab); loadTableRows(tab);
  } });
  const exportBtn = h('button', { class: 'btn sm', title: '导出 CSV', html: icon('download') + '<span>CSV</span>', onClick: () => exportTable(tab) });
  const xlsxBtn = h('button', { class: 'btn sm', title: '导出 Excel', html: icon('download') + '<span>Excel</span>', onClick: () => exportTableXLSX(tab) });
  const tsBtn = h('button', { class: 'btn sm', title: '时间戳转可读时间（不修改原始数据）', html: icon('clock') + '<span>时间</span>', onClick: () => {
    tab.timestampDisplay = !tab.timestampDisplay;
    tsBtn.classList.toggle('primary', !!tab.timestampDisplay);
    renderTableContent(tab);
  } });
  tsBtn.classList.toggle('primary', !!tab.timestampDisplay);
  const detailBtn = h('button', { class: 'btn sm', title: '查看当前单元格完整内容', html: icon('file') + '<span>详情</span>', onClick: () => {
    const sel = tab.grid?.selected;
    if (!sel || sel.row < 0 || sel.col < 0) { toast('请先选择一个单元格', 'warn', 2400); return; }
    openCellDetail(tab, sel.row, sel.col);
  } });
  const whereBtn = h('button', { class: 'btn sm', title: 'WHERE 条件（字段可手动输入）', html: icon('filter') + `<span>WHERE${(tab.filters || []).filter((f) => !f.disabled).length ? ' ' + (tab.filters || []).filter((f) => !f.disabled).length : ''}</span>`, onClick: () => {
    tab.filterOpen = !tab.filterOpen;
    renderTableActions(tab);
    renderTableContent(tab);
  } });
  whereBtn.classList.toggle('primary', !!tab.filterOpen);
  host.append(refresh, whereBtn, exportBtn, xlsxBtn, tsBtn, detailBtn);
  if (!isView) {
    host.append(
      h('button', { class: 'btn sm', title: '插入行', html: icon('plus') + '<span>插入</span>', onClick: () => addRowDialog(tab) }),
      h('button', { class: 'btn sm', title: '根据选中行生成 SQL', html: icon('code') + '<span>SQL</span>', onClick: () => {
        const row = tab.grid?.getSelectedRow();
        if (row < 0) { toast('请先选择一行', 'warn'); return; }
        generateRowSQL(tab, row, 'insert');
      } }),
      h('button', { class: 'btn sm', title: '导入 Excel', html: icon('upload') + '<span>导入</span>', onClick: () => openImportWizard(tab) }),
      h('button', { class: 'btn sm', title: '删除选中行', html: icon('trash'), onClick: () => deleteSelectedRow(tab) }),
    );
  }
}

async function loadTableDetail(tab) {
  const key = tableCacheKey(tab.connId, tab.db, tab.table);
  if (S.tableDetails.has(key)) {
    tab.detail = S.tableDetails.get(key);
    renderTableHead(tab);
    renderTableActions(tab);
    renderTableContent(tab);
    return;
  }
  try {
    const detail = await withTabSession(tab, (sid) => apiGet(`/api/table?session=${encodeURIComponent(sid)}&db=${encodeURIComponent(tab.db)}&table=${encodeURIComponent(tab.table)}`));
    S.tableDetails.set(key, detail);
    tab.detail = detail;
    renderTableHead(tab);
    renderTableActions(tab);
    renderTableContent(tab);
  } catch (err) {
    toast(err.message, 'err', 6000);
  }
}

function renderTableHead(tab) {
  const d = tab.detail;
  const r = tab.rowsData;
  const type = d?.type || r?.type || 'TABLE';
  const engine = d?.engine || r?.engine || '';
  const rows = d?.rows ?? null;
  const comment = d?.comment || r?.comment || '';
  tab.badgesEl.innerHTML = '';
  tab.badgesEl.append(h('span', { class: 'badge ' + (type === 'VIEW' ? 'view' : 'table') }, type === 'VIEW' ? 'VIEW' : 'TABLE'));
  if (engine) tab.badgesEl.append(h('span', { class: 'badge engine' }, engine));
  if (rows) tab.badgesEl.append(h('span', { class: 'badge engine' }, '~' + formatNumber(rows) + ' 行'));
  if (d) {
    tab.badgesEl.append(h('span', { class: 'badge engine' + (d.empty ? ' badge-empty' : '') }, d.empty ? '空表' : '有数据'));
    tab.badgesEl.append(h('span', { class: 'badge engine', title: '数据 + 索引长度' }, `大小 ${formatBytes((d.dataLength || 0) + (d.indexLength || 0))}`));
  }
  if (comment) tab.badgesEl.append(h('span', { class: 'badge engine', title: comment }, comment.length > 18 ? comment.slice(0, 18) + '…' : comment));
}

async function loadTableRows(tab) {
  const seq = ++tab.loadSeq;
  tab.loadingRows = true;
  tab.rowsError = '';
  setStatus(connById(tab.connId)?.name, tab.db, '查询中…', '');
  if (!tab.rowsData) renderTableContent(tab);
  else {
    tab.contentEl.querySelector('.querying-bar')?.remove();
    tab.contentEl.prepend(h('div', { class: 'querying-bar' }, h('span', { class: 'spinner' }), '查询中…'));
  }
  try {
    const body = {
      database: tab.db,
      table: tab.table,
      limit: tab.pageSize,
      offset: tab.page * tab.pageSize,
      orderBy: tab.order,
      filters: tab.filters,
      count: false, // COUNT(*) can scan a huge table; load data first, don't block the initial query
      defaultSort: !!S.settings.defaultSort && !(tab.order?.length) && !tab.sortCleared,
    };
    const res = await withTabSession(tab, (sid) => apiPost('/api/rows', { ...body, session: sid }));
    if (seq !== tab.loadSeq) return;
    tab.rowsData = res;
    if (!tab.order?.length && !tab.sortCleared && S.settings.defaultSort && res.primaryKey?.length) {
      tab.order = res.primaryKey.map((c) => ({ column: c, desc: true }));
    }
    if (res.total !== null && res.total !== undefined) tab.total = res.total;
    renderTableHead(tab);
    renderTableActions(tab);
    setStatus(connById(tab.connId)?.name, tab.db, `${formatMs(res.durationMs)} · ${formatNumber(res.rows.length)} 行`,
      tab.total !== undefined && tab.total !== null ? `共 ${formatNumber(tab.total)} 行` : '');
  } catch (err) {
    if (seq !== tab.loadSeq) return;
    tab.rowsError = err.message;
    toast(err.message, 'err', 6000);
  } finally {
    if (seq === tab.loadSeq) {
      tab.loadingRows = false;
      renderTableContent(tab);
    }
  }
}

function renderTableContent(tab) {
  tab.contentEl.innerHTML = '';
  if (tab.view === 'data') renderTableData(tab);
  else if (tab.view === 'structure') renderTableStructure(tab);
  else renderTableDDL(tab);
}

function renderTableData(tab) {
  const r = tab.rowsData;
  if (tab.loadingRows && !r) {
    tab.contentEl.append(h('div', { class: 'loading-row' }, h('span', { class: 'spinner' }), '加载数据…'));
    return;
  }
  if (!r) {
    const empty = h('div', { class: 'empty-state compact' },
      h('span', { html: icon('table') }),
      h('h3', {}, tab.rowsError ? '加载失败' : '没有数据'),
      h('p', {}, tab.rowsError || '这张表暂时没有可显示的行。'));
    if (tab.rowsError) empty.append(h('button', { class: 'btn sm', onClick: () => loadTableRows(tab) }, '重试'));
    tab.contentEl.append(empty);
    return;
  }
  if (tab.rowsError) {
    tab.contentEl.append(h('div', { class: 'error-banner' },
      h('span', {}, tab.rowsError),
      h('button', { class: 'btn sm', onClick: () => loadTableRows(tab) }, '重试')));
  }
  if (tab.filterOpen) tab.contentEl.append(h('div', { class: 'filter-wrap' }, buildFilterEditor(tab)));
  const qline = buildQueryLine(tab);
  if (qline) tab.contentEl.append(qline);

  const host = h('div', { style: { flex: '1', minHeight: '0' } });
  tab.contentEl.append(host);
  // r.readOnly is set by the server when the table has no primary key and no
  // NOT NULL unique key, so editing would have no safe row identity.
  const editable = !r.readOnly && r.primaryKey && r.primaryKey.length > 0 && r.type !== 'VIEW';
  const grid = new Grid(host, {
    sortable: true,
    emptyText: '没有行',
    onSort: (col, dir) => {
      tab.order = dir ? [{ column: col, desc: dir === 'desc' }] : [];
      tab.sortCleared = !dir;
      tab.page = 0;
      loadTableRows(tab);
    },
    onEdit: (row, col, value) => updateCell(tab, row, col, value),
    onDeleteRow: (row) => deleteRow(tab, row),
    onGenerateSQL: (row, kind) => generateRowSQL(tab, row, kind),
    onAskAI: (row) => askAIForRow(tab, row),
    onDetail: (row, col) => openCellDetail(tab, row, col),
    onSelect: (row, col) => refreshOpenDetail(tab, row, col),
    onConvertTimestamp: (row, col) => convertCellTimestamp(tab.grid, row, col),
    canEdit: () => editable,
  });
  tab.grid = grid;
  const comments = new Map((tab.detail?.columns || []).map((c) => [c.name, c.comment || '']));
  const columns = r.columns.map((c) => ({ ...c, comment: comments.get(c.name) || c.comment || '' }));
  grid.setData({
    columns,
    rows: r.rows,
    pk: r.primaryKey || [],
    sort: tab.order[0] ? { column: tab.order[0].column, desc: tab.order[0].desc } : null,
    editable,
    emptyText: '没有行',
    timestampDisplay: !!tab.timestampDisplay,
  });
  tab.contentEl.append(buildPager(tab));
}

// Split an IN list on commas that are not inside double quotes, so a value
// that itself contains a comma can still be filtered.
function parseFilterValues(raw) {
  const text = String(raw || '');
  const out = [];
  let buf = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') { quoted = !quoted; continue; }
    if (ch === ',' && !quoted) {
      const v = buf.trim();
      if (v) out.push(v);
      buf = "";
      continue;
    }
    buf += ch;
  }
  const last = buf.trim();
  if (last) out.push(last);
  return out;
}

function mysqlQuote(v) {
  return "'" + String(v).replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";
}

function effectiveTableSQL(tab) {
  const parts = [];
  const f = tab.filters || [];
  for (let i = 0; i < f.length; i++) {
    const x = f[i];
    if (x.disabled) continue;
    if (!x.column) continue;
    const col = ident(x.column);
    let cond = '';
    const op = x.op;
    if (op === 'is null' || op === 'is not null') {
      cond = `${col} ${op.toUpperCase()}`;
    } else if (op === 'in' || op === 'not in') {
      const rawVals = Array.isArray(x.values) && x.values.length ? x.values : parseFilterValues(x.value);
      const vals = rawVals.map(mysqlQuote);
      if (!vals.length) continue;
      cond = `${col} ${op.toUpperCase()} (${vals.join(', ')})`;
    } else if (op === 'between' || op === 'not between') {
      if (!x.value || !x.value2) continue;
      cond = `${col} ${op.toUpperCase()} ${mysqlQuote(x.value)} AND ${mysqlQuote(x.value2)}`;
    } else if (op === 'contains' || op === 'starts' || op === 'ends') {
      const raw = String(x.value || '');
      if (!raw) continue;
      const val = op === 'contains' ? `%${raw}%` : op === 'starts' ? `${raw}%` : `%${raw}`;
      cond = `${col} LIKE ${mysqlQuote(val)}`;
    } else {
      if (String(x.value || '').trim() === '') continue;
      cond = `${col} ${op} ${mysqlQuote(x.value)}`;
    }
    parts.push((parts.length > 0 ? (x.connector === 'or' ? ' OR ' : ' AND ') : '') + cond);
  }
  let sql = `SELECT * FROM ${ident(tab.db)}.${ident(tab.table)}`;
  if (parts.length) sql += ' WHERE ' + parts.join('');
  if (tab.order?.length) sql += ' ORDER BY ' + tab.order.map((o) => `${ident(o.column)} ${o.desc ? 'DESC' : 'ASC'}`).join(', ');
  sql += ` LIMIT ${tab.pageSize} OFFSET ${tab.page * tab.pageSize}`;
  return sql;
}

function buildQueryLine(tab) {
  if (!tab.db || !tab.table) return null;
  // Prefer the statement the server actually ran: the local builder below can
  // nest AND/OR differently, so a copied preview would not match the result.
  const sql = tab.rowsData?.effectiveSql || effectiveTableSQL(tab);
  return h('div', { class: 'query-line' },
    h('span', { class: 'ql-label' }, 'SQL'),
    h('span', { class: 'ql-text', title: sql }, sql),
    h('button', { class: 'btn ghost sm icon', title: '复制查询', html: icon('copy'), onClick: () => copyText(sql) }),
  );
}

function buildFilterEditor(tab) {
  const cols = (tab.detail?.columns || tab.rowsData?.columns || []).map((c) => c.name);
  if (!cols.length) return h('div', { class: 'filter-editor' }, h('div', { class: 'faint fb-empty' }, '表结构尚未加载'));
  const draft = {
    filters: (tab.filters || []).map((f) => ({ ...f })),
    order: (tab.order || []).map((o) => ({ ...o })),
  };
  const condBox = h('div', { class: 'fb-list' });
  const sortBox = h('div', { class: 'fb-list' });
  const ops = [['=', '='], ['!=', '≠'], ['>', '>'], ['>=', '≥'], ['<', '<'], ['<=', '≤'],
    ['contains', '包含'], ['starts', '开头是'], ['ends', '结尾是'],
    ['in', 'IN（逗号分隔）'], ['not in', 'NOT IN'], ['between', 'BETWEEN'], ['not between', 'NOT BETWEEN'],
    ['is null', '为空'], ['is not null', '不为空']];
  const needsValue = (op) => !['is null', 'is not null'].includes(op);

  const renderConditions = () => {
    condBox.innerHTML = '';
    if (!draft.filters.length) {
      condBox.append(h('div', { class: 'faint fb-empty' }, '还没有筛选条件，点击「添加条件」，或从表头拖入字段。'));
      return;
    }
    draft.filters.forEach((f, i) => {
      const enabled = h('input', { type: 'checkbox', class: 'fb-enable', title: '勾选启用此条件' });
      enabled.checked = !f.disabled;
      enabled.addEventListener('change', () => { f.disabled = !enabled.checked; renderConditions(); });
      const colSel = h('input', { class: 'fb-select fb-col-input', title: '字段（可输入搜索）', list: 'filter-fields-' + tab.id, value: f.column, placeholder: '字段', spellcheck: 'false' });
      colSel.addEventListener('input', () => { f.column = colSel.value.trim(); });
      const opSel = h('select', { class: 'fb-select', title: '运算符' }, ...ops.map(([v, l]) => h('option', { value: v }, l)));
      opSel.value = f.op;
      const connector = h('select', { class: 'fb-select fb-connector', title: '与上一条件的连接' },
        h('option', { value: 'and' }, 'AND'), h('option', { value: 'or' }, 'OR'));
      connector.value = f.connector === 'or' ? 'or' : 'and';
      connector.disabled = !!f.disabled;
      connector.addEventListener('change', () => { f.connector = connector.value; });
      const value1 = h('input', { class: 'fb-input', placeholder: '值', spellcheck: 'false' });
      value1.value = f.value || '';
      value1.addEventListener('input', () => { f.value = value1.value; });
      const value2 = h('input', { class: 'fb-input', placeholder: '第二个值', spellcheck: 'false' });
      value2.value = f.value2 || '';
      value2.addEventListener('input', () => { f.value2 = value2.value; });
      const values = h('div', { class: 'fb-values' }, value1, value2);
      const syncInputs = () => {
        value1.disabled = !needsValue(opSel.value);
        value2.classList.toggle('hidden', !['between', 'not between'].includes(opSel.value));
        value1.placeholder = ['in', 'not in'].includes(opSel.value) ? '值1, 值2, "含,逗号"' : '值';
      };
      opSel.addEventListener('change', () => { f.op = opSel.value; syncInputs(); });
      syncInputs();
      const rm = h('button', { class: 'btn ghost sm icon', title: '删除条件', html: icon('x') });
      rm.addEventListener('click', () => { draft.filters.splice(i, 1); renderConditions(); });
      const hasPrevious = draft.filters.slice(0, i).some((x) => !x.disabled);
      condBox.append(h('div', { class: 'fb-row' + (f.disabled ? ' fb-disabled' : '') },
        enabled,
        hasPrevious ? connector : h('span', { class: 'fb-connector faint' }, 'WHERE'),
        colSel, opSel, values, rm));
    });
  };

  const renderSorts = () => {
    sortBox.innerHTML = '';
    draft.order.forEach((o, i) => {
      const colSel = h('select', { class: 'fb-select' }, ...cols.map((c) => h('option', { value: c }, c)));
      colSel.value = o.column;
      colSel.addEventListener('change', () => { o.column = colSel.value; });
      const dir = h('select', { class: 'fb-select' }, h('option', { value: 'asc' }, '升序 ASC'), h('option', { value: 'desc' }, '降序 DESC'));
      dir.value = o.desc ? 'desc' : 'asc';
      dir.addEventListener('change', () => { o.desc = dir.value === 'desc'; });
      const up = h('button', { class: 'btn ghost sm icon', title: '上移', html: icon('arrowup'), disabled: i === 0 });
      up.addEventListener('click', () => { [draft.order[i - 1], draft.order[i]] = [draft.order[i], draft.order[i - 1]]; renderSorts(); });
      const rm = h('button', { class: 'btn ghost sm icon', title: '删除排序', html: icon('x') });
      rm.addEventListener('click', () => { draft.order.splice(i, 1); renderSorts(); });
      sortBox.append(h('div', { class: 'fb-row' }, h('span', { class: 'fb-connector faint' }, i === 0 ? 'ORDER BY' : '然后'), colSel, dir, up, rm));
    });
    if (!draft.order.length) sortBox.append(h('div', { class: 'faint fb-empty' }, '未设置排序；默认按主键升序分页。'));
  };

  const addCond = h('button', { class: 'btn sm', html: icon('plus') + '<span>添加条件</span>' });
  addCond.addEventListener('click', () => { draft.filters.push({ column: '', op: '=', value: '', value2: '', connector: 'and' }); renderConditions(); });
  const addSort = h('button', { class: 'btn sm', html: icon('plus') + '<span>添加排序</span>' });
  addSort.addEventListener('click', () => {
    if (draft.order.length >= 3) { toast('最多 3 个排序字段', 'warn', 2000); return; }
    draft.order.push({ column: cols[0], desc: false }); renderSorts();
  });
  const close = () => { tab.filterOpen = false; renderTableActions(tab); renderTableContent(tab); };
  const reset = h('button', { class: 'btn', onClick: () => { draft.filters = []; draft.order = []; renderConditions(); renderSorts(); } }, '重置');
  const cancel = h('button', { class: 'btn', onClick: close }, '取消');
  const apply = h('button', { class: 'btn primary', onClick: () => {
    const filters = [];
    for (const f of draft.filters) {
      f.column = String(f.column || '').trim();
      if (f.disabled) {
        const entry = { column: f.column, op: f.op, value: f.value || '', value2: f.value2 || '', connector: f.connector === 'or' ? 'or' : 'and', disabled: true };
        if (Array.isArray(f.values)) entry.values = f.values;
        filters.push(entry);
        continue;
      }
      if (!f.column) continue;
      if (!cols.includes(f.column)) { toast(`没有字段「${f.column}」`, 'warn', 2400); return; }
      const value = String(f.value || '').trim();
      const value2 = String(f.value2 || '').trim();
      if (f.op === 'is null' || f.op === 'is not null') {
        filters.push({ column: f.column, op: f.op, value: '', value2: '', connector: filters.length ? (f.connector === 'or' ? 'or' : 'and') : 'and' });
        continue;
      }
      let inValues = null;
      if (['in', 'not in'].includes(f.op)) {
        inValues = parseFilterValues(f.value);
        if (!inValues.length) continue;
      } else if (['between', 'not between'].includes(f.op)) {
        if (!value && !value2) continue;
        if (!value || !value2) { toast(`条件「${f.column}」需要两个值`, 'warn', 2400); return; }
      } else if (!value) continue;
      const entry = { column: f.column, op: f.op, value: f.value || '', value2: f.value2 || '', connector: filters.length ? (f.connector === 'or' ? 'or' : 'and') : 'and' };
      if (inValues) entry.values = inValues;
      filters.push(entry);
    }
    tab.filters = filters;
    tab.order = draft.order.filter((o) => o.column);
    tab.sortCleared = tab.order.length === 0;
    tab.page = 0;
    tab.filterOpen = false;
    renderTableActions(tab);
    renderTableContent(tab);
    loadTableRows(tab);
  } }, '应用');

  const editor = h('div', { class: 'filter-editor' },
    h('datalist', { id: 'filter-fields-' + tab.id }, ...cols.map((c) => h('option', { value: c }))),
    h('div', { class: 'fb-merged' },
      h('div', { class: 'fb-col' }, h('div', { class: 'fb-title' }, '筛选条件 / WHERE', h('span', { class: 'spacer' }), addCond), condBox),
      h('div', { class: 'fb-col' }, h('div', { class: 'fb-title' }, '排序 / ORDER BY', h('span', { class: 'spacer' }), addSort), sortBox),
    ),
    h('div', { class: 'fb-footer' }, reset, h('span', { class: 'spacer' }), cancel, apply),
  );
  renderConditions();
  renderSorts();
  return editor;
}

function opLabel(op) {
  return { contains: '包含', starts: '开头是', ends: '结尾是', 'is null': '为空', 'is not null': '不为空', '!=': '≠', '>=': '≥', '<=': '≤' }[op] || op;
}

function buildPager(tab) {
  const r = tab.rowsData;
  const offset = tab.page * tab.pageSize;
  const shown = r?.rows.length || 0;
  const pager = h('div', { class: 'pager' });
  const prev = h('button', { class: 'btn ghost sm icon', title: '上一页', html: icon('chevron-left'), disabled: tab.page === 0, onClick: () => { tab.page = Math.max(0, tab.page - 1); loadTableRows(tab); } });
  const next = h('button', { class: 'btn ghost sm icon', title: '下一页', html: icon('chevron-right'), disabled: !(r?.truncated), onClick: () => { tab.page++; loadTableRows(tab); } });
  const sizeSel = h('select', { title: '每页行数' }, ...[50, 100, 200, 500, 1000].map((n) => h('option', { value: String(n) }, `${n} 行/页`)));
  sizeSel.value = String(tab.pageSize);
  sizeSel.addEventListener('change', () => { tab.pageSize = Number(sizeSel.value); tab.page = 0; loadTableRows(tab); });
  pager.append(prev, next);
  // COUNT(*) is opt-in: on a huge table it can take seconds. The button keeps
  // the first paint fast while still making the real total reachable.
  const countBtn = h('button', { class: 'btn ghost sm', title: '统计过滤后的总行数' }, '统计总数');
  countBtn.addEventListener('click', async () => {
    countBtn.disabled = true;
    countBtn.textContent = '统计中…';
    try {
      const res = await withTabSession(tab, (sid) => apiPost('/api/rows', {
        session: sid, database: tab.db, table: tab.table, limit: 1, offset: 0,
        orderBy: [], filters: tab.filters || [], count: true, defaultSort: false,
      }));
      if (res.total === null || res.total === undefined) {
        toast('统计超时，请稍后再试', 'warn', 4000);
      } else {
        tab.total = res.total;
        renderTableContent(tab);
      }
    } catch (err) {
      toast(err.message, 'err', 5000);
    } finally {
      countBtn.disabled = false;
      countBtn.textContent = '统计总数';
    }
  });
  pager.append(countBtn);
  pager.append(h('span', {}, `${shown ? formatNumber(offset + 1) : 0}–${formatNumber(offset + shown)}${tab.total !== undefined && tab.total !== null ? ' / ' + formatNumber(tab.total) : ''}`));
  pager.append(h('span', { class: 'spacer' }));
  if (tab.filters.length) pager.append(h('span', { class: 'faint' }, `${tab.filters.length} 个筛选`));
  // Without a sort order or a primary key MySQL may return rows in any order,
  // so paging can repeat or skip rows. Say so instead of pretending otherwise.
  if (r && r.readOnly && r.readOnlyReason) {
    pager.append(h('span', { class: 'faint', title: r.readOnlyReason }, r.readOnlyReason));
  }
  if (!(tab.order && tab.order.length) && !(r && r.primaryKey && r.primaryKey.length)) {
    pager.append(h('span', { class: 'faint', title: '无主键且未排序时，翻页顺序可能不稳定' }, '分页顺序不稳定'));
  }
  pager.append(h('span', { class: 'faint' }, formatMs(r?.durationMs) + ' · '), sizeSel);
  return pager;
}

async function updateCell(tab, row, col, value) {
  const r = tab.rowsData;
  const rowValues = r.rows[row];
  const pk = {};
  for (const key of r.primaryKey || []) {
    const idx = r.columns.findIndex((c) => c.name === key);
    pk[key] = rowValues[idx] === null ? null : String(rowValues[idx]);
  }
  const column = r.columns[col].name;
  const original = rowValues[col] === null || rowValues[col] === undefined ? null : String(rowValues[col]);
  const res = await withTabSession(tab, (sid) => apiPost('/api/rows/update', {
    session: sid,
    database: tab.db,
    table: tab.table,
    pk,
    changes: { [column]: value },
    // Optimistic lock: refuse the write when the cell changed since load.
    expected: { [column]: original },
  }), { confirmRetry: true });
  if (!res.affected) throw new Error('没有行被更新（数据可能已被修改）');
  toast('已更新 1 行', 'ok', 1400);
}

async function deleteRow(tab, row) {
  const r = tab.rowsData;
  const rowValues = r.rows[row];
  const pk = {};
  for (const key of r.primaryKey || []) {
    const idx = r.columns.findIndex((c) => c.name === key);
    pk[key] = rowValues[idx] === null ? null : String(rowValues[idx]);
  }
  const pkText = Object.entries(pk).map(([k, v]) => `${k}=${v === null ? 'NULL' : v}`).join(', ');
  const ok = await confirmDialog({
    title: '删除行',
    message: `确定删除 <code>${escapeHtml(tab.table)}</code> 中主键为 <code>${escapeHtml(pkText)}</code> 的行？此操作不可撤销。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await withTabSession(tab, (sid) => apiPost('/api/rows/delete', { session: sid, database: tab.db, table: tab.table, pk }), { confirmRetry: true });
    toast(`已删除 ${res.affected} 行`, 'ok');
    if (tab.rowsData.rows.length === 1 && tab.page > 0) tab.page--;
    loadTableRows(tab);
  } catch (err) {
    toast(err.message, 'err', 6000);
  }
}

async function deleteSelectedRow(tab) {
  if (!tab.grid) { toast('请先在数据页选择一行', 'warn'); return; }
  const row = tab.grid.getSelectedRow();
  if (row < 0) { toast('请先选择一行', 'warn'); return; }
  await deleteRow(tab, row);
}

async function generateRowSQL(tab, row, kind) {
  const r = tab.rowsData;
  if (!r || !r.rows || !r.rows[row]) { toast('没有可用的行数据', 'err'); return; }
  const values = {};
  for (let i = 0; i < r.columns.length; i++) {
    const v = r.rows[row][i];
    values[r.columns[i].name] = v === null ? null : String(v);
  }
  const pk = {};
  for (const key of r.primaryKey || []) {
    const idx = r.columns.findIndex((c) => c.name === key);
    if (idx >= 0) {
      const v = r.rows[row][idx];
      pk[key] = v === null ? null : String(v);
    }
  }
  if ((kind === 'update' || kind === 'delete') && !Object.keys(pk).length) {
    toast('该表没有主键，无法生成安全的 UPDATE / DELETE', 'err', 4000);
    return;
  }
  try {
    await ensureTabSession(tab);
    const res = await apiPost('/api/rows/sql', {
      session: tab.sessionId, database: tab.db, table: tab.table, kind, values, pk,
    });
    showSQLPreview(tab, res.sql, kind);
  } catch (err) {
    toast(err.message, 'err', 6000);
  }
}

// PK values of one query-result row, in the shape /api/rows/* expects.
function queryRowPK(rs, row) {
  const pk = {};
  for (const key of rs.primaryKey || []) {
    const idx = rs.columns.findIndex((c) => c.name === key);
    const v = rs.rows[row]?.[idx];
    pk[key] = v === null || v === undefined ? null : String(v);
  }
  return pk;
}

async function queryUpdateCell(tab, rs, row, col, value) {
  if (!rs.database || !rs.table) return;
  const column = rs.columns[col].name;
  const pk = queryRowPK(rs, row);
  const original = rs.rows[row]?.[col];
  const res = await withTabSession(tab, (sid) => apiPost('/api/rows/update', {
    session: sid, database: rs.database, table: rs.table, pk,
    changes: { [column]: value },
    expected: { [column]: original === null || original === undefined ? null : String(original) },
  }), { confirmRetry: true });
  if (!res.affected) throw new Error('没有行被更新（数据可能已被修改）');
  rs.rows[row][col] = value;
  toast('已更新 1 行', 'ok', 1400);
  renderQueryResults(tab);
}

async function queryDeleteRow(tab, rs, row) {
  if (!rs.database || !rs.table) return;
  const pk = queryRowPK(rs, row);
  const text = Object.entries(pk).map(([k, v]) => `${k}=${v === null ? 'NULL' : v}`).join(', ');
  const ok = await confirmDialog({
    title: '删除行',
    message: `确定删除 <code>${escapeHtml(rs.table)}</code> 中主键为 <code>${escapeHtml(text)}</code> 的行？此操作不可撤销。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await withTabSession(tab, (sid) => apiPost('/api/rows/delete', { session: sid, database: rs.database, table: rs.table, pk }), { confirmRetry: true });
    toast(`已删除 ${res.affected} 行`, 'ok');
    rs.rows.splice(row, 1);
    rs.rowCount = rs.rows.length;
    renderQueryResults(tab);
  } catch (err) { toast(err.message, 'err', 6000); }
}

async function queryRowSQL(tab, rs, row, kind) {
  if (!rs.database || !rs.table) return;
  const values = {};
  rs.columns.forEach((c, i) => {
    const v = rs.rows[row]?.[i];
    values[c.name] = v === null || v === undefined ? null : String(v);
  });
  try {
    await ensureTabSession(tab);
    const res = await apiPost('/api/rows/sql', {
      session: tab.sessionId, database: rs.database, table: rs.table,
      kind, values, pk: queryRowPK(rs, row),
    });
    showSQLPreview({ db: rs.database, table: rs.table, connId: tab.connId }, res.sql, kind);
  } catch (err) { toast(err.message, 'err', 6000); }
}

function showSQLPreview(tab, sql, kind) {
  const body = h('div', { class: 'sql-preview' },
    h('div', { class: 'faint', style: { fontSize: '11.5px', marginBottom: '8px' } },
      `${kind.toUpperCase()} · ${tab.db}.${tab.table} · 由当前行生成，请核对后再执行`),
    h('pre', { class: 'ddl' }, sql));
  const m = openModal({ title: '生成的 SQL', subtitle: `${tab.db}.${tab.table}`, body, wide: true });
  const copy = h('button', { class: 'btn sm', html: icon('copy') + '<span>复制</span>' });
  copy.addEventListener('click', () => copyText(sql));
  const open = h('button', { class: 'btn primary sm', html: icon('terminal') + '<span>在查询中打开</span>' });
  open.addEventListener('click', () => { m.close(); openQuery(tab.connId, tab.db, sql); });
  const close = h('button', { class: 'btn sm' }, '关闭');
  close.addEventListener('click', () => m.close());
  m.footer.append(h('span', { class: 'spacer' }), close, copy, open);
}

async function withConnSession(connId, fn) {
  const cs = connState(connId);
  if (cs.sessionId) return fn(cs.sessionId);
  const v = await openSession(connId);
  try {
    return await fn(v.id);
  } finally {
    apiPost('/api/session/close', { session: v.id }).catch(() => {});
  }
}

async function exportTableFromTreeXLSX(connId, db, table) {
  try {
    await withConnSession(connId, async (sid) => {
      xlsxExportDialog({
        title: '导出 Excel',
        sql: `SELECT * FROM \`${db}\`.\`${table}\``,
        onConfirm: async (includeSQL) => {
          try {
            await postXLSX({ kind: 'table', session: sid, database: db, table, includeSQL }, `${db}.${table}.xlsx`);
            toast('已导出 Excel', 'ok');
          } catch (err) { toast(err.message, 'err', 6000); }
        },
      });
    });
  } catch (err) { toast(err.message, 'err', 6000); }
}

async function exportTableFromTree(connId, db, table) {
  try {
    await withConnSession(connId, async (sid) => {
      const res = await fetch('/api/export', {
        method: 'POST',
        headers: { 'X-NavMini-Token': TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: sid, database: db, table, orderBy: [], filters: [] }),
      });
      if (!res.ok) {
        let msg = res.statusText;
        try { msg = (await res.json()).error || msg; } catch { /* ignore */ }
        throw new Error(msg);
      }
      const blob = await res.blob();
      downloadBlob(blob, `${db}.${table}.csv`);
    });
    toast('已导出 CSV', 'ok');
  } catch (err) {
    toast(err.message, 'err', 6000);
  }
}

async function openDatabaseExport(connId, dbName) {
  const conn = connById(connId);
  if (!conn) { toast('连接不存在', 'err'); return; }
  let objects = [];
  try {
    objects = await withTreeSession(connId, (sid) => apiGet(`/api/objects?session=${encodeURIComponent(sid)}&db=${encodeURIComponent(dbName)}`), dbName);
  } catch (err) { toast(err.message, 'err', 6000); return; }
  const tables = (objects || []).filter((o) => o.type !== 'VIEW');
  const mode = h('select', { class: 'input' },
    h('option', { value: 'structure' }, '仅结构'),
    h('option', { value: 'full' }, '结构 + 全部数据'),
    h('option', { value: 'custom' }, '自定义：全部结构，指定表数据'));
  const custom = h('div', { class: 'export-table-list hidden' });
  for (const t of tables) {
    const cb = h('input', { type: 'checkbox', checked: true });
    cb.value = t.name;
    custom.append(h('label', { class: 'check' }, cb, h('span', {}, t.name)));
  }
  mode.addEventListener('change', () => custom.classList.toggle('hidden', mode.value !== 'custom'));
  const m = openModal({ title: '快速导出数据库', subtitle: dbName, body: h('div', { class: 'form-grid' },
    field('导出内容', mode),
    h('div', { class: 'field wide' }, h('label', {}, '指定表数据（仅自定义模式）'), custom),
  ), wide: true });
  const run = h('button', { class: 'btn primary' }, '导出 .sql');
  run.addEventListener('click', async () => {
    const dataTables = [...custom.querySelectorAll('input:checked')].map((x) => x.value);
    run.disabled = true;
    try {
      const sid = await ensureTreeSession(connId);
      const res = await fetch('/api/database/export', {
        method: 'POST',
        headers: { 'X-NavMini-Token': TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: sid, database: dbName, mode: mode.value, dataTables }),
      });
      if (!res.ok) {
        let msg = res.statusText;
        try { msg = (await res.json()).error || msg; } catch { /* ignore */ }
        throw new Error(msg);
      }
      downloadBlob(await res.blob(), `${dbName}-${mode.value}.sql`);
      toast('已导出 SQL', 'ok');
      m.close();
    } catch (err) { toast(err.message, 'err', 7000); }
    finally { run.disabled = false; }
  });
  m.footer.append(h('span', { class: 'spacer' }), h('button', { class: 'btn', onClick: () => m.close() }, '取消'), run);
}

function backupTableFromTree(connId, db, table) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const target = h('input', { class: 'input', value: `${table}_bak_${stamp}`, spellcheck: 'false' });
  const mode = h('select', { class: 'input' },
    h('option', { value: 'full' }, '结构 + 数据（默认）'),
    h('option', { value: 'structure' }, '仅结构'),
    h('option', { value: 'data' }, '仅数据（目标表需已存在）'));
  const note = h('p', { class: 'faint', style: { fontSize: '11.5px', lineHeight: '1.7', margin: '4px 0 0' } },
    '使用 CREATE TABLE … LIKE 保留索引与引擎；MySQL 不会复制外键定义。目标表已存在时会拒绝覆盖。');
  const form = h('div', {},
    h('div', { class: 'field' }, h('label', {}, '目标表名'), target),
    h('div', { class: 'field' }, h('label', {}, '备份内容'), mode),
    note);
  const m = openModal({ title: '快速备份到当前库', subtitle: `${db}.${table}`, body: form });
  const cancel = h('button', { class: 'btn' }, '取消');
  cancel.addEventListener('click', () => m.close());
  const run = h('button', { class: 'btn primary' }, '开始备份');
  run.addEventListener('click', async () => {
    const name = target.value.trim();
    if (!/^[A-Za-z0-9_]{1,64}$/.test(name)) { toast('表名只能包含字母、数字、下划线（≤64）', 'warn'); return; }
    if (name === table) { toast('目标表不能与源表同名', 'warn'); return; }
    run.disabled = true;
    run.textContent = '备份中…';
    try {
      const res = await withConnSession(connId, (sid) => apiPost('/api/table/backup', {
        session: sid, database: db, table, target: name, mode: mode.value,
      }));
      toast(`备份完成：${name} · ${formatNumber(res.rows)} 行`, 'ok', 4000);
      m.close();
      refreshDbObjects(connId, db);
    } catch (err) {
      toast(err.message, 'err', 7000);
      run.disabled = false;
      run.textContent = '开始备份';
    }
  });
  m.footer.append(h('span', { class: 'spacer' }), cancel, run);
}

async function refreshDbObjects(connId, db) {
  const cs = connState(connId);
  cs.objects.delete(db);
  if (!cs.openDbs.has(db)) { renderTree(); return; }
  try {
    const objs = await withTreeSession(connId, (sid) => apiGet(`/api/objects?session=${encodeURIComponent(sid)}&db=${encodeURIComponent(db)}`), db);
    cs.objects.set(db, objs);
  } catch (err) {
    toast(err.message, 'err', 5000);
  }
  renderTree();
}

async function addRowDialog(tab) {
  if (!tab.detail) {
    try { await loadTableDetail(tab); } catch { /* handled */ }
  }
  if (!tab.detail) { toast('表结构尚未加载', 'err'); return; }
  const cols = tab.detail.columns.filter((c) => !c.autoIncrement && !c.generated);
  const form = h('div', { class: 'form-grid' });
  const inputs = new Map();
  for (const c of cols) {
    // Three states per column: let the database apply its default, write NULL,
    // or send an explicit value. Pre-filling the default used to turn
    // CURRENT_TIMESTAMP into a literal string.
    const mode = h('select', { class: 'input', style: { width: 'auto', flex: '0 0 auto' } },
      h('option', { value: 'default' }, '默认值'),
      h('option', { value: 'null' }, 'NULL'),
      h('option', { value: 'value' }, '输入值'));
    const hasDefault = c.default !== null && c.default !== undefined;
    mode.value = hasDefault ? 'default' : (c.nullable ? 'null' : 'value');
    const input = h('input', { class: 'input', placeholder: hasDefault ? String(c.default) : (c.nullable ? 'NULL' : ''), spellcheck: 'false' });
    input.disabled = mode.value !== 'value';
    mode.addEventListener('change', () => { input.disabled = mode.value !== 'value'; if (!input.disabled) input.focus(); });
    inputs.set(c.name, { mode, input });
    form.append(h('div', { class: 'field' + (c.dataType.includes('text') || c.dataType.includes('json') ? ' span2' : '') },
      h('label', { title: c.columnType }, c.name + ' · ' + c.dataType),
      h('div', { class: 'row', style: { display: 'flex', gap: '6px' } }, mode, input),
      h('span', { class: 'hint' }, (c.nullable ? 'NULL 允许' : 'NOT NULL') + (hasDefault ? ' · 默认 ' + c.default : '')),
    ));
  }
  const m = openModal({ title: '插入行', subtitle: tab.db + '.' + tab.table, body: form, wide: true });
  const save = h('button', { class: 'btn primary' }, '插入');
  const cancel = h('button', { class: 'btn' }, '取消');
  cancel.addEventListener('click', () => m.close());
  save.addEventListener('click', async () => {
    const values = {};
    for (const [name, ui] of inputs) {
      const kind = ui.mode.value;
      if (kind === 'default') continue; // omit the column so MySQL computes it
      values[name] = kind === 'null' ? null : ui.input.value;
    }
    try {
      save.disabled = true;
      const res = await withTabSession(tab, (sid) => apiPost('/api/rows/insert', { session: sid, database: tab.db, table: tab.table, values }), { confirmRetry: true });
      toast('已插入 1 行' + (res.insertId ? '（id=' + res.insertId + '）' : ''), 'ok');
      m.close();
      loadTableRows(tab);
    } catch (err) {
      toast(err.message, 'err', 6000);
      save.disabled = false;
    }
  });
  m.footer.append(h('span', { class: 'spacer' }), cancel, save);
  setTimeout(() => form.querySelector('input')?.focus(), 50);
}

function xlsxExportDialog({ title, sql, onConfirm }) {
  const include = h('input', { type: 'checkbox' });
  const body = h('div', {},
    h('p', { class: 'modal-msg' }, 'The first sheet contains column headers and data. DATETIME/TIMESTAMP/DATE/TIME values are written as text.'),
    sql ? h('pre', { class: 'sql-preview' }, sql) : null,
    h('label', { class: 'check', style: { marginTop: '12px' } }, include, h('span', {}, 'Also export the query SQL to a separate sheet')),
  );
  const m = openModal({ title, body, wide: true });
  const run = h('button', { class: 'btn primary' }, 'Export');
  run.addEventListener('click', () => { m.close(); onConfirm(include.checked); });
  m.footer.append(h('span', { class: 'spacer' }), h('button', { class: 'btn', onClick: () => m.close() }, '取消'), run);
}

async function postXLSX(payload, filename) {
  const res = await fetch('/api/export/xlsx', {
    method: 'POST',
    headers: { 'X-NavMini-Token': TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).error || msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  downloadBlob(await res.blob(), filename);
}

async function exportTableXLSX(tab) {
  const sid = await ensureTabSession(tab);
  xlsxExportDialog({
    title: '导出 Excel',
    sql: `SELECT * FROM \`${tab.db}\`.\`${tab.table}\``,
    onConfirm: async (includeSQL) => {
      try {
        await postXLSX({
          kind: 'table', session: sid, database: tab.db, table: tab.table,
          orderBy: tab.order, filters: tab.filters, includeSQL,
        }, `${tab.db}.${tab.table}.xlsx`);
        toast('已导出 Excel', 'ok');
      } catch (err) { toast(err.message, 'err', 6000); }
    },
  });
}

function exportQueryXLSX(tab, entry) {
  if (!entry || !entry.rs) return;
  const rs = entry.rs;
  const sql = rs.statement || tab.sql;
  if (!sql || !sql.trim()) { toast('没有可导出的 SQL', 'warn'); return; }
  xlsxExportDialog({
    title: '导出 Excel（全部结果）',
    sql,
    onConfirm: async (includeSQL) => {
      try {
        // Export re-runs the statement on the server: the grid only holds the
        // current page, and exporting that page would silently drop rows.
        const sid = await ensureTabSession(tab);
        await postXLSX({
          kind: 'query', session: sid, database: tab.db, sql, includeSQL,
        }, `query-${rs.index || 1}.xlsx`);
        toast('已导出全部结果', 'ok');
      } catch (err) { toast(err.message, 'err', 6000); }
    },
  });
}

async function openImportWizard(tab, preset = null) {
  if (!tab || tab.kind !== 'table') return;
  let upload = null;
  let preview = null;
  let mapping = {};
  let headerRow = 1;
  let sheet = '';
  let busy = false;

  const fileInput = h('input', { type: 'file', accept: '.xlsx,.xlsm', style: { display: 'none' } });
  const fileBtn = h('button', { class: 'btn sm' }, '选择 Excel 文件');
  const fileName = h('span', { class: 'faint', style: { fontSize: '11px' } }, 'No file selected');
  const sheetSel = h('select', { class: 'input', disabled: true });
  const headerInput = h('input', { class: 'input', type: 'number', min: 1, value: 1, style: { width: '90px' } });
  const loadBtn = h('button', { class: 'btn sm', disabled: true }, '加载表头 / 预览');
  const status = h('div', { class: 'faint', style: { fontSize: '11px', padding: '4px 0' } });
  const mappingHost = h('div', { class: 'import-mapping' });
  const importBtn = h('button', { class: 'btn primary', disabled: true }, '开始导入');

  const m = openModal({ title: '导入 Excel', subtitle: `${tab.db}.${tab.table}`, body: h('div', {},
    h('div', { class: 'row gap-8', style: { marginBottom: '10px' } }, fileBtn, fileName, fileInput),
    h('div', { class: 'form-grid' },
      field('工作表', sheetSel),
      field('表头行', headerInput),
    ),
    h('div', { class: 'row gap-8', style: { margin: '4px 0 10px' } }, loadBtn, status),
    mappingHost,
  ), wide: true });
  m.footer.append(h('span', { class: 'spacer' }), h('button', { class: 'btn', onClick: () => m.close() }, '取消'), importBtn);

  const renderMapping = () => {
    mappingHost.innerHTML = '';
    if (!preview) return;
    if (!preview.headers.length) {
      mappingHost.append(h('div', { class: 'empty-state compact' }, h('h3', {}, '未读取到表头')));
      return;
    }
    const cols = preview.columns || [];
    const table = h('table', { class: 'mtable import-table' },
      h('thead', {}, h('tr', {},
        h('th', {}, '源表头'), h('th', {}, '预览'), h('th', {}, '目标列'),
      )));
    const tbody = h('tbody');
    preview.headers.forEach((header, i) => {
      const sample = (preview.preview || []).map((r) => r[i]).filter((v) => v !== undefined && v !== '').slice(0, 2).join(' / ');
      const sel = h('select', { class: 'input' }, h('option', { value: '' }, '— 跳过 —'));
      for (const c of cols) {
        const opt = h('option', { value: c.name }, `${c.name}  ·  ${c.columnType || c.dataType || ''}${c.nullable ? '' : ' · required'}`);
        if (c.generated) opt.disabled = true;
        sel.append(opt);
      }
      sel.value = mapping[String(i)] || '';
      sel.addEventListener('change', () => {
        if (sel.value) mapping[String(i)] = sel.value;
        else delete mapping[String(i)];
        importBtn.disabled = busy || !Object.keys(mapping).length;
      });
      tbody.append(h('tr', {},
        h('td', {}, h('span', { class: 'mono' }, header || `Column ${i + 1}`)),
        h('td', { class: 'faint', style: { maxWidth: '240px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: sample }, sample || '—'),
        h('td', {}, sel),
      ));
    });
    table.append(tbody);
    mappingHost.append(table);
    importBtn.disabled = busy || !Object.keys(mapping).length;
  };

  const loadPreview = async () => {
    if (!upload || !sheet) return;
    busy = true; loadBtn.disabled = true; status.textContent = '读取中…';
    try {
      const sid = await ensureTabSession(tab);
      preview = await apiPost('/api/import/preview', {
        uploadId: upload.uploadId, sheet, headerRow: Number(headerInput.value) || 1,
        session: sid, database: tab.db, table: tab.table,
      });
      mapping = Object.assign({}, preview.mapping || {});
      renderMapping();
      status.textContent = `${preview.rowCount || 0} rows · ${preview.headers.length} columns`;
    } catch (err) { status.textContent = ''; toast(err.message, 'err', 6000); }
    finally { busy = false; loadBtn.disabled = false; importBtn.disabled = !Object.keys(mapping).length; }
  };

  fileBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    fileName.textContent = `${file.name} · ${formatBytes(file.size)}`;
    const fd = new FormData();
    fd.append('file', file);
    try {
      const res = await fetch('/api/import/upload', { method: 'POST', headers: { 'X-NavMini-Token': TOKEN }, body: fd });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      upload = data;
      sheetSel.innerHTML = '';
      for (const sh of data.sheets || []) {
        sheetSel.append(h('option', { value: sh.name }, `${sh.name}${sh.rows ? ` (${sh.rows} rows)` : ''}`));
      }
      sheet = data.sheets?.[0]?.name || '';
      sheetSel.disabled = false;
      loadBtn.disabled = false;
      await loadPreview();
    } catch (err) { toast(err.message, 'err', 7000); }
  });
  sheetSel.addEventListener('change', () => { sheet = sheetSel.value; preview = null; mapping = {}; renderMapping(); });
  loadBtn.addEventListener('click', loadPreview);
  importBtn.addEventListener('click', async () => {
    if (busy || !upload || !Object.keys(mapping).length) return;
    busy = true; importBtn.disabled = true; const old = importBtn.textContent; importBtn.textContent = '导入中…';
    try {
      const sid = await ensureTabSession(tab);
      const res = await apiPost('/api/import/execute', {
        uploadId: upload.uploadId, sheet, headerRow: Number(headerInput.value) || 1,
        session: sid, database: tab.db, table: tab.table, mapping,
      });
      toast(`已导入 ${res.inserted} 行（扫描 ${res.scanned}，${formatMs(res.durationMs)}）`, 'ok', 6000);
      m.close();
      loadTableRows(tab);
    } catch (err) { toast(err.message, 'err', 8000); }
    finally { busy = false; importBtn.disabled = false; importBtn.textContent = old; }
  });

  if (preset && preset.uploadId) {
    upload = { uploadId: preset.uploadId, filename: preset.name || 'attachment.xlsx', sheets: preset.sheets || [] };
    fileName.textContent = preset.name || 'attachment';
    sheetSel.innerHTML = '';
    for (const sh of upload.sheets) {
      sheetSel.append(h('option', { value: sh.name }, `${sh.name}${sh.rows ? ` (${sh.rows} rows)` : ''}`));
    }
    sheet = preset.sheet || upload.sheets[0]?.name || '';
    if (sheet) sheetSel.value = sheet;
    sheetSel.disabled = false;
    loadBtn.disabled = false;
    setTimeout(loadPreview, 30);
  }
}

async function exportTable(tab) {
  try {
    const sid = await ensureTabSession(tab);
    const res = await fetch('/api/export', {
      method: 'POST',
      headers: { 'X-NavMini-Token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session: sid, database: tab.db, table: tab.table,
        orderBy: tab.order, filters: tab.filters,
      }),
    });
    if (!res.ok) {
      let msg = res.statusText;
      try { msg = (await res.json()).error || msg; } catch { /* ignore */ }
      throw new Error(msg);
    }
    const blob = await res.blob();
    downloadBlob(blob, `${tab.db}.${tab.table}.csv`);
    toast('已导出 CSV', 'ok');
  } catch (err) {
    toast(err.message, 'err', 6000);
  }
}

function renderTableStructure(tab) {
  const d = tab.detail;
  if (!d) {
    tab.contentEl.append(h('div', { class: 'loading-row' }, h('span', { class: 'spinner' }), '加载表结构…'));
    return;
  }
  if (tab.structureEditing) { renderStructureEditor(tab); return; }
  const wrap = h('div', { class: 'struct' });
  if (d.type === 'TABLE') {
    wrap.append(h('div', { class: 'struct-actions' },
      h('button', { class: 'btn sm primary', html: icon('pencil') + '<span>编辑结构</span>', onClick: () => startStructureEdit(tab) })));
  }
  const info = h('div', { class: 'kv-grid' });
  const kv = (k, v) => h('div', { class: 'kv-row' }, h('span', { class: 'k' }, k), h('span', { class: 'v' }, v ?? '—'));
  info.append(
    kv('数据库', d.database), kv('类型', d.type), kv('引擎', d.engine || '—'),
    kv('估算行数', formatNumber(d.rows)), kv('数据长度', formatBytes(d.dataLength)),
    kv('索引长度', formatBytes(d.indexLength)), kv('主键', (d.primaryKey || []).join(', ') || '—'),
    kv('注释', d.comment || '—'),
  );
  wrap.append(h('h4', {}, '表信息'), info);

  const colTable = h('table', { class: 'struct-table' });
  colTable.innerHTML = `<thead><tr>
    <th>#</th><th>列名</th><th>类型</th><th>NULL</th><th>默认</th><th>键</th><th>额外</th><th>注释</th>
  </tr></thead><tbody>${d.columns.map((c) => `<tr>
    <td class="dim">${c.position}</td>
    <td class="col-name">${escapeHtml(c.name)}</td>
    <td class="type">${escapeHtml(c.columnType)}</td>
    <td>${c.nullable ? 'YES' : '<span class="dim">NO</span>'}</td>
    <td class="dim">${c.default === null || c.default === undefined ? '<i>NULL</i>' : escapeHtml(String(c.default))}</td>
    <td>${c.primaryKey ? '<span class="pill pk">PK</span>' : ''}${c.key && !c.primaryKey ? escapeHtml(c.key) : ''}</td>
    <td class="dim">${escapeHtml(c.extra || '')}</td>
    <td class="dim">${escapeHtml(c.comment || '')}</td>
  </tr>`).join('')}</tbody>`;
  wrap.append(h('h4', {}, `列 · ${d.columns.length}`), colTable);

  if (d.indexes?.length) {
    const idxTable = h('table', { class: 'struct-table' });
    idxTable.innerHTML = `<thead><tr><th>索引</th><th>唯一</th><th>类型</th><th>列</th></tr></thead><tbody>${d.indexes.map((i) => `<tr>
      <td class="col-name">${escapeHtml(i.name)}</td><td>${i.unique ? '是' : '否'}</td>
      <td class="dim">${escapeHtml(i.type || '')}</td><td class="mono">${escapeHtml(i.columns.join(', '))}</td>
    </tr>`).join('')}</tbody>`;
    wrap.append(h('h4', {}, `索引 · ${d.indexes.length}`), idxTable);
  }

  if (d.foreignKeys?.length) {
    const fkTable = h('table', { class: 'struct-table' });
    fkTable.innerHTML = `<thead><tr><th>外键</th><th>列</th><th>引用</th><th>更新</th><th>删除</th></tr></thead><tbody>${d.foreignKeys.map((f) => `<tr>
      <td class="col-name">${escapeHtml(f.name)}</td><td>${escapeHtml(f.column)}</td>
      <td class="mono">${escapeHtml(f.refSchema + '.' + f.refTable + '.' + f.refColumn)}</td>
      <td class="dim">${escapeHtml(f.onUpdate || '')}</td><td class="dim">${escapeHtml(f.onDelete || '')}</td>
    </tr>`).join('')}</tbody>`;
    wrap.append(h('h4', {}, `外键 · ${d.foreignKeys.length}`), fkTable);
  }
  tab.contentEl.append(wrap);
}

function startStructureEdit(tab) {
  const d = tab.detail;
  if (!d) return;
  tab.structureDraft = d.columns.map((c) => ({
    isNew: false, original: c.name, name: c.name, columnType: c.columnType,
    nullable: c.nullable, defaultNull: c.default === null || c.default === undefined,
    defaultValue: c.default ?? '', comment: c.comment || '', extra: c.extra || '', generated: !!c.generated,
  }));
  tab.structureEditing = true;
  renderTableContent(tab);
}

function renderStructureEditor(tab) {
  const d = tab.detail;
  const draft = tab.structureDraft || [];
  const wrap = h('div', { class: 'struct struct-edit' });
  const save = h('button', { class: 'btn sm primary', html: icon('save') + '<span>保存结构</span>' });
  const cancel = h('button', { class: 'btn sm', onClick: () => { tab.structureEditing = false; tab.structureDraft = []; renderTableContent(tab); } }, '取消');
  const add = h('button', { class: 'btn sm', html: icon('plus') + '<span>添加字段</span>' });
  wrap.append(h('div', { class: 'struct-actions' }, save, add, cancel,
    h('span', { class: 'faint', style: { fontSize: '11px' } }, '已有字段的名称不可修改；可修改类型、NULL、默认值、注释，或删除/新增字段。')));
  if (!draft.length) wrap.append(h('div', { class: 'empty-state compact' }, h('h3', {}, '没有字段'), h('p', {}, '点击「添加字段」。')));
  const table = h('table', { class: 'struct-table struct-edit-table' });
  const thead = h('thead', {}, h('tr', {},
    h('th', {}, '列名'), h('th', {}, '类型'), h('th', {}, 'NULL'), h('th', {}, '默认值'),
    h('th', {}, '额外'), h('th', {}, '注释'), h('th', {}, '')));
  const tbody = h('tbody');
  const typeListId = 'struct-types-' + tab.id;
  const typeList = h('datalist', { id: typeListId },
    ...['int', 'bigint', 'tinyint(1)', 'varchar(255)', 'char(32)', 'text', 'mediumtext', 'longtext',
      'decimal(10,2)', 'double', 'datetime', 'timestamp', 'date', 'time', 'json', 'blob'].map((t) => h('option', { value: t })));
  const redraw = () => { tab.structureDraft = draft; renderTableContent(tab); };
  for (const row of draft) {
    const nameInput = h('input', { class: 'input struct-input', value: row.name, disabled: !row.isNew, placeholder: '字段名' });
    nameInput.addEventListener('input', () => { row.name = nameInput.value; });
    const typeInput = h('input', { class: 'input struct-input', list: typeListId, value: row.columnType, disabled: row.generated, placeholder: 'varchar(255)' });
    typeInput.addEventListener('input', () => { row.columnType = typeInput.value; });
    const nullBox = h('input', { type: 'checkbox' });
    nullBox.checked = row.nullable; nullBox.disabled = row.generated;
    nullBox.addEventListener('change', () => { row.nullable = nullBox.checked; });
    const defNull = h('input', { type: 'checkbox' });
    defNull.checked = row.defaultNull; defNull.disabled = row.generated;
    const defInput = h('input', { class: 'input struct-input', value: row.defaultValue, disabled: row.defaultNull || row.generated, placeholder: row.defaultNull ? 'NULL' : '' });
    defNull.addEventListener('change', () => { row.defaultNull = defNull.checked; defInput.disabled = row.defaultNull || row.generated; });
    defInput.addEventListener('input', () => { row.defaultValue = defInput.value; });
    const commentInput = h('input', { class: 'input struct-input', value: row.comment, disabled: row.generated, placeholder: '注释' });
    commentInput.addEventListener('input', () => { row.comment = commentInput.value; });
    const remove = h('button', { class: 'btn ghost sm icon', title: '删除字段', html: icon('trash'), onClick: () => {
      tab.structureDraft = draft.filter((x) => x !== row);
      redraw();
    } });
    tbody.append(h('tr', {},
      h('td', {}, nameInput),
      h('td', {}, typeInput),
      h('td', {}, nullBox),
      h('td', {}, h('div', { class: 'struct-default' }, defNull, defInput)),
      h('td', { class: 'dim' }, row.extra || (row.isNew ? '新增' : '—')),
      h('td', {}, commentInput),
      h('td', {}, remove),
    ));
  }
  table.append(thead, tbody);
  wrap.append(typeList, table);
  add.addEventListener('click', () => {
    tab.structureDraft = [...draft, { isNew: true, original: '', name: '', columnType: 'varchar(255)', nullable: true, defaultNull: true, defaultValue: '', comment: '', extra: '', generated: false }];
    renderTableContent(tab);
  });
  save.addEventListener('click', async () => {
    const cols = tab.structureDraft.map((r) => ({
      name: String(r.name || '').trim(), columnType: String(r.columnType || '').trim(),
      nullable: !!r.nullable, default: r.defaultNull ? null : String(r.defaultValue ?? ''),
      comment: String(r.comment || ''),
    }));
    if (cols.some((c) => !c.name)) { toast('字段名不能为空', 'warn'); return; }
    if (new Set(cols.map((c) => c.name)).size !== cols.length) { toast('字段名不能重复', 'warn'); return; }
    const removed = (d.columns || []).map((c) => c.name).filter((n) => !cols.some((c) => c.name === n));
    if (removed.length) {
      const ok = await confirmDialog({
        title: '删除字段',
        message: `保存后将删除字段：<code>${escapeHtml(removed.join(', '))}</code>。此操作会丢失这些列的数据，确定继续？`,
        confirmText: '删除并保存', danger: true,
      });
      if (!ok) return;
    }
    save.disabled = true;
    try {
      await withTabSession(tab, (sid) => apiPost('/api/table/columns', {
        session: sid, database: tab.db, table: tab.table, columns: cols,
      }), { confirmRetry: true });
      S.tableDetails.delete(tableCacheKey(tab.connId, tab.db, tab.table));
      tab.detail = null;
      tab.structureEditing = false;
      tab.structureDraft = [];
      tab.filters = [];
      tab.order = [];
      tab.sortCleared = false;
      tab.page = 0;
      toast('表结构已更新', 'ok');
      await loadTableDetail(tab);
      loadTableRows(tab);
    } catch (err) { toast(err.message, 'err', 8000); save.disabled = false; }
  });
  tab.contentEl.append(wrap);
}

function renderTableDDL(tab) {
  const d = tab.detail;
  if (!d) {
    tab.contentEl.append(h('div', { class: 'loading-row' }, h('span', { class: 'spinner' }), '加载 DDL…'));
    return;
  }
  if (!d.ddl) {
    tab.contentEl.append(h('div', { class: 'empty-state compact' }, h('h3', {}, '无法读取 DDL'), h('p', {}, '当前账号可能没有 SHOW CREATE 权限。')));
    return;
  }
  const wrap = h('div', { class: 'ddl-wrap' });
  const actions = h('div', { class: 'ddl-actions' },
    h('button', { class: 'btn sm', html: icon('copy') + '<span>复制</span>', onClick: () => copyText(d.ddl) }),
    h('button', { class: 'btn sm', html: icon('download') + '<span>下载 .sql</span>', onClick: () => downloadText(d.ddl, `${tab.db}.${tab.table}.sql`, 'text/plain;charset=utf-8') }),
    h('button', { class: 'btn sm', html: icon('terminal') + '<span>在查询中打开</span>', onClick: () => openQuery(tab.connId, tab.db, d.ddl) }),
  );
  wrap.append(actions, h('pre', { class: 'ddl' }, d.ddl));
  tab.contentEl.append(wrap);
}

/* ------------------------------------------------------------------ */
/* monitor                                                            */
/* ------------------------------------------------------------------ */

function openMonitor() {
  const tab0 = activeTab();
  const connId = tab0?.connId || S.connections[0]?.id;
  if (!connId) { toast('请先新建一个连接', 'warn'); openConnectionDialog(); return; }
  const existing = S.tabs.find((t) => t.kind === 'monitor' && t.connId === connId);
  if (existing) { activateTab(existing.id); return existing; }
  const tab = addTab('monitor', { connId, title: '服务器监控' });
  buildMonitorTab(tab);
  return tab;
}

function buildMonitorTab(tab) {
  const conn = connById(tab.connId);
  const root = h('div', { class: 'monitor' });
  const interval = h('select', { title: '自动刷新间隔' },
    h('option', { value: '0' }, '关闭自动刷新'),
    h('option', { value: '5000' }, '每 5 秒刷新'),
    h('option', { value: '15000' }, '每 15 秒刷新'));
  interval.value = '5000';
  const refreshBtn = h('button', { class: 'btn sm', html: icon('refresh') + '<span>刷新</span>' });
  const cards = h('div', { class: 'monitor-cards' });
  const notice = h('div', { class: 'faint', style: { display: 'none', margin: '0 12px 8px' } });
  const procPanel = h('div', { class: 'panel' });
  const statusPanel = h('div', { class: 'panel' });
  const varPanel = h('div', { class: 'panel' });
  root.append(
    h('div', { class: 'monitor-head' },
      h('h2', {}, '服务器监控'),
      h('span', { class: 'conn-chip' }, h('span', { class: 'dot' }), conn?.name || 'MySQL'),
      h('span', { class: 'flex-1' }),
      interval,
      refreshBtn,
    ),
    notice, cards, procPanel, statusPanel, varPanel,
  );
  tab.el.append(root);

  const load = async () => {
    // Polling a hidden tab only wastes a connection and CPU.
    if (document.hidden) return;
    try {
      const sid = await ensureTabSession(tab);
      const [proc, status] = await Promise.all([
        apiGet('/api/processlist?session=' + encodeURIComponent(sid)),
        apiGet('/api/status?session=' + encodeURIComponent(sid)),
      ]);
      renderMonitor(tab, proc, status, cards, procPanel, statusPanel, varPanel, notice);
    } catch (err) {
      toast(err.message, 'err', 6000);
    }
  };
  tab.reload = load;
  refreshBtn.addEventListener('click', load);
  let timer = null;
  const setTimer = () => {
    clearInterval(timer);
    const ms = Number(interval.value) || 0;
    timer = ms > 0 ? setInterval(load, ms) : null;
  };
  interval.addEventListener('change', setTimer);
  const onVisible = () => { if (!document.hidden) load(); };
  document.addEventListener('visibilitychange', onVisible);
  tab.dispose = () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisible);
  };
  setTimer();
  load();
}

function renderMonitor(tab, proc, status, cards, procPanel, statusPanel, varPanel, notice) {
  const isArray = Array.isArray(proc);
  const list = isArray ? proc : (proc?.processes || []);
  const limited = !isArray && !!proc?.limited;
  const reason = (!isArray && proc?.reason) || status?.reason || '';
  if (notice) {
    const text = limited ? reason : (status?.limited ? (status.reason || '已降级为会话级状态') : '');
    notice.textContent = text;
    notice.style.display = text ? '' : 'none';
  }
  const map = Object.fromEntries((status.status || []).map((s) => [s.name, s.value]));
  const num = (k) => Number(map[k] || 0);

  // Instant QPS from the delta between two polls; the lifetime average is kept
  // as a separate label instead of pretending it is a rate.
  const now = Date.now();
  const prev = tab._qps;
  let qps = status.uptime ? status.queries / status.uptime : 0;
  let qpsLabel = '平均';
  if (prev && now > prev.at && status.queries >= prev.queries) {
    const dt = (now - prev.at) / 1000;
    if (dt > 0.5) {
      qps = (status.queries - prev.queries) / dt;
      qpsLabel = '瞬时';
    }
  }
  tab._qps = { queries: status.queries, at: now };

  const hit = num('Innodb_buffer_pool_read_requests') > 0
    ? (1 - num('Innodb_buffer_pool_reads') / num('Innodb_buffer_pool_read_requests')) * 100
    : 0;
  const uptime = formatUptime(status.uptime);
  cards.innerHTML = '';
  const metric = (label, value, sub) => h('div', { class: 'metric' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), sub ? h('div', { class: 'sub' }, sub) : null);
  cards.append(
    metric('连接数', formatNumber(num('Threads_connected')), `运行中 ${formatNumber(num('Threads_running'))}`),
    metric('查询/秒', qps.toFixed(1), `${qpsLabel} · 累计 ${formatNumber(status.queries)}`),
    metric('运行时间', uptime, `版本 ${tab.server?.version || '—'}`),
    metric('慢查询', formatNumber(num('Slow_queries')), 'Slow_queries'),
    metric('缓冲池命中', hit.toFixed(1) + '%', 'InnoDB buffer pool'),
    metric('流量', formatBytes(num('Bytes_received') + num('Bytes_sent')), `接收 ${formatBytes(num('Bytes_received'))}`),
  );

  // Keyed update: rebuild only changed cells so scroll position and selection
  // survive a 5s refresh.
  let pt = procPanel.querySelector('table.mtable');
  if (!pt) {
    procPanel.innerHTML = '';
    procPanel.append(h('div', { class: 'panel-head' }, h('span', {}, '进程列表'), h('span', { class: 'spacer' }), h('span', { class: 'proc-count faint' })));
    pt = h('table', { class: 'mtable' });
    pt.innerHTML = '<thead><tr><th>Id</th><th>用户</th><th>主机</th><th>数据库</th><th>命令</th><th class="num">时间</th><th>状态</th><th>SQL</th><th></th></tr></thead>';
    pt.append(h('tbody'));
    procPanel.append(pt);
    // Table headers are built with innerHTML, so translate them explicitly.
    translateTree(pt);
  }
  const countEl = procPanel.querySelector('.proc-count');
  if (countEl) countEl.textContent = `${list.length}`;
  renderProcessRows(tab, pt.querySelector('tbody'), list, limited);

  statusPanel.innerHTML = '';
  statusPanel.append(h('div', { class: 'panel-head' }, '状态变量', h('span', { class: 'spacer' }), h('span', {}, status.limited ? 'SESSION STATUS' : 'GLOBAL STATUS')));
  const sg = h('div', { class: 'kv-grid', style: { padding: '10px 12px' } });
  for (const s of status.status || []) sg.append(h('div', { class: 'kv-row' }, h('span', { class: 'k' }, s.name), h('span', { class: 'v' }, s.value)));
  statusPanel.append(sg);

  varPanel.innerHTML = '';
  varPanel.append(h('div', { class: 'panel-head' }, '服务器变量', h('span', { class: 'spacer' }), h('span', {}, 'SHOW VARIABLES')));
  const vg = h('div', { class: 'kv-grid', style: { padding: '10px 12px' } });
  for (const v of status.variables || []) vg.append(h('div', { class: 'kv-row' }, h('span', { class: 'k' }, v.name), h('span', { class: 'v', title: v.value }, v.value)));
  varPanel.append(vg);
}

function renderProcessRows(tab, tbody, list, limited) {
  if (!tbody) return;
  const rows = tab._procRows || (tab._procRows = new Map());
  const seen = new Set();
  for (const p of list) {
    seen.add(p.id);
    let tr = rows.get(p.id);
    if (!tr) {
      tr = document.createElement('tr');
      tr.innerHTML = '<td class="mono"></td><td></td><td class="mono"></td><td></td><td></td><td class="num"></td><td class="dim"></td><td class="sql"></td><td></td>';
      rows.set(p.id, tr);
      tbody.append(tr);
    }
    const cells = tr.children;
    const set = (i, text, title) => {
      if (cells[i].textContent !== text) cells[i].textContent = text;
      if (title !== undefined && cells[i].title !== title) cells[i].title = title;
    };
    set(0, String(p.id));
    set(1, p.user || '');
    set(2, p.host || '');
    set(3, p.db || '');
    set(4, p.command || '');
    set(5, `${p.time}s`);
    set(6, p.state || '');
    set(7, p.info || '', p.info || '');
    let btn = cells[8].firstElementChild;
    if (!btn) {
      btn = h('button', { class: 'btn ghost sm' }, '终止');
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.kill);
        const ok = await confirmDialog({ title: '终止连接', message: `确定终止连接 <code>${id}</code>？`, confirmText: '终止', danger: true });
        if (!ok) return;
        try {
          await withTabSession(tab, (sid) => apiPost('/api/processlist/kill', { session: sid, id }), { confirmRetry: true });
          toast('已发送 KILL', 'ok');
          if (tab.reload) tab.reload();
        } catch (err) { toast(err.message, 'err', 5000); }
      });
      cells[8].append(btn);
    }
    btn.dataset.kill = String(p.id);
    btn.disabled = !!p.self || limited;
    btn.title = p.self ? '当前会话，不能终止' : (limited ? '缺少 PROCESS 权限' : '终止连接');
  }
  for (const [id, tr] of rows) {
    if (!seen.has(id)) {
      tr.remove();
      rows.delete(id);
    }
  }
}

function buildMonitorTabRefresh(tab) {
  if (typeof tab.reload === 'function') tab.reload();
}

function formatUptime(sec) {
  sec = Number(sec) || 0;
  const d = Math.floor(sec / 86400);
  const hh = Math.floor((sec % 86400) / 3600);
  const mm = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d} 天 ${hh} 时`;
  if (hh > 0) return `${hh} 时 ${mm} 分`;
  return `${mm} 分`;
}

/* ------------------------------------------------------------------ */
/* connection dialog                                                  */
/* ------------------------------------------------------------------ */

async function openExportConnections() {
  if (!S.connections.length) { toast('还没有可导出的连接', 'warn', 2500); return; }
  const selected = new Set(S.connections.map((c) => c.id));
  const list = h('div', { class: 'export-conn-list' });
  for (const c of S.connections) {
    const cb = h('input', { type: 'checkbox', checked: true });
    cb.value = c.id;
    cb.addEventListener('change', () => { if (cb.checked) selected.add(c.id); else selected.delete(c.id); });
    list.append(h('label', { class: 'check' }, cb, h('span', {}, `${c.name} · ${c.user}@${c.host}:${c.port}`)));
  }
  const include = h('input', { type: 'checkbox' });
  const m = openModal({ title: '导出连接 (.ncx)', subtitle: 'NavMini / MySQL', body: h('div', {},
    h('p', { class: 'modal-msg' }, '选择要导出的连接。导出文件可用于其他兼容客户端；默认不包含密码。'),
    list,
    h('label', { class: 'check', style: { marginTop: '12px' } }, include, h('span', {}, '包含密码（AES-128-CBC 加密）')),
    h('p', { class: 'hint' }, '包含密码的文件应按敏感凭据保管。'),
  ), wide: true });
  const run = h('button', { class: 'btn primary' }, '导出 .ncx');
  run.addEventListener('click', async () => {
    if (!selected.size) { toast('至少选择一个连接', 'warn'); return; }
    run.disabled = true;
    try {
      const res = await fetch('/api/connections/export-ncx', {
        method: 'POST',
        headers: { 'X-NavMini-Token': TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [...selected], includePassword: include.checked }),
      });
      if (!res.ok) {
        let msg = res.statusText;
        try { msg = (await res.json()).error || msg; } catch { /* ignore */ }
        throw new Error(msg);
      }
      downloadBlob(await res.blob(), 'navmini-connections.ncx');
      toast('已导出 .ncx', 'ok');
      m.close();
    } catch (err) { toast(err.message, 'err', 7000); }
    finally { run.disabled = false; }
  });
  m.footer.append(h('span', { class: 'spacer' }), h('button', { class: 'btn', onClick: () => m.close() }, '取消'), run);
}

function openConnectionDialog(conn = null) {
  const editing = !!conn;
  const draft = conn ? JSON.parse(JSON.stringify(conn)) : {
    id: '', name: '', group: '', color: '#33c9a4', host: '127.0.0.1', port: 3306, user: 'root',
    database: '', charset: 'utf8mb4', sslMode: 'preferred', timeout: 10, remark: '',
    ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '', hasPassword: false },
  };
  draft.ssh = draft.ssh || { enabled: false, port: 22, auth: 'password', keyPath: '' };

  const name = h('input', { class: 'input', value: draft.name, placeholder: '例如：本地开发库' });
  const group = h('input', { class: 'input', value: draft.group, placeholder: '可选分组' });
  const host = h('input', { class: 'input', value: draft.host });
  const port = h('input', { class: 'input', type: 'number', value: draft.port });
  const user = h('input', { class: 'input', value: draft.user });
  const password = h('input', { class: 'input', type: 'password', placeholder: draft.hasPassword ? '已保存，留空保持不变' : '密码' });
  const database = h('input', { class: 'input', value: draft.database, placeholder: '可选，点击「加载数据库」后选择，也可手动输入', list: 'conn-database-list' });
  const dbOptions = h('datalist', { id: 'conn-database-list' });
  const dbLoadBtn = h('button', { class: 'btn sm', type: 'button', title: '读取此连接可访问的数据库列表' }, '加载数据库');
  const dbHint = h('div', { class: 'hint', style: { marginTop: '5px' } }, '可手动输入，或点击「加载数据库」后选择');
  const charset = h('input', { class: 'input', value: draft.charset || 'utf8mb4' });
  const sslMode = h('select', { class: 'input' },
    h('option', { value: 'preferred' }, 'Preferred（优先 TLS）'),
    h('option', { value: 'required' }, 'Required（强制 TLS）'),
    h('option', { value: 'skip-verify' }, 'Skip Verify（不校验证书）'),
    h('option', { value: 'disabled' }, 'Disabled（不使用 TLS）'));
  sslMode.value = draft.sslMode || 'preferred';
  const timeout = h('input', { class: 'input', type: 'number', value: draft.timeout || 10 });
  const remark = h('textarea', { class: 'input', rows: 2, placeholder: '备注' });
  remark.value = draft.remark || '';

  const form = h('div');
  form.append(dbOptions);
  form.append(h('div', { class: 'form-grid' },
    field('连接名称', name),
    field('分组', group),
    field('主机', host),
    field('端口', port),
    field('用户名', user),
    field('密码', password),
    h('div', { class: 'field' }, h('label', {}, '默认数据库'), h('div', { class: 'row gap-8' }, database, dbLoadBtn), dbHint),
    field('字符集', charset),
    field('SSL 模式', sslMode),
    field('连接超时（秒）', timeout),
    h('div', { class: 'field span2' }, h('label', {}, '备注'), remark),
  ));

  // color row
  const colors = ['#33c9a4', '#6aa9ff', '#f0a35e', '#c792ea', '#f06a6a', '#8bd49c'];
  let chosenColor = draft.color || colors[0];
  const swatches = h('div', { class: 'color-swatches' });
  for (const c of colors) {
    const sw = h('span', { class: 'color-swatch' + (c === chosenColor ? ' active' : ''), style: { background: c }, title: c });
    sw.addEventListener('click', () => {
      chosenColor = c;
      swatches.querySelectorAll('.color-swatch').forEach((el) => el.classList.toggle('active', el === sw));
    });
    swatches.append(sw);
  }
  form.append(h('div', { class: 'field' }, h('label', {}, '标识颜色'), swatches));

  // SSH
  const sshEnabled = h('input', { type: 'checkbox', checked: !!draft.ssh.enabled });
  const sshBody = h('div');
  const sshHost = h('input', { class: 'input', value: draft.ssh.host || '', placeholder: 'ssh.example.com' });
  const sshPort = h('input', { class: 'input', type: 'number', value: draft.ssh.port || 22 });
  const sshUser = h('input', { class: 'input', value: draft.ssh.user || '' });
  const sshAuth = h('select', { class: 'input' },
    h('option', { value: 'password' }, '密码'),
    h('option', { value: 'key' }, '私钥文件'),
    h('option', { value: 'agent' }, 'ssh-agent'));
  sshAuth.value = draft.ssh.auth || 'password';
  const sshPassword = h('input', { class: 'input', type: 'password', placeholder: draft.ssh.hasPassword ? '已保存，留空保持不变' : 'SSH 登录密码' });
  const sshKey = h('input', { class: 'input', value: draft.ssh.keyPath || '', placeholder: '~/.ssh/id_ed25519' });
  // The key passphrase is separate from the login password and saved encrypted.
  const sshPassphrase = h('input', { class: 'input', type: 'password', placeholder: draft.ssh.hasPassphrase ? '已保存，留空保持不变' : '私钥口令（可选）' });
  const clearSSH = h('input', { type: 'checkbox' });
  const ignoreHostKey = h('input', { type: 'checkbox', checked: !!draft.ssh.ignoreHostKey });
  const sshPassField = h('div', { class: 'field' }, h('label', {}, 'SSH 密码'), sshPassword);
  const sshKeyField = h('div', { class: 'field' }, h('label', {}, '私钥路径'), sshKey);
  const sshPhraseField = h('div', { class: 'field' }, h('label', {}, '私钥口令'), sshPassphrase);
  const applyAuth = () => {
    sshPassField.classList.toggle('hidden', sshAuth.value === 'agent' || sshAuth.value === 'key');
    sshKeyField.classList.toggle('hidden', sshAuth.value !== 'key');
    sshPhraseField.classList.toggle('hidden', sshAuth.value !== 'key');
  };
  sshAuth.addEventListener('change', applyAuth);
  applyAuth();
  sshBody.append(h('div', { class: 'form-grid' },
    field('SSH 主机', sshHost),
    field('SSH 端口', sshPort),
    field('SSH 用户', sshUser),
    field('认证方式', sshAuth),
    sshPassField,
    sshKeyField,
    sshPhraseField,
    h('div', { class: 'field wide' }, h('label', { class: 'check' }, ignoreHostKey, h('span', {}, '忽略主机密钥校验（不推荐，仅用于密钥变更后的临时排查）'))),
    h('div', { class: 'field wide' }, h('label', { class: 'check' }, clearSSH, h('span', {}, '清除已保存的 SSH 密码 / 私钥口令'))),
  ));
  sshBody.append(h('p', { class: 'hint', style: { marginTop: '0' } }, '通过本地端口转发连接 MySQL；主机密钥按 TOFU 记录在 ~/.navmini/known_hosts，变更会直接报错并显示两个指纹。'));
  const sshSection = h('div', { class: 'section' },
    h('div', { class: 'section-title' },
      h('span', {}, 'SSH 隧道'),
      h('span', { class: 'spacer' }),
      h('label', { class: 'toggle' }, h('span', { class: 'switch' }, sshEnabled, h('span')), '启用'),
    ),
    sshBody,
  );
  const syncSSH = () => sshBody.classList.toggle('hidden', !sshEnabled.checked);
  sshEnabled.addEventListener('change', syncSSH);
  syncSSH();
  form.append(sshSection);

  const testResult = h('div', { class: 'test-result' });
  form.append(testResult);

  const m = openModal({ title: editing ? '编辑连接' : '新建连接', subtitle: 'MySQL', body: form, wide: true });
  const collect = () => {
    const payload = {
      id: draft.id || '', name: name.value.trim(), group: group.value.trim(), color: chosenColor,
      host: host.value.trim(), port: Number(port.value) || 3306, user: user.value.trim(),
      database: database.value.trim(), charset: charset.value.trim() || 'utf8mb4',
      sslMode: sslMode.value, timeout: Number(timeout.value) || 10, remark: remark.value,
      ssh: {
        enabled: sshEnabled.checked, host: sshHost.value.trim(), port: Number(sshPort.value) || 22,
        user: sshUser.value.trim(), auth: sshAuth.value, keyPath: sshKey.value.trim(),
        hasPassword: !!draft.ssh.hasPassword,
        hasPassphrase: !!draft.ssh.hasPassphrase,
        ignoreHostKey: ignoreHostKey.checked,
      },
    };
    if (password.value) payload.password = password.value;
    if (sshPassword.value) payload.sshPassword = sshPassword.value;
    if (sshPassphrase.value) payload.sshPassphrase = sshPassphrase.value;
    if (clearSSH.checked) payload.clearSSHPassword = true;
    return payload;
  };

  let dbListSeq = 0;
  const invalidateDatabaseList = () => {
    dbListSeq++;
    dbOptions.innerHTML = '';
    dbHint.textContent = '连接参数已变化，请点击「加载数据库」重新读取';
  };
  const loadDatabases = async () => {
    const token = ++dbListSeq;
    dbLoadBtn.disabled = true;
    const oldLabel = dbLoadBtn.textContent;
    dbLoadBtn.textContent = '加载中…';
    dbHint.textContent = '正在读取数据库列表…';
    try {
      const res = await apiPost('/api/connections/databases', collect());
      if (token !== dbListSeq) return;
      dbOptions.innerHTML = '';
      for (const db of res.databases || []) {
        dbOptions.append(h('option', { value: db.name }, db.system ? `${db.name}（系统库）` : db.name));
      }
      dbHint.textContent = `已加载 ${(res.databases || []).length} 个数据库，点击上方输入框可搜索/选择（系统库也包含在内）`;
      database.focus();
    } catch (err) {
      if (token !== dbListSeq) return;
      dbHint.textContent = '加载数据库失败：' + err.message;
      toast(err.message, 'err', 6000);
    } finally {
      if (token === dbListSeq) {
        dbLoadBtn.disabled = false;
        dbLoadBtn.textContent = oldLabel;
      }
    }
  };
  dbLoadBtn.addEventListener('click', loadDatabases);
  for (const el of [host, port, user, password, sshEnabled, sshHost, sshPort, sshUser, sshPassword, sshKey, sshAuth, sshPassphrase, sslMode]) {
    el.addEventListener('change', invalidateDatabaseList);
  }

  const testBtn = h('button', { class: 'btn' }, '测试连接');
  const cancel = h('button', { class: 'btn' }, '取消');
  const save = h('button', { class: 'btn primary' }, editing ? '保存' : '创建');
  cancel.addEventListener('click', () => m.close());
  testBtn.addEventListener('click', async () => {
    const payload = collect();
    if (!payload.host || !payload.user) { toast('请填写主机与用户名', 'warn'); return; }
    testBtn.disabled = true;
    testResult.className = 'test-result show';
    testResult.textContent = '正在连接…';
    try {
      const res = await apiPost('/api/connections/test', payload);
      testResult.className = 'test-result show ok';
      testResult.innerHTML = `<b>连接成功</b> · MySQL ${escapeHtml(res.server?.version || '')} (${escapeHtml(res.server?.edition || '')}) · ${res.latency} ms · ${escapeHtml(res.server?.hostname || '')}`;
      loadDatabases();
    } catch (err) {
      testResult.className = 'test-result show err';
      testResult.textContent = '连接失败：' + err.message;
    } finally {
      testBtn.disabled = false;
    }
  });
  save.addEventListener('click', async () => {
    const payload = collect();
    if (!payload.host) { toast('请填写主机', 'warn'); return; }
    if (!payload.user) { toast('请填写用户名', 'warn'); return; }
    try {
      save.disabled = true;
      const saved = await apiPost('/api/connections/save', payload);
      S.connections = S.connections.filter((c) => c.id !== saved.id);
      S.connections.push(saved);
      S.connections.sort((a, b) => (a.group || '').localeCompare(b.group || '') || a.name.localeCompare(b.name));
      renderTree();
      const welcome = S.tabs.find((t) => t.kind === 'welcome');
      if (welcome) renderWelcome(welcome);
      m.close();
      toast(editing ? '连接已保存' : '连接已创建', 'ok');
    } catch (err) {
      toast(err.message, 'err', 6000);
      save.disabled = false;
    }
  });
  if (editing) {
    const del = h('button', { class: 'btn danger' }, '删除');
    del.addEventListener('click', async () => {
      m.close();
      await deleteConnection(conn);
    });
    m.footer.append(del);
  }
  const ncxInput = h('input', { type: 'file', accept: '.ncx', class: 'bg-file-input' });
  const ncxBtn = h('label', { class: 'btn', title: '从 .ncx 导入连接' }, '导入 .ncx', ncxInput);
  const finishNCXImport = async (data) => {
    const state = await apiGet('/api/state');
    S.connections = state.connections || [];
    renderTree();
    const welcome = S.tabs.find((t) => t.kind === 'welcome');
    if (welcome) renderWelcome(welcome);
    m.close();
    toast(`已导入 ${data.count || 0} 个连接` + (data.warnings?.length ? `；${data.warnings[0]}` : ''), data.warnings?.length ? 'warn' : 'ok', 6000);
  };
  const uploadNCX = async (file, confirmed = false, overwrite = false) => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('confirmed', confirmed ? 'true' : 'false');
    fd.append('overwrite', overwrite ? 'true' : 'false');
    const res = await fetch('/api/connections/import-ncx', { method: 'POST', headers: { 'X-NavMini-Token': TOKEN }, body: fd });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (data.needsConfirm) {
      const overwriteBox = h('input', { type: 'checkbox' });
      const body = h('div', {},
        h('p', { class: 'modal-msg' }, '检测到名称和连接配置均相同的连接：'),
        h('ul', { class: 'conflict-list' }, ...(data.conflicts || []).map((n) => h('li', {}, n))),
        h('label', { class: 'check' }, overwriteBox, h('span', {}, '覆盖更新同名同配置连接')),
        h('p', { class: 'hint' }, '不勾选则新增一个名为 _copy 的连接。'));
      const dm = openModal({ title: '连接已存在', body, wide: true });
      const cancelImport = h('button', { class: 'btn', onClick: () => dm.close() }, '取消');
      const go = h('button', { class: 'btn primary' }, '继续导入');
      go.addEventListener('click', async () => {
        go.disabled = true;
        try {
          dm.close();
          await uploadNCX(file, true, overwriteBox.checked);
        } catch (err) { toast(err.message, 'err', 7000); }
        finally { go.disabled = false; }
      });
      dm.footer.append(h('span', { class: 'spacer' }), cancelImport, go);
      return;
    }
    await finishNCXImport(data);
  };
  ncxInput.addEventListener('change', async () => {
    const file = ncxInput.files && ncxInput.files[0];
    if (!file) return;
    try { await uploadNCX(file); }
    catch (err) { toast(err.message, 'err', 8000); }
    finally { ncxInput.value = ''; }
  });
  m.footer.append(h('span', { class: 'spacer' }), ncxBtn, testBtn, cancel, save);
  setTimeout(() => name.focus(), 60);
}

function field(label, input, hint) {
  return h('div', { class: 'field' }, h('label', {}, label), input, hint ? h('span', { class: 'hint' }, hint) : null);
}

/* ------------------------------------------------------------------ */
/* settings / about / history                                         */
/* ------------------------------------------------------------------ */

async function openSettings(section = 'general') {
  if (typeof section !== 'string') section = 'general';
  let ai = { enabled: false, baseURL: 'https://api.deepseek.com', model: 'deepseek-chat', permission: 'readonly', autoExplain: true, hasKey: false };
  try { ai = Object.assign(ai, await apiGet('/api/ai/state')); } catch { /* keep defaults */ }

  let lang = S.settings.language || 'en';
  let bgName = S.settings.background || '';
  let active = section === 'ai' ? 'ai' : 'general';

  const language = h('select', { class: 'input' },
    h('option', { value: 'en' }, 'English'), h('option', { value: 'zh' }, '中文'));
  language.value = lang;
  const theme = h('select', { class: 'input' },
    h('option', { value: 'dark' }, '深色'), h('option', { value: 'light' }, '浅色'));
  theme.value = S.settings.theme;
  const fontFamily = h('select', { class: 'input' },
    h('option', { value: 'system' }, '系统'), h('option', { value: 'mono' }, '等宽'), h('option', { value: 'serif' }, '衬线'));
  fontFamily.value = S.settings.fontFamily || 'system';
  const fontSize = h('input', { class: 'input', type: 'number', min: 11, max: 24, value: S.settings.fontSize || 13 });
  const pageSize = h('input', { class: 'input', type: 'number', value: S.settings.pageSize });
  const maxRows = h('input', { class: 'input', type: 'number', value: S.settings.maxRows });
  const defaultSort = h('input', { type: 'checkbox' });
  defaultSort.checked = S.settings.defaultSort !== false;
  const dbBrowserOnClick = h('input', { type: 'checkbox' });
  dbBrowserOnClick.checked = S.settings.dbBrowserOnClick !== false;
  const fullHistory = h('input', { type: 'checkbox' });
  fullHistory.checked = !!S.settings.fullHistory;

  const bgPreview = h('div', { class: 'bg-preview' });
  const bgFile = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif,.png,.jpg,.jpeg,.webp,.gif', class: 'bg-file-input' });
  const bgPick = h('label', { class: 'btn sm bg-pick' }, '上传图片', bgFile);
  const bgHint = h('div', { class: 'hint' }, getLang() === 'zh'
    ? 'PNG / JPG / WebP / GIF · 最大 8 MB · 也可以把图片拖到这里'
    : 'PNG / JPG / WebP / GIF · max 8 MB · or drag an image here');
  const bgClear = h('button', { class: 'btn sm', onClick: async () => {
    try {
      await apiPost('/api/settings/background/clear', {});
      bgName = '';
      S.settings.background = '';
      renderBg();
      applyBackground();
      toast('背景已移除', 'ok');
    } catch (err) { toast(err.message, 'err', 5000); }
  } }, '移除');
  const renderBg = () => {
    bgPreview.innerHTML = '';
    if (bgName) {
      bgPreview.append(h('img', { src: `/api/background?v=${encodeURIComponent(bgName)}`, alt: 'background' }));
    } else {
      bgPreview.append(h('span', { class: 'faint' }, 'No background image'));
    }
  };
  renderBg();
  const uploadBg = async (file) => {
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    try {
      const res = await fetch('/api/settings/background', {
        method: 'POST', headers: { 'X-NavMini-Token': TOKEN }, body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      bgName = data.background;
      S.settings.background = bgName;
      renderBg();
      applyBackground();
      toast('背景已更新', 'ok');
    } catch (err) { toast(err.message, 'err', 5000); }
    finally { bgFile.value = ''; }
  };
  bgFile.addEventListener('change', () => uploadBg(bgFile.files && bgFile.files[0]));
  bgPreview.addEventListener('dragover', (e) => { e.preventDefault(); bgPreview.classList.add('drag'); });
  bgPreview.addEventListener('dragleave', () => bgPreview.classList.remove('drag'));
  bgPreview.addEventListener('drop', (e) => {
    e.preventDefault();
    bgPreview.classList.remove('drag');
    uploadBg(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]);
  });

  const general = h('div', { class: 'form-grid' },
    field('语言 / Language', language),
    field('主题', theme),
    field('界面字体', fontFamily),
    field('编辑区字号', fontSize),
    field('每页行数', pageSize, '表数据浏览的默认分页大小'),
    field('查询最大行数', maxRows, '单次查询最多返回的行数'),
    h('div', { class: 'field wide' }, h('label', { class: 'check' }, defaultSort, h('span', {}, '默认按主键倒序（无主键不生效）'))),
    h('div', { class: 'field wide' }, h('label', { class: 'check' }, dbBrowserOnClick, h('span', {}, '点击数据库时自动打开表浏览器（关闭后点击库展开左侧表树）'))),
    h('div', { class: 'field wide' }, h('label', { class: 'check' }, fullHistory, h('span', {}, '历史记录保存完整 SQL（默认只存首行 + 摘要，避免敏感值落盘）'))),
    h('div', { class: 'field wide' }, h('label', {}, '背景图片'), bgPreview, h('div', { class: 'row gap-8' }, bgPick, bgClear), bgHint),
  );

  const aiEnabled = h('input', { type: 'checkbox' });
  aiEnabled.checked = !!ai.enabled;
  const aiProvider = h('select', { class: 'input' },
    h('option', { value: 'deepseek' }, 'DeepSeek'),
    h('option', { value: 'claude-code' }, 'Claude Code'),
    h('option', { value: 'codex' }, 'Codex'));
  aiProvider.value = ai.provider || 'deepseek';
  const aiSource = h('select', { class: 'input' },
    h('option', { value: 'manual' }, '手动配置'),
    h('option', { value: 'local' }, '引用本地配置'));
  aiSource.value = ai.source === 'local' ? 'local' : 'manual';
  const aiLocalPath = h('input', { class: 'input', value: ai.localPath || '', placeholder: '项目目录或配置文件；留空使用全局默认路径' });
  const aiLocalStatus = h('span', { class: 'hint' }, ai.localError || '');
  const aiDetect = h('button', { class: 'btn sm', type: 'button' }, '检测本地配置');
  const aiBase = h('input', { class: 'input', value: ai.baseURL || 'https://api.deepseek.com' });
  const aiKey = h('input', { class: 'input', type: 'password', placeholder: ai.hasKey ? '已保存，留空保持不变' : 'sk-…' });
  const aiModel = h('select', { class: 'input' });
  const aiModelStatus = h('span', { class: 'hint' }, '');
  const aiModelRefresh = h('button', { class: 'btn sm', type: 'button' }, '刷新模型');
  const aiModelFallback = ['deepseek-chat', 'deepseek-reasoner'];
  const setAIModels = (list, note = '') => {
    const current = aiModel.value || ai.model || 'deepseek-chat';
    const all = [...new Set((list?.length ? list : aiModelFallback).filter(Boolean))];
    aiModel.innerHTML = '';
    for (const id of all) aiModel.append(h('option', { value: id }, id));
    aiModel.value = all.includes(current) ? current : all[0];
    aiModelStatus.textContent = note;
  };
  let modelsLoaded = false;
  const loadAIModels = async () => {
    modelsLoaded = true;
    aiModelRefresh.disabled = true;
    aiModelStatus.textContent = '正在获取服务端模型…';
    try {
      const res = await apiPost('/api/ai/models', {
        provider: aiProvider.value, source: aiSource.value, localPath: aiLocalPath.value.trim(),
        baseURL: aiBase.value.trim(), model: aiModel.value, apiKey: aiKey.value,
      });
      setAIModels(res.models || [], `已获取 ${res.models?.length || 0} 个模型`);
    } catch (err) {
      setAIModels([], err.message);
    } finally { aiModelRefresh.disabled = aiSource.value === 'local'; }
  };
  const detectAI = async () => {
    if (aiSource.value !== 'local') return;
    aiLocalStatus.textContent = '正在检测本地配置…';
    try {
      const res = await apiPost('/api/ai/detect', { provider: aiProvider.value, localPath: aiLocalPath.value.trim() });
      aiLocalStatus.textContent = `${res.protocol} · ${res.baseURL} · ${res.model} · ${res.hasKey ? '已找到密钥' : '未找到密钥'}`;
      aiLocalStatus.title = res.configPath || '';
      aiBase.value = res.baseURL || aiBase.value;
      aiModel.innerHTML = '';
      aiModel.append(h('option', { value: res.model }, res.model));
      aiModel.value = res.model;
      aiModelStatus.textContent = `本地配置：${res.configPath || ''}`;
    } catch (err) {
      aiLocalStatus.textContent = err.message;
    }
  };
  const syncProviderMode = () => {
    const local = aiSource.value === 'local';
    aiLocalPath.disabled = !local;
    aiDetect.disabled = !local;
    for (const el of [aiBase, aiKey, aiModel, aiModelRefresh]) el.disabled = local;
    if (local) {
      aiLocalStatus.textContent = '使用 Claude Code / Codex 本地配置，不写入原文件。';
      detectAI();
    } else {
      aiLocalStatus.textContent = '';
      if (!modelsLoaded) loadAIModels();
    }
  };
  aiProvider.addEventListener('change', () => { modelsLoaded = false; syncProviderMode(); });
  aiSource.addEventListener('change', () => { modelsLoaded = false; syncProviderMode(); });
  aiLocalPath.addEventListener('change', detectAI);
  aiDetect.addEventListener('click', detectAI);
  aiModelRefresh.addEventListener('click', loadAIModels);
  aiBase.addEventListener('change', () => { if (aiSource.value === 'manual') loadAIModels(); });
  aiKey.addEventListener('change', () => { if (aiSource.value === 'manual') loadAIModels(); });
  const aiPermission = h('select', { class: 'input' },
    h('option', { value: 'readonly' }, '只读（只能 SELECT / SHOW / EXPLAIN）'),
    h('option', { value: 'modify' }, '可修改（允许 INSERT / UPDATE / REPLACE）'),
    h('option', { value: 'delete' }, '可删除（允许 DELETE / DROP / ALTER 等）'));
  aiPermission.value = ai.permission || 'readonly';
  const aiExplain = h('input', { type: 'checkbox' });
  aiExplain.checked = ai.autoExplain !== false;
  const aiTest = h('button', { class: 'btn sm' }, '测试连接');
  aiTest.addEventListener('click', async () => {
    aiTest.disabled = true;
    const old = aiTest.textContent;
    aiTest.textContent = '测试中…';
    try {
      const res = await apiPost('/api/ai/test', {
        provider: aiProvider.value, source: aiSource.value, localPath: aiLocalPath.value.trim(),
        baseURL: aiBase.value.trim(), model: aiModel.value.trim(), apiKey: aiKey.value,
      });
      toast(`连接成功 · ${res.protocol} · ${res.model}`, 'ok');
    } catch (err) { toast(err.message, 'err', 7000); }
    finally { aiTest.disabled = false; aiTest.textContent = old; }
  });
  const aiForm = h('div', { class: 'form-grid' },
    h('div', { class: 'field wide' }, h('label', { class: 'check' }, aiEnabled, h('span', {}, '启用助手'))),
    field('Provider', aiProvider),
    field('配置来源', aiSource),
    h('div', { class: 'field wide' }, h('label', {}, '本地配置目录/文件'), h('div', { class: 'row gap-8' }, aiLocalPath, aiDetect), aiLocalStatus),
    field('Base URL', aiBase, '手动配置时使用；本地配置会自动读取'),
    h('div', { class: 'field' }, h('label', {}, '模型'), h('div', { class: 'ai-model-row' }, aiModel, aiModelRefresh), aiModelStatus),
    field('API Key', aiKey, '仅保存在服务端；本地配置模式不读取此字段'),
    field('权限模式', aiPermission, '权限在服务端强制校验；写操作仍需在弹窗中确认。'),
    h('div', { class: 'field wide' }, h('label', { class: 'check' }, aiExplain, h('span', {}, '生成后自动 EXPLAIN，提示全表扫描'))),
    h('div', { class: 'field wide' }, h('div', { class: 'row gap-8' }, aiTest)),
  );
  setAIModels([]);
  const content = h('div');
  const tabBar = h('div', { class: 'settings-tabs' });
  const generalBtn = h('button', { class: 'btn sm' }, '通用');
  const aiBtn = h('button', { class: 'btn sm' }, 'AI 服务');
  const render = () => {
    content.innerHTML = '';
    content.append(active === 'ai' ? aiForm : general);
    generalBtn.classList.toggle('primary', active === 'general');
    aiBtn.classList.toggle('primary', active === 'ai');
  };
  generalBtn.addEventListener('click', () => { active = 'general'; render(); });
  aiBtn.addEventListener('click', () => { active = 'ai'; render(); if (!modelsLoaded) loadAIModels(); });
  tabBar.append(generalBtn, aiBtn);
  content.append(general);
  const body = h('div', {}, tabBar, content);
  const m = openModal({ title: '设置', subtitle: 'General · AI', body, wide: true });
  render();
  syncProviderMode();

  const save = h('button', { class: 'btn primary' }, '保存');
  const cancel = h('button', { class: 'btn' }, '取消');
  cancel.addEventListener('click', () => m.close());
  save.addEventListener('click', async () => {
    const nextLang = language.value === 'zh' ? 'zh' : 'en';
    const changedLang = nextLang !== (S.settings.language || 'en');
    S.settings = Object.assign({}, S.settings, {
      language: nextLang,
      theme: theme.value === 'light' ? 'light' : 'dark',
      fontFamily: ['mono', 'serif'].includes(fontFamily.value) ? fontFamily.value : 'system',
      fontSize: Math.max(11, Math.min(24, Number(fontSize.value) || 13)),
      pageSize: Math.max(10, Math.min(5000, Number(pageSize.value) || 200)),
      maxRows: Math.max(10, Math.min(100000, Number(maxRows.value) || 1000)),
      background: bgName,
      defaultSort: defaultSort.checked,
      fullHistory: fullHistory.checked,
      dbBrowserOnClick: dbBrowserOnClick.checked,
    });
    try {
      await apiPost('/api/settings', S.settings);
      await apiPost('/api/ai/config', {
        enabled: aiEnabled.checked,
        provider: aiProvider.value,
        source: aiSource.value,
        localPath: aiLocalPath.value.trim(),
        baseURL: aiBase.value.trim(),
        model: aiModel.value.trim(),
        permission: aiPermission.value,
        autoExplain: aiExplain.checked,
        apiKey: aiKey.value,
      });
      applyTheme(S.settings.theme);
      applyFontSettings();
      applyBackground();
      window.dispatchEvent(new CustomEvent('navmini:ai-config'));
      toast('设置已保存', 'ok');
      m.close();
      if (changedLang) { setLang(nextLang); setTimeout(() => location.reload(), 250); }
    } catch (err) { toast(err.message, 'err', 6000); }
  });
  m.footer.append(h('span', { class: 'spacer' }), cancel, save);
}

function openAbout() {
  const zh = getLang() === 'zh';
  const body = h('div');
  body.innerHTML = `
    <div style="display:flex;gap:14px;align-items:center;margin-bottom:14px">
      <div class="welcome-logo" style="width:46px;height:46px"></div>
      <div><div style="font-size:18px;font-weight:650">NavMini</div>
      <div class="faint" style="font-size:11.5px">v${escapeHtml(VERSION)} · ${zh ? '轻量 MySQL 工作台' : 'a lightweight MySQL workbench'}</div></div>
    </div>
    <p class="modal-msg">${zh
      ? '基于 REA 对某软件 17.3.10 的静态构造分析，把「原生外壳 + 核心服务 + 驱动层 + 模块化 UI」压缩为单进程 Go 服务 + WebView 界面。'
      : 'Inspired by a static-construction study of a certain database GUI 17.3.10, NavMini compresses the native shell + core service + driver layer + modular UI into a single Go process and a WebView front end.'}</p>
    <div class="kv-grid" style="margin-top:12px">
      <div class="kv-row"><span class="k">${zh ? '后端' : 'Backend'}</span><span class="v">Go · database/sql</span></div>
      <div class="kv-row"><span class="k">${zh ? '驱动' : 'Driver'}</span><span class="v">go-sql-driver/mysql</span></div>
      <div class="kv-row"><span class="k">${zh ? '隧道' : 'Tunnel'}</span><span class="v">golang.org/x/crypto/ssh</span></div>
      <div class="kv-row"><span class="k">${zh ? '界面' : 'UI'}</span><span class="v">WKWebView + SPA</span></div>
      <div class="kv-row"><span class="k">${zh ? '凭据' : 'Credentials'}</span><span class="v">AES-256-GCM</span></div>
      <div class="kv-row"><span class="k">${zh ? '分析报告' : 'Architecture'}</span><span class="v">docs/software-architecture.md</span></div>
    </div>`;
  const m = openModal({ title: '关于 NavMini', body });
  m.footer.append(h('button', { class: 'btn primary', onClick: () => m.close() }, '关闭'));
}

function connEndpoint(conn) {
  if (!conn) return '';
  return `${conn.host || '127.0.0.1'}:${conn.port || 3306}`;
}

function saveCurrentQuery(tab) {
  if (!tab || !tab.editor) return;
  const sql = tab.editor.value.trim();
  if (!sql) { toast('没有可执行的 SQL', 'warn'); return; }
  const conn = connById(tab.connId);
  if (!conn) { toast('连接不存在', 'err'); return; }
  const name = h('input', { class: 'input', value: sql.split('\n')[0].slice(0, 60) || 'Query' });
  const m = openModal({ title: '保存查询', body: h('div', { class: 'form-grid' }, field('名称', name)) });
  const save = h('button', { class: 'btn primary' }, '保存');
  save.addEventListener('click', async () => {
    try {
      await apiPost('/api/saved-queries/save', {
        name: name.value.trim() || 'Query', sql, host: connEndpoint(conn), database: tab.db || '',
      });
      toast('已保存', 'ok'); m.close();
    } catch (err) { toast(err.message, 'err', 5000); }
  });
  m.footer.append(h('span', { class: 'spacer' }), h('button', { class: 'btn', onClick: () => m.close() }, '取消'), save);
}

async function openSavedQueries(connId) {
  const active = connId ? connById(connId) : (activeTab()?.connId ? connById(activeTab().connId) : null);
  const host = active ? connEndpoint(active) : '';
  let items = [];
  try { items = await apiGet('/api/saved-queries' + (host ? `?host=${encodeURIComponent(host)}` : '')); }
  catch (err) { toast(err.message, 'err', 5000); return; }
  const body = h('div');
  body.append(h('div', { class: 'faint', style: { fontSize: '11px', padding: '2px 4px 8px' } },
    host ? `${host} · ${items.length}` : `${items.length}`));
  if (!items.length) {
    body.append(h('div', { class: 'empty-state compact' }, h('h3', {}, '还没有保存的查询')));
  }
  for (const item of items) {
    const node = h('div', { class: 'history-item' },
      h('div', { class: 'sql' }, item.sql),
      h('div', { class: 'meta' },
        h('span', {}, item.name),
        item.database ? h('span', {}, item.database) : null,
        h('span', { class: 'faint' }, item.host || ''),
        h('span', { style: { marginLeft: 'auto' } }, timeAgo(item.updatedAt)),
      ),
    );
    node.addEventListener('click', () => {
      closeDrawer();
      if (!active) { toast('没有可用连接', 'warn'); return; }
      openQuery(active.id, item.database || '', item.sql);
    });
    const del = h('button', { class: 'btn ghost sm', title: '删除' }, '×');
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      try { await apiPost('/api/saved-queries/delete', { id: item.id }); node.remove(); toast('已删除', 'ok'); }
      catch (err) { toast(err.message, 'err', 5000); }
    });
    node.append(del);
    body.append(node);
  }
  openDrawer({ title: '已保存查询', body });
}

async function openHistory() {
  let items = [];
  try { items = await apiGet('/api/history'); } catch (err) { toast(err.message, 'err', 5000); return; }
  const body = h('div');
  const bar = h('div', { style: { display: 'flex', gap: '8px', padding: '2px 4px 8px', alignItems: 'center' } },
    h('span', { class: 'faint', style: { fontSize: '11px' } }, `${items.length} 条记录`),
    h('span', { class: 'flex-1' }),
    h('button', {
      class: 'btn sm', onClick: async () => {
        try {
          await api('/api/history', { method: 'DELETE' });
          closeDrawer();
          toast('历史已清空', 'ok');
        } catch (err) { toast(err.message, 'err', 5000); }
      },
    }, '清空'),
  );
  body.append(bar);
  if (!items.length) {
    body.append(h('div', { class: 'empty-state compact' }, h('span', { html: icon('history') }), h('h3', {}, '还没有查询历史')));
  }
  for (const item of items) {
    const node = h('div', { class: 'history-item' },
      h('div', { class: 'sql' }, item.sql),
      h('div', { class: 'meta' },
        h('span', {}, item.connName || ''),
        item.database ? h('span', {}, item.database) : null,
        h('span', { class: item.success ? 'ok' : 'err' }, item.success ? `${item.rows} 行` : '失败'),
        h('span', {}, formatMs(item.millis)),
        h('span', { style: { marginLeft: 'auto' } }, timeAgo(item.at)),
      ),
    );
    node.addEventListener('click', () => {
      const connId = activeTab()?.connId || S.connections[0]?.id;
      if (!connId) { toast('没有可用连接', 'warn'); return; }
      closeDrawer();
      openQuery(connId, item.database || '', item.sql);
    });
    body.append(node);
  }
  openDrawer({ title: '查询历史', body });
}

function importAIAttachment(att, ctx) {
  if (!att || !att.uploadId) { toast('该附件不是表格，无法导入', 'warn'); return; }
  if (!ctx || !ctx.selectedTable) { toast('请先在表数据页打开目标表', 'warn'); return; }
  const tab = openTable(ctx.connId, ctx.db || '', ctx.selectedTable);
  openImportWizard(tab, att);
}

window.__navmini = {
  newQuery: () => newQueryFromContext(),
  newConnection: () => openConnectionDialog(),
  closeTab: () => { const t = activeTab(); if (t) closeTab(t.id); },
  run: () => { const t = activeTab(); if (t && t.kind === 'query') runQuery(t, false); },
  history: () => openHistory(),
  savedQueries: (connId) => openSavedQueries(connId),
  settings: () => openSettings(),
  about: () => openAbout(),
  openQuery: (connId, db, sql) => openQuery(connId, db, sql),
  askAI: (ctx) => openAssistant(ctx),
  importAttachment: (att, ctx) => importAIAttachment(att, ctx),
  exportConnections: () => openExportConnections(),
};

init();
