'use strict';

/* ============================================================
 * 打单系统前端逻辑（纯静态，可放 GitHub Pages）
 * 所有业务数据都通过后端 JSON API 读写，浏览器本地只保存登录令牌和 API 地址。
 * ============================================================ */

const TOKEN_KEY = 'billing_token';
const API_KEY = 'billing_api_base';
const LOGIN_ACCOUNTS_KEY = 'billing_login_accounts';
const LOGIN_LAST_ACCOUNT_KEY = 'billing_login_last_account';
let desktopLoginStore = null;
let currentPage = 'home';
let token = localStorage.getItem(TOKEN_KEY) || '';
let currentUser = null;
let shopInfo = { name: '', addr: '', tel: '' };
let customers = [];
let goodsList = [];
let lastGoodsRefreshAt = 0;     // 商品资料最近一次从后端拉取的时间
let priceMap = {};              // goods_id -> {price, history, ...}（当前客户）
let printPrefMap = {};          // goods_id -> true：该客户打印这张商品时隐藏规格
let currentCustomer = null;
let sellRows = [];
let sellRowsDirty = false;
let currentEditRowIndex = null;
let nameSuggestTimer = null;
let nameSuggest = { index: null, items: [], active: -1, kw: '', offset: 0, hasMore: false, loading: false };
let specSuggest = { index: null, items: [], active: -1, name: '', loading: false };
let specCache = {};             // 品名+客户 -> 规格列表（含该客户价格记忆）
let batchTargetRow = null;
let editingOrder = null;
let editingOrderId = null;
let loadedOrderId = null;       // 当前 sellRows 真正属于哪一张订单，防止加载过程中把上一单明细写进新单
let orderLoading = false;       // 正在加载订单详情，此期间禁止保存/打印
let printSaving = false;
let purchaseRows = [];
let purchaseNo = '';
let stockConfig = { mode: 'weight', strategy: 'fifo', allow_negative: false, close_month: '' };
let anState = {
  view: 'customer',
  metric: 'turnover',
  focusCustomer: 0,
  focusGoods: 0,
  donutBy: 'goods',
  jumpFrom: null,
  loading: false,
  trendLabels: false
};
let anOverview = null;
let anCustomer = null;
let anGoods = null;
let anCharts = {};
let anGoodsIds = [];
let anCustomerNos = [];
let anTableState = {
  customer: { page: 1, size: 15, sort: 'turnover', dir: -1 },
  rank: { page: 1, size: 15, sort: 'turnover', dir: -1 },
  goods: { page: 1, size: 15, sort: 'turnover', dir: -1 },
  cross: { page: 1, size: 12, sort: 'turnover', dir: -1 }
};
let anLineRows = [];
let anLineTitle = '';
let anCustomMetrics = { customer: null, goods: null };
let priceModalCustomer = null;
let priceModalRows = [];
let loaded = { customers: false, goods: false };

/* ==================== 基础工具 ==================== */
function $(id) { return document.getElementById(id); }

function esc(value) {
  return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, function (ch) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
  });
}

function money(value) {
  const n = Number(value);
  return isFinite(n) ? n.toFixed(2) : '0.00';
}

/* 单价口径：空值才算没填，0 是合法价格（赠品/免单） */
function isPriceBlank(value) {
  return value === '' || value === null || value === undefined || String(value).trim() === '';
}

function isPriceFilled(value) {
  if (isPriceBlank(value)) return false;
  return isFinite(Number(value));
}

function isValidPrice(value) {
  return isPriceFilled(value) && Number(value) >= 0;
}

function todayStr() {
  const d = new Date();
  return localDate(d);
}

function localDate(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

let confirmResolver = null;

function restoreDesktopWindowFocus() {
  if (window.billingDesktop && window.billingDesktop.focusMainWindow) {
    try {
      const p = window.billingDesktop.focusMainWindow();
      if (p && p.catch) p.catch(function () {});
    } catch (err) { /* 非桌面端忽略 */ }
  }
}

function askConfirm(message, options) {
  options = options || {};
  const modal = $('confirmModal');
  if (!modal) return Promise.resolve(window.confirm(message));
  if (confirmResolver) {
    const previous = confirmResolver;
    confirmResolver = null;
    previous(false);
  }
  return new Promise(function (resolve) {
    confirmResolver = resolve;
    $('confirmMessage').textContent = message;
    $('confirmOk').textContent = options.confirmText || '确定';
    $('confirmCancel').textContent = options.cancelText || '取消';
    $('confirmCancel').classList.toggle('hidden', !!options.okOnly);
    $('confirmOk').className = 'px-4 py-1.5 rounded text-sm text-white ' +
      (options.danger === false ? 'bg-primaryBlue hover:bg-blue-600' : 'bg-red-500 hover:bg-red-600');
    modal.classList.remove('hidden');
    modal.classList.add('flex');

    function finish(value) {
      if (!confirmResolver) return;
      confirmResolver = null;
      modal.classList.add('hidden');
      modal.classList.remove('flex');
      document.removeEventListener('keydown', onKey, true);
      restoreDesktopWindowFocus();
      resolve(value);
    }
    function onKey(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      } else if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        finish(true);
      }
    }
    $('confirmOk').onclick = function () { finish(true); };
    $('confirmCancel').onclick = function () { finish(false); };
    modal.onclick = function (event) { if (event.target === modal) finish(false); };
    document.addEventListener('keydown', onKey, true);
    setTimeout(function () { $('confirmOk').focus(); }, 0);
  });
}

function askAlert(message) {
  return askConfirm(message, { okOnly: true, confirmText: '知道了', danger: false });
}

function toast(message, type) {
  const wrap = $('toastWrap');
  if (!wrap) return;
  const item = document.createElement('div');
  item.className = 'toast-item toast-' + (type || 'info');
  item.textContent = message;
  wrap.appendChild(item);
  setTimeout(function () {
    item.style.opacity = '0';
    item.style.transition = 'opacity .25s';
    setTimeout(function () { item.remove(); }, 260);
  }, type === 'err' ? 4200 : 2600);
}

function showLogin(message) {
  const overlay = $('loginOverlay');
  if (overlay) {
    overlay.classList.remove('hidden');
    overlay.classList.add('flex');
  }
  const shell = $('appShell');
  if (shell) { shell.classList.add('hidden'); shell.classList.remove('flex'); }
  const err = $('loginError');
  if (err) err.textContent = message || '';
}

function showApp() {
  const overlay = $('loginOverlay');
  if (overlay) {
    overlay.classList.add('hidden');
    overlay.classList.remove('flex');
  }
  const shell = $('appShell');
  if (shell) { shell.classList.remove('hidden'); shell.classList.add('flex'); }
  initSideMenuAutoCollapse();
}

function handleAuthExpired() {
  token = '';
  currentUser = null;
  localStorage.removeItem(TOKEN_KEY);
  showLogin('登录已过期，请重新登录');
}

/* ==================== API 访问 ==================== */
function sanitizeBase(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

// 用户只填 https://api.example.com 或 IP:端口 时自动补协议和 /api；已带路径的保持原样
function normalizeApiBase(value) {
  let base = sanitizeBase(value);
  if (!base) return '';
  if (!/^https?:\/\//i.test(base) && !base.startsWith('/')) {
    base = (location.protocol === 'https:' ? 'https://' : 'http://') + base;
  }
  try {
    const url = new URL(base);
    const path = url.pathname.replace(/\/+$/, '');
    if (path === '') base = base.replace(/\/+$/, '') + '/api';
  } catch (err) { /* 允许相对路径，交给 fetch 处理 */ }
  return base;
}

function getApiBase() {
  // 服务器地址由程序内置配置固定，登录页和系统设置均不再允许查看或修改。
  return normalizeApiBase((window.APP_CONFIG && window.APP_CONFIG.API_BASE) || '');
}

async function api(path, options) {
  options = options || {};
  const base = getApiBase();
  if (!base) throw new Error('程序未配置服务器地址，请联系管理员');
  const headers = {};
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;

  let response;
  try {
    response = await fetch(base + path, {
      method: options.method || 'GET',
      headers: headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      cache: 'no-store'
    });
  } catch (err) {
    throw new Error('无法连接服务器，请检查网络后联系管理员');
  }

  let json = null;
  try { json = await response.json(); } catch (err) { /* 非 JSON 响应 */ }

  if (response.status === 401 && options.auth !== false) {
    handleAuthExpired();
    throw new Error((json && json.error) || '登录已过期');
  }
  if (!response.ok || !json || json.ok !== true) {
    throw new Error((json && json.error) || ('请求失败（HTTP ' + response.status + '）'));
  }
  return json.data;
}

async function fetchAll(path, pageSize) {
  const size = pageSize || 500;
  let page = 1;
  let all = [];
  while (page <= 20) {
    const sep = path.indexOf('?') >= 0 ? '&' : '?';
    const data = await api(path + sep + 'page=' + page + '&page_size=' + size);
    const items = data.items || [];
    all = all.concat(items);
    if (all.length >= Number(data.total || 0) || items.length === 0) break;
    page += 1;
  }
  return all;
}

/* ==================== 开单输入审计（只写后端日志，无界面） ==================== */
let auditQueue = [];
let auditFlushTimer = null;
let auditDebounceTimer = null;
let auditFlushing = false;

function auditSessionId() {
  try {
    let id = sessionStorage.getItem('billing_audit_session');
    if (!id) {
      id = 's' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
      sessionStorage.setItem('billing_audit_session', id);
    }
    return id;
  } catch (err) {
    return 's' + Date.now().toString(36);
  }
}

function auditRowSnapshot(row, index) {
  return {
    row_index: index,
    goods_id: row.goods_id || null,
    goods_code: row.pid || '',
    goods_name: row.pname || '',
    spec: row.spec || '',
    unit: row.unit || '',
    qty: Number(row.qty) || 0,
    price: Number(row.price) || 0,
    amount: Number(row.amount) || 0,
    hide_spec: !!row.hideSpec,
    valid: !!(row.pid && Number(row.qty) > 0 && isValidPrice(row.price)),
    stock_id: row.stock_id || null,
    make_date: row.makeDate || '',
    exp_date: row.expDate || '',
    remark: row.remark || ''
  };
}

function auditRowsSnapshot() {
  return sellRows.map(function (row, index) { return auditRowSnapshot(row, index); });
}

function auditOrder(action, extra) {
  if (!token) return;
  const event = Object.assign({
    action: action,
    order_no: ($('sellOrderNo') && $('sellOrderNo').value) || '',
    client_time: new Date().toISOString()
  }, extra || {});
  auditQueue.push(event);
  if (auditQueue.length > 200) auditQueue.splice(0, auditQueue.length - 200);
  if (auditQueue.length >= 8) {
    flushOrderAudit();
  } else {
    clearTimeout(auditFlushTimer);
    auditFlushTimer = setTimeout(flushOrderAudit, 800);
  }
}

async function flushOrderAudit() {
  clearTimeout(auditFlushTimer);
  auditFlushTimer = null;
  if (auditFlushing) {
    await new Promise(function (resolve) { setTimeout(resolve, 120); });
    return flushOrderAudit();
  }
  if (!auditQueue.length) return;
  auditFlushing = true;
  const batch = auditQueue.splice(0, 50);
  try {
    await api('/order-input-logs', {
      method: 'POST',
      body: { session_id: auditSessionId(), events: batch }
    });
  } catch (err) {
    // 审计失败不能影响开单，也不能弹错误打扰操作员
    console.warn('开单审计日志写入失败：', err.message);
  } finally {
    auditFlushing = false;
    if (auditQueue.length) setTimeout(flushOrderAudit, 300);
  }
}

function scheduleAudit(action, extra, delay) {
  clearTimeout(auditDebounceTimer);
  auditDebounceTimer = setTimeout(function () {
    auditOrder(action, Object.assign({ detail: { rows: auditRowsSnapshot() } }, extra || {}));
  }, delay || 900);
}

function buildQuery(obj) {
  const params = new URLSearchParams();
  Object.keys(obj).forEach(function (key) {
    const value = obj[key];
    if (value !== '' && value !== null && value !== undefined) params.append(key, value);
  });
  return params.toString();
}

/* ==================== 登录 ==================== */
function savedLoginAccounts() {
  try {
    const list = desktopLoginStore
      ? (desktopLoginStore.accounts || [])
      : JSON.parse(localStorage.getItem(LOGIN_ACCOUNTS_KEY) || '[]');
    if (!Array.isArray(list)) return [];
    const seen = {};
    return list.filter(function (item) {
      const name = String(item || '').trim();
      if (!name || seen[name.toLowerCase()]) return false;
      seen[name.toLowerCase()] = true;
      return true;
    }).slice(0, 20);
  } catch (err) {
    return [];
  }
}

function savedLastLoginAccount() {
  if (desktopLoginStore) return String(desktopLoginStore.last || '');
  return localStorage.getItem(LOGIN_LAST_ACCOUNT_KEY) || '';
}

async function initLoginAccounts() {
  if (window.billingDesktop && window.billingDesktop.getLoginAccounts) {
    try {
      const data = await window.billingDesktop.getLoginAccounts();
      if (data && data.ok) desktopLoginStore = { accounts: data.accounts || [], last: data.last || '' };
    } catch (err) { /* 读取失败时退回浏览器本地存储 */ }
  }
  renderLoginAccounts();
}

function renderLoginAccounts() {
  const list = savedLoginAccounts();
  const input = $('loginUsername');
  const options = $('loginUsernameOptions');
  if (options) {
    options.innerHTML = list.map(function (name) {
      return '<option value="' + esc(name) + '"></option>';
    }).join('');
  }
  if (!input) return;
  if (input.value.trim()) return;
  let last = savedLastLoginAccount();
  if (!list.some(function (name) { return name.toLowerCase() === last.toLowerCase(); })) last = list[0] || '';
  input.value = last;
}

function rememberLoginAccount(username) {
  const name = String(username || '').trim();
  if (!name) return;
  const list = savedLoginAccounts().filter(function (item) {
    return item.toLowerCase() !== name.toLowerCase();
  });
  list.unshift(name);
  const saved = { accounts: list.slice(0, 20), last: name };
  try {
    if (window.billingDesktop && window.billingDesktop.saveLoginAccounts) {
      desktopLoginStore = saved;
      window.billingDesktop.saveLoginAccounts(saved).catch(function () {});
    } else {
      localStorage.setItem(LOGIN_ACCOUNTS_KEY, JSON.stringify(saved.accounts));
      localStorage.setItem(LOGIN_LAST_ACCOUNT_KEY, name);
    }
  } catch (err) { /* 本地存储不可用时不影响登录 */ }
  renderLoginAccounts();
}

async function doLogin() {
  const base = getApiBase();
  const username = $('loginUsername').value.trim();
  const password = $('loginPassword').value;
  const errorBox = $('loginError');
  errorBox.textContent = '';

  if (!base) { errorBox.textContent = '程序未配置服务器地址，请联系管理员'; return; }
  if (!username || !password) { errorBox.textContent = '请填写账号和密码'; return; }

  const button = document.querySelector('#loginOverlay button');
  button.disabled = true;
  button.textContent = '登录中…';
  try {
    const response = await fetch(base + '/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: username, password: password })
    });
    const json = await response.json().catch(function () { return null; });
    if (!response.ok || !json || json.ok !== true) {
      throw new Error((json && json.error) || '登录失败');
    }
    localStorage.removeItem(API_KEY);
    token = json.data.token;
    localStorage.setItem(TOKEN_KEY, token);
    syncDesktopToken();
    currentUser = json.data.staff;
    rememberLoginAccount(username);
    $('loginPassword').value = '';
    showApp();
    await initApp();
  } catch (err) {
    errorBox.textContent = err.message || '登录失败';
  } finally {
    button.disabled = false;
    button.textContent = '登 录';
  }
}

function doLogout() {
  token = '';
  currentUser = null;
  localStorage.removeItem(TOKEN_KEY);
  customers = [];
  goodsList = [];
  priceMap = {};
  printPrefMap = {};
  currentCustomer = null;
  sellRows = [];
  showLogin('');
  $('loginPassword').value = '';
}

function syncDesktopToken() {
  /* 桌面端主进程要用同一个登录令牌连打印长连接；令牌过期时它会自己重连 */
  if (window.billingDesktop && window.billingDesktop.setAuthToken) {
    try {
      const p = window.billingDesktop.setAuthToken(token || '');
      if (p && p.catch) p.catch(function () {});
    } catch (e) { /* 浏览器版忽略 */ }
  }
}

async function restoreSession() {
  try {
    currentUser = await api('/auth/me');
    syncDesktopToken();
    showApp();
    await initApp();
  } catch (err) {
    if (token) showLogin(err.message || '');
  }
}

/* ==================== 初始化 ==================== */
async function renderAppVersion() {
  const el = $('appVersionText');
  if (!el) return;
  let webVersion = '';
  let shellVersion = '';
  try {
    if (window.billingDesktop && window.billingDesktop.getAppInfo) {
      const info = await window.billingDesktop.getAppInfo();
      webVersion = (info && (info.webVersion || info.packagedWebVersion)) || '';
      shellVersion = (info && info.version) || '';
    }
  } catch (e) { /* 浏览器版没有桌面接口 */ }
  if (!webVersion) {
    try {
      const resp = await fetch('./version.json?t=' + Date.now(), { cache: 'no-store' });
      if (resp.ok) webVersion = (await resp.json()).version || '';
    } catch (e) { /* 忽略 */ }
  }
  el.textContent = webVersion ? 'v' + webVersion : '';
  el.title = '界面版本 ' + (webVersion || '-') + (shellVersion ? ' · 主程序 ' + shellVersion : '');
}

async function initApp() {
  try {
    if (!currentUser) currentUser = await api('/auth/me');
    $('currentUserName').textContent = (currentUser.display_name || currentUser.username || '') + '（' + (currentUser.username || '') + '）';
    renderAppVersion();
    applyPermissions();
    shopInfo = await api('/shop');
    await Promise.all([refreshCustomers(), refreshGoods()]);
    renderShopInfo();
    fillSettings();
    resetNewCustomerNo();
    $('sellDate').value = todayStr();
    if (!sellRows.length) addRow();
    await refreshOrderNo();
    switchPage(PAGE_ORDER.find(canUsePage) || 'home');
  } catch (err) {
    toast(err.message, 'err');
  }
}

/* ==================== 页面切换 ==================== */
const PAGE_ORDER = ['home', 'sale', 'orderList', 'detail', 'customerManage', 'purchase', 'stock', 'stat', 'import', 'setting'];

function canUsePage(pageName) {
  if (!currentUser) return true;
  if (currentUser.role === 'admin') return true;
  if (pageName === 'accounts') return false;
  const granted = currentUser.permissions || [];
  return granted.indexOf(pageName) >= 0;
}

function canDo(key) {
  if (!currentUser) return true;
  if (currentUser.role === 'admin') return true;
  return (currentUser.permissions || []).indexOf(key) >= 0;
}

function canDoAny(keys) {
  if (!currentUser) return true;
  if (currentUser.role === 'admin') return true;
  const granted = currentUser.permissions || [];
  return (keys || []).some(function (key) { return granted.indexOf(key) >= 0; });
}

function canView(key) {
  if (!currentUser) return false;
  if (currentUser.role === 'admin') return true;
  return (currentUser.permissions || []).indexOf(key + '.view') >= 0;
}

function canViewAny(keys) {
  return (keys || []).some(canView);
}

function canShow(key) {
  return canDo(key) || canView(key);
}

function canShowAny(keys) {
  return canDoAny(keys) || canViewAny(keys);
}

function permButtonClass(keys, editableClass) {
  if (canDoAny(keys)) return editableClass;
  if (canViewAny(keys)) return 'text-gray-400 opacity-50 cursor-not-allowed';
  return 'hidden';
}

function permButtonDisabled(keys) {
  return canDoAny(keys) ? '' : ' disabled';
}

function applyDataPermissions() {
  document.querySelectorAll('[data-perm]').forEach(function (el) {
    const keys = String(el.dataset.perm || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
    if (!keys.length) return;
    const editable = canDoAny(keys);
    const readable = !editable && canViewAny(keys);
    el.classList.toggle('hidden', !(editable || readable));
    if (!readable) return;
    el.classList.add('opacity-50', 'cursor-not-allowed');
    el.querySelectorAll('input, textarea, select, button').forEach(function (child) {
      child.disabled = true;
    });
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) {
      el.disabled = true;
    } else if (el.tagName === 'BUTTON') {
      el.disabled = true;
    }
  });
}

function permissionReadonly(key) {
  return canDo(key) ? '' : ' readonly';
}

function permissionDisabled(key) {
  return canDo(key) ? '' : ' disabled';
}

function applyPermissions() {
  document.querySelectorAll('#sideMenu .menu-item').forEach(function (item) {
    const page = item.dataset.page;
    const allowed = page === 'accounts' ? (currentUser && currentUser.role === 'admin') : canUsePage(page);
    item.classList.toggle('hidden', !allowed);
  });
  document.querySelectorAll('.side-menu-content > div:not(.menu-item)').forEach(function (heading) {
    if (heading.classList.contains('hidden')) return;
    let next = heading.nextElementSibling;
    let hasVisible = false;
    while (next) {
      if (!next.classList.contains('menu-item')) break;
      if (!next.classList.contains('hidden')) hasVisible = true;
      next = next.nextElementSibling;
    }
    heading.classList.toggle('hidden', !hasVisible);
  });
  applyDataPermissions();
}

function setMenuActive(pageName) {
  document.querySelectorAll('.menu-item').forEach(function (el) {
    el.classList.toggle('side-item-active', el.dataset.page === pageName);
  });
}

function bindMenuClick() {
  document.querySelectorAll('.menu-item').forEach(function (item) {
    item.addEventListener('click', function () {
      const page = this.dataset.page;
      if (page === 'sale' && editingOrderId) exitOrderEdit();
      switchPage(page);
      scheduleSideMenuCollapse();
    });
  });
}

/* ==================== 左侧菜单自动折叠 ==================== */
let sideMenuTimer = null;
let sideMenuBound = false;
let sideMenuHovered = false;

function expandSideMenu() {
  const menu = $('sideMenu');
  if (!menu) return;
  if (sideMenuTimer) {
    clearTimeout(sideMenuTimer);
    sideMenuTimer = null;
  }
  menu.classList.remove('is-collapsed');
}

function collapseSideMenu() {
  const menu = $('sideMenu');
  if (!menu) return;
  sideMenuTimer = null;
  if (sideMenuHovered || menu.matches(':hover')) return;
  const active = document.activeElement;
  if (active && active.matches && active.matches('input, textarea, select') &&
      !active.disabled && !active.readOnly && active.closest && active.closest('#page-sale')) {
    return;
  }
  menu.classList.add('is-collapsed');
}

function scheduleSideMenuCollapse() {
  const menu = $('sideMenu');
  if (!menu || menu.classList.contains('is-collapsed') || sideMenuTimer) return;
  sideMenuTimer = setTimeout(collapseSideMenu, 2000);
}

function initSideMenuAutoCollapse() {
  const menu = $('sideMenu');
  if (!menu) return;
  if (!sideMenuBound) {
    sideMenuBound = true;
    menu.addEventListener('mouseenter', function () {
      sideMenuHovered = true;
      expandSideMenu();
    });
    menu.addEventListener('mouseleave', function () {
      sideMenuHovered = false;
      scheduleSideMenuCollapse();
    });
    menu.addEventListener('click', function () {
      if (menu.classList.contains('is-collapsed')) expandSideMenu();
    });
    document.addEventListener('mousemove', function (e) {
      const rect = menu.getBoundingClientRect();
      // 鼠标贴到屏幕左边缘，或已经进入展开后的菜单，立即展开
      if (e.clientX <= 10 || (rect.width > 20 && e.clientX >= rect.left && e.clientX <= rect.right)) {
        expandSideMenu();
      } else if (!menu.classList.contains('is-collapsed') && e.clientX > rect.right + 10) {
        scheduleSideMenuCollapse();
      }
    });
  }
  scheduleSideMenuCollapse();
}

function releaseHiddenFocus() {
  const active = document.activeElement;
  if (active && active !== document.body && active.closest && active.closest('.hidden')) {
    try { active.blur(); } catch (e) {}
    return true;
  }
  return false;
}

function switchPage(pageName, keepOrderEdit) {
  if (!canUsePage(pageName)) {
    toast('当前账号没有该模块权限，请联系管理员分配', 'err');
    pageName = PAGE_ORDER.find(canUsePage) || 'home';
    if (!canUsePage(pageName)) return;
  }
  // 从其它页面（含首页“去开单”）进入新增销售时，必须彻底退出上一张订单的编辑态，
  // 否则 editingOrderId 残留会把客户、日期、明细全部禁用，表现为“点输入框没反应”。
  if (pageName === 'sale' && !keepOrderEdit && editingOrderId) {
    exitOrderEdit();
  }
  // 切页时把可能残留的弹窗层收掉，避免透明遮罩盖住新页面导致“鼠标点了没反应”。
  if (confirmResolver) {
    const pendingConfirm = confirmResolver;
    confirmResolver = null;
    pendingConfirm(false);
  }
  ['productModal', 'batchModal', 'priceModal', 'customerModal', 'goodsModal', 'accountModal', 'goodsPurchaseModal', 'purchaseDetailModal', 'orderDetailModal', 'printPreviewModal', 'confirmModal'].forEach(function (id) {
    const modal = $(id);
    if (modal && !modal.classList.contains('hidden')) {
      modal.classList.add('hidden');
      modal.classList.remove('flex');
    }
  });
  currentPage = pageName;
  setMenuActive(pageName);
  closeNameSuggest();
  closeSpecSuggest();
  closePurchaseNameSuggest();
  closePurchaseSpecSuggest();
  ['home', 'sale', 'orderList', 'detail', 'customerManage', 'purchase', 'stock', 'stat', 'import', 'setting', 'accounts'].forEach(function (id) {
    const page = $('page-' + id);
    if (page) page.classList.add('hidden');
  });
  const target = $('page-' + pageName);
  if (target) target.classList.remove('hidden');
  const focusWasHidden = releaseHiddenFocus();
  // 桌面端切页后把主窗口重新拉回前台并让 webContents 取得键盘焦点，
  // 防止原生确认框关闭后窗口失焦，表现为“所有输入框都点不进去、打不了字”。
  restoreDesktopWindowFocus();

  // 商品和客户资料在登录时已加载，并会在新增/修改/导入后主动刷新。
  // 这里不再每次切页都重新拉全量数据并重绘商品表/客户表，否则几百条数据会
  // 在主线程里连续生成大段 HTML，开单页的输入框也会短暂“点不动”。
  if (pageName === 'sale') {
    if (sellRowsDirty) {
      renderSellTable();
      sellRowsDirty = false;
    }
    renderShopInfo();
    setSaleModeUI();
    loadStockConfig();
    if (focusWasHidden || (!editingOrderId && !currentCustomer)) {
      setTimeout(function () {
        const input = $('sellCustomerInput');
        if (input && !input.disabled) input.focus();
      }, 0);
    }
  }
  if (pageName === 'home') loadHome();
  if (pageName === 'orderList') loadOrders();
  if (pageName === 'detail') loadDetailList();
  if (pageName === 'customerManage') renderCustomerManage();
  if (pageName === 'purchase') loadPurchasePage();
  if (pageName === 'stock') renderGoodsManage();
  if (pageName === 'stat') initStatPage();
  if (pageName === 'setting') { fillSettings(); loadStockConfig(); loadMemoGoodsSelect(); }
  if (pageName === 'accounts') loadStaffAccounts();
}

/* ==================== 店铺信息 ==================== */
function renderShopInfo() {
  $('shopNameShow').textContent = shopInfo.name || '【未设置店铺名称，请前往系统设置填写】';
  $('shopAddrShow').textContent = shopInfo.addr || '--';
  $('shopTelShow').textContent = shopInfo.tel || '--';
}

function fillSettings() {
  $('setShopName').value = shopInfo.name || '';
  $('setShopAddr').value = shopInfo.addr || '';
  $('setShopTel').value = shopInfo.tel || '';
}

async function saveShopInfo() {
  try {
    shopInfo = await api('/shop', {
      method: 'PUT',
      body: {
        name: $('setShopName').value.trim(),
        addr: $('setShopAddr').value.trim(),
        tel: $('setShopTel').value.trim()
      }
    });
    renderShopInfo();
    toast('店铺信息已保存', 'ok');
  } catch (err) { toast(err.message, 'err'); }
}

async function changePassword() {
  const oldPassword = $('setOldPassword').value;
  const newPassword = $('setNewPassword').value;
  if (!oldPassword || !newPassword) return toast('请填写原密码和新密码', 'err');
  if (newPassword.length < 6) return toast('新密码至少 6 位', 'err');
  try {
    await api('/auth/change-password', { method: 'POST', body: { old_password: oldPassword, new_password: newPassword } });
    $('setOldPassword').value = '';
    $('setNewPassword').value = '';
    toast('密码修改成功', 'ok');
  } catch (err) { toast(err.message, 'err'); }
}

/* ==================== 登录账号与模块权限 ==================== */
let staffAccountsCache = [];
let accountModulesCache = [];

function moduleDisplayName(key) {
  const item = accountModulesCache.find(function (m) { return m.key === key; });
  return item ? item.name : key;
}

function permissionSummary(row) {
  if (row.role === 'admin') return '全部板块和按钮';
  const granted = row.permissions || [];
  const parts = accountModulesCache.filter(function (m) { return granted.indexOf(m.key) >= 0; }).map(function (m) {
    if (!m.actions || !m.actions.length) return m.name;
    const editCount = m.actions.filter(function (a) { return granted.indexOf(a.key) >= 0; }).length;
    const viewCount = m.actions.filter(function (a) { return granted.indexOf(a.key + '.view') >= 0; }).length;
    const detail = [];
    if (editCount) detail.push(editCount + '项可操作');
    if (viewCount) detail.push(viewCount + '项仅查看');
    return m.name + '（' + (detail.join('，') || '仅可进入') + '）';
  });
  return parts.join('、') || '未分配';
}

function defaultAccountPermissions() {
  const base = ['home', 'sale', 'orderList', 'detail'];
  const selected = base.slice();
  accountModulesCache.forEach(function (m) {
    if (base.indexOf(m.key) >= 0) {
      (m.actions || []).forEach(function (a) { selected.push(a.key); });
    }
  });
  return selected;
}

async function loadStaffAccounts() {
  const body = $('staffTableBody');
  body.innerHTML = '<tr><td colspan="7" class="text-center text-gray-400 py-6">加载中…</td></tr>';
  try {
    const data = await api('/staff');
    staffAccountsCache = data.items || [];
    accountModulesCache = data.modules || [];
    renderStaffAccounts();
  } catch (err) {
    body.innerHTML = '<tr><td colspan="7" class="text-center text-red-500 py-6">' + esc(err.message) + '</td></tr>';
  }
}

function renderStaffAccounts() {
  const body = $('staffTableBody');
  if (!staffAccountsCache.length) {
    body.innerHTML = '<tr><td colspan="7" class="text-center text-gray-400 py-6">暂无账号</td></tr>';
    return;
  }
  body.innerHTML = staffAccountsCache.map(function (row) {
    const isAdmin = row.role === 'admin';
    const permissionText = permissionSummary(row);
    const status = row.is_active
      ? '<span class="text-green-600">启用</span>'
      : '<span class="text-gray-400">已停用</span>';
    const toggle = isAdmin ? '' :
      '<button onclick="toggleAccountActive(' + row.id + ',' + (row.is_active ? 'false' : 'true') + ')" class="text-gray-600 hover:text-primaryBlue ml-3">' +
      (row.is_active ? '停用' : '启用') + '</button>';
    return '<tr class="border-b">' +
      '<td class="border px-3 py-2 font-mono">' + esc(row.username) + '</td>' +
      '<td class="border px-3 py-2">' + esc(row.display_name) + '</td>' +
      '<td class="border px-3 py-2">' + esc(row.role_name) + '</td>' +
      '<td class="border px-3 py-2">' + status + '</td>' +
      '<td class="border px-3 py-2 text-xs leading-5">' + esc(permissionText) + '</td>' +
      '<td class="border px-3 py-2 text-gray-500">' + esc(row.updated_at || row.created_at || '') + '</td>' +
      '<td class="border px-3 py-2 text-center whitespace-nowrap">' +
        '<button onclick="openAccountModal(' + row.id + ')" class="text-primaryBlue hover:underline">编辑</button>' + toggle +
      '</td>' +
    '</tr>';
  }).join('');
}

function renderAccountPermissionOptions(selected) {
  const checked = selected || [];
  $('accountPermissionList').innerHTML = accountModulesCache.map(function (m) {
    const moduleOn = checked.indexOf(m.key) >= 0;
    const actions = (m.actions || []).map(function (a) {
      const editOn = checked.indexOf(a.key) >= 0;
      const viewOn = checked.indexOf(a.key + '.view') >= 0;
      return '<div class="flex items-start gap-1.5 rounded border border-gray-200 px-2 py-1.5 hover:bg-blue-50">' +
        '<label class="flex items-start gap-1.5 flex-1 min-w-0 cursor-pointer">' +
          '<input type="checkbox" class="account-action mt-0.5" data-perm-key="' + esc(a.key) + '" data-parent="' + esc(m.key) + '"' +
          (editOn ? ' checked' : '') + (viewOn ? ' disabled' : '') + ' onchange="toggleAccountAction(this)">' +
          '<span class="leading-4"><span class="text-xs font-medium text-gray-700">' + esc(a.name) + '</span>' +
          '<span class="block text-[11px] text-gray-400 leading-4">' + esc(a.desc || '') + '</span></span>' +
        '</label>' +
        '<label class="flex items-center gap-1 shrink-0 text-[11px] text-gray-500 cursor-pointer mt-0.5">' +
          '<input type="checkbox" class="account-view" data-perm-key="' + esc(a.key) + '" data-parent="' + esc(m.key) + '"' +
          (viewOn ? ' checked' : '') + ' onchange="toggleAccountView(this)">仅查看' +
        '</label>' +
      '</div>';
    }).join('');
    return '<div class="account-module-card border rounded-lg overflow-hidden bg-white">' +
      '<label class="flex items-center gap-2 px-3 py-2 bg-gray-50 cursor-pointer">' +
        '<input type="checkbox" class="account-perm" data-module="' + esc(m.key) + '"' + (moduleOn ? ' checked' : '') +
        ' onchange="toggleAccountModule(this)">' +
        '<span class="font-medium">' + esc(m.name) + '</span>' +
        '<span class="text-[11px] text-gray-400">' + esc(m.desc || '') + '</span>' +
        (m.actions && m.actions.length ? '<span class="ml-auto text-[11px] text-gray-400">' + m.actions.length + ' 个按钮/字段</span>' : '<span class="ml-auto text-[11px] text-gray-400">仅查看</span>') +
      '</label>' +
      (actions ? '<div class="grid grid-cols-2 gap-1.5 p-2">' + actions + '</div>' : '') +
    '</div>';
  }).join('');
}

function toggleAccountModule(el) {
  const card = el.closest('.account-module-card');
  if (!card) return;
  card.querySelectorAll('.account-action').forEach(function (child) {
    child.checked = el.checked;
    child.disabled = false;
  });
  card.querySelectorAll('.account-view').forEach(function (child) { child.checked = false; });
}

function toggleAccountAction(el) {
  const card = el.closest('.account-module-card');
  if (!card) return;
  if (el.checked) {
    const viewBox = card.querySelector('.account-view[data-perm-key="' + el.dataset.permKey + '"]');
    if (viewBox) viewBox.checked = false;
    const moduleBox = card.querySelector('.account-perm');
    if (moduleBox) moduleBox.checked = true;
  }
}

function toggleAccountView(el) {
  const card = el.closest('.account-module-card');
  if (!card) return;
  const actionBox = card.querySelector('.account-action[data-perm-key="' + el.dataset.permKey + '"]');
  const moduleBox = card.querySelector('.account-perm');
  if (el.checked) {
    if (actionBox) { actionBox.checked = false; actionBox.disabled = true; }
    if (moduleBox) moduleBox.checked = true;
  } else if (actionBox) {
    actionBox.disabled = false;
    actionBox.checked = true;
  }
}

function openAccountModal(staffId) {
  const row = staffId ? staffAccountsCache.find(function (x) { return x.id === staffId; }) : null;
  const isAdmin = row && row.role === 'admin';
  $('accountStaffId').value = row ? row.id : '';
  $('accountModalTitle').textContent = row ? '编辑账号' : '新增账号';
  $('accountUsername').value = row ? row.username : '';
  $('accountUsername').disabled = !!row;
  $('accountUsername').classList.toggle('bg-gray-100', !!row);
  $('accountDisplayName').value = row ? row.display_name : '';
  $('accountPassword').value = '';
  $('accountPasswordHint').textContent = row ? '密码留空则不修改；如需重置，至少输入 6 位。' : '新增账号必须设置密码，至少 6 位。';
  $('accountError').textContent = '';
  $('accountAdminNote').classList.toggle('hidden', !isAdmin);
  $('accountPermissionWrap').classList.toggle('hidden', !!isAdmin);
  $('accountActive').checked = row ? !!row.is_active : true;
  $('accountActive').disabled = !!isAdmin;
  if (!isAdmin) renderAccountPermissionOptions(row ? row.permissions : defaultAccountPermissions());
  const modal = $('accountModal');
  modal.classList.remove('hidden');
  modal.classList.add('flex');
}

function closeAccountModal() {
  const modal = $('accountModal');
  modal.classList.add('hidden');
  modal.classList.remove('flex');
}

function setAllAccountPermissions(on) {
  document.querySelectorAll('.account-perm, .account-action').forEach(function (el) {
    el.checked = !!on;
    if (el.classList.contains('account-action')) el.disabled = false;
  });
  document.querySelectorAll('.account-view').forEach(function (el) { el.checked = false; });
}

function selectedAccountPermissions() {
  const selected = [];
  document.querySelectorAll('.account-perm:checked').forEach(function (el) { selected.push(el.dataset.module); });
  document.querySelectorAll('.account-action:checked').forEach(function (el) { selected.push(el.dataset.permKey); });
  document.querySelectorAll('.account-view:checked').forEach(function (el) { selected.push(el.dataset.permKey + '.view'); });
  return selected;
}

async function saveAccount() {
  const staffId = $('accountStaffId').value;
  const username = $('accountUsername').value.trim();
  const displayName = $('accountDisplayName').value.trim();
  const password = $('accountPassword').value;
  const roleAdmin = staffId && (staffAccountsCache.find(function (x) { return x.id === Number(staffId); }) || {}).role === 'admin';
  const permissions = selectedAccountPermissions();
  const errorBox = $('accountError');
  errorBox.textContent = '';

  if (!displayName) { errorBox.textContent = '请填写姓名/显示名称'; return; }
  if (!staffId && !username) { errorBox.textContent = '请填写登录账号'; return; }
  if (!staffId && password.length < 6) { errorBox.textContent = '新增账号密码至少 6 位'; return; }
  if (password && password.length < 6) { errorBox.textContent = '密码至少 6 位'; return; }
  if (!roleAdmin && !permissions.length) { errorBox.textContent = '请至少分配一个模块权限'; return; }

  const body = {
    display_name: displayName,
    password: password || null,
    is_active: $('accountActive').checked,
  };
  if (!roleAdmin) body.permissions = permissions;
  if (!staffId) {
    body.username = username;
    body.permissions = permissions;
  }

  try {
    if (staffId) await api('/staff/' + staffId, { method: 'PUT', body: body });
    else await api('/staff', { method: 'POST', body: body });
    closeAccountModal();
    await loadStaffAccounts();
    toast(staffId ? '账号已更新' : '账号已创建', 'ok');
  } catch (err) {
    errorBox.textContent = err.message;
  }
}

async function toggleAccountActive(staffId, active) {
  const row = staffAccountsCache.find(function (x) { return x.id === staffId; });
  if (!row) return;
  if (!(await askConfirm((active ? '启用' : '停用') + '账号“' + row.username + '”？'))) return;
  try {
    await api('/staff/' + staffId, { method: 'PUT', body: { is_active: active } });
    await loadStaffAccounts();
    toast(active ? '账号已启用' : '账号已停用', 'ok');
  } catch (err) { toast(err.message, 'err'); }
}

/* ==================== 首页 ==================== */
async function loadHome() {
  try {
    const data = await api('/stats/summary');
    $('homeTodayAmount').textContent = money(data.today && data.today.amount);
    $('homeTodayOrders').textContent = (data.today && data.today.order_count) || 0;
    $('homeMonthAmount').textContent = money(data.month && data.month.amount);
    $('homeMonthOrders').textContent = (data.month && data.month.order_count) || 0;
    $('homeCustomerCount').textContent = data.customer_count || 0;
    $('homeGoodsCount').textContent = data.goods_count || 0;
    const rows = data.recent_orders || [];
    $('homeRecentBody').innerHTML = rows.length ? rows.map(function (order) {
      return '<tr class="border-b">' +
        '<td class="border px-2 py-1">' + esc(order.order_no) + '</td>' +
        '<td class="border px-2 py-1">' + esc(order.bill_date) + '</td>' +
        '<td class="border px-2 py-1">' + esc(order.customer_name) + '</td>' +
        '<td class="border px-2 py-1">￥' + money(order.total_amount) + '</td>' +
        '</tr>';
    }).join('') : '<tr><td colspan="4" class="text-center text-gray-400 py-6">暂无数据</td></tr>';
  } catch (err) { toast(err.message, 'err'); }
}

/* ==================== 客户 ==================== */
async function refreshCustomers() {
  customers = await fetchAll('/customers');
  loaded.customers = true;
  specCache = {};
  purchaseSpecCache = {};
  if (currentCustomer) {
    const fresh = customers.find(function (c) { return String(c.id) === String(currentCustomer.id); });
    if (fresh) {
      currentCustomer = {
        id: fresh.id, customer_no: fresh.customer_no, name: fresh.name, addr: fresh.addr, tel: fresh.tel
      };
      if ($('sellCustomerInput')) $('sellCustomerInput').value = fresh.name || '';
      if ($('custNo')) $('custNo').value = fresh.customer_no || '';
      if ($('custAddr')) $('custAddr').value = fresh.addr || '';
      if ($('custTel')) $('custTel').value = fresh.tel || '';
    }
  }
  if (currentPage === 'customerManage') renderCustomerManage();
}

function findCustomer(id) {
  return customers.find(function (c) { return String(c.id) === String(id); });
}

function resetNewCustomerNo() {
  const field = $('newCustomerNo');
  if (field) field.value = '';
}

function customerZoneLabel(zone) {
  if (zone === 'in') return '<span class="px-1.5 py-0.5 rounded bg-green-100 text-green-700">市场内</span>';
  if (zone === 'out') return '<span class="px-1.5 py-0.5 rounded bg-orange-100 text-orange-600">市场外</span>';
  return '<span class="px-1.5 py-0.5 rounded bg-gray-100 text-gray-500">未标注</span>';
}

let customerZoneFilter = 'all';

function customerZoneMatch(c) {
  if (customerZoneFilter === 'all') return true;
  if (customerZoneFilter === 'none') return !c.market_zone;
  return c.market_zone === customerZoneFilter;
}

function renderCustomerManage() {
  const wrap = $('customerListWrap');
  if (!wrap) return;
  const filterSel = $('customerMarketFilter');
  customerZoneFilter = filterSel ? filterSel.value : 'all';
  const keyword = ($('customerSearch') ? $('customerSearch').value : '').trim().toLowerCase();
  const list = customers.filter(function (c) {
    if (!customerZoneMatch(c)) return false;
    return !keyword ||
      String(c.customer_no || '').toLowerCase().indexOf(keyword) >= 0 ||
      (c.name || '').toLowerCase().indexOf(keyword) >= 0 ||
      (c.addr || '').toLowerCase().indexOf(keyword) >= 0 ||
      (c.tel || '').indexOf(keyword) >= 0;
  });

  const counts = { all: customers.length, in: 0, out: 0, none: 0 };
  customers.forEach(function (c) {
    if (c.market_zone === 'in') counts.in += 1;
    else if (c.market_zone === 'out') counts.out += 1;
    else counts.none += 1;
  });
  const hint = $('customerMarkHint');
  if (hint) hint.textContent = '市场内 ' + counts.in + ' / 市场外 ' + counts.out + ' / 未标注 ' + counts.none;

  const editable = canDo('customerManage.edit');
  wrap.innerHTML = '<table class="w-full text-sm border">' +
    '<thead class="bg-gray-100"><tr>' +
    (editable ? '<th class="border px-2 py-2 w-8"><input type="checkbox" onclick="toggleAllCustomerRows(this.checked)"></th>' : '') +
    '<th class="border px-2 py-2">客户编号</th>' +
    '<th class="border px-2 py-2 text-left">客户名称</th>' +
    '<th class="border px-2 py-2">市场</th>' +
    '<th class="border px-2 py-2 text-left">地址</th>' +
    '<th class="border px-2 py-2">电话</th>' +
    '<th class="border px-2 py-2">订单数</th>' +
    '<th class="border px-2 py-2">累计金额</th>' +
    '<th class="border px-2 py-2">最近开单</th>' +
    '<th class="border px-2 py-2">操作</th>' +
    '</tr></thead><tbody>' +
    (list.length ? list.map(function (c) {
      return '<tr class="border-b hover:bg-blue-50">' +
        (editable ? '<td class="border px-2 py-1 text-center"><input type="checkbox" class="cust-row-check" value="' + esc(c.id) + '"></td>' : '') +
        '<td class="border px-2 py-1 font-mono text-primaryBlue">' + esc(c.customer_no || '-') + '</td>' +
        '<td class="border px-2 py-1 font-medium">' + esc(c.name) + '</td>' +
        '<td class="border px-2 py-1 text-center">' + customerZoneLabel(c.market_zone) + '</td>' +
        '<td class="border px-2 py-1 text-gray-600">' + esc(c.addr || '-') + '</td>' +
        '<td class="border px-2 py-1 text-center">' + esc(c.tel || '-') + '</td>' +
        '<td class="border px-2 py-1 text-center">' + (c.order_count || 0) + '</td>' +
        '<td class="border px-2 py-1 text-center">￥' + money(c.total_amount) + '</td>' +
        '<td class="border px-2 py-1 text-center">' + esc(c.last_order_date || '-') + '</td>' +
        '<td class="border px-2 py-1 text-center whitespace-nowrap">' +
        '<button onclick="openPriceModalById(\'' + esc(c.id) + '\')" class="' + (canDoAny(['customerManage.price', 'sale.price']) ? 'text-primaryBlue' : (canViewAny(['customerManage.price', 'sale.price']) ? 'text-gray-500' : 'hidden')) + ' mr-2">价格表</button>' +
        '<button onclick="openCustomerEdit(\'' + esc(c.id) + '\')" class="' + (canDo('customerManage.edit') ? 'text-gray-600' : (canView('customerManage.edit') ? 'text-gray-500' : 'hidden')) + ' mr-2">编辑</button>' +
        '<button onclick="deleteCustomer(\'' + esc(c.id) + '\')" class="' + permButtonClass(['customerManage.delete'], 'text-red-500') + '"' + permButtonDisabled(['customerManage.delete']) + '>停用</button>' +
        '</td></tr>';
    }).join('') : '<tr><td colspan="' + (editable ? 10 : 9) + '" class="text-center text-gray-400 py-6">没有符合条件的客户</td></tr>') +
    '</tbody></table>';
}

function toggleAllCustomerRows(checked) {
  document.querySelectorAll('.cust-row-check').forEach(function (box) { box.checked = !!checked; });
}

async function markCustomersMarket(zone) {
  const ids = Array.prototype.slice.call(document.querySelectorAll('.cust-row-check:checked'))
    .map(function (box) { return box.value; });
  if (!ids.length) return toast('先在左侧勾选要标记的客户', 'err');
  const label = zone === 'in' ? '市场内' : (zone === 'out' ? '市场外' : '清除标记');
  if (!(await askConfirm('把选中的 ' + ids.length + ' 个客户设为「' + label + '」？'))) return;
  try {
    await api('/customers/market-zone', { method: 'POST', body: { customer_ids: ids, market_zone: zone } });
    await refreshCustomers();
    toast('已更新 ' + ids.length + ' 个客户的市场归属', 'ok');
  } catch (err) { toast(err.message, 'err'); }
}

async function addCustomer() {
  const name = $('newCustomerName').value.trim();
  if (!name) return toast('客户名称不能为空', 'err');
  try {
    await api('/customers', {
      method: 'POST',
      body: {
        name: name,
        addr: $('newCustomerAddr').value.trim(),
        tel: $('newCustomerTel').value.trim(),
        remark: $('newCustomerRemark').value.trim(),
        market_zone: $('newCustomerMarket') ? $('newCustomerMarket').value : ''
      }
    });
    ['newCustomerNo', 'newCustomerName', 'newCustomerAddr', 'newCustomerTel', 'newCustomerRemark'].forEach(function (id) {
      $(id).value = '';
    });
    if ($('newCustomerMarket')) $('newCustomerMarket').value = '';
    await refreshCustomers();
    toast('客户已新增，客户编号由数据库自动生成', 'ok');
  } catch (err) { toast(err.message, 'err'); }
}

function openCustomerEdit(id) {
  const customer = findCustomer(id);
  if (!customer) return;
  $('editCustomerId').value = customer.id;
  $('editCustomerNo').value = customer.customer_no || '';
  $('editCustomerName').value = customer.name || '';
  $('editCustomerAddr').value = customer.addr || '';
  $('editCustomerTel').value = customer.tel || '';
  if ($('editCustomerMarket')) $('editCustomerMarket').value = customer.market_zone || '';
  $('editCustomerRemark').value = customer.remark || '';
  const modal = $('customerModal');
  modal.classList.remove('hidden');
  modal.classList.add('flex');
}

function closeCustomerModal() {
  const modal = $('customerModal');
  modal.classList.add('hidden');
  modal.classList.remove('flex');
}

async function saveCustomerEdit() {
  const id = $('editCustomerId').value;
  try {
    await api('/customers/' + encodeURIComponent(id), {
      method: 'PUT',
      body: {
        name: $('editCustomerName').value.trim(),
        addr: $('editCustomerAddr').value.trim(),
        tel: $('editCustomerTel').value.trim(),
        remark: $('editCustomerRemark').value.trim(),
        market_zone: $('editCustomerMarket') ? $('editCustomerMarket').value : ''
      }
    });
    closeCustomerModal();
    await refreshCustomers();
    if (currentCustomer && String(currentCustomer.id) === String(id)) {
      const fresh = findCustomer(id);
      if (fresh) {
        currentCustomer = fresh;
        $('sellCustomerInput').value = fresh.name;
        $('custNo').value = fresh.customer_no || '';
        $('custAddr').value = fresh.addr || '';
        $('custTel').value = fresh.tel || '';
      }
    }
    toast('客户信息已保存', 'ok');
  } catch (err) { toast(err.message, 'err'); }
}

async function deleteCustomer(id) {
  const customer = findCustomer(id);
  if (!customer) return;
  if (!(await askConfirm('确定停用客户“' + customer.name + '”？停用后不会再出现在打单搜索中，历史订单不受影响。'))) return;
  try {
    await api('/customers/' + encodeURIComponent(id), { method: 'DELETE' });
    if (currentCustomer && String(currentCustomer.id) === String(id)) {
      currentCustomer = null;
      priceMap = {};
      printPrefMap = {};
      $('sellCustomerInput').value = '';
      $('custNo').value = '';
    }
    await refreshCustomers();
    toast('客户已停用', 'ok');
  } catch (err) { toast(err.message, 'err'); }
}

/* ==================== 客户选择与价格加载 ==================== */
function bindCustomerInput() {
  const input = $('sellCustomerInput');
  const dropdown = $('customerDropdown');

  input.addEventListener('input', function () {
    const keyword = this.value.trim().toLowerCase();
    if (currentCustomer && this.value.trim() !== currentCustomer.name) {
      clearCurrentCustomer();
    }
    if (!keyword) { dropdown.classList.add('hidden'); return; }
    const hits = customers.filter(function (c) {
      return String(c.customer_no || '').toLowerCase().indexOf(keyword) >= 0 ||
        (c.name || '').toLowerCase().indexOf(keyword) >= 0;
    }).slice(0, 20);
    if (!hits.length) { dropdown.classList.add('hidden'); return; }
    dropdown.innerHTML = hits.map(function (c) {
      return '<div class="autocomplete-item" data-id="' + esc(c.id) + '">' +
        '<div><span class="text-primaryBlue font-mono mr-2">#' + esc(c.customer_no || '') + '</span>' + esc(c.name) + '</div>' +
        '<div class="text-xs text-gray-400">' + esc(c.addr || '') + ' ' + esc(c.tel || '') + '</div>' +
        '</div>';
    }).join('');
    dropdown.querySelectorAll('.autocomplete-item').forEach(function (item) {
      item.addEventListener('mousedown', function (event) {
        event.preventDefault();
        const customer = findCustomer(this.dataset.id);
        if (customer) selectCustomer(customer);
      });
    });
    dropdown.classList.remove('hidden');
  });

  input.addEventListener('blur', function () {
    setTimeout(function () {
      dropdown.classList.add('hidden');
      const text = input.value.trim();
      if (!text) { clearCurrentCustomer(); return; }
      const exact = customers.find(function (c) {
        return c.name === text || String(c.customer_no) === text;
      });
      if (exact) {
        if (!currentCustomer || String(currentCustomer.id) !== String(exact.id)) selectCustomer(exact);
      } else if (currentCustomer) {
        clearCurrentCustomer();
      }
    }, 200);
  });
}

function clearCurrentCustomer() {
  currentCustomer = null;
  priceMap = {};
  printPrefMap = {};
  $('custNo').value = '';
  $('customerPriceTip').classList.add('hidden');
  sellRows.forEach(function (row, index) {
    if (row.priceAuto) {
      row.price = '';
      row.priceAuto = false;
      row.history = [];
      updatePriceCell(index);
      calcRowAmount(index);
    }
    row.specFor = '';
    row.specOptions = [];
    row.hideSpec = false;
    row.hideSpecTouched = false;
    row.hideSpecGoodsId = null;
  });
  renderSellTable();
}

async function selectCustomer(customer) {
  currentCustomer = {
    id: customer.id,
    customer_no: customer.customer_no,
    name: customer.name,
    addr: customer.addr,
    tel: customer.tel
  };
  $('sellCustomerInput').value = customer.name;
  $('custNo').value = customer.customer_no || '';
  $('custAddr').value = customer.addr || '';
  $('custTel').value = customer.tel || '';
  $('customerDropdown').classList.add('hidden');
  await Promise.all([loadCustomerPrices(customer.id), loadCustomerPrintPrefs(customer.id)]);
  sellRows.forEach(function (row) {
    row.hideSpecGoodsId = null;
    row.hideSpecTouched = false;
  });
  applyPricesForCustomer();
  renderSellTable();
}

async function loadCustomerPrintPrefs(customerId) {
  printPrefMap = {};
  try {
    const data = await api('/customers/' + encodeURIComponent(customerId) + '/print-prefs');
    (data.items || []).forEach(function (item) {
      printPrefMap[Number(item.goods_id)] = !!item.hide_spec;
    });
  } catch (err) {
    toast('加载打印隐藏记忆失败：' + err.message, 'err');
  }
}

async function loadCustomerPrices(customerId, shownCustomer) {
  try {
    const list = await api('/customers/' + encodeURIComponent(customerId) + '/prices');
    priceMap = {};
    list.forEach(function (item) { priceMap[item.goods_id] = item; });
    const priced = list.filter(function (item) { return item.price !== null && item.price !== undefined; }).length;
    const tipWho = shownCustomer || currentCustomer;
    const tip = $('customerPriceTip');
    tip.classList.remove('hidden');
    tip.innerHTML = '已加载 <b>' + esc(tipWho ? ('#' + tipWho.customer_no + ' ' + tipWho.name) : '') + '</b> 的客户价：' +
      priced + ' 个商品有历史价格，输入商品编码会按“客户编号 + 商品编码”带出最近一次价格。' +
      ' <button class="underline text-primaryBlue" onclick="openPriceModalById(\'' + esc(customerId) + '\')">维护价格表</button>';
  } catch (err) {
    toast('加载客户价格失败：' + err.message, 'err');
  }
}

function findGoodsByCode(code) {
  const value = String(code || '').trim().toLowerCase();
  if (!value) return null;
  return goodsList.find(function (g) { return String(g.code).trim().toLowerCase() === value; }) || null;
}

function findGoodsById(id) {
  return goodsList.find(function (g) { return Number(g.id) === Number(id); }) || null;
}

/* 单据保存时规格以商品主档为准：商品资料改过规格后，
   旧订单里残留的规格文字不能继续拿去和后端新的单位换算做校验。 */
function goodsMasterSpec(row) {
  const goods = row && row.goods_id ? findGoodsById(row.goods_id) : null;
  return (goods && String(goods.spec || '').trim()) || String((row && row.spec) || '').trim();
}

/* ==================== 销售明细行 ==================== */
function newRow() {
  return {
    goods_id: null, pid: '', pname: '', spec: '', unit: '', units: [], baseUnit: '',
    allowUnitEdit: false,
    qty: 1, price: '', priceAuto: false, amount: 0,
    makeDate: '', expDate: '', remark: '', stock_id: null,
    shelfLifeDays: 0, expireManual: false, history: [], defaultPrice: null,
    hideSpec: false, hideSpecTouched: false, hideSpecGoodsId: null,
    pendingNoSpec: false,
    specOptions: [], specFor: '', specBusy: false
  };
}

function addRow() {
  if (isOrderLocked()) return;
  closeNameSuggest();
  closeSpecSuggest();
  sellRows.push(newRow());
  renderSellTable();
  auditOrder('row_add', { row_index: sellRows.length - 1, detail: { rows: auditRowsSnapshot() } });
}

function delRow(index) {
  if (isOrderLocked()) return;
  closeNameSuggest();
  closeSpecSuggest();
  const removed = sellRows[index] ? auditRowSnapshot(sellRows[index], index) : null;
  sellRows.splice(index, 1);
  if (!sellRows.length) sellRows.push(newRow());
  renderSellTable();
  auditOrder('row_delete', { row_index: index, detail: { removed: removed, rows: auditRowsSnapshot() } });
}

function rowPriceFactor(row) {
  return 1;
}

function historyText(row) {
  const history = row.history || [];
  if (history.length) return '历史 ' + history.map(function (h) { return money(Number(h.price)); }).join(' · ');
  if (row.defaultPrice !== null && row.defaultPrice !== undefined) return '参考价 ' + money(Number(row.defaultPrice));
  return '';
}

function historyTitle(row) {
  const history = row.history || [];
  if (!history.length) return '';
  return '最近价格：\n' + history.map(function (h) {
    return (h.date || '') + '  ￥' + money(Number(h.price)) + (h.order_no ? '  单号 ' + h.order_no : '');
  }).join('\n');
}

function historyOptions(row) {
  return (row.history || []).map(function (h) {
    return '<option value="' + money(Number(h.price)) + '"></option>';
  }).join('');
}

function customerUnitPriceData(row, unitName) {
  const entry = row && row.goods_id ? priceMap[row.goods_id] : null;
  if (!entry) return null;
  const unitPrices = entry.unit_prices || {};
  return unitPrices[unitName] || null;
}

function historyForUnit(row, unitName) {
  const unitData = customerUnitPriceData(row, unitName);
  if (unitData && unitData.history) return unitData.history;
  const entry = row && row.goods_id ? priceMap[row.goods_id] : null;
  const baseUnit = row.baseUnit || ((row.units || []).find(function (u) { return u.is_base; }) || {}).unit || '';
  if (entry && unitName === baseUnit) return entry.history || [];
  return [];
}

/* 销售单位价：优先客户在这个单位上记过的价格，其次商品单位参考价；进货仍用 unitPrice */
function saleUnitPrice(row, unitName) {
  const entry = row && row.goods_id ? priceMap[row.goods_id] : null;
  if (entry) {
    const unitData = customerUnitPriceData(row, unitName);
    if (unitData && unitData.price !== null && unitData.price !== undefined && Number(unitData.price) > 0) return Number(unitData.price);
    const baseUnit = row.baseUnit || ((row.units || []).find(function (u) { return u.is_base; }) || {}).unit || '';
    if (unitName === baseUnit && entry.price !== null && entry.price !== undefined && Number(entry.price) > 0) return Number(entry.price);
    if (entry.price !== null && entry.price !== undefined && Number(entry.price) > 0) {
      const unit = (row.units || []).find(function (u) { return u.unit === unitName; });
      return Math.round(Number(entry.price) * Number((unit && unit.factor) || 1) * 10000) / 10000;
    }
  }
  return unitPrice(row, unitName);
}

const COMMON_UNITS = ['件', '袋', '箱', '瓶', '桶', '包', '罐', '盒', 'kg', 'g', 'L', 'ml', '个', '只', '提'];

function unitSuggestionList(row) {
  const names = [];
  (row.units || []).forEach(function (u) {
    const name = String(u.unit || '').trim();
    if (name && names.indexOf(name) < 0) names.push(name);
  });
  COMMON_UNITS.forEach(function (name) {
    if (names.indexOf(name) < 0) names.push(name);
  });
  return names;
}

function unitInputHtml(row, index, isPurchase, dis) {
  const current = String(row.unit || '');
  const listId = (isPurchase ? 'purchaseUnitSuggest_' : 'saleUnitSuggest_') + index;
  const commitFn = isPurchase ? 'onPurchaseUnitCommit' : 'onUnitCommit';
  const enterFn = isPurchase
    ? 'commitPurchaseSpec(' + index + ')'
    : 'commitSpecText(' + index + ')';
  const extra = isPurchase
    ? '<div class="purchase-base-hint text-[10px] leading-tight text-gray-500 mt-0.5"></div>'
    : '';
  const options = unitSuggestionList(row).map(function (name) {
    return '<option value="' + esc(name) + '"></option>';
  }).join('');
  const inputFn = isPurchase
    ? 'purchaseRows[' + index + '].unit=this.value'
    : 'sellRows[' + index + '].unit=this.value';
  return '<input class="w-full min-w-0 border px-1 py-1 text-xs" list="' + listId + '" value="' + esc(current) +
    '" placeholder="单位（袋/件/kg）" title="未指定规格时必须先填写最小单位；不会默认按“件”记账" ' +
    'oninput="' + inputFn + '"' +
    ' onchange="' + commitFn + '(' + index + ',this.value)"' +
    ' onkeydown="if(event.key===\'Enter\'){event.preventDefault();this.blur();setTimeout(function(){' + enterFn + ';},0);}"' +
    (dis || '') +
    '><datalist id="' + listId + '">' + options + '</datalist>' + extra;
}

function unitSelectHtml(row, index, dis) {
  const units = row.units || [];
  if (!row.goods_id || !units.length || row.allowUnitEdit) {
    return unitInputHtml(row, index, false, dis);
  }
  const current = String(row.unit || '');
  const invalid = current && !units.some(function (u) { return u.unit === current; })
    ? '<option value="' + esc(current) + '" selected disabled>' + esc(current) + '（未配置）</option>'
    : '';
  return '<select class="w-full min-w-0 border px-1 py-1 bg-gray-50 text-xs" onchange="onUnitCommit(' + index + ',this.value)"' + dis + '>' +
    invalid +
    units.map(function (u) {
      return '<option value="' + esc(u.unit) + '"' + (u.unit === current ? ' selected' : '') + '>' +
        esc(u.unit) + '</option>';
    }).join('') + '</select>';
}

function purchaseUnitSelectHtml(row, index) {
  const units = row.units || [];
  if (!row.goods_id || !units.length || row.allowUnitEdit) {
    return unitInputHtml(row, index, true);
  }
  const current = String(row.unit || '');
  const invalid = current && !units.some(function (u) { return u.unit === current; })
    ? '<option value="' + esc(current) + '" selected disabled>' + esc(current) + '（未配置）</option>'
    : '';
  return '<select class="w-full border px-1 py-1" onchange="onPurchaseUnitCommit(' + index + ',this.value)">' +
    invalid +
    units.map(function (u) {
      return '<option value="' + esc(u.unit) + '"' + (u.unit === current ? ' selected' : '') + '>' +
        esc(u.unit) + '</option>';
    }).join('') + '</select>' +
    '<div class="purchase-base-hint text-[10px] leading-tight text-gray-500 mt-0.5"></div>';
}

function purchaseBaseHint(row) {
  const units = row.units || [];
  const unit = String(row.unit || '');
  const base = String(row.baseUnit || '');
  if (!unit || !base) return '';
  const info = units.filter(function (u) { return u.unit === unit; })[0];
  if (!info) {
    return '未配置「' + unit + '」换算，不能开单';
  }
  const factor = Number(info.factor || 1);
  if (factor <= 1) return '';
  const price = Number(row.price || 0);
  const text = '1' + unit + '=' + (Math.round(factor * 10000) / 10000) + base;
  return price > 0
    ? text + '，折合 ' + (Math.round(price / factor * 10000) / 10000) + ' 元/' + base
    : text;
}

function reconcilePrintPref(row) {
  const goodsId = row && row.goods_id ? Number(row.goods_id) : null;
  if (!goodsId) {
    row.hideSpec = false;
    row.hideSpecTouched = false;
    row.hideSpecGoodsId = null;
    return;
  }
  if (row.hideSpecGoodsId !== null && String(row.hideSpecGoodsId) === String(goodsId)) return;
  row.hideSpecGoodsId = goodsId;
  row.hideSpecTouched = false;
  row.hideSpec = !!printPrefMap[goodsId];
}

async function togglePrintSpec(index, checked) {
  const row = sellRows[index];
  if (!row || !row.goods_id) return toast('请先选择商品，再设置是否打印规格', 'err');
  if (!currentCustomer || !currentCustomer.id) return toast('请先选择客户，系统要按“客户 + 商品”记住这个设置', 'err');
  if (isOrderLocked()) return toast('这张单据已锁定，不能再改打印规格设置', 'err');
  const previous = !!row.hideSpec;
  const hide = typeof checked === 'boolean' ? !checked : !previous;
  row.hideSpec = hide;
  row.hideSpecTouched = true;
  row.hideSpecGoodsId = row.goods_id;
  sellRows.forEach(function (item) {
    if (item.goods_id && String(item.goods_id) === String(row.goods_id)) {
      item.hideSpec = hide;
      item.hideSpecTouched = true;
      item.hideSpecGoodsId = item.goods_id;
    }
  });
  renderSellTable();
  try {
    await api('/customers/' + encodeURIComponent(currentCustomer.id) + '/print-pref', {
      method: 'PUT',
      body: { goods_id: row.goods_id, hide_spec: hide }
    });
    printPrefMap[Number(row.goods_id)] = hide;
    toast(hide
      ? '已记住：这个客户以后打印“' + row.pname + '”时不显示规格'
      : '已恢复：这个客户以后打印“' + row.pname + '”时显示规格', 'ok');
  } catch (err) {
    sellRows.forEach(function (item) {
      if (item.goods_id && String(item.goods_id) === String(row.goods_id)) item.hideSpec = previous;
    });
    renderSellTable();
    toast('保存打印隐藏设置失败：' + err.message, 'err');
  }
}

function specEyeIcon(hidden) {
  if (hidden) {
    return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">' +
      '<path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12Z"></path>' +
      '<circle cx="12" cy="12" r="2.8"></circle>' +
      '<path d="M4 3.5 20 20.5"></path></svg>';
  }
  return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">' +
    '<path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12Z"></path>' +
    '<circle cx="12" cy="12" r="2.8"></circle></svg>';
}

function renderSellTable() {
  const tbody = $('sellTableBody');
  const dis = isOrderLocked() ? ' disabled' : '';
  const priceDis = dis || (!canDo('sale.price') ? ' readonly' : '');
  const qtyDis = dis || (!canDo('sale.qty') ? ' readonly' : '');
  tbody.innerHTML = sellRows.map(function (row, index) {
    reconcilePrintPref(row);
    const ro = row.goods_id ? ' readonly' : '';
    const specHidden = row.hideSpec ? ' spec-hidden' : '';
    const locked = isOrderLocked();
    const canPref = !!(row.goods_id && currentCustomer && currentCustomer.id && !locked && canDo('sale.printSpec'));
    const eyeDisabled = canPref ? '' : ' disabled';
    const eyeTitle = !row.goods_id
      ? '请先选择商品'
      : (!currentCustomer || !currentCustomer.id
        ? '请先选择客户'
        : (locked ? '单据已锁定' : (row.hideSpec ? '打印规格已隐藏，点击恢复显示' : '打印时显示规格，点击隐藏')));
    return '<tr class="border-b' + (row.hideSpec ? ' print-spec-hidden-row' : '') + '">' +
      '<td class="text-center"><button onclick="delRow(' + index + ')" class="' + permButtonClass(['sale.delRow'], 'text-red-500') + ' text-lg leading-none" title="删除本行"' + (canDo('sale.delRow') ? dis : ' disabled') + '>－</button></td>' +
      '<td><input class="w-full min-w-0 border px-1 py-1" value="' + esc(row.pid) + '" placeholder="编码（点此选择）" ' +
      'oninput="sellRows[' + index + '].pid=this.value" onchange="onPidChange(' + index + ')" ' +
      'onclick="if(!this.disabled&&!sellRows[' + index + '].pid)openProductModal(' + index + ')" ' +
      'ondblclick="if(!this.disabled)openProductModal(' + index + ')" ' +
      'onkeydown="if(event.key===\'Enter\'){this.blur();}"' + dis + '></td>' +
      '<td class="relative name-cell"><input class="w-full min-w-0 border px-1 py-1" value="' + esc(row.pname) + '" placeholder="品名（输入联想）" oninput="onPnameInput(' + index + ',this.value)" onkeydown="onNameKeydown(event,' + index + ')"' + dis + '>' +
      '<div class="name-suggest hidden fixed bg-white border shadow-lg z-50 max-h-64 overflow-auto text-xs" onscroll="onNameScroll(event,' + index + ')"></div></td>' +
      '<td class="relative spec-cell">' +
      '<input class="w-full min-w-0 border px-1 py-1 bg-gray-50 spec-input-with-eye' + specHidden + '" value="' + esc(displaySpec(row)) + '" placeholder="点此选择/输入规格" title="' + (row.hideSpec ? '打印时该行规格留空（已按客户记忆）' : '') + '" ' +
      'oninput="onSpecInput(' + index + ',this.value)" onfocus="openSpecSuggest(' + index + ')" ' +
      'onkeydown="onSpecKeydown(event,' + index + ')" onblur="onSpecBlur(' + index + ',event)"' + dis + '>' +
      '<button type="button" class="spec-eye-btn' + (row.hideSpec ? ' is-hidden' : '') + '" title="' + eyeTitle + '" aria-label="' + eyeTitle + '" onclick="togglePrintSpec(' + index + ')"' + eyeDisabled + '>' + specEyeIcon(row.hideSpec) + '</button>' +
      '<div class="spec-suggest hidden fixed bg-white border shadow-lg z-50 max-h-56 overflow-auto text-xs"></div></td>' +
      '<td>' + unitSelectHtml(row, index, dis) + '</td>' +
      '<td><input type="number" step="0.01" min="0" class="w-full border px-1 py-1" value="' + esc(row.qty) + '" placeholder="数量" oninput="updateQty(' + index + ',this.value)"' + qtyDis + '></td>' +
      '<td>' +
      '<input type="number" step="0.01" min="0" class="w-full border px-1 py-1" list="priceList_' + index + '" value="' + esc(row.price) + '" placeholder="单价" oninput="updatePrice(' + index + ',this.value)" onchange="onPriceCommit(' + index + ')"' + priceDis + '>' +
      '<datalist id="priceList_' + index + '">' + historyOptions(row) + '</datalist>' +
      '<div class="price-history" id="priceHint_' + index + '" title="' + esc(historyTitle(row)) + '">' + esc(historyText(row)) + '</div>' +
      '</td>' +
      '<td><input class="w-full border px-1 py-1 bg-gray-50" readonly value="' + money(row.amount) + '"></td>' +
      '<td><input type="date" class="w-full border px-1 py-1 text-xs" value="' + esc(row.makeDate) + '" onchange="updateMakeDate(' + index + ',this.value)"' + dis + '></td>' +
      '<td><input type="date" class="w-full border px-1 py-1 text-xs" value="' + esc(row.expDate) + '" onchange="updateExpireDate(' + index + ',this.value)"' + dis + '></td>' +
      '<td><input class="w-full min-w-0 border px-1 py-1" value="' + esc(row.remark) + '" placeholder="备注" oninput="sellRows[' + index + '].remark=this.value"' + dis + '></td>' +
      '</tr>';
  }).join('');
  sellRowsDirty = false;
  calcTotal();
}

function focusSellCell(index, cellIndex) {
  const tbody = $('sellTableBody');
  const tr = tbody && tbody.rows[index];
  if (!tr) return;
  const cell = tr.cells[cellIndex];
  const input = cell && cell.querySelector('input');
  if (!input || input.disabled) return;
  input.focus();
  if (input.select) input.select();
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function highlightMatch(text, kw) {
  const safe = esc(text);
  if (!kw) return safe;
  try {
    return safe.replace(new RegExp('(' + escapeRegExp(esc(kw)) + ')', 'ig'), '<mark class="bg-yellow-200">$1</mark>');
  } catch (e) {
    return safe;
  }
}

function onPnameInput(index, value) {
  if (isOrderLocked()) return;
  const row = sellRows[index];
  if (!row) return;
  const previous = row.pname;
  row.pname = value;
  if (value !== previous) row.pendingNoSpec = false;
  scheduleAudit('product_typing', { row_index: index, field: 'goods_name', value: value }, 1000);
  if (row.goods_id && value !== previous) {
    row.goods_id = null;
    row.pid = '';
    row.stock_id = null;
    row.spec = '';
    row.unit = '';
    row.units = [];
    row.baseUnit = '';
    row.allowUnitEdit = true;
    row.packageQty = 1;
    row.packageUnit = '';
    row.saleUnit = '';
    row.priceUnit = '';
    row.price = '';
    row.priceAuto = false;
    row.specFor = '';
    row.specOptions = [];
    const tr = $('sellTableBody').rows[index];
    if (tr && tr.cells[1]) {
      const codeInput = tr.cells[1].querySelector('input');
      if (codeInput) codeInput.value = '';
      if (tr.cells[3]) {
        const specInput = tr.cells[3].querySelector('input');
        if (specInput) specInput.value = '';
      }
      if (tr.cells[4]) {
        tr.cells[4].innerHTML = unitSelectHtml(row, index, isOrderLocked() ? ' disabled' : '');
      }
    }
    updatePriceCell(index);
  }
  clearTimeout(nameSuggestTimer);
  if (!String(value || '').trim()) {
    closeNameSuggest();
    return;
  }
  nameSuggestTimer = setTimeout(function () {
    searchNameSuggest(index, row.pname, false);
  }, 300);
}

async function searchNameSuggest(index, kw, append) {
  kw = String(kw || '').trim();
  if (!kw) return;
  if (!append) {
    nameSuggest = { index: index, items: [], active: -1, kw: kw, offset: 0, hasMore: false, loading: true };
  } else {
    if (nameSuggest.index !== index || nameSuggest.kw !== kw || !nameSuggest.hasMore || nameSuggest.loading) return;
    nameSuggest.loading = true;
  }
  try {
    const offset = append ? nameSuggest.items.length : 0;
    const data = await api('/goods/names?' + buildQuery({ kw: kw, limit: 20, offset: offset }));
    if (nameSuggest.index !== index || nameSuggest.kw !== kw) return;
    const items = data.items || [];
    nameSuggest.items = append ? nameSuggest.items.concat(items) : items;
    nameSuggest.hasMore = items.length >= 20;
    nameSuggest.loading = false;
    nameSuggest.active = -1;
    renderNameSuggest(index);
  } catch (err) {
    if (nameSuggest.index === index) {
      nameSuggest.loading = false;
      nameSuggest.items = [];
      nameSuggest.hasMore = false;
      renderNameSuggest(index, err.message);
    }
  }
}

function renderNameSuggest(index, errorText) {
  const tr = $('sellTableBody').rows[index];
  if (!tr || !tr.cells[2]) return;
  const box = tr.cells[2].querySelector('.name-suggest');
  if (!box) return;
  const input = tr.cells[2].querySelector('input');
  if (input) positionSuggestBox(box, input, 340);
  if (nameSuggest.index !== index || !nameSuggest.kw) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  if (errorText) {
    box.innerHTML = '<div class="px-2 py-3 text-gray-400">联想暂不可用，可继续手工录入或使用“查”</div>';
    box.classList.remove('hidden');
    return;
  }
  if (!nameSuggest.items.length) {
    box.innerHTML = '<div class="px-2 py-3 text-gray-400">未查询到匹配商品</div>';
    box.classList.remove('hidden');
    return;
  }
  const keepScroll = box.scrollTop;
  box.innerHTML = nameSuggest.items.map(function (g, i) {
    return '<div class="name-suggest-item px-2 py-1.5 border-b cursor-pointer hover:bg-blue-50 ' +
      (i === nameSuggest.active ? 'bg-blue-100' : '') + '" data-name="' + esc(g.name) + '">' +
      '<span class="font-medium">' + highlightMatch(g.name, nameSuggest.kw) + '</span>' +
      '<span class="text-gray-400 ml-2">' + esc(g.spec_count) + ' 个规格</span>' +
      '<span class="text-gray-300 ml-2 font-mono">' + esc(g.sample_code || '') + '</span></div>';
  }).join('') + (nameSuggest.hasMore ? '<div class="px-2 py-1 text-center text-gray-400 name-more">向下滚动加载更多</div>' : '');
  box.querySelectorAll('.name-suggest-item').forEach(function (el) {
    el.addEventListener('mousedown', function (event) { event.preventDefault(); });
    el.addEventListener('click', function () {
      selectNameGoods(index, el.dataset.name);
    });
  });
  box.scrollTop = keepScroll;
  box.classList.remove('hidden');
}

function paintNameActive(index) {
  const tr = $('sellTableBody').rows[index];
  if (!tr) return;
  tr.cells[2].querySelectorAll('.name-suggest-item').forEach(function (el, i) {
    el.classList.toggle('bg-blue-100', i === nameSuggest.active);
  });
}

function onNameKeydown(event, index) {
  const tr = $('sellTableBody').rows[index];
  const box = tr && tr.cells[2] ? tr.cells[2].querySelector('.name-suggest') : null;
  if (!box || box.classList.contains('hidden')) return;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    if (!nameSuggest.items.length) return;
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    nameSuggest.active = (nameSuggest.active + delta + nameSuggest.items.length) % nameSuggest.items.length;
    paintNameActive(index);
    const activeEl = box.querySelectorAll('.name-suggest-item')[nameSuggest.active];
    if (activeEl) activeEl.scrollIntoView({ block: 'nearest' });
  } else if (event.key === 'Enter') {
    if (nameSuggest.items.length) {
      event.preventDefault();
      const item = nameSuggest.items[nameSuggest.active >= 0 ? nameSuggest.active : 0];
      selectNameGoods(index, item.name);
    }
  } else if (event.key === 'Escape') {
    event.preventDefault();
    closeNameSuggest();
  }
}

function onNameScroll(event, index) {
  const box = event.currentTarget;
  if (box.scrollTop + box.clientHeight >= box.scrollHeight - 12 && nameSuggest.hasMore && !nameSuggest.loading) {
    searchNameSuggest(index, nameSuggest.kw, true);
  }
}

function closeNameSuggest() {
  clearTimeout(nameSuggestTimer);
  document.querySelectorAll('.name-suggest').forEach(function (el) {
    el.classList.add('hidden');
    el.innerHTML = '';
  });
  nameSuggest = { index: null, items: [], active: -1, kw: '', offset: 0, hasMore: false, loading: false };
}

function selectNameGoods(index, name) {
  closeNameSuggest();
  selectProductName(index, name);
}

function cellInput(index, cellIndex) {
  const tr = $('sellTableBody').rows[index];
  return tr && tr.cells[cellIndex] ? tr.cells[cellIndex].querySelector('input') : null;
}

function setCellValue(index, cellIndex, value) {
  const input = cellInput(index, cellIndex);
  if (input) input.value = value;
}

function positionSuggestBox(box, input, minWidth) {
  const rect = input.getBoundingClientRect();
  const margin = 8;
  const gap = 1;
  const wantedHeight = 224;
  const belowSpace = window.innerHeight - rect.bottom - margin;
  const aboveSpace = rect.top - margin;
  // 下方空间不足时向上展开，避免被窗口底部或任务栏遮住
  const placeAbove = belowSpace < 160 && aboveSpace > belowSpace;
  const maxWidth = Math.max(120, window.innerWidth - margin * 2);
  const width = Math.min(Math.max(rect.width, minWidth), maxWidth);

  box.style.left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin)) + 'px';
  box.style.width = width + 'px';
  if (placeAbove) {
    box.style.top = 'auto';
    box.style.bottom = (window.innerHeight - rect.top + gap) + 'px';
    box.style.maxHeight = Math.max(72, Math.min(wantedHeight, aboveSpace)) + 'px';
  } else {
    box.style.bottom = 'auto';
    box.style.top = (rect.bottom + gap) + 'px';
    box.style.maxHeight = Math.max(72, Math.min(wantedHeight, belowSpace)) + 'px';
  }
}

function specCacheKey(name) {
  return String(name || '').trim().toLowerCase() + '|' + (currentCustomer ? 'c' + currentCustomer.id : 'anon');
}

function loadSpecOptions(name) {
  const key = specCacheKey(name);
  if (specCache[key]) return Promise.resolve(specCache[key]);
  return api('/goods/specs?' + buildQuery({
    name: name,
    customer_id: currentCustomer ? currentCustomer.id : ''
  })).then(function (data) {
    specCache[key] = data.items || [];
    return specCache[key];
  }).catch(function (err) {
    toast('加载规格失败：' + err.message, 'err');
    return specCache[key] || [];
  });
}

function clearSpecCache(name) {
  const prefix = String(name || '').trim().toLowerCase() + '|';
  Object.keys(specCache).forEach(function (key) {
    if (key.indexOf(prefix) === 0) delete specCache[key];
  });
}

/* 同步规格下拉缓存里的单位/参考价 */
function updateSpecCacheGoods(name, goodsId, patch) {
  const prefix = String(name || '').trim().toLowerCase() + '|';
  Object.keys(specCache).forEach(function (key) {
    if (key.indexOf(prefix) !== 0) return;
    (specCache[key] || []).forEach(function (item) {
      if (Number(item.goods_id) !== Number(goodsId)) return;
      Object.assign(item, patch || {});
    });
  });
}

/* 单位切换：价格按当前单位价自动带出；不再反写商品主档单位 */
async function onUnitCommit(index, value) {
  const row = sellRows[index];
  if (!row) return;
  const wasPendingNoSpec = row.pendingNoSpec;
  row.unit = String(value || '').trim();
  const currentGoods = row.goods_id ? findGoodsById(row.goods_id) : null;
  if (currentGoods && String(currentGoods.spec || '').trim()) {
    row.spec = String(currentGoods.spec || '').trim();
  }
  row.history = historyForUnit(row, row.unit);
  if (row.goods_id) {
    row.price = saleUnitPrice(row, row.unit);
  }
  row.unitChanged = true;
  updatePriceCell(index);
  calcRowAmount(index);
  renderSellTable();
  auditOrder('unit_changed', {
    row_index: index,
    field: 'unit',
    value: row.unit,
    goods_id: row.goods_id || null,
    goods_code: row.pid || '',
    goods_name: row.pname || '',
    spec: row.spec || '',
    unit: row.unit || '',
    qty: Number(row.qty) || 0,
    price: Number(row.price) || 0,
    detail: { row: auditRowSnapshot(row, index) }
  });
  // 用户先点了“（无规格）”，单位是随后才填的：这里补做建档/挂商品，
  // 否则这一行会一直只有品名、没有 goods_id，保存和打印时被过滤掉。
  if (wasPendingNoSpec && row.unit && !row.goods_id && !row.specBusy) {
    row.pendingNoSpec = false;
    setTimeout(function () { commitSpecText(index); }, 0);
  }
}

function priceForUnit(row, basePrice) {
  if (basePrice === '' || basePrice === null || basePrice === undefined) return '';
  const unit = (row.units || []).find(function (u) { return u.unit === row.unit; });
  const factor = Number((unit && unit.factor) || 1);
  return Math.round(Number(basePrice) * factor * 10000) / 10000;
}

function unitPrice(row, unitName) {
  const unit = (row.units || []).find(function (u) { return u.unit === unitName; });
  if (unit && unit.price !== null && unit.price !== undefined && Number(unit.price) > 0) return Number(unit.price);
  const baseUnit = (row.units || []).find(function (u) { return u.is_base; });
  const basePrice = baseUnit && baseUnit.price !== null && baseUnit.price !== undefined
    ? Number(baseUnit.price)
    : row.defaultPrice;
  if (basePrice === null || basePrice === undefined || basePrice === '') return '';
  if (!(Number(basePrice) > 0)) return '';
  return Math.round(Number(basePrice) * Number((unit && unit.factor) || 1) * 10000) / 10000;
}

/* 包装单位显示完整规格：优先使用商品单位表里配置的规格文字 */
function displaySpec(row) {
  const spec = String(row.spec || '').trim();
  const unitName = String(row.unit || '').trim();
  const unit = (row.units || []).find(function (u) { return u.unit === unitName; });
  if (unit && String(unit.spec_text || '').trim()) return String(unit.spec_text).trim();
  if (!spec || spec.indexOf('*') >= 0 || spec.indexOf('×') >= 0) return spec;
  const baseUnit = row.baseUnit || ((row.units || []).find(function (u) { return u.is_base; }) || {}).unit || '';
  const slashIndex = spec.indexOf('/');
  if (slashIndex >= 0) {
    return spec;
  }
  if (baseUnit && spec.toLowerCase().slice(-baseUnit.length) === baseUnit.toLowerCase()) return spec;
  const factor = Number((unit && unit.factor) || 1);
  if (factor > 1 && baseUnit) {
    return spec + '*' + String(factor) + baseUnit;
  }
  return spec;
}

/* 打印用规格：24kg/袋这种包装规格，只有按“袋”卖才打印；
   按 kg 等最小单位卖时留空，避免把一整袋的包装规格写到散装行上。 */
function printSpec(row) {
  if (!row || row.hideSpec) return '';
  const spec = displaySpec(row);
  if (!spec) return '';
  const unitName = String(row.unit || '').trim();
  const unit = (row.units || []).find(function (u) { return u.unit === unitName; });
  // 商品资料里给这个单位单独填了“打印规格”，就按填的原样打印；
  // 只有没填时才走下面的旧规则，避免把“24kg/袋”打印到按 kg 卖的散装行。
  if (unit && String(unit.spec_text || '').trim()) return spec;
  const baseUnit = row.baseUnit || ((row.units || []).find(function (u) { return u.is_base; }) || {}).unit || '';
  const packMatch = spec.match(/\/\s*([^/*×]+?)\s*$/);
  if (packMatch) {
    return packMatch[1] === unitName ? spec : '';
  }
  if (/[/*×]/.test(spec) && baseUnit && unitName === baseUnit) return '';
  return spec;
}

/* 记住价格后同步规格下拉里的客户价显示 */
function updateSpecCachePrice(name, goodsId, price, history) {
  const prefix = String(name || '').trim().toLowerCase() + '|';
  Object.keys(specCache).forEach(function (key) {
    if (key.indexOf(prefix) !== 0) return;
    (specCache[key] || []).forEach(function (item) {
      if (Number(item.goods_id) !== Number(goodsId)) return;
      item.price = price;
      item.history = history || item.history || [];
    });
  });
}

/* 选定品名后：清空旧规格/编码/价格，加载该品名的全部规格并弹出选择框 */
async function selectProductName(index, name) {
  if (isOrderLocked()) return;
  const row = sellRows[index];
  if (!row) return;
  name = String(name || '').trim();
  if (!name) return;
  row.pname = name;
  row.pid = '';
  row.goods_id = null;
  row.pendingNoSpec = false;
  row.stock_id = null;
  row.spec = '';
  row.unit = '';
  row.price = '';
  row.priceAuto = false;
  row.history = [];
  row.defaultPrice = null;
  row.specFor = '';
  row.specOptions = [];
  setCellValue(index, 2, name);
  setCellValue(index, 1, '');
  setCellValue(index, 3, '');
  setCellValue(index, 4, '');
  updatePriceCell(index);
  calcRowAmount(index);
  const items = await loadSpecOptions(name);
  if (sellRows[index] !== row) return;
  row.specOptions = items;
  row.specFor = name;
  openSpecSuggest(index);
  const input = cellInput(index, 3);
  if (input) input.focus();
}

function openSpecSuggest(index) {
  const row = sellRows[index];
  const tr = $('sellTableBody').rows[index];
  if (!row || !tr || !tr.cells[3]) return;
  const box = tr.cells[3].querySelector('.spec-suggest');
  const input = tr.cells[3].querySelector('input');
  if (!box || !input) return;
  const name = String(row.pname || '').trim();
  if (!name) {
    positionSuggestBox(box, input, 320);
    box.innerHTML = '<div class="px-2 py-3 text-gray-400">请先输入并选择品名，再选择规格</div>';
    box.classList.remove('hidden');
    specSuggest = { index: index, items: [], active: -1, name: '', loading: false };
    return;
  }
  if (row.specFor !== name) {
    specSuggest = { index: index, items: [], active: -1, name: name, loading: true };
    positionSuggestBox(box, input, 340);
    box.innerHTML = '<div class="px-2 py-3 text-gray-400">加载规格…</div>';
    box.classList.remove('hidden');
    loadSpecOptions(name).then(function (items) {
      const current = sellRows[index];
      if (!current) return;
      current.specOptions = items;
      current.specFor = name;
      if (specSuggest.index === index && specSuggest.name === name) {
        specSuggest.items = items;
        specSuggest.loading = false;
        renderSpecSuggest(index);
      }
    });
    return;
  }
  specSuggest = { index: index, items: row.specOptions || [], active: -1, name: name, loading: false };
  renderSpecSuggest(index);
}

function renderSpecSuggest(index) {
  const row = sellRows[index];
  const tr = $('sellTableBody').rows[index];
  if (!row || !tr || !tr.cells[3]) return;
  const box = tr.cells[3].querySelector('.spec-suggest');
  const input = tr.cells[3].querySelector('input');
  if (!box || !input) return;
  const kw = String(row.spec || '').trim().toLowerCase();
  const all = specSuggest.items || [];
  if (specSuggest.loading) {
    positionSuggestBox(box, input, 360);
    box.innerHTML = '<div class="px-2 py-3 text-gray-400">加载规格…</div>';
    box.classList.remove('hidden');
    return;
  }
  let items = kw ? all.filter(function (item) {
    return String(item.spec || '').toLowerCase().indexOf(kw) >= 0 ||
      String(item.code || '').toLowerCase().indexOf(kw) >= 0;
  }) : all.slice();
  const noSpecItems = all.filter(function (item) { return !String(item.spec || '').trim(); });
  const hasNoSpec = noSpecItems.length > 0;
  const wantsNoSpec = kw && ('无规格'.indexOf(kw) >= 0 || kw.indexOf('无') >= 0);
  if (!kw) {
    // 无论该品名是否已有 150g、400g 等规格，“无规格”始终作为第一项可选
    items = hasNoSpec
      ? noSpecItems.concat(items.filter(function (item) { return String(item.spec || '').trim(); }))
      : [{ spec: '', __noSpecNew: true }].concat(items);
  } else if (wantsNoSpec) {
    items = hasNoSpec
      ? noSpecItems.concat(items.filter(function (item) { return String(item.spec || '').trim(); }))
      : [{ spec: '', __noSpecNew: true }].concat(items);
  }
  positionSuggestBox(box, input, 360);
  if (!items.length) {
    box.innerHTML = '<div class="px-2 py-2 text-gray-500">' +
      '没有匹配的规格。按回车将按“' + esc(row.pname) + ' / ' + esc(row.spec) + '”新建规格并自动生成编码。' +
      '</div>';
    box.classList.remove('hidden');
    return;
  }
  box.innerHTML = items.map(function (item, i) {
    if (item.__noSpecNew) {
      return '<div class="spec-suggest-item px-2 py-1.5 border-b cursor-pointer hover:bg-blue-50 ' +
        (i === specSuggest.active ? 'bg-blue-100' : '') + '" data-spec="">' +
        '<span class="font-medium">（无规格）</span>' +
        '<span class="text-primaryBlue ml-2">新建</span>' +
        '<span class="text-gray-500 ml-2">以“单位”框填写的单位作为最小单位，自动生成编码</span></div>';
    }
    const priceText = item.price !== null && item.price !== undefined
      ? '客户价 ￥' + money(item.price)
      : (item.default_price !== null && item.default_price !== undefined ? '参考 ￥' + money(item.default_price) : '无价格记忆');
    const unitLabel = item.unit || (item.unit_placeholder ? '未设单位' : '');
    return '<div class="spec-suggest-item px-2 py-1.5 border-b cursor-pointer hover:bg-blue-50 ' +
      (i === specSuggest.active ? 'bg-blue-100' : '') + '" data-spec="' + esc(item.spec) + '">' +
      '<span class="font-medium">' + esc(item.spec || '（无规格）') + '</span>' +
      '<span class="text-gray-400 ml-2">' + esc(unitLabel) + '</span>' +
      '<span class="text-gray-500 ml-2 font-mono">' + esc(item.code) + '</span>' +
      '<span class="text-primaryBlue ml-2">' + esc(priceText) + '</span></div>';
  }).join('') + '<div class="px-2 py-1 text-gray-400 border-t">直接输入新规格后回车建档；不填规格、填好单位后回车，按“无规格”建档</div>';
  box.querySelectorAll('.spec-suggest-item').forEach(function (el) {
    el.addEventListener('mousedown', function (event) { event.preventDefault(); });
    el.addEventListener('click', function () { chooseSpec(index, el.dataset.spec); });
  });
  box.classList.remove('hidden');
}

function onSpecInput(index, value) {
  const row = sellRows[index];
  if (!row) return;
  const previous = row.spec;
  row.spec = value;
  if (value !== previous) row.pendingNoSpec = false;
  if (row.goods_id && value !== previous) {
    row.goods_id = null;
    row.pid = '';
    row.stock_id = null;
    row.unit = '';
    row.units = [];
    row.baseUnit = '';
    row.allowUnitEdit = true;
    row.history = [];
    row.defaultPrice = null;
    row.price = '';
    row.priceAuto = false;
    setCellValue(index, 1, '');
    const tr = $('sellTableBody').rows[index];
    if (tr && tr.cells[4]) {
      tr.cells[4].innerHTML = unitSelectHtml(row, index, isOrderLocked() ? ' disabled' : '');
    }
    updatePriceCell(index);
    calcRowAmount(index);
  }
  if (specSuggest.index !== index) openSpecSuggest(index);
  else renderSpecSuggest(index);
}

function onSpecKeydown(event, index) {
  const tr = $('sellTableBody').rows[index];
  const box = tr && tr.cells[3] ? tr.cells[3].querySelector('.spec-suggest') : null;
  if (event.key === 'Escape') {
    closeSpecSuggest();
    return;
  }
  const visible = box && !box.classList.contains('hidden')
    ? Array.prototype.slice.call(box.querySelectorAll('.spec-suggest-item'))
    : [];
  // 规格留空时，回车按“无规格”建档；若已用方向键选中某条规格，则仍选该规格
  if (event.key === 'Enter' && !String((sellRows[index] || {}).spec || '').trim() &&
      specSuggest.active < 0) {
    event.preventDefault();
    closeSpecSuggest();
    commitSpecText(index);
    return;
  }
  if (!visible.length) {
    if (event.key === 'Enter') {
      event.preventDefault();
      closeSpecSuggest();
      commitSpecText(index);
      setTimeout(function () {
        const unitInput = cellInput(index, 4);
        if (unitInput) unitInput.focus();
      }, 0);
    }
    return;
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    specSuggest.active = (specSuggest.active + delta + visible.length) % visible.length;
    visible.forEach(function (el, i) { el.classList.toggle('bg-blue-100', i === specSuggest.active); });
    if (visible[specSuggest.active]) visible[specSuggest.active].scrollIntoView({ block: 'nearest' });
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const activeEl = visible[specSuggest.active >= 0 ? specSuggest.active : 0];
    if (activeEl) chooseSpec(index, activeEl.dataset.spec);
    else commitSpecText(index);
    setTimeout(function () {
      const unitInput = cellInput(index, 4);
      if (unitInput) unitInput.focus();
    }, 0);
  }
}

function onSpecBlur(index, event) {
  // 点击同一单元格内的“选”按钮时只展开规格，不触发新规格建档
  const next = event && event.relatedTarget;
  if (next && next.closest && next.closest('.spec-cell')) return;
  // 空规格不因失焦而自动建档，只在回车或点“新建无规格商品”时建档
  if (!String((sellRows[index] || {}).spec || '').trim()) return;
  setTimeout(function () { commitSpecText(index); }, 150);
}

function toggleSpecSuggest(index) {
  const tr = $('sellTableBody').rows[index];
  const box = tr && tr.cells[3] ? tr.cells[3].querySelector('.spec-suggest') : null;
  if (box && !box.classList.contains('hidden') && specSuggest.index === index) {
    closeSpecSuggest();
    return;
  }
  openSpecSuggest(index);
}

function closeSpecSuggest() {
  document.querySelectorAll('.spec-suggest').forEach(function (el) {
    el.classList.add('hidden');
    el.innerHTML = '';
  });
  specSuggest = { index: null, items: [], active: -1, name: '', loading: false };
}

function chooseSpec(index, specText) {
  const row = sellRows[index];
  if (!row) return;
  closeSpecSuggest();
  const item = (row.specOptions || []).find(function (s) {
    return String(s.spec || '') === String(specText || '');
  });
  if (!item) {
    if (!String(specText || '').trim()) {
      row.spec = '';
      row.pendingNoSpec = true;
      commitSpecText(index);
    }
    return;
  }
  applySpecToRow(index, item);
}

function applySpecToRow(index, item) {
  if (isOrderLocked()) return;
  const row = sellRows[index];
  if (!row) return;
  row.goods_id = Number(item.goods_id);
  row.pid = item.code || '';
  row.pendingNoSpec = false;
  row.spec = item.spec || '';
  row.allowUnitEdit = !String(item.spec || '').trim();
  row.units = item.units || [];
  row.baseUnit = item.base_unit || item.unit || '';
  row.unit = item.default_sale_unit || row.baseUnit;
  row.defaultPrice = item.default_price;
  row.shelfLifeDays = Number(item.shelf_life_days || 0);
  row.expireManual = false;
  row.stock_id = null;
  row.makeDate = '';
  row.expDate = '';
  const hasCustomerPrice = item.price !== null && item.price !== undefined;
  if (currentCustomer && row.goods_id) {
    const existing = priceMap[row.goods_id] || {};
    priceMap[row.goods_id] = Object.assign({}, existing, {
      goods_id: row.goods_id,
      price: hasCustomerPrice ? item.price : (existing.price !== undefined ? existing.price : null),
      history: item.history || existing.history || [],
      order_count: item.order_count || existing.order_count || 0
    });
  }
  row.history = historyForUnit(row, row.unit);
  const nextPrice = saleUnitPrice(row, row.unit);
  row.price = nextPrice === null || nextPrice === undefined ? '' : nextPrice;
  row.priceAuto = row.price !== '';
  row.unitChanged = false;
  renderSellTable();
  calcRowAmount(index);
  auditOrder('spec_selected', {
    row_index: index,
    goods_id: row.goods_id || null,
    goods_code: row.pid || '',
    goods_name: row.pname || '',
    spec: row.spec || '',
    unit: row.unit || '',
    qty: Number(row.qty) || 0,
    price: Number(row.price) || 0,
    detail: { row: auditRowSnapshot(row, index), rows: auditRowsSnapshot() }
  });
  if (stockConfig.mode === 'batch') {
    openBatchPicker(index, { id: row.goods_id, code: row.pid, name: row.pname });
  } else {
    loadDateMemo(index, { id: row.goods_id });
    const priceInput = cellInput(index, 6);
    if (priceInput) { priceInput.focus(); priceInput.select(); }
  }
}

/* 规格输入框失焦/回车：已有规格直接套用，新规格自动建档并生成编码 */
function commitSpecText(index) {
  const row = sellRows[index];
  if (!row || isOrderLocked() || row.specBusy) return;
  const name = String(row.pname || '').trim();
  const spec = String(row.spec || '').trim();
  if (spec && !name) {
    toast('请先输入并选择品名', 'err');
    return;
  }
  if (!name) return;
  if (!spec) {
    if (row.goods_id) return;
    if (!String(row.unit || '').trim()) {
      row.pendingNoSpec = true;
      toast('没有规格的新品，请先在“单位”里填写最小单位，如袋、件、kg', 'err');
      const unitInput = cellInput(index, 4);
      if (unitInput) { unitInput.focus(); unitInput.select && unitInput.select(); }
      return;
    }
    createSpec(index, '');
    return;
  }
  if (row.goods_id && String(row.spec).trim() === spec) return;
  const matched = (row.specOptions || []).find(function (item) {
    return String(item.spec || '').trim().toLowerCase() === spec.toLowerCase();
  });
  if (matched) {
    applySpecToRow(index, matched);
    return;
  }
  createSpec(index, spec);
}

async function createSpec(index, specText) {
  const row = sellRows[index];
  if (!row || row.specBusy) return;
  const name = String(row.pname || '').trim();
  const spec = String(specText || '').trim();
  if (!name) return;
  if (!spec && !String(row.unit || '').trim()) {
    toast('没有规格的新品，请先填写最小单位，如袋、件、kg', 'err');
    const unitInput = cellInput(index, 4);
    if (unitInput) { unitInput.focus(); unitInput.select && unitInput.select(); }
    return;
  }
  row.specBusy = true;
  let typedPrice = row.price;
  try {
    const data = await api('/goods/spec', {
      method: 'POST',
      body: {
        name: name,
        spec: spec,
        unit: row.unit || '',
        price: row.price === '' || row.price === null || row.price === undefined ? null : Number(row.price),
        customer_id: currentCustomer ? currentCustomer.id : null
      }
    });
    clearSpecCache(name);
    const goods = data.goods || {};
    const priceInfo = data.price || null;
    const label = goods.spec ? goods.name + ' / ' + goods.spec : goods.name + '（无规格）';
    toast(data.created
      ? ('新品“' + label + '”已建档，自动编码 ' + goods.code)
      : ('使用已有商品，编码 ' + goods.code), 'ok');
    if (sellRows[index] !== row) return;
    typedPrice = row.price;
    applySpecToRow(index, {
      goods_id: goods.id,
      code: goods.code,
      name: goods.name,
      spec: goods.spec,
      unit: data.unit || goods.unit,
      base_unit: goods.base_unit,
      units: goods.units || [],
      default_sale_unit: goods.default_sale_unit,
      default_purchase_unit: goods.default_purchase_unit,
      shelf_life_days: goods.shelf_life_days,
      default_price: goods.default_price,
      price: priceInfo ? priceInfo.price : null,
      history: priceInfo ? priceInfo.history : []
    });
    // 用户在单位填完后可能已经先输了单价，建档返回不能把它清掉
    if (typedPrice !== '' && typedPrice !== null && typedPrice !== undefined &&
        Number(typedPrice) > 0 && sellRows[index] === row) {
      row.price = typedPrice;
      updatePriceCell(index);
      calcRowAmount(index);
    }
    row.pendingNoSpec = false;
  } catch (err) {
    toast('新规格建档失败：' + err.message, 'err');
  } finally {
    row.specBusy = false;
  }
}

/* 单价输入完成：选了客户写入客户价记忆；未选客户写入商品参考价 */
async function saveReferencePrice(row, price) {
  const unit = (row.units || []).find(function (u) { return u.unit === row.unit; });
  const factor = Number((unit && unit.factor) || 1);
  const normalized = factor > 1 ? Math.round(Number(price) / factor * 10000) / 10000 : price;
  if (row.defaultPrice !== null && row.defaultPrice !== undefined &&
      Math.abs(Number(row.defaultPrice) - normalized) < 0.005) return;
  const saved = await api('/goods/' + row.goods_id + '/default-price', {
    method: 'PUT',
    body: { default_price: normalized }
  });
  row.defaultPrice = saved.default_price;
  const goods = findGoodsById(row.goods_id);
  if (goods) goods.default_price = saved.default_price;
  updateSpecCacheGoods(row.pname, row.goods_id, { default_price: saved.default_price });
}

async function onPriceCommit(index) {
  const row = sellRows[index];
  if (!row || !row.goods_id) return;
  if (row.price === '' || row.price === null || row.price === undefined) return;
  const price = Number(row.price);
  if (!isFinite(price) || price < 0) return;
  auditOrder('price_committed', {
    row_index: index,
    field: 'price',
    value: row.price,
    goods_id: row.goods_id,
    goods_code: row.pid || '',
    goods_name: row.pname || '',
    spec: row.spec || '',
    unit: row.unit || '',
    qty: Number(row.qty) || 0,
    price: price,
    detail: { row: auditRowSnapshot(row, index) }
  });

  // 0 元（赠品/免单）不写入参考价和客户价记忆，避免以后新单自动带出 0
  if (!(price > 0)) return;

  if (!currentCustomer) {
    try {
      await saveReferencePrice(row, price);
    } catch (err) {
      toast('参考价保存失败：' + err.message, 'err');
    }
    return;
  }
  try {
    const unitData = customerUnitPriceData(row, row.unit);
    const remembered = unitData && unitData.price !== null && unitData.price !== undefined
      ? Math.abs(Number(unitData.price) - price) < 0.005
      : (row.unit === row.baseUnit && priceMap[row.goods_id] && priceMap[row.goods_id].price !== null &&
         priceMap[row.goods_id].price !== undefined && Math.abs(Number(priceMap[row.goods_id].price) - price) < 0.005);
    if (!remembered) {
      const saved = await api('/prices', {
        method: 'PUT',
        body: { user_id: currentCustomer.id, goods_id: row.goods_id, price: price, unit: row.unit }
      });
      const entry = priceMap[row.goods_id] || { goods_id: row.goods_id, price: null, history: [] };
      entry.unit_prices = entry.unit_prices || {};
      entry.unit_prices[row.unit] = {
        price: Number(saved.price !== null && saved.price !== undefined ? saved.price : price),
        history: saved.history || [],
        order_count: saved.order_count || 0,
        last_used_at: saved.last_used_at || null
      };
      if (row.unit === row.baseUnit || !row.baseUnit) {
        entry.price = Number(saved.price !== null && saved.price !== undefined ? saved.price : price);
        entry.history = saved.history || [];
        updateSpecCachePrice(row.pname, row.goods_id, entry.price, entry.history);
      }
      priceMap[row.goods_id] = entry;
      row.history = saved.history || [];
      updatePriceCell(index);
      toast('已记住 ' + currentCustomer.name + ' 的客户价 ￥' + money(price), 'ok');
    }
    // 新商品还没有参考价时，把第一次录入的单价补进商品档案，商品资料里可直接看到
    if (row.defaultPrice === null || row.defaultPrice === undefined) {
      await saveReferencePrice(row, price);
    }
  } catch (err) {
    toast('客户价记忆失败：' + err.message, 'err');
  }
}

document.addEventListener('mousedown', function (event) {
  if (!event.target.closest('.name-suggest') && !event.target.closest('.name-cell')) closeNameSuggest();
  if (!event.target.closest('.spec-suggest') && !event.target.closest('.spec-cell')) closeSpecSuggest();
  if (!event.target.closest('.purchase-name-suggest') && !event.target.closest('.purchase-name-cell')) closePurchaseNameSuggest();
  if (!event.target.closest('.purchase-spec-suggest') && !event.target.closest('.purchase-spec-cell')) closePurchaseSpecSuggest();
  if (!event.target.closest('#purchaseGoodsSuggest') && !event.target.closest('#purchaseGoodsKw')) closePurchaseGoodsSuggest();
  if (!event.target.closest('#detailCustomerSuggest') && !event.target.closest('#detailCustomer')) closeDetailCustomerSuggest();
  if (!event.target.closest('#detailGoodsSuggest') && !event.target.closest('#detailGoods')) closeDetailGoodsSuggest();
});

function modalVisible(id) {
  const el = $(id);
  return !!el && !el.classList.contains('hidden');
}

/* Esc 关闭当前弹窗；Enter 在表格内按从左到右、从上到下跳到下一格，末格自动新建行 */
document.addEventListener('keydown', function (event) {
  if (event.key === 'Escape') {
    closeNameSuggest();
    closeSpecSuggest();
    closePurchaseNameSuggest();
    closePurchaseSpecSuggest();
    if (modalVisible('printPreviewModal')) { closePrintPreview(); event.preventDefault(); return; }
    if (modalVisible('orderDetailModal')) { closeOrderDetail(); event.preventDefault(); return; }
    if (modalVisible('priceModal')) { closePriceModal(); event.preventDefault(); return; }
    if (modalVisible('goodsModal')) { closeGoodsModal(); event.preventDefault(); return; }
    if (modalVisible('customerModal')) { closeCustomerModal(); event.preventDefault(); return; }
    if (modalVisible('batchModal')) { closeBatchModal(); event.preventDefault(); return; }
    if (modalVisible('productModal')) { closeProductModal(); event.preventDefault(); return; }
    return;
  }
  if (event.key !== 'Enter' || event.defaultPrevented || event.isComposing) return;
  const target = event.target;
  if (!target || !target.matches || !target.matches('input, select')) return;
  if (target.type === 'checkbox' || target.type === 'radio' || target.readOnly || target.disabled) return;
  const tr = target.closest('tr');
  if (!tr) return;
  const fields = Array.prototype.slice.call(tr.querySelectorAll('input, select, textarea')).filter(function (el) {
    return !el.disabled && !el.readOnly && el.type !== 'hidden' && el.type !== 'checkbox' && el.type !== 'radio';
  });
  const index = fields.indexOf(target);
  if (index < 0) return;
  event.preventDefault();
  const tbody = tr.parentElement;
  const rowIndex = Array.prototype.indexOf.call(tbody.rows, tr);
  if (index < fields.length - 1) {
    setTimeout(function () {
      const field = fieldByIndex(tbody.id, rowIndex, index + 1);
      if (field) { field.focus(); if (field.select) field.select(); }
    }, 0);
    return;
  }
  if (tbody && tbody.id === 'sellTableBody') {
    if (isOrderLocked()) { target.blur(); return; }
    addRow();
    setTimeout(function () { focusFirstField('sellTableBody'); }, 0);
  } else if (tbody && tbody.id === 'purchaseTableBody') {
    addPurchaseRow();
    setTimeout(function () { focusFirstField('purchaseTableBody'); }, 0);
  } else {
    target.blur();
  }
});

function fieldByIndex(tbodyId, rowIndex, fieldIndex) {
  const tbody = $(tbodyId);
  if (!tbody || !tbody.rows[rowIndex]) return null;
  const fields = Array.prototype.slice.call(tbody.rows[rowIndex].querySelectorAll('input, select, textarea')).filter(function (el) {
    return !el.disabled && !el.readOnly && el.type !== 'hidden' && el.type !== 'checkbox' && el.type !== 'radio';
  });
  return fields[fieldIndex] || null;
}

function focusFirstField(tbodyId) {
  const tbody = $(tbodyId);
  if (!tbody || !tbody.rows.length) return;
  const tr = tbody.rows[tbody.rows.length - 1];
  const field = Array.prototype.slice.call(tr.querySelectorAll('input, select')).filter(function (el) {
    return !el.disabled && !el.readOnly && el.type !== 'hidden';
  })[0];
  if (field) field.focus();
}

document.addEventListener('scroll', function (event) {
  const target = event.target;
  if (target && target.classList) {
    if (target.classList.contains('name-suggest')) return;
    if (target.classList.contains('spec-suggest')) return;
    if (target.classList.contains('purchase-name-suggest')) return;
    if (target.classList.contains('purchase-spec-suggest')) return;
  }
  closeNameSuggest();
  closeSpecSuggest();
  closePurchaseNameSuggest();
  closePurchaseSpecSuggest();
}, true);

window.addEventListener('resize', function () {
  closeNameSuggest();
  closeSpecSuggest();
  closePurchaseNameSuggest();
  closePurchaseSpecSuggest();
  if (typeof resizeAnalyticsCharts === 'function') resizeAnalyticsCharts();
});

function applyGoodsToRow(index, goods, opts) {
  if (isOrderLocked()) return;
  const row = sellRows[index];
  if (!row) return;
  opts = opts || {};
  row.pid = goods.code;
  row.goods_id = goods.id;
  row.pname = goods.name;
  row.spec = goods.spec || '';
  row.allowUnitEdit = !String(goods.spec || '').trim();
  row.units = goods.units || [];
  row.baseUnit = goods.base_unit || goods.unit || '';
  row.unit = goods.default_sale_unit || row.baseUnit;
  row.defaultPrice = goods.default_price;
  row.shelfLifeDays = Number(goods.shelf_life_days || 0);
  row.expireManual = false;
  row.stock_id = null;
  row.specFor = '';
  row.specOptions = [];
  if (!opts.keepDates) {
    row.makeDate = '';
    row.expDate = '';
  }
  row.price = '';
  row.priceAuto = false;
  row.history = [];
  applyCustomerPrice(index, true);
  renderSellTable();
  calcRowAmount(index);
  auditOrder('goods_selected', {
    row_index: index,
    goods_id: row.goods_id || null,
    goods_code: row.pid || '',
    goods_name: row.pname || '',
    spec: row.spec || '',
    unit: row.unit || '',
    qty: Number(row.qty) || 0,
    price: Number(row.price) || 0,
    detail: { row: auditRowSnapshot(row, index), rows: auditRowsSnapshot() }
  });
  if (stockConfig.mode === 'batch') {
    openBatchPicker(index, goods);
  } else {
    loadDateMemo(index, goods);
  }
}

async function loadDateMemo(index, goods) {
  try {
    const memo = await api('/goods/' + goods.id + '/date-memo');
    if (!memo) return;
    const row = sellRows[index];
    if (!row || Number(row.goods_id) !== Number(goods.id)) return;
    // 用户在等待请求期间已经手输了日期，以手输为准
    if (row.makeDate || row.expDate) return;
    row.makeDate = memo.produce_date || '';
    row.expDate = memo.expire_date || '';
    // 效期记忆只有生产日期时，按商品保质期自动补“保质期至”
    if (row.makeDate && !row.expDate && Number(row.shelfLifeDays) > 0) {
      row.expDate = addDays(row.makeDate, Number(row.shelfLifeDays));
    }
    renderSellTable();
  } catch (err) {
    // 联想/记忆失败不阻塞录入
  }
}

function addDays(dateText, days) {
  if (!dateText) return '';
  const d = new Date(dateText + 'T00:00:00');
  if (isNaN(d.getTime())) return '';
  d.setDate(d.getDate() + Number(days || 0));
  return localDate(d);
}

function updateMakeDate(index, value) {
  const row = sellRows[index];
  if (!row) return;
  row.makeDate = value;
  if (row.shelfLifeDays > 0 && value && !row.expireManual) {
    row.expDate = addDays(value, row.shelfLifeDays);
    row.expireAuto = true;
    const tr = $('sellTableBody').rows[index];
    if (tr && tr.cells[9]) {
      const input = tr.cells[9].querySelector('input');
      if (input) input.value = row.expDate;
    }
  }
}

function updateExpireDate(index, value) {
  const row = sellRows[index];
  if (!row) return;
  row.expDate = value;
  row.expireManual = true;
  row.expireAuto = false;
}

function openBatchPicker(index, goods) {
  batchTargetRow = { index: index, goods: goods };
  $('batchGoodsName').textContent = goods.code + ' ' + goods.name;
  const tbody = $('batchModalBody');
  tbody.innerHTML = '<tr><td colspan="5" class="text-center text-gray-400 py-6">加载批次…</td></tr>';
  const modal = $('batchModal');
  modal.classList.remove('hidden');
  modal.classList.add('flex');
  api('/goods/' + goods.id + '/batches?' + buildQuery({ bill_date: $('sellDate').value })).then(function (data) {
    if (!batchTargetRow || Number(batchTargetRow.goods.id) !== Number(goods.id)) return;
    const rows = data.items || [];
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="text-center text-gray-400 py-6">暂无可用批次，将按先进先出自动出库</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map(function (b) {
      return '<tr class="batch-row hover:bg-blue-50 cursor-pointer" data-stock="' + b.stock_id + '" data-produce="' + esc(b.produce_date || '') + '" data-expire="' + esc(b.expire_date || '') + '">' +
        '<td class="border px-2 py-1 font-mono">' + esc(b.batch_no) + '</td>' +
        '<td class="border px-2 py-1 text-center">' + esc(b.stock_qty) + '</td>' +
        '<td class="border px-2 py-1 text-right">￥' + money(b.purchase_price) + '</td>' +
        '<td class="border px-2 py-1 text-center">' + esc(b.produce_date || '-') + '</td>' +
        '<td class="border px-2 py-1 text-center">' + esc(b.expire_date || '-') + '</td></tr>';
    }).join('');
    tbody.querySelectorAll('.batch-row').forEach(function (el) {
      el.addEventListener('click', function () {
        chooseBatch(el.dataset.stock, el.dataset.produce, el.dataset.expire);
      });
    });
  }).catch(function (err) {
    tbody.innerHTML = '<tr><td colspan="5" class="text-center text-red-500 py-6">' + esc(err.message) + '</td></tr>';
  });
}

function chooseBatch(stockId, produceDate, expireDate) {
  if (!batchTargetRow) return;
  const row = sellRows[batchTargetRow.index];
  if (row) {
    row.stock_id = Number(stockId);
    row.makeDate = produceDate || '';
    row.expDate = expireDate || '';
    renderSellTable();
  }
  closeBatchModal();
}

function closeBatchModal() {
  const modal = $('batchModal');
  if (modal) {
    modal.classList.add('hidden');
    modal.classList.remove('flex');
  }
  batchTargetRow = null;
}

function updateQty(index, value) {
  const row = sellRows[index];
  if (!row) return;
  row.qty = value;
  calcRowAmount(index);
  scheduleAudit('qty_typing', { row_index: index, field: 'qty', value: String(value) });
}

function updatePrice(index, value) {
  const row = sellRows[index];
  if (!row) return;
  row.price = value;
  row.priceUnit = row.unit;
  row.priceAuto = false;
  calcRowAmount(index);
  scheduleAudit('price_typing', { row_index: index, field: 'price', value: String(value) });
}

function calcRowAmount(index) {
  const row = sellRows[index];
  if (!row) return;
  row.amount = Math.round((Number(row.qty || 0) * Number(row.price || 0) + Number.EPSILON) * 100) / 100;
  const tr = $('sellTableBody').rows[index];
  if (tr && tr.cells[7]) {
    const input = tr.cells[7].querySelector('input');
    if (input) input.value = money(row.amount);
  }
  calcTotal();
}

function calcTotal() {
  const total = sellRows.reduce(function (sum, row) { return sum + (Number(row.amount) || 0); }, 0);
  $('totalAmount').textContent = money(total);
}

function onPidChange(index) {
  if (isOrderLocked()) return;
  const row = sellRows[index];
  if (!row) return;
  row.pid = String(row.pid || '').trim();
  const tr = $('sellTableBody').rows[index];
  if (tr) {
    const codeInput = tr.cells[1].querySelector('input');
    if (codeInput) codeInput.value = row.pid;
  }
  const goods = findGoodsByCode(row.pid);
  if (goods) {
    applyGoodsToRow(index, goods);
    return;
  }
  row.goods_id = null;
  row.history = [];
  row.defaultPrice = null;
  if (row.priceAuto) {
    row.price = '';
    row.priceAuto = false;
  }
  applyCustomerPrice(index, false);
  updatePriceCell(index);
  calcRowAmount(index);
}

function priceBySaleUnit(price, row) {
  return price;
}

function applyCustomerPrice(index, overwrite) {
  const row = sellRows[index];
  if (!row) return;
  const goods = row.goods_id ? findGoodsById(row.goods_id) : findGoodsByCode(row.pid);
  if (goods) row.goods_id = goods.id;

  row.history = historyForUnit(row, row.unit);
  const price = saleUnitPrice(row, row.unit);
  if (price !== '' && price !== null && price !== undefined &&
      (overwrite || row.priceAuto || row.price === '' || row.price === null || row.price === undefined)) {
    row.price = Math.round(Number(price) * 10000) / 10000;
    row.priceAuto = true;
  }
}

function updatePriceCell(index) {
  const row = sellRows[index];
  const tr = $('sellTableBody').rows[index];
  if (!row || !tr || !tr.cells[6]) return;
  const input = tr.cells[6].querySelector('input[type="number"]');
  if (input) input.value = row.price === '' || row.price === null || row.price === undefined ? '' : row.price;
  const datalist = $('priceList_' + index);
  if (datalist) datalist.innerHTML = historyOptions(row);
  const hint = $('priceHint_' + index);
  if (hint) {
    hint.textContent = historyText(row);
    hint.title = historyTitle(row);
  }
}

function applyPricesToEmptyRows() {
  sellRows.forEach(function (row, index) {
    applyCustomerPrice(index, false);
    updatePriceCell(index);
    calcRowAmount(index);
  });
}

/**
 * 切换客户时按新客户价格表刷新：
 * - 原先为空 / 原先是上一个客户自动带出的价格 => 用新客户价格覆盖
 * - 手工改过的价格保留
 * - 新客户没有该商品价格时，清掉上一个客户自动带出的价格
 */
function applyPricesForCustomer() {
  sellRows.forEach(function (row, index) {
    if (!row.goods_id) return;
    const goods = findGoodsById(row.goods_id);
    const wasAuto = row.priceAuto || row.price === '' || row.price === null || row.price === undefined;
    row.specFor = '';
    row.specOptions = [];

    row.history = historyForUnit(row, row.unit);
    row.defaultPrice = goods ? goods.default_price : null;
    if (wasAuto) {
      const nextPrice = saleUnitPrice(row, row.unit);
      row.price = nextPrice === null || nextPrice === undefined ? '' : nextPrice;
      row.priceAuto = row.price !== '';
      row.history = historyForUnit(row, row.unit);
    }
    updatePriceCell(index);
    calcRowAmount(index);
  });
}

/* 手动刷新开单页依赖的后端数据：商品、客户、客户价、打印规格记忆、店铺信息。
   未保存的草稿行会按最新商品资料自动重填；已保存单据只刷新可选资料，不改历史明细。 */
async function refreshSaleData() {
  const button = $('btnRefreshSale');
  if (button && button.disabled) return;
  const oldText = button ? button.textContent : '';
  if (button) {
    button.disabled = true;
    button.textContent = '刷新中…';
  }
  try {
    shopInfo = await api('/shop');
    await refreshCustomers();
    await refreshGoods();
    if (currentCustomer) {
      await loadCustomerPrintPrefs(currentCustomer.id);
    }
    sellRows.forEach(function (row) { reconcilePrintPref(row); });
    if (currentPage === 'sale' && $('sellTableBody')) {
      renderSellTable();
      applyPricesToEmptyRows();
    }
    renderShopInfo();
    const draft = !editingOrderId;
    toast(
      '已刷新：商品 ' + goodsList.length + ' 个，客户 ' + customers.length + ' 个' +
      (draft ? '；未保存单据已按最新商品资料更新' : '；已保存单据的历史明细保持不变'),
      'ok'
    );
  } catch (err) {
    toast('刷新失败：' + err.message, 'err');
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = oldText || '刷新数据';
    }
  }
}

/* ==================== 商品选择弹窗 ==================== */
async function openProductModal(rowIndex) {
  currentEditRowIndex = rowIndex;
  const modal = $('productModal');
  modal.classList.remove('hidden');
  modal.classList.add('flex');
  $('productSearch').value = '';
  if ($('productModalBody')) {
    $('productModalBody').innerHTML = '<tr><td colspan="5" class="text-center text-gray-400 py-6">正在刷新商品资料…</td></tr>';
  }
  try {
    if (Date.now() - lastGoodsRefreshAt > 60000) {
      await refreshGoods();
    }
  } catch (err) {
    toast('自动刷新商品失败，可点右上角“刷新数据”重试：' + err.message, 'err');
  }
  if (currentEditRowIndex === null) return;
  filterProductList();
}

function closeProductModal() {
  const modal = $('productModal');
  modal.classList.add('hidden');
  modal.classList.remove('flex');
  currentEditRowIndex = null;
}

function filterProductList() {
  const keyword = $('productSearch').value.trim().toLowerCase();
  const tbody = $('productModalBody');
  const list = goodsList.filter(function (g) {
    return String(g.code).toLowerCase().indexOf(keyword) >= 0 || String(g.name).toLowerCase().indexOf(keyword) >= 0;
  }).slice(0, 300);
  tbody.innerHTML = list.length ? list.map(function (g) {
    const entry = priceMap[g.id];
    const priceText = entry && entry.price !== null && entry.price !== undefined
      ? '￥' + money(entry.price)
      : (g.default_price !== null && g.default_price !== undefined ? '参考 ￥' + money(g.default_price) : '-');
    return '<tr class="hover:bg-blue-100 cursor-pointer product-row" data-code="' + esc(g.code) + '">' +
      '<td class="border px-2 py-1">' + esc(g.code) + '</td>' +
      '<td class="border px-2 py-1">' + esc(g.name) + '</td>' +
      '<td class="border px-2 py-1">' + esc(g.spec) + '</td>' +
      '<td class="border px-2 py-1">' + esc(g.unit) + '</td>' +
      '<td class="border px-2 py-1 text-right text-primaryBlue">' + priceText + '</td>' +
      '</tr>';
  }).join('') : '<tr><td colspan="5" class="text-center text-gray-400 py-6">没有匹配的商品，可在下方新增</td></tr>';

  tbody.querySelectorAll('.product-row').forEach(function (row) {
    row.addEventListener('click', function () { selectProduct(this.dataset.code); });
  });
}

function selectProduct(code) {
  if (currentEditRowIndex === null) return;
  const goods = findGoodsByCode(code);
  if (!goods) return;
  const index = currentEditRowIndex;
  closeProductModal();
  applyGoodsToRow(index, goods);
}

async function addProduct() {
  const code = $('addProdCode').value.trim();
  const name = $('addProdName').value.trim();
  if (!code || !name) return toast('编码和品名必填', 'err');
  try {
    await api('/goods', {
      method: 'POST',
      body: { code: code, name: name, spec: $('addProdSpec').value.trim(), unit: $('addProdUnit').value.trim() }
    });
    $('addProdCode').value = '';
    $('addProdName').value = '';
    $('addProdSpec').value = '';
    $('addProdUnit').value = '';
    await refreshGoods();
    filterProductList();
    toast('商品已新增', 'ok');
  } catch (err) { toast(err.message, 'err'); }
}

/* ==================== 商品资料 ==================== */
async function refreshGoods() {
  goodsList = await fetchAll('/goods');
  lastGoodsRefreshAt = Date.now();
  loaded.goods = true;
  specCache = {};
  purchaseSpecCache = {};
  if (currentCustomer) {
    await loadCustomerPrices(currentCustomer.id);
  } else {
    priceMap = {};
  }
  if (currentPage === 'stock') renderGoodsManage();
  syncSellRowsWithGoods();
  if (currentPage === 'sale' && $('sellTableBody')) {
    applyPricesToEmptyRows();
  }
  return goodsList;
}

/* 商品资料变化后，同步尚未保存的销售草稿。
   已保存/已打印的单据不动价格和规格，避免把历史单改成今天的新资料。 */
function syncSellRowsWithGoods(opts) {
  if (editingOrderId && !(opts && opts.force)) return false;
  let changed = false;
  sellRows.forEach(function (row, index) {
    if (!row.goods_id) return;
    const goods = findGoodsById(row.goods_id);
    if (!goods) return;
    const units = goods.units || [];
    const wasAuto = row.priceAuto || row.price === '' || row.price === null || row.price === undefined;
    const nextAllowUnitEdit = !String(goods.spec || '').trim();
    const nextUnit = units.some(function (u) { return u.unit === row.unit; })
      ? row.unit
      : (nextAllowUnitEdit && row.unit
        ? row.unit
        : (units.some(function (u) { return u.unit === goods.default_sale_unit; })
          ? goods.default_sale_unit
          : (goods.base_unit || goods.unit || row.baseUnit)));

    row.pid = goods.code || row.pid;
    row.pname = goods.name || row.pname;
    row.spec = goods.spec || '';
    row.allowUnitEdit = nextAllowUnitEdit;
    row.units = units;
    row.baseUnit = goods.base_unit || goods.unit || row.baseUnit;
    row.defaultPrice = goods.default_price;
    const nextShelfLife = Number(goods.shelf_life_days || 0);
    row.shelfLifeDays = nextShelfLife;
    if (row.unit !== nextUnit) {
      row.unit = nextUnit;
      row.unitChanged = true;
    }
    row.history = historyForUnit(row, row.unit);
    if (wasAuto) {
      row.price = '';
      row.priceAuto = false;
      applyCustomerPrice(index, true);
    }
    if (row.makeDate && !row.expireManual) {
      if (nextShelfLife > 0) {
        row.expDate = addDays(row.makeDate, nextShelfLife);
        row.expireAuto = true;
      } else if (row.expireAuto) {
        row.expDate = '';
        row.expireAuto = false;
      }
    }
    row.specFor = '';
    row.specOptions = [];
    changed = true;
  });
  if (changed) {
    sellRowsDirty = true;
    if (currentPage === 'sale' && $('sellTableBody') && !isOrderLocked()) {
      renderSellTable();
      sellRowsDirty = false;
    }
  }
  return changed;
}

function unitsText(goods) {
  const units = goods.units || [];
  if (!units.length) return goods.unit || '-';
  return units.map(function (u) {
    return u.unit + (u.is_base ? '' : '×' + Number(u.factor));
  }).join(' / ');
}

let goodsUnitBaseDraft = { unit: '', factor: 1, spec_text: '', price: null };
let goodsUnitDraft = [];

function goodsUnitDraftFrom(goods) {
  const units = (goods && goods.units) || [];
  const baseUnit = (goods && (goods.base_unit || goods.unit)) || '';
  const baseRow = units.find(function (u) { return u.unit === baseUnit; }) || {};
  goodsUnitBaseDraft = {
    unit: baseUnit,
    factor: 1,
    spec_text: String(baseRow.spec_text || ''),
    price: (baseRow.price === null || baseRow.price === undefined)
      ? (goods && goods.default_price !== null && goods.default_price !== undefined ? Number(goods.default_price) : null)
      : Number(baseRow.price)
  };
  goodsUnitDraft = units
    .filter(function (u) { return u.unit !== baseUnit; })
    .map(function (u) {
      return {
        unit: String(u.unit || ''),
        factor: Number(u.factor || 1),
        spec_text: String(u.spec_text || ''),
        price: u.price === null || u.price === undefined ? null : Number(u.price)
      };
    })
    .sort(function (a, b) { return a.factor - b.factor; });
  if (!goodsUnitBaseDraft.unit) {
    goodsUnitBaseDraft.unit = (goods && goods.unit) || '';
  }
}

function renderGoodsUnitDraft() {
  const body = $('editGoodsUnitsBody');
  if (!body) return;
  const rows = [];
  rows.push(
    '<tr class="border-t bg-gray-50" data-base="1">' +
      '<td class="px-2 py-1"><span id="goodsBaseUnitCell">' + esc(goodsUnitBaseDraft.unit || '—') + '</span><span class="text-gray-400"> 基准</span></td>' +
      '<td class="px-2 py-1 text-gray-500">1</td>' +
      '<td class="px-2 py-1"><input data-need="pack" class="border w-full px-1 py-0.5" value="' + esc(goodsUnitBaseDraft.spec_text || '') + '" placeholder="如 45g/盒" oninput="updateGoodsBaseDraft(\'spec_text\', this.value)"></td>' +
      '<td class="px-2 py-1"><input data-need="price" type="number" step="0.0001" min="0" class="border w-full px-1 py-0.5" value="' + esc(goodsUnitBaseDraft.price === null ? '' : goodsUnitBaseDraft.price) + '" oninput="updateGoodsBaseDraft(\'price\', this.value)"></td>' +
      '<td class="px-2 py-1"></td>' +
    '</tr>'
  );
  goodsUnitDraft.forEach(function (u, index) {
    rows.push(
      '<tr class="border-t">' +
        '<td class="px-2 py-1"><input data-need="pack" class="border w-full px-1 py-0.5" value="' + esc(u.unit || '') + '" placeholder="条/包/件" oninput="updateGoodsUnitDraft(' + index + ',\'unit\',this.value)"></td>' +
        '<td class="px-2 py-1"><input data-need="pack" type="number" step="0.0001" min="0.0001" class="border w-full px-1 py-0.5" value="' + esc(u.factor) + '" oninput="updateGoodsUnitDraft(' + index + ',\'factor\',this.value)"></td>' +
        '<td class="px-2 py-1"><input data-need="pack" class="border w-full px-1 py-0.5" value="' + esc(u.spec_text || '') + '" placeholder="如 10盒/条" oninput="updateGoodsUnitDraft(' + index + ',\'spec_text\',this.value)"></td>' +
        '<td class="px-2 py-1"><input data-need="price" type="number" step="0.0001" min="0" class="border w-full px-1 py-0.5" value="' + esc(u.price === null ? '' : u.price) + '" oninput="updateGoodsUnitDraft(' + index + ',\'price\',this.value)"></td>' +
        '<td class="px-2 py-1 text-center"><button type="button" class="text-red-500" title="删除单位" onclick="removeGoodsUnitRow(' + index + ')" ' + (canDo('stock.pack') ? '' : 'disabled') + '>&times;</button></td>' +
      '</tr>'
    );
  });
  body.innerHTML = rows.join('');
  const packAllowed = canDo('stock.pack');
  const priceAllowed = canDo('stock.price');
  body.querySelectorAll('[data-need]').forEach(function (el) {
    el.disabled = el.getAttribute('data-need') === 'pack' ? !packAllowed : !priceAllowed;
  });
  if ($('addGoodsUnitBtn')) $('addGoodsUnitBtn').disabled = !packAllowed;
  syncEditGoodsPrice();
}

function updateGoodsBaseDraft(field, value) {
  goodsUnitBaseDraft[field] = field === 'price' ? (String(value).trim() === '' ? null : Number(value)) : String(value);
}

function updateGoodsUnitDraft(index, field, value) {
  const row = goodsUnitDraft[index];
  if (!row) return;
  if (field === 'factor') row.factor = String(value).trim() === '' ? '' : Number(value);
  else if (field === 'price') row.price = String(value).trim() === '' ? null : Number(value);
  else row[field] = String(value);
}

function addGoodsUnitRow() {
  goodsUnitDraft.push({ unit: '', factor: '', spec_text: '', price: null });
  renderGoodsUnitDraft();
  const body = $('editGoodsUnitsBody');
  const inputs = body ? body.querySelectorAll('tr:not([data-base]) input') : [];
  if (inputs.length) inputs[inputs.length - 4].focus();
}

function removeGoodsUnitRow(index) {
  goodsUnitDraft.splice(index, 1);
  renderGoodsUnitDraft();
}

function syncEditGoodsPrice() {
  const baseInput = $('editGoodsUnit');
  if (baseInput) goodsUnitBaseDraft.unit = String(baseInput.value || '').trim();
  const baseCell = $('goodsBaseUnitCell');
  if (baseCell) baseCell.textContent = goodsUnitBaseDraft.unit || '—';
  const hint = $('editGoodsCaseHint');
  if (!hint) return;
  const base = goodsUnitBaseDraft.unit;
  const cases = goodsUnitDraft.filter(function (u) { return String(u.unit || '').trim() && Number(u.factor) > 0; });
  if (!cases.length) {
    hint.className = 'text-xs text-gray-400 mt-1 leading-tight';
    hint.textContent = '当前只有库存单位「' + (base || '未填写') + '」；需要按条/包/件卖时点“添加单位”。';
    return;
  }
  const top = cases.slice().sort(function (a, b) { return Number(b.factor) - Number(a.factor); })[0];
  hint.className = 'text-xs text-gray-400 mt-1 leading-tight';
  hint.textContent = '库存单位「' + (base || '未填写') + '」；1' + top.unit + ' = ' + Number(top.factor) + (base || '库存单位') + '。每个单位可单独填打印规格和参考价，互不强制换算。';
}

function collectGoodsUnitDraft() {
  const base = String($('editGoodsUnit') ? $('editGoodsUnit').value : '').trim();
  if (!base) throw new Error('请填写库存单位');
  const seen = { [base]: true };
  const result = [{
    unit: base,
    factor: 1,
    spec_text: String(goodsUnitBaseDraft.spec_text || '').trim(),
    price: goodsUnitBaseDraft.price === null || !Number.isFinite(Number(goodsUnitBaseDraft.price)) ? null : Number(goodsUnitBaseDraft.price)
  }];
  goodsUnitDraft.forEach(function (u) {
    const unit = String(u.unit || '').trim();
    if (!unit) return;
    if (seen[unit]) throw new Error('单位「' + unit + '」重复，请只保留一行');
    seen[unit] = true;
    const factor = Number(u.factor);
    if (!Number.isFinite(factor) || factor <= 0) throw new Error('单位「' + unit + '」的倍数必须大于 0');
    result.push({
      unit: unit,
      factor: factor,
      spec_text: String(u.spec_text || '').trim(),
      price: u.price === null || !Number.isFinite(Number(u.price)) ? null : Number(u.price)
    });
  });
  return result.sort(function (a, b) { return a.factor - b.factor; });
}

function renderGoodsManage() {
  const tbody = $('goodsTableBody');
  if (!tbody) return;
  const keyword = ($('goodsSearch') ? $('goodsSearch').value : '').trim().toLowerCase();
  const list = keyword ? goodsList.filter(function (g) {
    return String(g.code).toLowerCase().indexOf(keyword) >= 0 ||
      String(g.name).toLowerCase().indexOf(keyword) >= 0 ||
      String(g.spec || '').toLowerCase().indexOf(keyword) >= 0;
  }) : goodsList;

  tbody.innerHTML = list.length ? list.map(function (g) {
    return '<tr class="border-b hover:bg-blue-50">' +
      '<td class="border px-2 py-1 text-center">' + (canShow('stock.batchDelete') ? '<input type="checkbox" class="goods-row-check" value="' + g.id + '" onchange="updateGoodsSelection()"' + (canDo('stock.batchDelete') ? '' : ' disabled') + '>' : '') + '</td>' +
      '<td class="border px-2 py-1">' + esc(g.code) + '</td>' +
      '<td class="border px-2 py-1 font-medium">' + esc(g.name) + '</td>' +
      '<td class="border px-2 py-1">' + esc(g.spec || '-') + '</td>' +
      '<td class="border px-2 py-1 text-center">' + esc(unitsText(g)) + '</td>' +
      '<td class="border px-2 py-1 text-center">' + esc(shelfLifeText(g.shelf_life_days)) + '</td>' +
      '<td class="border px-2 py-1 text-center">' + (g.default_price !== null && g.default_price !== undefined ? '￥' + money(g.default_price) : '-') + '</td>' +
      '<td class="border px-2 py-1 text-center whitespace-nowrap">' +
      '<button onclick="openGoodsEdit(' + g.id + ')" class="' + (canDoAny(['stock.edit', 'stock.price', 'stock.shelf', 'stock.pack']) ? 'text-gray-600' : (canViewAny(['stock.edit', 'stock.price', 'stock.shelf', 'stock.pack']) ? 'text-gray-500' : 'hidden')) + ' mr-2">编辑</button>' +
      '<button onclick="deleteGoods(' + g.id + ')" class="' + permButtonClass(['stock.delete'], 'text-red-500') + '"' + permButtonDisabled(['stock.delete']) + '>删除</button>' +
      '</td></tr>';
  }).join('') : '<tr><td colspan="8" class="text-center text-gray-400 py-6">暂无商品，请新增或到“数据导入”导入商品</td></tr>';
  if ($('goodsCheckAll')) $('goodsCheckAll').checked = false;
  updateGoodsSelection();
}

function toggleGoodsSelection(checked) {
  document.querySelectorAll('.goods-row-check').forEach(function (box) { box.checked = !!checked; });
  updateGoodsSelection();
}

function updateGoodsSelection() {
  const boxes = Array.from(document.querySelectorAll('.goods-row-check'));
  const selected = boxes.filter(function (box) { return box.checked; }).length;
  const button = $('batchDeleteGoodsBtn');
  const count = $('goodsSelectedCount');
  if (button) {
    button.disabled = selected === 0;
    button.textContent = selected ? '批量删除 (' + selected + ')' : '批量删除';
  }
  if (count) count.textContent = selected ? '已选 ' + selected + ' 个商品' : '';
  const all = $('goodsCheckAll');
  if (all) {
    all.checked = boxes.length > 0 && selected === boxes.length;
    all.indeterminate = selected > 0 && selected < boxes.length;
  }
}

async function batchDeleteGoods() {
  const ids = Array.from(document.querySelectorAll('.goods-row-check:checked')).map(function (box) { return Number(box.value); });
  if (!ids.length) return toast('请先勾选要删除的商品', 'err');
  const names = ids.map(function (id) {
    const g = findGoodsById(id);
    return g ? g.code + ' ' + g.name : String(id);
  });
  const preview = names.slice(0, 6).join('、') + (names.length > 6 ? ' 等 ' + names.length + ' 个' : '');
  if (!(await askConfirm('确定删除以下商品？\n' + preview +
    '\n\n没有历史单据的商品会彻底删除并释放编码；有历史单据的商品只停用，编码和单据保留。'))) return;
  const button = $('batchDeleteGoodsBtn');
  if (button) { button.disabled = true; button.textContent = '删除中…'; }
  try {
    const result = await api('/goods/batch-delete', { method: 'POST', body: { ids } });
    await refreshGoods();
    const parts = [];
    if (result.deleted) parts.push('彻底删除 ' + result.deleted + ' 个');
    if (result.disabled) parts.push('停用 ' + result.disabled + ' 个');
    if (result.errors && result.errors.length) parts.push('失败 ' + result.errors.length + ' 个');
    toast(parts.join('，') || '没有商品被处理', result.errors && result.errors.length ? 'err' : 'ok');
    if (result.errors && result.errors.length) {
      await askAlert('以下商品删除失败：\n' + result.errors.slice(0, 10).map(function (item) {
        return 'ID ' + item.id + '：' + item.error;
      }).join('\n'));
    }
  } catch (err) {
    toast(err.message, 'err');
    updateGoodsSelection();
  }
}

/* 保质期：界面按天/月/年录入，数据库统一存天数（1 月=30 天，1 年=365 天） */
function shelfDaysFromInput(value, unit) {
  const num = Number(value || 0);
  if (!num || num <= 0) return 0;
  if (unit === 'year') return Math.round(num * 365);
  if (unit === 'month') return Math.round(num * 30);
  return Math.round(num);
}

function shelfPartsFromDays(days) {
  const value = Number(days || 0);
  if (!value || value <= 0) return { value: '', unit: 'day' };
  if (value % 365 === 0) return { value: value / 365, unit: 'year' };
  if (value % 30 === 0) return { value: value / 30, unit: 'month' };
  return { value: value, unit: 'day' };
}

function shelfLifeText(days) {
  const parts = shelfPartsFromDays(days);
  if (!parts.value) return '-';
  const suffix = parts.unit === 'year' ? ' 年' : (parts.unit === 'month' ? ' 个月' : ' 天');
  return parts.value + suffix;
}

async function addGoods() {
  const name = $('newGoodsName').value.trim();
  if (!name) return toast('品名必填', 'err');
  const priceText = $('newGoodsPrice').value;
  try {
    const created = await api('/goods', {
      method: 'POST',
      body: {
        code: '',
        name: name,
        spec: $('newGoodsSpec').value.trim(),
        unit: $('newGoodsUnit').value.trim(),
        shelf_life_days: shelfDaysFromInput($('newGoodsShelfLife').value, $('newGoodsShelfUnit').value),
        default_price: priceText === '' ? null : Number(priceText)
      }
    });
    ['newGoodsCode', 'newGoodsName', 'newGoodsSpec', 'newGoodsUnit', 'newGoodsShelfLife', 'newGoodsPrice'].forEach(function (id) { $(id).value = ''; });
    $('newGoodsShelfUnit').value = 'day';
    await refreshGoods();
    toast('商品已新增，系统分配编码 ' + created.code, 'ok');
  } catch (err) { toast(err.message, 'err'); }
}

let goodsModalReturnFocus = null;
let goodsEditDefaults = { sale: '', purchase: '' };

function openGoodsEdit(id) {
  const goods = findGoodsById(id);
  if (!goods) return;
  if (!canShowAny(['stock.edit', 'stock.price', 'stock.shelf', 'stock.pack'])) return;
  goodsModalReturnFocus = document.activeElement;
  goodsEditDefaults = {
    sale: goods.default_sale_unit || goods.base_unit || goods.unit || '',
    purchase: goods.default_purchase_unit || goods.base_unit || goods.unit || ''
  };
  $('editGoodsId').value = goods.id;
  $('editGoodsCode').value = goods.code || '';
  $('editGoodsName').value = goods.name || '';
  $('editGoodsSpec').value = goods.spec || '';
  goodsUnitDraftFrom(goods);
  $('editGoodsUnit').value = goodsUnitBaseDraft.unit || '';
  renderGoodsUnitDraft();
  const shelf = shelfPartsFromDays(goods.shelf_life_days);
  $('editGoodsShelfLife').value = shelf.value;
  $('editGoodsShelfUnit').value = shelf.unit;
  $('editGoodsName').readOnly = !canDo('stock.edit');
  $('editGoodsSpec').readOnly = !canDo('stock.edit');
  $('editGoodsUnit').readOnly = !canDo('stock.pack');
  $('editGoodsShelfUnit').disabled = !canDo('stock.shelf');
  $('editGoodsShelfLife').readOnly = !canDo('stock.shelf');
  const modal = $('goodsModal');
  modal.classList.remove('hidden');
  modal.classList.add('flex');
}

function closeGoodsModal() {
  const modal = $('goodsModal');
  const active = document.activeElement;
  if (active && active.closest && active.closest('#goodsModal')) {
    try { active.blur(); } catch (e) {}
  }
  modal.classList.add('hidden');
  modal.classList.remove('flex');
  try { window.focus(); } catch (e) {}
  const returnTo = goodsModalReturnFocus;
  goodsModalReturnFocus = null;
  if (returnTo && returnTo.focus && !returnTo.closest('.hidden')) {
    setTimeout(function () { try { returnTo.focus(); } catch (e) {} }, 0);
  }
}

async function saveGoodsEdit() {
  const id = Number($('editGoodsId').value);
  const baseUnit = $('editGoodsUnit').value.trim();
  let units;
  try {
    units = collectGoodsUnitDraft();
  } catch (err) {
    return toast(err.message, 'err');
  }
  const baseRow = units.find(function (u) { return u.unit === baseUnit; }) || {};
  const defaultPrice = baseRow.price === null || baseRow.price === undefined ? null : Number(baseRow.price);
  const saleDefault = units.some(function (u) { return u.unit === goodsEditDefaults.sale; }) ? goodsEditDefaults.sale : baseUnit;
  const purchaseDefault = units.some(function (u) { return u.unit === goodsEditDefaults.purchase; }) ? goodsEditDefaults.purchase : baseUnit;
  try {
    await api('/goods/' + id, {
      method: 'PUT',
      body: {
        code: $('editGoodsCode').value.trim(),
        name: $('editGoodsName').value.trim(),
        spec: $('editGoodsSpec').value.trim(),
        unit: baseUnit,
        base_unit: baseUnit,
        default_sale_unit: saleDefault,
        default_purchase_unit: purchaseDefault,
        units: units,
        shelf_life_days: shelfDaysFromInput($('editGoodsShelfLife').value, $('editGoodsShelfUnit').value),
        default_price: defaultPrice
      }
    });
    closeGoodsModal();
    await refreshGoods();
    toast('商品单位、打印规格和参考价已保存', 'ok');
  } catch (err) { toast(err.message, 'err'); }
}

async function deleteGoods(id) {
  const goods = findGoodsById(id);
  if (!goods) return;
  if (!(await askConfirm('确定删除商品“' + goods.name + '”？\n没有历史单据的会彻底删除并释放编码；有历史单据的只停用、编码保留。'))) return;
  try {
    const result = await api('/goods/' + id, { method: 'DELETE' });
    await refreshGoods();
    toast(result.message || '商品已处理', 'ok');
  } catch (err) { toast(err.message, 'err'); }
}

/* ==================== 客户价格表 ==================== */
async function openPriceModalById(customerId) {
  const customer = findCustomer(customerId) || (currentCustomer && String(currentCustomer.id) === String(customerId) ? currentCustomer : null);
  if (!customer) return toast('客户不存在，请刷新后重试', 'err');
  priceModalCustomer = customer;
  $('priceCustomerName').textContent = (customer.customer_no ? '#' + customer.customer_no + '  ' : '') + customer.name;
  $('priceSearch').value = '';
  const tbody = $('priceTableBody');
  tbody.innerHTML = '<tr><td colspan="8" class="text-center text-gray-400 py-6">加载中…</td></tr>';
  const modal = $('priceModal');
  modal.classList.remove('hidden');
  modal.classList.add('flex');
  try {
    priceModalRows = await api('/customers/' + encodeURIComponent(customerId) + '/prices');
    renderPriceRows();
  } catch (err) {
    tbody.innerHTML = '<tr><td colspan="8" class="text-center text-red-500 py-6">' + esc(err.message) + '</td></tr>';
  }
}

function closePriceModal() {
  const modal = $('priceModal');
  modal.classList.add('hidden');
  modal.classList.remove('flex');
  priceModalCustomer = null;
  priceModalRows = [];
}

function renderPriceRows() {
  const tbody = $('priceTableBody');
  if (!tbody) return;
  const keyword = ($('priceSearch').value || '').trim().toLowerCase();
  const list = keyword ? priceModalRows.filter(function (p) {
    return String(p.goods_code).toLowerCase().indexOf(keyword) >= 0 ||
      String(p.goods_name).toLowerCase().indexOf(keyword) >= 0;
  }) : priceModalRows;

  tbody.innerHTML = list.length ? list.map(function (p) {
    const canPrice = canDoAny(['customerManage.price', 'sale.price']);
    const canPriceView = !canPrice && canViewAny(['customerManage.price', 'sale.price']);
    const history = (p.history || []).map(function (h) {
      return '<span class="whitespace-nowrap mr-2">' + money(h.price) +
        '<span class="text-gray-400 text-xs">(' + esc((h.date || '').slice(5)) + ')</span></span>';
    }).join('');
    const current = p.price !== null && p.price !== undefined
      ? '<span class="text-red-500 font-medium">￥' + money(p.price) + '</span>'
      : '<span class="text-gray-400">未定价</span>';
    return '<tr class="border-b hover:bg-blue-50">' +
      '<td class="border px-2 py-1">' + esc(p.goods_code) + '</td>' +
      '<td class="border px-2 py-1">' + esc(p.goods_name) + '</td>' +
      '<td class="border px-2 py-1 text-center">' + esc(p.spec || '-') + '</td>' +
      '<td class="border px-2 py-1 text-center">' + esc(p.unit || '-') + '</td>' +
      '<td class="border px-2 py-1 text-center">' + current + '</td>' +
      '<td class="border px-2 py-1 text-xs">' + (history || '<span class="text-gray-400">无</span>') + '</td>' +
      '<td class="border px-2 py-1 text-center"><input id="priceInput_' + p.goods_id + '" type="number" step="0.01" min="0" class="border w-24 px-1 py-0.5 text-right" value="' + (p.price !== null && p.price !== undefined ? money(p.price) : '') + '"' + (canPrice ? '' : ' disabled') + '></td>' +
      '<td class="border px-2 py-1 text-center"><button onclick="savePrice(' + p.goods_id + ')" class="' + (canPrice ? 'bg-primaryBlue text-white' : (canPriceView ? 'bg-gray-200 text-gray-500 cursor-not-allowed' : 'hidden')) + ' px-2 py-0.5 rounded text-xs"' + (canPrice ? '' : ' disabled') + '>保存</button></td>' +
      '</tr>';
  }).join('') : '<tr><td colspan="8" class="text-center text-gray-400 py-6">没有匹配的商品</td></tr>';
}

async function savePrice(goodsId) {
  if (!priceModalCustomer) return;
  const input = $('priceInput_' + goodsId);
  const value = input ? input.value : '';
  if (value === '') return toast('请输入价格', 'err');
  const price = Number(value);
  if (!isFinite(price) || price < 0) return toast('价格格式不正确', 'err');
  const drafts = {};
  priceModalRows.forEach(function (row) {
    const el = $('priceInput_' + row.goods_id);
    if (el) drafts[row.goods_id] = el.value;
  });
  try {
    const updated = await api('/prices', {
      method: 'PUT',
      body: { user_id: priceModalCustomer.id, goods_id: goodsId, price: price }
    });
    const index = priceModalRows.findIndex(function (p) { return Number(p.goods_id) === Number(goodsId); });
    if (index >= 0) priceModalRows[index] = updated;
    if (currentCustomer && String(currentCustomer.id) === String(priceModalCustomer.id)) {
      priceMap[goodsId] = updated;
      applyPricesToEmptyRows();
    }
    drafts[goodsId] = money(price);
    renderPriceRows();
    Object.keys(drafts).forEach(function (id) {
      const el = $('priceInput_' + id);
      if (el) el.value = drafts[id];
    });
    toast('价格已保存：￥' + money(price), 'ok');
  } catch (err) { toast(err.message, 'err'); }
}

/* ==================== 订单保存 ==================== */
async function refreshOrderNo() {
  try {
    const data = await api('/orders/next-no');
    $('sellOrderNo').value = data.order_no;
  } catch (err) {
    $('sellOrderNo').value = localOrderNo();
  }
}

function localOrderNo() {
  const d = new Date();
  const date = String(d.getFullYear()) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  return date + String(Math.floor(Math.random() * 1000000)).padStart(6, '0');
}

function isOrderLocked() {
  return !!(editingOrder && Number(editingOrder.is_void) === 1);
}

function setSaleModeUI() {
  const isEdit = !!editingOrderId;
  if (!isEdit) { editingOrder = null; loadedOrderId = null; }
  const locked = isOrderLocked();
  $('salePageTitle').textContent = isEdit ? '销售订单详情' : '新增销售';
  $('salePageHint').textContent = isEdit
    ? '客户信息已锁定；可修改日期、退货、备注和商品明细'
    : '输入品名即联想；选中后带出编码、规格、客户价与效期';
  $('editOrderNotice').classList.toggle('hidden', !isEdit);
  $('btnBackArrow').classList.toggle('hidden', !isEdit);
  $('btnBackOrder').classList.toggle('hidden', !isEdit);
  $('btnVoidOrder').classList.toggle('hidden', !isEdit || locked || !canShow('orderList.void'));
  $('btnVoidOrder').disabled = !canDo('orderList.void');
  $('btnSaveOrder').textContent = isEdit ? '保存修改' : '保存单据';
  $('btnSaveOrder').classList.toggle('hidden', !(isEdit ? canShowAny(['sale.save', 'orderList.edit']) : canShow('sale.save')));
  $('btnSaveOrder').disabled = isEdit ? locked : false;
  $('btnSaveOrder').disabled = $('btnSaveOrder').disabled || !(isEdit ? canDoAny(['sale.save', 'orderList.edit']) : canDo('sale.save'));
  $('btnClearOrder').disabled = isEdit && locked;
  $('sellCustomerInput').disabled = isEdit;
  $('custAddr').readOnly = isEdit;
  $('custTel').readOnly = isEdit;
  ['sellCustomerInput', 'custAddr', 'custTel'].forEach(function (id) {
    $(id).classList.toggle('bg-gray-100', isEdit);
  });
  $('sellDate').disabled = isEdit && locked;
  $('sellReturn').disabled = isEdit && locked;
  $('billRemark').disabled = isEdit && locked;
  $('addRowBtn').disabled = isEdit && locked;
  if (isEdit) {
    $('editOrderNo').textContent = editingOrder.order_no || '';
    const status = $('editOrderStatus');
    status.textContent = locked ? '已作废' : '正常';
    status.className = 'px-2 py-0.5 rounded ' + (locked ? 'bg-red-100 text-red-700' : 'bg-green-100 text-green-700');
  }
  if (locked) {
    renderSellTable();
  } else {
    const tbody = $('sellTableBody');
    if (tbody) {
      tbody.querySelectorAll('input, select, button').forEach(function (el) {
        if (el.type !== 'checkbox') el.disabled = false;
      });
    }
  }
}

async function startEditOrder(orderId) {
  orderLoading = true;
  try {
    const order = await api('/orders/' + orderId);
    priceMap = {};
    printPrefMap = {};
    // 先把客户价/打印记忆取回来，再一次性切换单据状态。
    // 期间页面仍停留在上一张单，editingOrderId / sellRows 不会被拆开，避免“加载到一半时打印/保存把上一单明细写进这一单”。
    try { if (order.user_id) await loadCustomerPrices(order.user_id, { customer_no: order.customer_no, name: order.customer_name }); } catch (err) { /* 价格加载失败不阻塞改单 */ }
    try { if (order.user_id) await loadCustomerPrintPrefs(order.user_id); } catch (err) { /* 打印记忆加载失败不阻塞改单 */ }
    const nextRows = (order.items || []).map(function (item) {
      const goods = findGoodsById(item.goods_id);
      return {
        goods_id: item.goods_id,
        pid: item.goods_code || '',
        pname: item.goods_name || '',
        spec: (goods && goods.spec) ? goods.spec : (item.spec || ''),
        unit: item.unit || '',
        units: goods ? (goods.units || []) : [],
        baseUnit: goods ? (goods.base_unit || goods.unit || '') : '',
        qty: item.qty,
        price: item.price,
        priceAuto: false,
        amount: item.amount,
        stock_id: item.stock_id || null,
        shelfLifeDays: goods ? Number(goods.shelf_life_days || 0) : 0,
        makeDate: item.make_date || '',
        expDate: item.exp_date || '',
        remark: item.remark || '',
        hideSpec: !!item.hide_spec,
        hideSpecTouched: true,
        hideSpecGoodsId: item.goods_id,
        history: [],
        defaultPrice: goods ? goods.default_price : null
      };
    });
    nextRows.forEach(function (row) {
      if (row.goods_id) row.history = historyForUnit(row, row.unit);
    });
    if (!nextRows.length) nextRows.push(newRow());

    // 所有数据就绪后再原子切换当前单据，避免“单号已是新单、明细还是上一单”的中间状态。
    editingOrder = order;
    editingOrderId = order.id;
    sellRows = nextRows;
    loadedOrderId = order.id;
    switchPage('sale', true);
    setMenuActive('orderList');
    $('sellOrderNo').value = order.order_no || '';
    $('sellCustomerInput').value = order.customer_name || '';
    $('custNo').value = order.customer_no || '';
    $('custAddr').value = order.customer_addr || '';
    $('custTel').value = order.customer_tel || '';
    $('sellDate').value = order.bill_date || todayStr();
    $('sellReturn').checked = !!order.is_return;
    $('billRemark').value = order.remark || '';
    currentCustomer = {
      id: order.user_id,
      customer_no: order.customer_no,
      name: order.customer_name,
      addr: order.customer_addr,
      tel: order.customer_tel
    };
    renderSellTable();
    auditOrder('edit_loaded', {
      detail: {
        order_id: editingOrderId,
        order_no: order.order_no,
        items: order.items || [],
        rows: auditRowsSnapshot()
      }
    });
    setSaleModeUI();
  } catch (err) {
    toast('加载订单失败：' + err.message, 'err');
  } finally {
    orderLoading = false;
  }
}

function exitOrderEdit() {
  editingOrder = null;
  editingOrderId = null;
  loadedOrderId = null;
  $('sellCustomerInput').disabled = false;
  $('custAddr').readOnly = false;
  $('custTel').readOnly = false;
  $('sellDate').disabled = false;
  $('sellReturn').disabled = false;
  $('billRemark').disabled = false;
  clearSellForm();
  setSaleModeUI();
}

function backToOrderList() {
  exitOrderEdit();
  switchPage('orderList');
}

async function voidCurrentOrder() {
  if (!editingOrderId || isOrderLocked()) return;
  if (!(await askConfirm('确定作废订单“' + editingOrder.order_no + '”？作废后保留单据但不可再编辑。'))) return;
  try {
    await api('/orders/' + editingOrderId + '/void', { method: 'POST' });
    toast('订单已作废', 'ok');
    await startEditOrder(editingOrderId);
  } catch (err) {
    toast(err.message, 'err');
  }
}


async function adoptLegacyBaseUnit(row, rowNo, isPurchase) {
  if (!row || !row.goods_id) return true;
  if (String(row.spec || '').trim()) return false;
  const expected = String(row.unit || '').trim();
  if (!expected) return true;
  const configured = (row.units || []).some(function (u) { return String(u.unit || '') === expected; });
  if (configured) return true;
  try {
    const result = await api('/goods/' + encodeURIComponent(row.goods_id) + '/replace-base-unit', {
      method: 'POST',
      body: { unit: expected }
    });
    const goods = result.goods || {};
    row.units = goods.units || [];
    row.baseUnit = goods.base_unit || expected;
    if (result.replaced) {
      toast('第 ' + rowNo + ' 行旧档案单位已由“' + result.from_unit + '”改为“' + result.to_unit + '”，可正常记账', 'ok');
    }
    return true;
  } catch (err) {
    toast('第 ' + rowNo + ' 行' + (err.message || '单位无法替换'), 'err');
    return false;
  }
}

function compactGoodsText(value) {
  return String(value || '').replace(/\s+/g, '').trim().toLowerCase();
}

function exactGoodsForRow(row) {
  const name = compactGoodsText(row && row.pname);
  if (!name) return null;
  let matches = goodsList.filter(function (g) { return compactGoodsText(g.name) === name; });
  const spec = compactGoodsText(row && row.spec);
  if (spec) {
    matches = matches.filter(function (g) { return compactGoodsText(g.spec) === spec; });
  }
  return matches.length === 1 ? matches[0] : null;
}

function adoptGoodsIdentity(row, goods) {
  row.goods_id = goods.id;
  row.pid = goods.code;
  row.pname = goods.name;
  if (!String(row.spec || '').trim()) row.spec = goods.spec || '';
  row.units = goods.units || [];
  row.baseUnit = goods.base_unit || goods.unit || '';
  row.allowUnitEdit = !String(goods.spec || '').trim();
  if (!String(row.unit || '').trim()) row.unit = goods.default_sale_unit || row.baseUnit;
}

/* 保存/打印前把“只输了品名、没点下拉”的行做最后一次兜底：
   能按品名+规格精确匹配的唯一商品就自动挂上；仍然匹配不了就明确拦住，绝不静默丢行。 */
function resolveDraftRowsBeforeSave() {
  const problems = [];
  let changed = false;
  sellRows.forEach(function (row, index) {
    const hasText = String(row.pname || '').trim() || String(row.pid || '').trim();
    if (!hasText) return;
    if (!row.pid && row.goods_id) {
      const byId = findGoodsById(row.goods_id);
      if (byId) { adoptGoodsIdentity(row, byId); changed = true; }
    }
    if (!row.pid) {
      const exact = exactGoodsForRow(row);
      if (exact) { adoptGoodsIdentity(row, exact); changed = true; }
    }
    const issues = [];
    if (!row.pid) issues.push('未选定具体商品/规格');
    if (!(Number(row.qty) > 0)) issues.push('数量为空或为 0');
    if (isPriceBlank(row.price)) issues.push('单价为空');
    else if (!isValidPrice(row.price)) issues.push('单价格式不正确');
    if (issues.length) {
      problems.push({
        row_index: index,
        row_no: index + 1,
        name: String(row.pname || row.pid || '').trim() || '空品名',
        issues: issues
      });
    }
  });
  if (changed) renderSellTable();
  return problems;
}

async function saveSellOrder(opts) {
  opts = opts || {};
  const keepPage = !!opts.keepPage;
  const silent = !!opts.silent;
  const silentUI = !!opts.silentUI;
  if (orderLoading) { toast('订单正在加载，请稍候再保存', 'err'); return null; }
  if (editingOrderId && loadedOrderId !== editingOrderId) {
    toast('订单明细尚未加载完成，已阻止保存，请重新打开该单据', 'err');
    return null;
  }
  const wasEditing = !!editingOrderId;
  if (editingOrderId && isOrderLocked()) return null;
  const customerName = $('sellCustomerInput').value.trim() || (opts.allowWalkIn ? '散客' : '');
  if (!customerName) return toast('请填写客户名称', 'err');
  const matchedCustomer = currentCustomer || customers.find(function (c) {
    return String(c.customer_no) === customerName || c.name === customerName;
  }) || null;
  const unresolvedRows = resolveDraftRowsBeforeSave();
  if (unresolvedRows.length) {
    const names = unresolvedRows.slice(0, 3).map(function (p) {
      return '第' + p.row_no + '行「' + p.name + '」' + (p.issues && p.issues.length ? '（' + p.issues.join('、') + '）' : '');
    }).join('；');
    const more = unresolvedRows.length > 3 ? ' 等 ' + unresolvedRows.length + ' 行' : '';
    auditOrder('save_blocked', {
      detail: { reason: 'unresolved_or_incomplete_rows', rows: unresolvedRows }
    });
    await flushOrderAudit();
    toast(names + more + ' 信息不完整，已阻止保存和打印。单价为空请补填价格，单价填 0 表示赠品/免单，可以正常开单。', 'err');
    const priceIssue = unresolvedRows.find(function (p) {
      return (p.issues || []).some(function (t) { return t.indexOf('单价') === 0; });
    });
    if (priceIssue) focusSellCell(priceIssue.row_index, 6);
    return null;
  }
  const validRows = sellRows.filter(function (row) {
    return row.pid && Number(row.qty) > 0 && isValidPrice(row.price);
  });
  if (!validRows.length) {
    auditOrder('save_blocked', { detail: { reason: 'no_valid_rows', rows: auditRowsSnapshot() } });
    await flushOrderAudit();
    return toast('至少需要一行有效商品（编码、数量、单价），单价填 0 可以开单，留空不行', 'err');
  }
  for (let i = 0; i < validRows.length; i += 1) {
    const row = validRows[i];
    if (!String(row.unit || '').trim()) {
      return toast('第 ' + (sellRows.indexOf(row) + 1) + ' 行必须选择单位', 'err');
    }
    const configured = (row.units || []).some(function (u) { return u.unit === row.unit; });
    if (!configured && row.goods_id && !String(row.spec || '').trim()) {
      const adopted = await adoptLegacyBaseUnit(row, sellRows.indexOf(row) + 1, false);
      if (!adopted) return;
    } else if (!configured && (row.units || []).length) {
      return toast('第 ' + (sellRows.indexOf(row) + 1) + ' 行单位「' + row.unit + '」未在商品资料中配置，不能按 1:1 记账；请先设置换算或改选已配置单位', 'err');
    }
  }

  const items = validRows.map(function (row) {
    return {
      goods_id: row.goods_id || null,
      goods_code: row.pid,
      goods_name: row.pname,
      spec: goodsMasterSpec(row),
      unit: row.unit,
      qty: Number(row.qty),
      price: Number(row.price),
      stock_id: row.stock_id || null,
      make_date: row.makeDate || null,
      exp_date: row.expDate || null,
      remark: row.remark,
      hide_spec: !!row.hideSpec
    };
  });
  auditOrder('save_attempt', {
    detail: {
      mode: editingOrderId ? 'edit' : 'create',
      customer_name: customerName,
      customer_id: matchedCustomer ? matchedCustomer.id : null,
      all_rows: auditRowsSnapshot(),
      valid_item_count: items.length,
      items: items
    }
  });
  await flushOrderAudit();

  const button = $('btnSaveOrder');
  if (button && !silentUI) { button.disabled = true; button.textContent = '保存中…'; }
  try {
    if (editingOrderId) {
      const updated = await api('/orders/' + editingOrderId, {
        method: 'PUT',
        body: {
          bill_date: $('sellDate').value,
          is_return: $('sellReturn').checked,
          remark: $('billRemark').value.trim(),
          items: items
        }
      });
      editingOrder = updated || editingOrder;
      loadedOrderId = editingOrderId;
      auditOrder('save_result', { detail: { ok: true, mode: 'edit', remote: updated } });
      await flushOrderAudit();
      if (!silent) toast('订单修改已保存，金额 ￥' + money(updated.total_amount), 'ok');
      if (!keepPage) await startEditOrder(editingOrderId);
      return updated;
    }

    const typedNo = $('custNo').value.trim();
    const payload = {
      order_no: $('sellOrderNo').value.trim(),
      customer_id: matchedCustomer ? matchedCustomer.id : null,
      customer_no: matchedCustomer
        ? (matchedCustomer.customer_no || null)
        : (typedNo ? Number(typedNo) : null),
      customer_name: matchedCustomer ? matchedCustomer.name : customerName,
      customer_addr: $('custAddr').value.trim(),
      customer_tel: $('custTel').value.trim(),
      bill_date: $('sellDate').value,
      is_return: $('sellReturn').checked,
      remark: $('billRemark').value.trim(),
      items: items
    };
    const order = await api('/orders', { method: 'POST', body: payload });
    auditOrder('save_result', { detail: { ok: true, mode: 'create', remote: order } });
    await flushOrderAudit();
    await refreshCustomers();
    if (keepPage) {
      // 打印前自动保存：保留当前单据页面，转为已保存订单，避免重复保存
      editingOrderId = order.id;
      editingOrder = order;
      loadedOrderId = order.id;
      $('sellOrderNo').value = order.order_no || $('sellOrderNo').value;
      if (!silent) toast('单据已保存，金额 ￥' + money(order.total_amount), 'ok');
      if (!silentUI) setSaleModeUI();
      return order;
    }
    toast('单据保存成功，金额 ￥' + money(order.total_amount), 'ok');
    const savedCustomerId = order.user_id;
    clearSellForm();
    if (savedCustomerId) {
      const customer = findCustomer(savedCustomerId);
      if (customer) await selectCustomer(customer);
    }
    return order;
  } catch (err) {
    auditOrder('save_failed', { detail: { error: err.message, rows: auditRowsSnapshot() } });
    await flushOrderAudit();
    toast(err.message, 'err');
    if (String(err.message).indexOf('订单号') >= 0) refreshOrderNo();
    return null;
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = wasEditing ? '保存修改' : '保存单据';
    }
    if (!silentUI) setSaleModeUI();
  }
}

function clearSellForm() {
  closeNameSuggest();
  closeSpecSuggest();
  sellRows = [newRow()];
  $('billRemark').value = '';
  $('sellReturn').checked = false;
  $('customerPriceTip').classList.add('hidden');
  $('sellDate').value = todayStr();
  if (editingOrderId) {
    renderSellTable();
    setSaleModeUI();
    return;
  }
  currentCustomer = null;
  priceMap = {};
  printPrefMap = {};
  $('sellCustomerInput').value = '';
  $('custNo').value = '';
  $('custAddr').value = '';
  $('custTel').value = '';
  renderSellTable();
  refreshOrderNo();
}

/* 打印完成后自动开新单：清空客户、明细、备注，并退出上一单编辑态 */
function resetSaleAfterPrint() {
  closePrintPreview();
  if (editingOrderId || editingOrder) {
    exitOrderEdit();
  } else {
    clearSellForm();
  }
  setSaleModeUI();
}

/* ==================== 订单列表 / 明细 ==================== */
const ORDER_PAGE_SIZE = 100;
const DETAIL_PAGE_SIZE = 100;
let orderPage = 1;
let orderTotalPages = 1;
let orderSort = 'created_desc';
let detailPage = 1;
let detailTotalPages = 1;

function toggleOrderSort() {
  orderSort = orderSort === 'created_desc' ? 'created_asc' : 'created_desc';
  updateOrderSortMark();
  loadOrders(1);
}

function updateOrderSortMark() {
  const mark = $('orderSortMark');
  if (!mark) return;
  const asc = orderSort === 'created_asc';
  mark.textContent = asc ? '↑ 旧→新' : '↓ 新→旧';
  mark.title = asc ? '当前：开单时间从早到晚，点击切换为从晚到早' : '当前：开单时间从晚到早，点击切换为从早到晚';
}

async function loadOrders(page) {
  if (page) orderPage = Math.max(1, Number(page) || 1);
  const tbody = $('orderListBody');
  tbody.innerHTML = '<tr><td colspan="10" class="text-center text-gray-400 py-6">加载中…</td></tr>';
  try {
    const query = buildQuery({
      kw: $('orderKw').value.trim(),
      date_from: $('orderFrom').value,
      date_to: $('orderTo').value,
      page: orderPage,
      page_size: ORDER_PAGE_SIZE,
      sort: orderSort
    });
    const data = await api('/orders?' + query);
    const total = Number(data.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / ORDER_PAGE_SIZE));
    // 当前页被删/被筛空时自动回退到最后一页，避免停在空白页
    if (orderPage > totalPages) {
      orderPage = totalPages;
      return loadOrders();
    }
    orderTotalPages = totalPages;
    $('orderCountHint').textContent = '共 ' + total + ' 单';
    tbody.innerHTML = (data.items || []).length ? data.items.map(function (order) {
      const voided = Number(order.is_void) === 1;
      return '<tr class="border-b ' + (voided ? 'bg-gray-100 text-gray-400' : 'hover:bg-blue-50') + '">' +
        '<td class="border px-2 py-1 text-center">' + (canShow('orderList.batch') ? '<input type="checkbox" class="order-check" value="' + order.id + '"' + (voided || !canDo('orderList.batch') ? ' disabled' : '') + ' onclick="updateBatchOrderHint()">' : '') + '</td>' +
        '<td class="border px-2 py-1 font-mono">' + esc(order.order_no) + '</td>' +
        '<td class="border px-2 py-1">' + esc(order.bill_date) + '</td>' +
        '<td class="border px-2 py-1 text-gray-500">' + esc(order.created_at) + '</td>' +
        '<td class="border px-2 py-1">' + (order.customer_no ? '<span class="text-xs text-primaryBlue font-mono">' + esc(order.customer_no) + '</span><br>' : '') + esc(order.customer_name) + '</td>' +
        '<td class="border px-2 py-1 text-center">' + (order.is_return ? '<span class="text-red-500">是</span>' : '否') + '</td>' +
        '<td class="border px-2 py-1 text-center">' + (voided ? '<span class="text-red-500">已作废</span>' : '<span class="text-green-600">正常</span>') + '</td>' +
        '<td class="border px-2 py-1 text-center">' + order.total_qty + '</td>' +
        '<td class="border px-2 py-1 text-right">￥' + money(order.total_amount) + '</td>' +
        '<td class="border px-2 py-1 text-center"><button onclick="startEditOrder(' + order.id + ')" class="text-primaryBlue">' + (canDo('orderList.edit') ? '查看/编辑' : '查看') + '</button></td>' +
        '</tr>';
    }).join('') : '<tr><td colspan="10" class="text-center text-gray-400 py-6">暂无订单</td></tr>';
    $('orderCheckAll').checked = false;
    updateOrderPager(total);
    updateOrderSortMark();
    updateBatchOrderHint();
  } catch (err) {
    tbody.innerHTML = '<tr><td colspan="10" class="text-center text-red-500 py-6">' + esc(err.message) + '</td></tr>';
    updateBatchOrderHint();
  }
}

function updateOrderPager(total) {
  const info = $('orderPageInfo');
  const input = $('orderPageInput');
  if (info) {
    const from = total ? (orderPage - 1) * ORDER_PAGE_SIZE + 1 : 0;
    const to = Math.min(orderPage * ORDER_PAGE_SIZE, total);
    info.textContent = '第 ' + orderPage + ' / ' + orderTotalPages + ' 页（' + from + '-' + to + ' 条，共 ' + total + ' 单，每页 ' + ORDER_PAGE_SIZE + ' 单）';
  }
  if (input) {
    input.value = orderPage;
    input.max = String(orderTotalPages);
  }
}

function gotoOrderPage(page) {
  const target = Math.min(Math.max(1, Number(page) || 1), orderTotalPages);
  if (target === orderPage && document.querySelectorAll('#orderListBody tr').length) return;
  return loadOrders(target);
}

function orderFirstPage() { gotoOrderPage(1); }
function orderPrevPage() { gotoOrderPage(orderPage - 1); }
function orderNextPage() { gotoOrderPage(orderPage + 1); }
function orderLastPage() { gotoOrderPage(orderTotalPages); }

function selectedOrderIds() {
  return Array.from(document.querySelectorAll('.order-check:checked')).map(function (el) {
    return Number(el.value);
  }).filter(function (id) { return id > 0; });
}

function updateBatchOrderHint() {
  const count = selectedOrderIds().length;
  const hint = $('batchOrderHint');
  if (hint) hint.textContent = count ? '已选 ' + count + ' 单' : '未选择';
}

function toggleAllOrderChecks(source) {
  document.querySelectorAll('.order-check:not(:disabled)').forEach(function (el) {
    el.checked = !!source.checked;
  });
  updateBatchOrderHint();
}

async function runBatchOrderAction(action) {
  const ids = selectedOrderIds();
  if (!ids.length) return toast('请先勾选要处理的订单', 'err');
  const isVoid = action === 'void';
  const label = isVoid ? '作废' : '退货';
  if (!(await askConfirm('确定批量' + label + '选中的 ' + ids.length + ' 张订单？' +
      (isVoid ? '作废后库存和统计会回滚，单据保留但不可再编辑。' : '原单保留，系统会生成退货单并冲减营业额与利润。')))) return;
  try {
    const data = await api('/orders/batch', { method: 'POST', body: { ids: ids, action: action } });
    let message = '批量' + label + '完成：成功 ' + data.processed + ' 单';
    if (data.skipped) message += '，跳过 ' + data.skipped + ' 单';
    if (data.errors && data.errors.length) message += '，失败 ' + data.errors.length + ' 单';
    toast(message, data.errors && data.errors.length && !data.processed ? 'err' : 'ok');
    if (data.errors && data.errors.length) {
      console.warn('批量操作失败明细', data.errors);
    }
    await loadOrders();
  } catch (err) {
    toast(err.message, 'err');
  }
}

function batchVoidOrders() {
  return runBatchOrderAction('void');
}

function batchReturnOrders() {
  return runBatchOrderAction('return');
}

/* ==================== 批量导出（多单合并成一个 PDF） ==================== */
const BATCH_EXPORT_LIMIT = 500;

function batchExportStamp() {
  const d = new Date();
  const p = function (n) { return (n < 10 ? '0' : '') + n; };
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
}

async function batchExportOrdersPdf() {
  const ids = selectedOrderIds();
  if (!ids.length) return toast('请先勾选要导出的订单', 'err');
  if (ids.length > BATCH_EXPORT_LIMIT) {
    return toast('单次最多导出 ' + BATCH_EXPORT_LIMIT + ' 单，请分批勾选', 'err');
  }
  const hint = $('batchOrderHint');
  if (hint) hint.textContent = '正在汇总 ' + ids.length + ' 单…';
  try {
    const data = await api('/orders/batch-detail?ids=' + ids.join(','));
    const picked = (data && data.items) || [];
    if (!picked.length) return toast('勾选的订单没有读到明细，请刷新后重试', 'err');
    // 作废单不属于有效单据，导出前统一剔除（勾选后才作废的单也不会带进 PDF）
    const orders = picked.filter(function (order) { return Number(order.is_void) !== 1; });
    const skipped = picked.length - orders.length;
    if (!orders.length) return toast('勾选的 ' + skipped + ' 张单已作废，没有可导出的有效单据', 'err');
    const html = buildBatchExportHtml(orders);
    const fileName = '销售单-' + orders.length + '单-' + batchExportStamp() + '.pdf';
    const skipText = skipped ? '（已排除 ' + skipped + ' 张作废单）' : '';
    if (window.billingDesktop && window.billingDesktop.exportPdf) {
      const result = await window.billingDesktop.exportPdf({ html: html, fileName: fileName });
      if (result && result.ok) {
        toast('已导出 ' + orders.length + ' 单到：' + result.path + skipText, 'ok');
        return;
      }
      if (result && result.canceled) return;
      throw new Error((result && result.error) || '导出失败');
    }
    if (!openBatchExportWindow(html)) return;
    toast('已生成 ' + orders.length + ' 单' + skipText + '，打印窗口中选择“另存为 PDF”即可保存成一个文件', 'ok');
  } catch (err) {
    toast('导出失败：' + (err.message || err), 'err');
  } finally {
    if (hint) setTimeout(updateBatchOrderHint, 300);
  }
}

function openBatchExportWindow(html) {
  const win = window.open('', '_blank');
  if (!win) {
    toast('浏览器拦截了新窗口，请允许弹窗后重试', 'err');
    return false;
  }
  win.document.open();
  win.document.write(html);
  win.document.close();
  win.focus();
  setTimeout(function () { try { win.print(); } catch (err) { /* 用户可手动 Ctrl+P */ } }, 500);
  return true;
}

function buildBatchExportHtml(orders) {
  const shopName = shopInfo.name || '中卫市源盛调味品店';
  const shopAddr = shopInfo.addr || '中卫市沙坡头区文昌镇四季鲜批发市场19#S11';
  const shopTel = shopInfo.tel || '13409552186';
  const pages = orders.map(function (order, index) {
    return buildBatchExportPage(order, index, orders.length, shopName, shopAddr, shopTel);
  }).join('');
  const css = [
    '@page { size: A4; margin: 10mm 8mm; }',
    'html,body{margin:0;padding:0;background:#fff;}',
    'body{font-family:SimSun,"宋体",serif;color:#303133;-webkit-print-color-adjust:exact;print-color-adjust:exact;}',
    // 连续排版：一单放得下就和上一单同页，放不下才顺延到下一页（类似 Word 流式分页）
    '.bill-page{break-inside:auto;page-break-inside:auto;}',
    '.bill-page + .bill-page{margin-top:10mm;padding-top:6mm;border-top:1px dashed #b9bec6;}',
    '.bill-doc{position:relative;}',
    '.bill-doc .print-void{position:absolute;top:38%;left:50%;transform:translate(-50%,-50%) rotate(-18deg);'
      + 'font-size:80px;color:rgba(220,38,38,.35);border:6px solid rgba(220,38,38,.35);'
      + 'padding:4px 30px;letter-spacing:14px;z-index:5;}',
    '.bill-head{display:flex;justify-content:space-between;align-items:flex-start;line-height:1.1;}',
    '.bill-shop-name{font-size:26px;font-weight:bold;}',
    '.bill-tag{font-size:20px;}',
    '.bill-meta-row{display:grid;grid-template-columns:47% 25% 28%;font-size:14px;line-height:1.2;margin-top:2px;}',
    '.bill-meta-row>div,.bill-customer-row>div,.bill-address-row>div{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
    '.bill-info-row{display:grid;font-size:14px;line-height:1.3;margin:2px 0;}',
    '.bill-customer-row{grid-template-columns:40% 32% 28%;}',
    '.bill-address-row{grid-template-columns:62% 38%;}',
    // 表头、抬头、客户行不要单独留在页尾
    '.bill-head,.bill-meta-row,.bill-info-row{break-after:avoid;page-break-after:avoid;}',
    'table{width:100%;border-collapse:collapse;margin:8px 0 12px;font-size:14px;}',
    // 跨页时表头自动重复，方便认出续页属于哪一张单
    'thead{display:table-header-group;}',
    'tfoot{display:table-row-group;}',
    'tr{page-break-inside:avoid;break-inside:avoid;}',
    'th,td{border:1px solid #222;padding:6px 4px;text-align:center;word-break:break-all;}',
    'th{background:#f2f2f2;}',
    '.bill-sum-label{text-align:left;}',
    '.bill-sign{display:flex;font-size:14px;margin-top:12px;break-inside:avoid;page-break-inside:avoid;}',
    '.bill-sign>div:first-child{flex:0 0 60%;}',
    '.bill-foot{margin-top:6px;font-size:11px;color:#888;text-align:right;}'
  ].join('\n');
  return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<title>销售单批量导出</title><style>' + css + '</style></head><body>'
    + pages + '</body></html>';
}

function buildBatchExportPage(order, index, total, shopName, shopAddr, shopTel) {
  const items = order.items || [];
  let sumQty = 0;
  let sumAmt = 0;
  const rows = items.map(function (item) {
    const qty = Number(item.qty) || 0;
    const amount = item.amount === null || item.amount === undefined
      ? Math.round(qty * (Number(item.price) || 0) * 100) / 100
      : Number(item.amount) || 0;
    sumQty += qty;
    sumAmt += amount;
    return '<tr>'
      + '<td>' + esc(item.goods_code || '') + '</td>'
      + '<td>' + esc(item.goods_name || '') + '</td>'
      + '<td>' + esc(item.hide_spec ? '' : (item.spec || '')) + '</td>'
      + '<td>' + esc(item.unit || '') + '</td>'
      + '<td>' + esc(item.qty) + '</td>'
      + '<td>' + money(item.price) + '</td>'
      + '<td>' + money(amount) + '</td>'
      + '<td>' + esc(item.make_date || '') + '</td>'
      + '<td>' + esc(item.exp_date || '') + '</td>'
      + '<td>' + esc(item.remark || '') + '</td>'
      + '</tr>';
  }).join('') || '<tr><td colspan="10">无商品明细</td></tr>';
  sumQty = Math.round(sumQty * 100) / 100;
  sumAmt = Math.round(sumAmt * 100) / 100;
  const voided = Number(order.is_void) === 1;
  return '<section class="bill-page"><div class="bill-doc">'
    + (voided ? '<div class="print-void">作废</div>' : '')
    + '<div class="bill-head"><div class="bill-shop-name">' + esc(shopName) + '</div>'
    + '<div class="bill-tag">[销售单' + (Number(order.is_return) === 1 ? '·退货' : '') + ']</div></div>'
    + '<div class="bill-meta-row"><div>' + esc(shopAddr) + '</div>'
    + '<div>TEL：' + esc(shopTel) + '</div>'
    + '<div>NO.:' + esc(order.order_no || '') + '</div></div>'
    + '<div class="bill-info-row bill-customer-row">'
    + '<div>客户：' + esc(order.customer_name || '散客') + '</div>'
    + '<div>电话：' + esc(order.customer_tel || '') + '</div>'
    + '<div>销售日期 ' + esc(order.bill_date || '') + '</div></div>'
    + '<div class="bill-info-row bill-address-row">'
    + '<div>地址：' + esc(order.customer_addr || '') + '</div>'
    + '<div>备注：' + esc(order.remark || '') + '</div></div>'
    + '<table><thead><tr>'
    + '<th>编码</th><th>品名</th><th>规格</th><th>单位</th><th>数量</th>'
    + '<th>单价</th><th>金额</th><th>生产日期</th><th>保质期至</th><th>备注</th>'
    + '</tr></thead><tbody>' + rows + '</tbody>'
    + '<tfoot><tr><td colspan="4" class="bill-sum-label">合计（大写）：' + esc(rmbUpper(sumAmt)) + '</td>'
    + '<td>' + esc(sumQty) + '</td><td></td><td>' + money(sumAmt) + '</td>'
    + '<td></td><td></td><td></td></tr></tfoot></table>'
    + '<div class="bill-sign"><div>送货单位及经手人（盖章）：</div>'
    + '<div>收货单位及经手人（盖章）：</div></div>'
    + '<div class="bill-foot">第 ' + (index + 1) + ' / ' + total + ' 单</div>'
    + '</div></section>';
}

function resetOrderFilters() {
  $('orderKw').value = '';
  $('orderFrom').value = '';
  $('orderTo').value = '';
  loadOrders(1);
}

/* 从其它页按单号跳到订单详情弹窗（统计明细、销售订单页均可复用） */
async function viewOrder(orderNo) {
  const no = String(orderNo || '').trim();
  if (!no) return;
  try {
    const data = await api('/orders?kw=' + encodeURIComponent(no) + '&page=1&page_size=1');
    const hit = (data.items || [])[0];
    if (hit && hit.id) return openOrderDetail(hit.id);
  } catch (err) { /* 落到下面的提示 */ }
  toast('没有找到单号 ' + no, 'err');
}

/* ===== 销售明细：客户 + 商品 → 该商品的每一笔销售记录，可点进订单详情 ===== */
let detailFilter = {
  customerNo: 0, customerName: '',
  goodsId: 0, goodsName: '', spec: '', goodsItems: [], goodsActive: -1,
  customerItems: [], customerActive: -1, timer: null
};

async function loadDetailList(page) {
  if (typeof page === 'number') detailPage = Math.max(1, Number(page) || 1);
  const tbody = $('detailBody');
  if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="13" class="text-center text-gray-400 py-6">加载中…</td></tr>';
  try {
    const query = buildQuery({
      customer_no: detailFilter.customerNo || '',
      goods_id: detailFilter.goodsId || '',
      goods_name: detailFilter.goodsId ? '' : (detailFilter.goodsName || ''),
      spec: detailFilter.spec || '',
      date_from: $('detailFrom').value,
      date_to: $('detailTo').value,
      page: detailPage,
      page_size: DETAIL_PAGE_SIZE
    });
    const data = await api('/order-items?' + query);
    const total = Number(data.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / DETAIL_PAGE_SIZE));
    if (detailPage > totalPages) {
      detailPage = totalPages;
      return loadDetailList();
    }
    detailTotalPages = totalPages;
    $('detailCountHint').textContent = '共 ' + total + ' 行';
    renderDetailSummary(data, total);
    tbody.innerHTML = (data.items || []).length ? data.items.map(function (item) {
      const voided = Number(item.is_void) === 1;
      const isReturn = Number(item.is_return) === 1;
      return '<tr class="border-b cursor-pointer hover:bg-blue-50 ' + (voided ? 'bg-gray-100 text-gray-400' : '') + '"' +
          ' onclick="openOrderDetail(' + Number(item.order_id) + ')">' +
        '<td class="border px-2 py-1 font-mono">' + esc(item.order_no) + (isReturn ? ' <span class="text-xs text-red-500">退</span>' : '') + '</td>' +
        '<td class="border px-2 py-1">' + esc(item.bill_date) + '</td>' +
        '<td class="border px-2 py-1">' + (item.customer_no ? '<span class="text-xs text-primaryBlue font-mono">' + esc(item.customer_no) + '</span><br>' : '') + esc(item.customer_name) + '</td>' +
        '<td class="border px-2 py-1">' + esc(item.goods_name) + '</td>' +
        '<td class="border px-2 py-1">' + esc(item.spec) + '</td>' +
        '<td class="border px-2 py-1 text-center">' + esc(item.unit) + '</td>' +
        '<td class="border px-2 py-1 text-center">' + item.qty + '</td>' +
        '<td class="border px-2 py-1 text-right">' + money(item.price) + '</td>' +
        '<td class="border px-2 py-1 text-right">' + money(item.amount) + '</td>' +
        '<td class="border px-2 py-1 text-center">' + esc(item.make_date || '') + '</td>' +
        '<td class="border px-2 py-1 text-center">' + esc(item.exp_date || '') + '</td>' +
        '<td class="border px-2 py-1">' + esc(item.remark || '') + '</td>' +
        '<td class="border px-2 py-1 text-center"><button type="button" class="text-primaryBlue" onclick="event.stopPropagation();openOrderDetail(' + Number(item.order_id) + ')">查看订单</button></td>' +
        '</tr>';
    }).join('') : '<tr><td colspan="13" class="text-center text-gray-400 py-6">没有符合条件的销售记录</td></tr>';
    updateDetailPager(total);
  } catch (err) {
    tbody.innerHTML = '<tr><td colspan="13" class="text-center text-red-500 py-6">' + esc(err.message) + '</td></tr>';
  }
}

function renderDetailSummary(data, total) {
  const box = $('detailSummary');
  if (!box) return;
  const parts = [];
  const who = detailFilter.customerNo ? (detailFilter.customerName || ('客户 ' + detailFilter.customerNo)) : '全部客户';
  const what = detailFilter.goodsId
    ? ((detailFilter.goodsName || '') + (detailFilter.spec ? ' / ' + detailFilter.spec : ''))
    : (detailFilter.goodsName ? ('品名含“' + detailFilter.goodsName + '”') : '全部商品');
  parts.push('<span class="font-medium">' + esc(who) + ' · ' + esc(what) + '</span>');
  parts.push('共 <b>' + Number(data.order_count || 0) + '</b> 张单 / <b>' + total + '</b> 行明细');
  parts.push('金额合计 <b class="text-red-600">￥' + money(data.amount_total) + '</b>');
  if (total && data.base_qty_total) {
    parts.push('折合最小单位合计 <b>' + (Math.round(Number(data.base_qty_total) * 1000) / 1000) + '</b>');
  }
  box.innerHTML = parts.join('　·　');
  box.classList.remove('hidden');
}

function updateDetailPager(total) {
  const info = $('detailPageInfo');
  const input = $('detailPageInput');
  if (info) {
    const from = total ? (detailPage - 1) * DETAIL_PAGE_SIZE + 1 : 0;
    const to = Math.min(detailPage * DETAIL_PAGE_SIZE, total);
    info.textContent = '第 ' + detailPage + ' / ' + detailTotalPages + ' 页（' + from + '-' + to + ' 行，共 ' + total + ' 行）';
  }
  if (input) {
    input.value = detailPage;
    input.max = String(detailTotalPages);
  }
}

function gotoDetailPage(page) {
  const target = Math.min(Math.max(1, Number(page) || 1), detailTotalPages);
  if (target === detailPage && document.querySelectorAll('#detailBody tr').length) return;
  return loadDetailList(target);
}

function detailFirstPage() { gotoDetailPage(1); }
function detailPrevPage() { gotoDetailPage(detailPage - 1); }
function detailNextPage() { gotoDetailPage(detailPage + 1); }
function detailLastPage() { gotoDetailPage(detailTotalPages); }

/* --- 客户联想 --- */
function onDetailCustomerInput(value) {
  const raw = String(value || '');
  detailFilter.customerName = raw;
  detailFilter.customerNo = 0;
  paintDetailFilterChips();
  if (!raw.trim()) { closeDetailCustomerSuggest(); return; }
  clearTimeout(detailFilter.timer);
  detailFilter.timer = setTimeout(function () { searchDetailCustomers(raw.trim()); }, 200);
}

async function searchDetailCustomers(kw) {
  try {
    const data = await api('/customers?kw=' + encodeURIComponent(kw) + '&page_size=20');
    detailFilter.customerItems = data.items || [];
    detailFilter.customerActive = -1;
    renderDetailCustomerSuggest();
  } catch (err) { /* 联想失败不阻塞，直接用名称查询 */ }
}

function onDetailCustomerFocus() {
  if ((detailFilter.customerItems || []).length) renderDetailCustomerSuggest();
}

function renderDetailCustomerSuggest() {
  const box = $('detailCustomerSuggest');
  if (!box) return;
  const items = detailFilter.customerItems || [];
  if (!items.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.innerHTML = items.map(function (c, i) {
    return '<div class="px-2 py-1 cursor-pointer hover:bg-blue-50 border-b last:border-0" data-ci="' + i + '">' +
      '<span class="font-mono text-xs text-primaryBlue mr-1">' + esc(c.customer_no) + '</span>' +
      '<span>' + esc(c.name) + '</span>' +
      (c.tel ? '<span class="text-[11px] text-gray-400 ml-2">' + esc(c.tel) + '</span>' : '') + '</div>';
  }).join('');
  box.classList.remove('hidden');
  box.querySelectorAll('[data-ci]').forEach(function (el) {
    el.addEventListener('mousedown', function (event) {
      event.preventDefault();
      chooseDetailCustomer(Number(el.dataset.ci));
    });
  });
}

function chooseDetailCustomer(index) {
  const item = (detailFilter.customerItems || [])[index];
  if (!item) return;
  closeDetailCustomerSuggest();
  detailFilter.customerNo = Number(item.customer_no);
  detailFilter.customerName = item.name;
  const input = $('detailCustomer');
  if (input) input.value = item.name;
  paintDetailFilterChips();
  if (detailFilter.goodsName) loadDetailSpecOptions();
  loadDetailList(1);
}

function clearDetailCustomer() {
  detailFilter.customerNo = 0;
  detailFilter.customerName = '';
  const input = $('detailCustomer');
  if (input) input.value = '';
  closeDetailCustomerSuggest();
  paintDetailFilterChips();
  loadDetailList(1);
}

function closeDetailCustomerSuggest() {
  const box = $('detailCustomerSuggest');
  if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
  detailFilter.customerActive = -1;
}

function onDetailCustomerKeydown(event) {
  const items = detailFilter.customerItems || [];
  const box = $('detailCustomerSuggest');
  const visible = box && !box.classList.contains('hidden');
  if (event.key === 'Escape') { closeDetailCustomerSuggest(); return; }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (!visible || !items.length) return;
    event.preventDefault();
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    detailFilter.customerActive = (detailFilter.customerActive + delta + items.length) % items.length;
    Array.prototype.forEach.call(box.querySelectorAll('[data-ci]'), function (el, i) {
      el.classList.toggle('bg-blue-100', i === detailFilter.customerActive);
    });
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    if (visible && items.length) chooseDetailCustomer(detailFilter.customerActive >= 0 ? detailFilter.customerActive : 0);
    else { closeDetailCustomerSuggest(); loadDetailList(1); }
  }
}

/* --- 商品联想 + 规格 --- */
function onDetailGoodsInput(value) {
  const raw = String(value || '');
  detailFilter.goodsName = raw;
  detailFilter.goodsId = 0;
  detailFilter.spec = '';
  fillDetailSpecs([]);
  paintDetailFilterChips();
  if (!raw.trim()) { closeDetailGoodsSuggest(); return; }
  clearTimeout(detailFilter.timer);
  detailFilter.timer = setTimeout(function () { searchDetailGoodsNames(raw.trim()); }, 200);
}

async function searchDetailGoodsNames(kw) {
  try {
    const data = await api('/goods/names?kw=' + encodeURIComponent(kw) + '&limit=20');
    detailFilter.goodsItems = data.items || [];
    detailFilter.goodsActive = -1;
    renderDetailGoodsSuggest();
  } catch (err) { /* 直接按名称模糊查询 */ }
}

function onDetailGoodsFocus() {
  if ((detailFilter.goodsItems || []).length) renderDetailGoodsSuggest();
}

function renderDetailGoodsSuggest() {
  const box = $('detailGoodsSuggest');
  if (!box) return;
  const items = detailFilter.goodsItems || [];
  if (!items.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.innerHTML = items.map(function (g, i) {
    return '<div class="px-2 py-1 cursor-pointer hover:bg-blue-50 border-b last:border-0" data-gi="' + i + '">' +
      '<div class="font-medium">' + esc(g.name) + '</div>' +
      '<div class="text-[11px] text-gray-500">' + (Number(g.spec_count) > 1 ? Number(g.spec_count) + ' 个规格' : '单一规格') +
      (g.sample_code ? ' · ' + esc(g.sample_code) : '') + '</div></div>';
  }).join('');
  box.classList.remove('hidden');
  box.querySelectorAll('[data-gi]').forEach(function (el) {
    el.addEventListener('mousedown', function (event) {
      event.preventDefault();
      chooseDetailGoods(Number(el.dataset.gi));
    });
  });
}

async function chooseDetailGoods(index) {
  const item = (detailFilter.goodsItems || [])[index];
  if (!item) return;
  closeDetailGoodsSuggest();
  detailFilter.goodsName = item.name;
  detailFilter.goodsId = 0;
  detailFilter.spec = '';
  const input = $('detailGoods');
  if (input) input.value = item.name;
  await loadDetailSpecOptions();
  paintDetailFilterChips();
  loadDetailList(1);
}

/* 规格下拉用「历史单据里真实出现过的规格」，商品档案改了规格也不影响历史查询 */
async function loadDetailSpecOptions() {
  const sel = $('detailSpecSel');
  if (sel) sel.innerHTML = '<option value="">全部规格</option>';
  detailFilter.spec = '';
  if (!detailFilter.goodsName && !detailFilter.goodsId) return;
  try {
    const data = await api('/order-items/specs?' + buildQuery({
      customer_no: detailFilter.customerNo || '',
      goods_id: detailFilter.goodsId || '',
      goods_name: detailFilter.goodsId ? '' : (detailFilter.goodsName || '')
    }));
    fillDetailSpecs(data.items || []);
  } catch (err) { fillDetailSpecs([]); }
}

function fillDetailSpecs(specs) {
  const sel = $('detailSpecSel');
  if (!sel) return;
  const list = specs || [];
  sel.innerHTML = '<option value="">全部规格</option>' + list.map(function (item) {
    const spec = item.spec || '';
    const cnt = Number(item.count || 0);
    return '<option value="' + esc(spec) + '">' +
      esc(spec || '无规格') + (item.unit ? ' · ' + esc(item.unit) : '') +
      (cnt ? '（' + cnt + ' 行）' : '') + '</option>';
  }).join('');
}

function onDetailSpecChange() {
  const sel = $('detailSpecSel');
  detailFilter.spec = sel ? (sel.value || '') : '';
  paintDetailFilterChips();
  loadDetailList(1);
}

function clearDetailGoods() {
  detailFilter.goodsId = 0;
  detailFilter.goodsName = '';
  detailFilter.spec = '';
  const input = $('detailGoods');
  if (input) input.value = '';
  fillDetailSpecs([]);
  closeDetailGoodsSuggest();
  paintDetailFilterChips();
  loadDetailList(1);
}

function closeDetailGoodsSuggest() {
  const box = $('detailGoodsSuggest');
  if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
  detailFilter.goodsActive = -1;
}

function onDetailGoodsKeydown(event) {
  const items = detailFilter.goodsItems || [];
  const box = $('detailGoodsSuggest');
  const visible = box && !box.classList.contains('hidden');
  if (event.key === 'Escape') { closeDetailGoodsSuggest(); return; }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (!visible || !items.length) return;
    event.preventDefault();
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    detailFilter.goodsActive = (detailFilter.goodsActive + delta + items.length) % items.length;
    Array.prototype.forEach.call(box.querySelectorAll('[data-gi]'), function (el, i) {
      el.classList.toggle('bg-blue-100', i === detailFilter.goodsActive);
    });
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    if (visible && items.length) chooseDetailGoods(detailFilter.goodsActive >= 0 ? detailFilter.goodsActive : 0);
    else { closeDetailGoodsSuggest(); loadDetailList(1); }
  }
}

function paintDetailFilterChips() {
  const cBtn = $('detailCustomerClear');
  if (cBtn) cBtn.classList.toggle('hidden', !detailFilter.customerName);
  const gBtn = $('detailGoodsClear');
  if (gBtn) gBtn.classList.toggle('hidden', !detailFilter.goodsName);
  const cInput = $('detailCustomer');
  if (cInput) cInput.classList.toggle('border-orange-400', !!detailFilter.customerName);
  const gInput = $('detailGoods');
  if (gInput) gInput.classList.toggle('border-orange-400', !!detailFilter.goodsName);
}

function resetDetailFilters() {
  detailFilter.customerNo = 0;
  detailFilter.customerName = '';
  detailFilter.goodsId = 0;
  detailFilter.goodsName = '';
  detailFilter.spec = '';
  detailFilter.customerItems = [];
  detailFilter.goodsItems = [];
  ['detailCustomer', 'detailGoods', 'detailFrom', 'detailTo'].forEach(function (id) {
    const el = $(id);
    if (el) el.value = '';
  });
  fillDetailSpecs([]);
  closeDetailCustomerSuggest();
  closeDetailGoodsSuggest();
  paintDetailFilterChips();
  const box = $('detailSummary');
  if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
  loadDetailList(1);
}

/* --- 订单详情弹窗 --- */
let orderDetailCurrent = null;

async function openOrderDetail(orderId) {
  const modal = $('orderDetailModal');
  const body = $('orderDetailBody');
  if (!modal || !body) return;
  modal.classList.remove('hidden');
  modal.classList.add('flex');
  $('orderDetailNo').textContent = '加载中…';
  $('orderDetailMeta').innerHTML = '';
  $('orderDetailCount').textContent = '';
  $('orderDetailTotal').textContent = '';
  body.innerHTML = '<tr><td colspan="10" class="text-center text-gray-400 py-6">加载中…</td></tr>';
  try {
    const order = await api('/orders/' + Number(orderId));
    orderDetailCurrent = order;
    const voided = Number(order.is_void) === 1;
    $('orderDetailNo').textContent = order.order_no || '';
    $('orderDetailMeta').innerHTML =
      '<div class="grid grid-cols-2 md:grid-cols-4 gap-x-6 gap-y-1">' +
        '<div><span class="text-gray-500">销售日期：</span>' + esc(order.bill_date || '') + '</div>' +
        '<div><span class="text-gray-500">客户：</span>' + (order.customer_no ? '<span class="font-mono text-xs text-primaryBlue">' + esc(order.customer_no) + '</span> ' : '') + esc(order.customer_name || '') + '</div>' +
        '<div><span class="text-gray-500">开单人：</span>' + esc(order.created_by || '-') + '</div>' +
        '<div><span class="text-gray-500">状态：</span>' + (voided ? '<span class="text-red-500">已作废</span>' : (Number(order.is_return) === 1 ? '<span class="text-orange-600">退货单</span>' : '<span class="text-green-600">正常</span>')) + '</div>' +
        '<div class="md:col-span-2"><span class="text-gray-500">地址：</span>' + esc(order.customer_addr || '-') + '</div>' +
        '<div><span class="text-gray-500">电话：</span>' + esc(order.customer_tel || '-') + '</div>' +
        '<div><span class="text-gray-500">备注：</span>' + esc(order.remark || '-') + '</div>' +
      '</div>';
    const items = order.items || [];
    body.innerHTML = items.length ? items.map(function (item) {
      return '<tr class="border-b">' +
        '<td class="border px-2 py-1 font-mono">' + esc(item.goods_code || '') + '</td>' +
        '<td class="border px-2 py-1">' + esc(item.goods_name || '') + '</td>' +
        '<td class="border px-2 py-1">' + esc(item.spec || '') + '</td>' +
        '<td class="border px-2 py-1 text-center">' + esc(item.unit || '') + '</td>' +
        '<td class="border px-2 py-1 text-center">' + (Math.round(Number(item.qty || 0) * 1000) / 1000) + '</td>' +
        '<td class="border px-2 py-1 text-right">' + money(item.price) + '</td>' +
        '<td class="border px-2 py-1 text-right">' + money(item.amount) + '</td>' +
        '<td class="border px-2 py-1 text-center">' + esc(item.make_date || '') + '</td>' +
        '<td class="border px-2 py-1 text-center">' + esc(item.exp_date || '') + '</td>' +
        '<td class="border px-2 py-1">' + esc(item.remark || '') + '</td>' +
        '</tr>';
    }).join('') : '<tr><td colspan="10" class="text-center text-gray-400 py-6">该订单没有明细</td></tr>';
    $('orderDetailCount').textContent = '共 ' + items.length + ' 个商品';
    $('orderDetailTotal').textContent = '￥' + money(order.total_amount);
  } catch (err) {
    $('orderDetailNo').textContent = '加载失败';
    body.innerHTML = '<tr><td colspan="10" class="text-center text-red-500 py-6">' + esc(err.message) + '</td></tr>';
  }
}

function closeOrderDetail() {
  const modal = $('orderDetailModal');
  if (modal) {
    modal.classList.add('hidden');
    modal.classList.remove('flex');
  }
}

function openOrderInSale() {
  if (!orderDetailCurrent) return;
  const orderId = orderDetailCurrent.id;
  closeOrderDetail();
  startEditOrder(orderId);
}

/* ==================== 统计 ==================== */
async function loadCustomerStat() {
  const wrap = $('customerStatList');
  wrap.innerHTML = '<div class="text-gray-400 text-sm">加载中…</div>';
  try {
    const dim = $('statCustomerType').value;
    const rows = await api('/stats/customers?dim=' + encodeURIComponent(dim));
    wrap.innerHTML = rows.length ? rows.map(function (row) {
      return '<div class="stat-row"><span>' + esc(row.period_label) + ' · ' + esc(row.customer_name) +
        '<span class="text-gray-400 text-xs">（' + row.order_count + ' 单）</span></span>' +
        '<span class="text-primaryBlue font-medium">￥' + money(row.total_amount) + '</span></div>';
    }).join('') : '<div class="text-gray-400 text-sm">暂无数据</div>';
  } catch (err) {
    wrap.innerHTML = '<div class="text-red-500 text-sm">' + esc(err.message) + '</div>';
  }
}

async function loadProductStat() {
  const wrap = $('productStatList');
  wrap.innerHTML = '<div class="text-gray-400 text-sm">加载中…</div>';
  try {
    const rows = await api('/stats/goods');
    wrap.innerHTML = rows.length ? rows.map(function (row) {
      const top = row.top_customer && row.top_customer.name
        ? '<span class="text-orange-500">采购最多：' + esc(row.top_customer.name) + '（' + row.top_customer.qty + '）</span>'
        : '<span class="text-gray-400">暂无客户</span>';
      return '<div class="border-b py-2">' +
        '<div class="font-medium">' + esc(row.goods_name) + ' <span class="text-xs text-gray-400">' + esc(row.goods_code) + '</span></div>' +
        '<div class="text-sm text-gray-600">总销量：' + row.total_qty + '｜总金额：￥' + money(row.total_amount) + '</div>' +
        '<div class="text-xs mt-0.5">' + top + '</div>' +
        '</div>';
    }).join('') : '<div class="text-gray-400 text-sm">暂无数据</div>';
  } catch (err) {
    wrap.innerHTML = '<div class="text-red-500 text-sm">' + esc(err.message) + '</div>';
  }
}

/* ==================== 数据导入 ==================== */
function parseDelimited(text) {
  text = String(text || '').replace(/^\ufeff/, '');
  const lines = text.split(/\r?\n/).filter(function (line) { return line.trim() !== ''; });
  if (!lines.length) return [];
  let delimiter = ',';
  const tabCount = (lines[0].match(/\t/g) || []).length;
  const commaCount = (lines[0].match(/,/g) || []).length;
  const semiCount = (lines[0].match(/;/g) || []).length;
  if (tabCount >= commaCount && tabCount >= semiCount && tabCount > 0) delimiter = '\t';
  else if (semiCount > commaCount) delimiter = ';';

  return lines.map(function (line) {
    const cells = [];
    let current = '';
    let quoted = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"') {
          if (line[i + 1] === '"') { current += '"'; i += 1; }
          else quoted = false;
        } else current += ch;
      } else if (ch === '"') {
        quoted = true;
      } else if (ch === delimiter) {
        cells.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    cells.push(current.trim());
    return cells;
  });
}

function isHeaderRow(cells) {
  return cells.some(function (cell) {
    return /^(编码|商品编码|品名|商品名称|客户名称|名称|code|name)$/i.test(cell.trim());
  });
}

function parseGoodsImport() {
  const rows = parseDelimited($('importGoodsText').value);
  const items = [];
  const errors = [];
  let start = 0;
  // 支持“品名, 规格, 单位, 参考价, 保质期”新格式，也兼容“编码, 品名, …”老格式
  let map = { code: 0, name: 1, spec: 2, unit: 3, price: 4, shelf: 5 };
  if (rows.length && isHeaderRow(rows[0])) {
    start = 1;
    const header = rows[0].map(function (cell) { return String(cell || '').trim().toLowerCase(); });
    function findIndex(names) {
      return header.findIndex(function (h) { return names.indexOf(h) >= 0; });
    }
    map = {
      code: findIndex(['编码', '商品编码', 'code']),
      name: findIndex(['品名', '商品名称', '名称', 'name']),
      spec: findIndex(['规格', 'spec']),
      unit: findIndex(['单位', 'unit']),
      price: findIndex(['参考价', '单价', '价格', 'price']),
      shelf: findIndex(['保质期天数', '保质期', 'shelf_life_days', 'shelf'])
    };
  } else if (rows.length && rows[0].length === 1) {
    map = { code: -1, name: 0, spec: -1, unit: -1, price: -1, shelf: -1 };
  } else if (rows.length && /[\u4e00-\u9fa5]/.test(String(rows[0][0] || ''))) {
    // 无表头时，首列是中文品名而不是数字编码，按“品名, 规格, 单位, 参考价, 保质期”解析
    map = { code: -1, name: 0, spec: 1, unit: 2, price: 3, shelf: 4 };
  }
  function cell(cells, index) {
    return index >= 0 ? String(cells[index] || '').trim() : '';
  }
  rows.slice(start).forEach(function (cells, offset) {
    const lineNo = start + offset + 1;
    const code = cell(cells, map.code);
    const name = cell(cells, map.name);
    if (!code && !name) return;
    if (!name) { errors.push('第 ' + lineNo + ' 行：品名必填（编码可留空，系统自动分配）'); return; }
    const priceText = cell(cells, map.price);
    let defaultPrice = null;
    if (priceText) {
      const n = Number(priceText);
      if (!isFinite(n) || n < 0) { errors.push('第 ' + lineNo + ' 行：参考价格式不正确'); return; }
      defaultPrice = n;
    }
    const shelfText = cell(cells, map.shelf);
    let shelfDays = 0;
    if (shelfText) {
      const n = Number(shelfText);
      if (!isFinite(n) || n < 0 || Math.floor(n) !== n) {
        errors.push('第 ' + lineNo + ' 行：保质期天数格式不正确'); return;
      }
      shelfDays = n;
    }
    items.push({
      code: code,
      name: name,
      spec: cell(cells, map.spec),
      unit: cell(cells, map.unit),
      category: '',
      shelf_life_days: shelfDays,
      default_price: defaultPrice
    });
  });
  return { items: items, errors: errors };
}

function parseCustomerNoText(text) {
  const value = String(text || '').trim();
  if (!value) return { value: null, error: '' };
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    return { value: null, error: '客户编号必须是正整数（留空自动生成）' };
  }
  return { value: number, error: '' };
}

function parseCustomerImport() {
  const rows = parseDelimited($('importCustomerText').value);
  const start = rows.length && isHeaderRow(rows[0]) ? 1 : 0;
  const items = [];
  const errors = [];
  rows.slice(start).forEach(function (cells, offset) {
    const lineNo = start + offset + 1;
    const cleaned = cells.map(function (cell) { return String(cell || '').trim(); });
    if (!cleaned.join('')) return;
    const first = cleaned[0] || '';
    const numericFirst = /^\d+$/.test(first);
    // 兼容三种写法：五列标准格式 / 编号+名称 / 只有客户名称
    const isNewFormat = cleaned.length >= 5 ||
      ((numericFirst || first === '') && cleaned.length >= 2) ||
      (cleaned.length === 1 && numericFirst);
    const noText = isNewFormat ? first : '';
    const name = (isNewFormat ? (cleaned[1] || '') : first).trim();
    if (!name) { errors.push('第 ' + lineNo + ' 行：客户名称必填'); return; }
    const parsedNo = parseCustomerNoText(noText);
    if (parsedNo.error) { errors.push('第 ' + lineNo + ' 行：' + parsedNo.error); return; }
    const offsetIndex = isNewFormat ? 2 : 1;
    items.push({
      customer_no: parsedNo.value,
      name: name,
      addr: (cleaned[offsetIndex] || '').trim(),
      tel: (cleaned[offsetIndex + 1] || '').trim(),
      remark: (cleaned[offsetIndex + 2] || '').trim()
    });
  });
  return { items: items, errors: errors };
}

function parsePriceImport() {
  const rows = parseDelimited($('importPriceText').value);
  const hasNoHeader = rows.length && rows[0].some(function (cell) { return /客户编号/.test(cell); });
  const start = rows.length && isHeaderRow(rows[0]) ? 1 : 0;
  const items = [];
  const errors = [];
  rows.slice(start).forEach(function (cells, offset) {
    const lineNo = start + offset + 1;
    const isNewFormat = hasNoHeader || cells.length >= 4;
    const noText = isNewFormat ? (cells[0] || '').trim() : '';
    const customerName = (isNewFormat ? (cells[1] || '') : (cells[0] || '')).trim();
    const goodsCode = (isNewFormat ? (cells[2] || '') : (cells[1] || '')).trim();
    const priceText = (isNewFormat ? (cells[3] || '') : (cells[2] || '')).trim();
    if (!customerName && !noText && !goodsCode && !priceText) return;
    if ((!customerName && !noText) || !goodsCode || !priceText) {
      errors.push('第 ' + lineNo + ' 行：客户编号/名称、商品编码、价格都要填');
      return;
    }
    const parsedNo = parseCustomerNoText(noText);
    if (parsedNo.error) { errors.push('第 ' + lineNo + ' 行：' + parsedNo.error); return; }
    const price = Number(priceText);
    if (!isFinite(price) || price < 0) { errors.push('第 ' + lineNo + ' 行：价格格式不正确'); return; }
    items.push({
      customer_no: parsedNo.value,
      customer_name: customerName,
      goods_code: goodsCode,
      price: price
    });
  });
  return { items: items, errors: errors };
}

async function doImport(kind, button) {
  const isGoods = kind === 'goods';
  const isPrices = kind === 'prices';
  const parsed = isPrices ? parsePriceImport() : (isGoods ? parseGoodsImport() : parseCustomerImport());
  const hint = $(isPrices ? 'priceImportHint' : (isGoods ? 'goodsImportHint' : 'customerImportHint'));
  const resultBox = $(isPrices ? 'priceImportResult' : (isGoods ? 'goodsImportResult' : 'customerImportResult'));

  hint.textContent = '解析到 ' + parsed.items.length + ' 条' + (parsed.errors.length ? '，' + parsed.errors.length + ' 条有问题' : '');
  if (!parsed.items.length) {
    resultBox.innerHTML = '<div class="text-red-500">没有可导入的数据。' + esc(parsed.errors.slice(0, 5).join('；')) + '</div>';
    return;
  }

  if (button) { button.disabled = true; button.textContent = '导入中…'; }
  try {
    const path = '/' + (isGoods ? 'goods' : (isPrices ? 'prices' : 'customers')) + '/import';
    const data = await api(path, { method: 'POST', body: { items: parsed.items } });
    let summary;
    if (isPrices) {
      summary = '成功写入 <b>' + data.imported + '</b> 条价格';
      if (data.errors && data.errors.length) summary += '，失败 ' + data.errors.length + ' 条';
    } else {
      summary = '新增 <b>' + data.inserted + '</b> 条，更新 <b>' + data.updated + '</b> 条';
      if (data.errors && data.errors.length) summary += '，失败 ' + data.errors.length + ' 条';
    }
    resultBox.innerHTML = '<div class="text-green-600">' + summary + '</div>' +
      (parsed.errors.length ? '<div class="text-orange-500 mt-1">' + esc(parsed.errors.slice(0, 8).join('；')) + '</div>' : '') +
      (data.errors && data.errors.length ? '<div class="text-red-500 mt-1">' + esc(data.errors.slice(0, 8).map(function (e) { return '第 ' + e.row + ' 行：' + e.error; }).join('；')) + '</div>' : '');
    await Promise.all([refreshCustomers(), refreshGoods()]);
    if (isPrices && currentCustomer) {
      await loadCustomerPrices(currentCustomer.id);
      applyPricesToEmptyRows();
    }
    toast('导入完成', 'ok');
  } catch (err) {
    resultBox.innerHTML = '<div class="text-red-500">' + esc(err.message) + '</div>';
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = isGoods ? '开始导入商品' : (isPrices ? '开始导入价格' : '开始导入客户');
    }
  }
}

async function readImportFile(input, targetId) {
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    const buffer = await file.arrayBuffer();
    let text = new TextDecoder('utf-8').decode(buffer);
    if (text.indexOf('\ufffd') >= 0) {
      try { text = new TextDecoder('gbk').decode(buffer); } catch (err) { /* 浏览器不支持 gbk 时保持 utf-8 */ }
    }
    $(targetId).value = text;
    toast('文件已读取，请确认内容后点击导入', 'info');
  } catch (err) {
    toast('读取文件失败：' + err.message, 'err');
  }
}

function downloadTemplate(kind) {
  let content;
  let filename;
  if (kind === 'goods') {
    content = '品名,规格,单位,参考价,保质期天数\n海天生抽,500ml,瓶,8.50,365\n镇江香醋,500ml,瓶,6.00,540\n';
    filename = '商品导入模板.csv';
  } else if (kind === 'prices') {
    content = '客户编号,客户名称,商品编码,价格\n1001,中卫市XX商行,1001,8.50\n1001,中卫市XX商行,1002,5.80\n';
    filename = '客户价格导入模板.csv';
  } else {
    content = '客户编号,客户名称,地址,电话,备注\n1001,中卫市XX商行,中卫市沙坡头区XX路1号,"13800000000",老客户\n1002,兴庆区XX超市,银川市XX街,"13900000000",\n';
    filename = '客户导入模板.csv';
  }
  const blob = new Blob(['\ufeff' + content], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/* ==================== 进货管理 ==================== */
let purchaseEditingId = null;
let purchaseNameTimer = null;
let purchaseNameState = { index: null, items: [], active: -1, kw: '', loading: false };
let purchaseSpecState = { index: null, items: [], active: -1, name: '' };
let purchaseSpecCache = {};

function newPurchaseRow() {
  return {
    goods_id: null, pid: '', pname: '', spec: '', specArchive: '', unit: '', units: [], baseUnit: '', allowUnitEdit: false,
    qty: 1, price: '', amount: 0, makeDate: '', expDate: '', remark: '',
    shelfLifeDays: 0
  };
}

function addPurchaseRow() {
  purchaseRows.push(newPurchaseRow());
  renderPurchaseRows();
}

function delPurchaseRow(index) {
  purchaseRows.splice(index, 1);
  if (!purchaseRows.length) purchaseRows.push(newPurchaseRow());
  renderPurchaseRows();
}

function setPurchaseCell(index, cellIndex, value) {
  const tr = $('purchaseTableBody') && $('purchaseTableBody').rows[index];
  if (!tr || !tr.cells[cellIndex]) return;
  const input = tr.cells[cellIndex].querySelector('input');
  if (input) input.value = value;
}

function purchaseRow(index) {
  return purchaseRows[index];
}

function renderPurchaseRows() {
  const tbody = $('purchaseTableBody');
  if (!tbody) return;
  const batchMode = stockConfig.mode === 'batch';
  if (!batchMode) purchaseRows.forEach(function (row) { row.qty = 1; });
  tbody.innerHTML = purchaseRows.map(function (row, index) {
    const qtyCell = batchMode
      ? '<td><input type="number" step="0.001" min="0" class="w-full border px-1 py-1" value="' + esc(row.qty) + '" oninput="purchaseRows[' + index + '].qty=this.value;calcPurchaseRow(' + index + ')"' + (canDo('purchase.qty') ? '' : ' readonly') + '></td>'
      : '<td><input type="number" class="w-full border px-1 py-1 bg-gray-100 text-gray-500" value="1" disabled title="加权模式不记进货数量，利润按销量核算"></td>';
    return '<tr class="border-b">' +
      '<td class="text-center"><button onclick="delPurchaseRow(' + index + ')" class="' + permButtonClass(['purchase.delRow'], 'text-red-500') + ' text-lg leading-none"' + permButtonDisabled(['purchase.delRow']) + '>－</button></td>' +
      '<td><input class="w-full border px-1 py-1" value="' + esc(row.pid) + '" placeholder="编码" oninput="purchaseRows[' + index + '].pid=this.value" onchange="onPurchasePidChange(' + index + ')" onkeydown="if(event.key===\'Enter\'){this.blur();}"></td>' +
      '<td class="relative purchase-name-cell"><input class="w-full border px-1 py-1" value="' + esc(row.pname) + '" placeholder="品名（可模糊检索）" oninput="onPurchaseNameInput(' + index + ', this.value)" onfocus="onPurchaseNameFocus(' + index + ')" onkeydown="onPurchaseNameKeydown(event,' + index + ')"><div class="purchase-name-suggest hidden fixed z-50 bg-white border shadow max-h-64 overflow-auto text-sm"></div></td>' +
      '<td class="relative purchase-spec-cell"><div class="flex gap-1"><input class="w-full border px-1 py-1" value="' + esc(displaySpec(row)) + '" placeholder="规格（选或输）" oninput="onPurchaseSpecInput(' + index + ', this.value)" onfocus="openPurchaseSpecSuggest(' + index + ')" onkeydown="onPurchaseSpecKeydown(event,' + index + ')" onblur="onPurchaseSpecBlur(' + index + ', event)"><button type="button" class="border px-1 text-gray-600" onclick="togglePurchaseSpecSuggest(' + index + ')">选</button>' +
        (row.goods_id ? '<button type="button" class="purchase-spec-sync border px-1 whitespace-nowrap ' + (row.specDirty ? 'border-orange-400 bg-orange-100 text-orange-700 font-medium' : 'text-gray-500') + '" title="' + (row.specDirty ? '把新规格同步写回商品档案' : '规格与档案一致') + '" onclick="syncPurchaseSpecToArchive(' + index + ')">改档</button>' : '') +
        (row.goods_id ? '<button type="button" class="border px-1 text-primaryBlue whitespace-nowrap" title="查看该商品相关进货记录" onclick="openGoodsPurchaseHistory(' + Number(row.goods_id) + ')">历史</button>' : '') +
        '</div><div class="purchase-spec-suggest hidden fixed z-50 bg-white border shadow max-h-64 overflow-auto text-sm"></div></td>' +
      '<td>' + purchaseUnitSelectHtml(row, index) + '</td>' +
      qtyCell +
      '<td><input type="number" step="0.01" min="0" class="w-full border px-1 py-1" value="' + esc(row.price) + '" oninput="purchaseRows[' + index + '].price=this.value;calcPurchaseRow(' + index + ')"' + (canDo('purchase.price') ? '' : ' readonly') + '></td>' +
      '<td><input class="w-full min-w-[80px] border px-1 py-1 bg-gray-50" readonly value="' + money(row.amount) + '"></td>' +
      '<td><input type="date" class="w-full border px-1 py-1" value="' + esc(row.makeDate) + '" onchange="onPurchaseMakeDateChange(' + index + ', this.value)"></td>' +
      '<td><input type="date" class="w-full border px-1 py-1" value="' + esc(row.expDate) + '" onchange="purchaseRows[' + index + '].expDate=this.value"></td>' +
      '<td><input class="w-full border px-1 py-1" value="' + esc(row.remark) + '" placeholder="备注" oninput="purchaseRows[' + index + '].remark=this.value"></td>' +
      '<td></td></tr>';
  }).join('');
  paintPurchaseHints();
  calcPurchaseTotal();
}

function paintPurchaseHints() {
  purchaseRows.forEach(function (row, index) {
    const tr = $('purchaseTableBody') && $('purchaseTableBody').rows[index];
    const hint = tr && tr.cells[4] ? tr.cells[4].querySelector('.purchase-base-hint') : null;
    if (!hint) return;
    const text = purchaseBaseHint(row);
    hint.textContent = text;
    hint.className = 'purchase-base-hint text-[10px] leading-tight mt-0.5 ' +
      (text.indexOf('不能开单') >= 0 ? 'text-red-500' : 'text-gray-500');
  });
}

/* ---------- 进货品名模糊检索 ---------- */
function onPurchaseNameInput(index, value) {
  const row = purchaseRow(index);
  if (!row) return;
  row.pname = String(value || '');
  row.specOptions = [];
  if (row.goods_id || row.pid || row.spec) {
    row.goods_id = null;
    row.pid = '';
    row.spec = '';
    row.unit = '';
    row.units = [];
    row.baseUnit = '';
    row.allowUnitEdit = true;
    row.price = '';
    row.specOptions = [];
    setPurchaseCell(index, 1, '');
    setPurchaseCell(index, 3, '');
    const tr = $('purchaseTableBody').rows[index];
    if (tr && tr.cells[4]) tr.cells[4].innerHTML = purchaseUnitSelectHtml(row, index);
    setPurchaseCell(index, 6, '');
    calcPurchaseRow(index);
  }
  clearTimeout(purchaseNameTimer);
  if (!row.pname.trim()) { closePurchaseNameSuggest(); return; }
  purchaseNameTimer = setTimeout(function () {
    searchPurchaseNames(index, row.pname);
  }, 300);
}

function onPurchaseNameFocus(index) {
  const row = purchaseRow(index);
  if (!row || !row.pname.trim()) return;
  if (!row.goods_id) searchPurchaseNames(index, row.pname);
}

async function searchPurchaseNames(index, kw) {
  kw = String(kw || '').trim();
  if (!kw) return;
  purchaseNameState = { index: index, items: [], active: -1, kw: kw, loading: true };
  try {
    const data = await api('/goods/names?' + buildQuery({ kw: kw, limit: 20 }));
    if (purchaseNameState.index !== index || purchaseNameState.kw !== kw) return;
    purchaseNameState.items = data.items || [];
    purchaseNameState.loading = false;
    renderPurchaseNameSuggest(index);
  } catch (err) {
    if (purchaseNameState.index === index) {
      purchaseNameState.loading = false;
      purchaseNameState.items = [];
      renderPurchaseNameSuggest(index, err.message);
    }
  }
}

function renderPurchaseNameSuggest(index, errorText) {
  const tr = $('purchaseTableBody') && $('purchaseTableBody').rows[index];
  if (!tr || !tr.cells[2]) return;
  const box = tr.cells[2].querySelector('.purchase-name-suggest');
  const input = tr.cells[2].querySelector('input');
  if (!box || !input) return;
  positionSuggestBox(box, input, 340);
  if (purchaseNameState.index !== index || !purchaseNameState.kw) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  if (errorText) {
    box.innerHTML = '<div class="px-2 py-3 text-gray-400">联想暂不可用，可继续手工录入</div>';
    box.classList.remove('hidden');
    return;
  }
  if (!purchaseNameState.items.length) {
    box.innerHTML = '<div class="px-2 py-3 text-gray-400">未查询到匹配商品，可直接输入新品名</div>';
    box.classList.remove('hidden');
    return;
  }
  box.innerHTML = purchaseNameState.items.map(function (g, i) {
    return '<div class="purchase-name-suggest-item px-2 py-1.5 border-b cursor-pointer hover:bg-blue-50 ' +
      (i === purchaseNameState.active ? 'bg-blue-100' : '') + '" data-name="' + esc(g.name) + '">' +
      '<span class="font-medium">' + highlightMatch(g.name, purchaseNameState.kw) + '</span>' +
      '<span class="text-gray-400 ml-2">' + esc(g.spec_count) + ' 个规格</span>' +
      '<span class="text-gray-300 ml-2 font-mono">' + esc(g.sample_code || '') + '</span></div>';
  }).join('');
  box.querySelectorAll('.purchase-name-suggest-item').forEach(function (el) {
    el.addEventListener('mousedown', function (event) { event.preventDefault(); });
    el.addEventListener('click', function () { selectPurchaseName(index, el.dataset.name); });
  });
  box.classList.remove('hidden');
}

function paintPurchaseNameActive(index) {
  const tr = $('purchaseTableBody') && $('purchaseTableBody').rows[index];
  if (!tr || !tr.cells[2]) return;
  const box = tr.cells[2].querySelector('.purchase-name-suggest');
  if (!box) return;
  box.querySelectorAll('.purchase-name-suggest-item').forEach(function (el, i) {
    el.classList.toggle('bg-blue-100', i === purchaseNameState.active);
  });
}

function onPurchaseNameKeydown(event, index) {
  const tr = $('purchaseTableBody') && $('purchaseTableBody').rows[index];
  const box = tr && tr.cells[2] ? tr.cells[2].querySelector('.purchase-name-suggest') : null;
  if (event.key === 'Escape') { closePurchaseNameSuggest(); return; }
  const visible = box && !box.classList.contains('hidden')
    ? Array.prototype.slice.call(box.querySelectorAll('.purchase-name-suggest-item'))
    : [];
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (!visible.length) return;
    event.preventDefault();
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    purchaseNameState.active = (purchaseNameState.active + delta + visible.length) % visible.length;
    paintPurchaseNameActive(index);
    if (visible[purchaseNameState.active]) visible[purchaseNameState.active].scrollIntoView({ block: 'nearest' });
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const activeEl = visible[purchaseNameState.active >= 0 ? purchaseNameState.active : 0];
    if (activeEl) {
      selectPurchaseName(index, activeEl.dataset.name);
    } else {
      closePurchaseNameSuggest();
      openPurchaseSpecSuggest(index);
      const tr = $('purchaseTableBody') && $('purchaseTableBody').rows[index];
      const specInput = tr && tr.cells[3] ? tr.cells[3].querySelector('input') : null;
      if (specInput) specInput.focus();
    }
  }
}

function closePurchaseNameSuggest() {
  document.querySelectorAll('.purchase-name-suggest').forEach(function (el) {
    el.classList.add('hidden');
    el.innerHTML = '';
  });
  purchaseNameState = { index: null, items: [], active: -1, kw: '', loading: false };
}

async function selectPurchaseName(index, name) {
  const row = purchaseRow(index);
  if (!row) return;
  name = String(name || '').trim();
  if (!name) return;
  row.pname = name;
  row.goods_id = null;
  row.pid = '';
  row.spec = '';
  row.unit = '';
  row.price = '';
  row.specOptions = [];
  setPurchaseCell(index, 2, name);
  setPurchaseCell(index, 1, '');
  setPurchaseCell(index, 3, '');
  setPurchaseCell(index, 4, '');
  setPurchaseCell(index, 6, '');
  calcPurchaseRow(index);
  closePurchaseNameSuggest();
  await openPurchaseSpecSuggest(index, true);
  const tr = $('purchaseTableBody') && $('purchaseTableBody').rows[index];
  const specInput = tr && tr.cells[3] ? tr.cells[3].querySelector('input') : null;
  if (specInput) specInput.focus();
}

/* ---------- 进货规格选择/新品建档 ---------- */
function purchaseSpecKey(name) {
  return String(name || '').trim().toLowerCase();
}

function loadPurchaseSpecs(name) {
  const key = purchaseSpecKey(name);
  if (purchaseSpecCache[key]) return Promise.resolve(purchaseSpecCache[key]);
  return api('/goods/specs?' + buildQuery({ name: name })).then(function (data) {
    purchaseSpecCache[key] = data.items || [];
    return purchaseSpecCache[key];
  }).catch(function (err) {
    toast('加载规格失败：' + err.message, 'err');
    return [];
  });
}

async function openPurchaseSpecSuggest(index, force) {
  const row = purchaseRow(index);
  if (!row || !row.pname.trim()) return;
  if (!force && purchaseSpecState.index === index && purchaseSpecState.name === row.pname) {
    const tr = $('purchaseTableBody').rows[index];
    const box = tr && tr.cells[3] ? tr.cells[3].querySelector('.purchase-spec-suggest') : null;
    if (box && !box.classList.contains('hidden')) return;
  }
  purchaseSpecState = { index: index, items: row.specOptions || [], active: -1, name: row.pname };
  const items = await loadPurchaseSpecs(row.pname);
  if (purchaseSpecState.index !== index || purchaseSpecState.name !== row.pname) return;
  row.specOptions = items;
  purchaseSpecState.items = items;
  renderPurchaseSpecSuggest(index);
}

function renderPurchaseSpecSuggest(index) {
  const tr = $('purchaseTableBody') && $('purchaseTableBody').rows[index];
  if (!tr || !tr.cells[3]) return;
  const box = tr.cells[3].querySelector('.purchase-spec-suggest');
  const input = tr.cells[3].querySelector('input');
  if (!box || !input) return;
  positionSuggestBox(box, input, 240);
  const row = purchaseRow(index);
  const kw = String((row && row.spec) || '').trim().toLowerCase();
  const all = purchaseSpecState.items || [];
  let items = kw ? all.filter(function (s) {
    return String(s.spec || '').toLowerCase().indexOf(kw) >= 0 ||
      String(s.code || '').toLowerCase().indexOf(kw) >= 0;
  }) : all.slice();
  const noSpecItems = all.filter(function (s) { return !String(s.spec || '').trim(); });
  const hasNoSpec = noSpecItems.length > 0;
  const wantsNoSpec = kw && ('无规格'.indexOf(kw) >= 0 || kw.indexOf('无') >= 0);
  if (!kw) {
    items = hasNoSpec
      ? noSpecItems.concat(items.filter(function (s) { return String(s.spec || '').trim(); }))
      : [{ spec: '', __noSpecNew: true }].concat(items);
  } else if (wantsNoSpec) {
    items = hasNoSpec
      ? noSpecItems.concat(items.filter(function (s) { return String(s.spec || '').trim(); }))
      : [{ spec: '', __noSpecNew: true }].concat(items);
  }
  if (!items.length) {
    box.innerHTML = '<div class="px-2 py-3 text-gray-400">没有匹配的规格。回车将按新规格建档；无规格请先填好单位再回车。</div>';
    box.classList.remove('hidden');
    return;
  }
  box.innerHTML = items.map(function (s, i) {
    if (s.__noSpecNew) {
      return '<div class="purchase-spec-suggest-item px-2 py-1.5 border-b cursor-pointer hover:bg-blue-50 ' +
        (i === purchaseSpecState.active ? 'bg-blue-100' : '') + '" data-spec="">' +
        '<span class="font-medium">（无规格）</span>' +
        '<span class="text-primaryBlue ml-2">新建</span>' +
        '<span class="text-gray-500 ml-2">以“单位”框填写的单位作为最小单位，自动生成编码</span></div>';
    }
    return '<div class="purchase-spec-suggest-item px-2 py-1.5 border-b cursor-pointer hover:bg-blue-50 ' +
      (i === purchaseSpecState.active ? 'bg-blue-100' : '') + '" data-spec="' + esc(s.spec) + '">' +
      '<span class="font-medium">' + esc(s.spec || '（无规格）') + '</span>' +
      '<span class="text-gray-400 ml-2">' + esc(s.unit || (s.unit_placeholder ? '未设单位' : '')) + '</span>' +
      '<span class="text-gray-300 ml-2 font-mono">' + esc(s.code || '') + '</span>' +
      '<button type="button" class="purchase-history-btn ml-2 text-primaryBlue text-xs underline" data-history-id="' + Number(s.goods_id) + '" data-history-name="' + esc((s.name || '') + (s.spec ? ' / ' + s.spec : '')) + '">进货记录</button>' +
      '</div>';
  }).join('') + '<div class="px-2 py-1 text-gray-400 border-t">输入新规格后回车建档；不填规格、填好单位后回车，按“无规格”建档</div>';
  box.querySelectorAll('.purchase-spec-suggest-item').forEach(function (el) {
    el.addEventListener('mousedown', function (event) { event.preventDefault(); });
    el.addEventListener('click', function (event) {
      if (event.target.closest('.purchase-history-btn')) {
        event.preventDefault();
        event.stopPropagation();
        const btn = event.target.closest('.purchase-history-btn');
        openGoodsPurchaseHistory(Number(btn.dataset.historyId), btn.dataset.historyName);
        return;
      }
      choosePurchaseSpec(index, el.dataset.spec);
    });
  });
  box.classList.remove('hidden');
}

function onPurchaseSpecInput(index, value) {
  const row = purchaseRow(index);
  if (!row) return;
  const previous = row.spec;
  row.spec = String(value || '');
  if (row.goods_id && row.spec !== previous) {
    // 已有商品：保留 goods_id 与单位换算，改完回车/点“改档”统一同步回商品档案
    row.specDirty = String(row.spec).trim() !== String(row.specArchive || '').trim();
    paintPurchaseSpecDirty(index);
  }
  if (purchaseSpecState.index === index) renderPurchaseSpecSuggest(index);
}

function paintPurchaseSpecDirty(index) {
  const row = purchaseRow(index);
  const tr = $('purchaseTableBody') && $('purchaseTableBody').rows[index];
  const cell = tr && tr.cells[3];
  if (!row || !cell) return;
  const input = cell.querySelector('input');
  if (input) {
    input.classList.toggle('border-orange-400', !!row.specDirty);
    input.classList.toggle('bg-orange-50', !!row.specDirty);
  }
  const btn = cell.querySelector('.purchase-spec-sync');
  if (btn) {
    btn.className = 'purchase-spec-sync border px-1 whitespace-nowrap ' +
      (row.specDirty ? 'border-orange-400 bg-orange-100 text-orange-700 font-medium' : 'text-gray-500');
    btn.title = row.specDirty ? '把新规格同步写回商品档案' : '规格与档案一致';
  }
}

/* 把进货行里手改的规格同步写回商品档案（单位换算一起重算，历史单据不动） */
async function syncPurchaseSpecToArchive(index) {
  const row = purchaseRow(index);
  if (!row) return Promise.resolve();
  if (!row.goods_id) { toast('这一行还没有对应商品档案，回车建档即可', 'err'); return; }
  if (row.specBusy) return row.specPromise || Promise.resolve();
  const spec = String(row.spec || '').trim();
  const archive = String(row.specArchive || '').trim();
  if (spec.toLowerCase() === archive.toLowerCase()) {
    toast('规格与商品档案一致，无需改档', 'ok');
    return;
  }
  if (!spec) {
    toast('新规格不能为空；要清空规格请去商品资料里改', 'err');
    return;
  }
  if (!(row.specOptions || []).length && row.pname) {
    try {
      const res = await api('/goods/specs?name=' + encodeURIComponent(String(row.pname).trim()));
      row.specOptions = (res && (res.items || res)) || [];
    } catch (err) { /* 拿不到规格列表就交给后端冲突校验 */ }
  }
  const dup = (row.specOptions || []).find(function (item) {
    return String(item.spec || '').trim().toLowerCase() === spec.toLowerCase() && Number(item.goods_id) !== Number(row.goods_id);
  });
  if (dup) {
    const useIt = await askConfirm(
      '同品名已有规格“' + dup.spec + '”（编码 ' + (dup.code || '') + '）。直接改用这个已有规格吗？',
      { confirmText: '改用该规格', cancelText: '不改', danger: false }
    );
    if (useIt) applyPurchaseGoods(index, dup);
    return;
  }
  const confirmed = await askConfirm(
    '把「' + (row.pname || '') + '」的商品档案规格从“' + (archive || '无规格') + '”改为“' + spec + '”？　改了之后：商品档案和单位换算（每袋多少 kg 等）会一起更新，以后开单按新规格折算；历史单据仍按当时快照统计，不会被改写。',
    { confirmText: '同步到档案', cancelText: '取消', danger: false }
  );
  if (!confirmed) {
    row.spec = row.specArchive || '';
    row.specDirty = false;
    setPurchaseCell(index, 3, displaySpec(row));
    paintPurchaseSpecDirty(index);
    return;
  }
  row.specBusy = true;
  row.specPromise = (async function () {
    try {
      const goods = await api('/goods/' + Number(row.goods_id) + '/spec-sync', {
        method: 'POST',
        body: { spec: spec }
      });
      if (row.pname) { clearSpecCache(row.pname); delete purchaseSpecCache[purchaseSpecKey(row.pname)]; }
      if (purchaseRows[index] !== row) return;
      row.specDirty = false;
      applyPurchaseGoods(index, {
        goods_id: goods.id || row.goods_id,
        code: goods.code,
        name: goods.name || row.pname,
        spec: goods.spec,
        unit: goods.unit,
        base_unit: goods.base_unit,
        units: goods.units || [],
        default_purchase_unit: goods.default_purchase_unit,
        shelf_life_days: goods.shelf_life_days
      });
      toast('商品档案规格已同步为“' + (goods.spec || spec) + '”', 'ok');
    } catch (err) {
      row.specDirty = true;
      paintPurchaseSpecDirty(index);
      toast('改档失败：' + (err.message || err), 'err');
    } finally {
      row.specBusy = false;
    }
  })();
  return row.specPromise;
}

function onPurchaseSpecKeydown(event, index) {
  const tr = $('purchaseTableBody') && $('purchaseTableBody').rows[index];
  const box = tr && tr.cells[3] ? tr.cells[3].querySelector('.purchase-spec-suggest') : null;
  const visible = box && !box.classList.contains('hidden')
    ? Array.prototype.slice.call(box.querySelectorAll('.purchase-spec-suggest-item'))
    : [];
  if (event.key === 'Escape') { closePurchaseSpecSuggest(); return; }
  // 进货也一样：规格留空回车按“无规格”建档；已用方向键选中规格时仍选该规格
  if (event.key === 'Enter' && !String((purchaseRow(index) || {}).spec || '').trim() &&
      purchaseSpecState.active < 0) {
    event.preventDefault();
    closePurchaseSpecSuggest();
    commitPurchaseSpec(index);
    return;
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (!visible.length) return;
    event.preventDefault();
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    purchaseSpecState.active = (purchaseSpecState.active + delta + visible.length) % visible.length;
    visible.forEach(function (el, i) { el.classList.toggle('bg-blue-100', i === purchaseSpecState.active); });
    if (visible[purchaseSpecState.active]) visible[purchaseSpecState.active].scrollIntoView({ block: 'nearest' });
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const activeEl = visible[purchaseSpecState.active >= 0 ? purchaseSpecState.active : 0];
    if (activeEl) choosePurchaseSpec(index, activeEl.dataset.spec);
    else commitPurchaseSpec(index);
    setTimeout(function () {
      const tr = $('purchaseTableBody') && $('purchaseTableBody').rows[index];
      const unitInput = tr && tr.cells[4] ? tr.cells[4].querySelector('input') : null;
      if (unitInput) unitInput.focus();
    }, 0);
  }
}

function onPurchaseSpecBlur(index, event) {
  const next = event && event.relatedTarget;
  if (next && next.closest && next.closest('.purchase-spec-cell')) return;
  // 空规格不因失焦自动建档，只在回车或点“新建无规格商品”时建档
  if (!String((purchaseRow(index) || {}).spec || '').trim()) return;
  // 已有商品改了规格：不自动弹确认，保留改动等回车/点“改档”/保存时统一同步
  if ((purchaseRow(index) || {}).specDirty) return;
  setTimeout(function () { commitPurchaseSpec(index); }, 150);
}

function togglePurchaseSpecSuggest(index) {
  const tr = $('purchaseTableBody') && $('purchaseTableBody').rows[index];
  const box = tr && tr.cells[3] ? tr.cells[3].querySelector('.purchase-spec-suggest') : null;
  if (box && !box.classList.contains('hidden') && purchaseSpecState.index === index) {
    closePurchaseSpecSuggest();
    return;
  }
  openPurchaseSpecSuggest(index, true);
}

function closePurchaseSpecSuggest() {
  document.querySelectorAll('.purchase-spec-suggest').forEach(function (el) {
    el.classList.add('hidden');
    el.innerHTML = '';
  });
  purchaseSpecState = { index: null, items: [], active: -1, name: '' };
}

function choosePurchaseSpec(index, specText) {
  const row = purchaseRow(index);
  if (!row) return;
  closePurchaseSpecSuggest();
  const item = (row.specOptions || []).find(function (s) {
    return String(s.spec || '') === String(specText || '');
  });
  if (!item) {
    if (!String(specText || '').trim()) {
      row.spec = '';
      commitPurchaseSpec(index);
    }
    return;
  }
  applyPurchaseGoods(index, item);
}

function applyPurchaseGoods(index, item) {
  const row = purchaseRow(index);
  if (!row) return;
  row.goods_id = Number(item.goods_id || item.id);
  row.pid = item.code || '';
  row.pname = item.name || row.pname;
  row.spec = item.spec || '';
  row.specArchive = item.spec || '';
  row.allowUnitEdit = !String(item.spec || '').trim();
  row.units = item.units || [];
  row.baseUnit = item.base_unit || item.unit || '';
  row.unit = item.default_purchase_unit || row.baseUnit;
  row.shelfLifeDays = Number(item.shelf_life_days || 0);
  setPurchaseCell(index, 1, row.pid);
  setPurchaseCell(index, 2, row.pname);
  setPurchaseCell(index, 3, row.spec);
  renderPurchaseRows();
  calcPurchaseRow(index);
  fillPurchaseExpDate(index);
  if (row.price === '' || row.price === null || row.price === undefined) {
    fetchLastPurchasePrice(index, row.goods_id);
  }
}

/* 生产日期 + 商品保质期 → 自动填“保质期至” */
function fillPurchaseExpDate(index) {
  const row = purchaseRow(index);
  if (!row) return;
  if (!row.makeDate || !(Number(row.shelfLifeDays) > 0)) return;
  row.expDate = addDays(row.makeDate, Number(row.shelfLifeDays));
  setPurchaseCell(index, 9, row.expDate);
}

function onPurchaseMakeDateChange(index, value) {
  const row = purchaseRow(index);
  if (!row) return;
  row.makeDate = String(value || '');
  if (!row.makeDate) {
    row.expDate = '';
    setPurchaseCell(index, 9, '');
    return;
  }
  fillPurchaseExpDate(index);
}

function fetchLastPurchasePrice(index, goodsId) {
  api('/purchases/last-price?goods_id=' + goodsId).then(function (data) {
    const row = purchaseRow(index);
    if (!row || Number(row.goods_id) !== Number(goodsId)) return;
    if (data.price && (row.price === '' || row.price === null || row.price === undefined)) {
      const unit = (row.units || []).find(function (u) { return u.unit === row.unit; });
      const factor = Number((unit && unit.factor) || 1);
      row.price = Math.round(Number(data.price) * factor * 100) / 100;
      setPurchaseCell(index, 6, row.price);
      calcPurchaseRow(index);
    }
  }).catch(function () { /* 无上次价格不阻塞 */ });
}

function commitPurchaseSpec(index) {
  const row = purchaseRow(index);
  if (!row) return Promise.resolve();
  if (row.specBusy) return row.specPromise || Promise.resolve();
  const name = String(row.pname || '').trim();
  const spec = String(row.spec || '').trim();
  if (!name) return Promise.resolve();
  if (!spec) {
    if (row.goods_id) {
      if (String(row.specArchive || '').trim()) {
        row.spec = row.specArchive;
        row.specDirty = false;
        setPurchaseCell(index, 3, displaySpec(row));
        paintPurchaseSpecDirty(index);
      }
      return Promise.resolve();
    }
    if (!String(row.unit || '').trim()) {
      row.pendingNoSpec = true;
      toast('没有规格的新品，请先在“单位”里填写最小单位，如袋、件、kg', 'err');
      const tr = $('purchaseTableBody') && $('purchaseTableBody').rows[index];
      const unitInput = tr && tr.cells[4] ? tr.cells[4].querySelector('input') : null;
      if (unitInput) { unitInput.focus(); unitInput.select && unitInput.select(); }
      return Promise.resolve();
    }
    const emptySpecPromise = createPurchaseSpec(index, '');
    row.specPromise = emptySpecPromise;
    return emptySpecPromise;
  }
  if (row.goods_id) {
    // 已有商品：规格没偏离档案就直接返回，偏了就“同步到档案”，不会另建重复 SKU
    if (spec.toLowerCase() === String(row.specArchive || '').trim().toLowerCase()) {
      return Promise.resolve();
    }
    return syncPurchaseSpecToArchive(index);
  }
  const matched = (row.specOptions || []).find(function (item) {
    return String(item.spec || '').trim().toLowerCase() === spec.toLowerCase();
  });
  if (matched) {
    applyPurchaseGoods(index, matched);
    return Promise.resolve();
  }
  const promise = createPurchaseSpec(index, spec);
  row.specPromise = promise;
  return promise;
}

/* 保存前先等所有“新品/新规格”建档完成，避免编码还没生成就提交 */
async function flushPurchaseSpecs() {
  const tasks = purchaseRows.map(function (row, index) {
    if (!row.pname || !String(row.pname).trim()) return null;
    if (row.goods_id && (!row.spec || !String(row.spec).trim())) return null;
    if (row.goods_id) {
      // 已有商品改了规格：保存前先同步写回档案，否则单据规格与档案会不一致
      if (row.specDirty) return syncPurchaseSpecToArchive(index);
      return null;
    }
    return commitPurchaseSpec(index);
  }).filter(Boolean);
  await Promise.all(tasks);
}

async function createPurchaseSpec(index, specText) {
  const row = purchaseRow(index);
  if (!row || row.specBusy) return;
  const name = String(row.pname || '').trim();
  const spec = String(specText || '').trim();
  if (!name) return;
  if (!spec && !String(row.unit || '').trim()) {
    toast('没有规格的新品，请先填写最小单位，如袋、件、kg', 'err');
    return;
  }
  row.specBusy = true;
  try {
    const data = await api('/goods/spec', {
      method: 'POST',
      body: { name: name, spec: spec, unit: row.unit || '', price: null }
    });
    delete purchaseSpecCache[purchaseSpecKey(name)];
    clearSpecCache(name);
    const goods = data.goods || {};
    const label = goods.spec ? goods.name + ' / ' + goods.spec : goods.name + '（无规格）';
    toast(data.created
      ? ('新品“' + label + '”已建档，自动编码 ' + goods.code)
      : ('使用已有商品，编码 ' + goods.code), 'ok');
    if (purchaseRows[index] !== row) return;
    applyPurchaseGoods(index, {
      goods_id: goods.id,
      code: goods.code,
      name: goods.name,
      spec: goods.spec,
      unit: data.unit || goods.unit,
      base_unit: goods.base_unit,
      units: goods.units || [],
      default_purchase_unit: goods.default_purchase_unit,
      shelf_life_days: goods.shelf_life_days
    });
  } catch (err) {
    toast('新规格建档失败：' + err.message, 'err');
  } finally {
    row.specBusy = false;
  }
}

async function onPurchaseUnitCommit(index, value) {
  const row = purchaseRow(index);
  if (!row) return;
  row.unit = String(value || '').trim();
  row.price = unitPrice(row, row.unit);
  calcPurchaseRow(index);
  renderPurchaseRows();
}

function onPurchasePidChange(index) {
  const row = purchaseRows[index];
  if (!row) return;
  row.pid = String(row.pid || '').trim();
  const goods = findGoodsByCode(row.pid);
  if (!goods) return;
  applyPurchaseGoods(index, {
    goods_id: goods.id,
    code: goods.code,
    name: goods.name,
    spec: goods.spec,
    unit: goods.unit,
    shelf_life_days: goods.shelf_life_days
  });
}

function calcPurchaseRow(index) {
  const row = purchaseRows[index];
  if (!row) return;
  row.amount = Math.round((Number(row.qty || 0) * Number(row.price || 0) + Number.EPSILON) * 100) / 100;
  const tr = $('purchaseTableBody').rows[index];
  if (tr && tr.cells[7]) tr.cells[7].querySelector('input').value = money(row.amount);
  paintPurchaseHints();
  calcPurchaseTotal();
}

function calcPurchaseTotal() {
  const total = purchaseRows.reduce(function (sum, row) { return sum + (Number(row.amount) || 0); }, 0);
  $('purchaseTotal').textContent = money(total);
}

function refreshPurchaseNo() {
  return api('/purchases/next-no').then(function (data) {
    purchaseNo = data.purchase_no;
    $('purchaseNo').value = purchaseNo;
  }).catch(function () {
    purchaseNo = 'JH' + Date.now();
    $('purchaseNo').value = purchaseNo;
  });
}

async function loadPurchasePage() {
  if (!purchaseRows.length) purchaseRows = [newPurchaseRow()];
  if (!$('purchaseDate').value) $('purchaseDate').value = todayStr();
  await loadStockConfig();
  renderPurchaseRows();
  if (!purchaseEditingId) await refreshPurchaseNo();
  await loadPurchases();
}

async function savePurchase() {
  await flushPurchaseSpecs();
  const validRows = purchaseRows.filter(function (row) { return row.pid && Number(row.qty) > 0 && isValidPrice(row.price); });
  if (!validRows.length) return toast('至少需要一行有效进货商品（单价留空不行，填 0 可以保存）', 'err');
  for (let i = 0; i < validRows.length; i += 1) {
    const row = validRows[i];
    const rowNo = purchaseRows.indexOf(row) + 1;
    if (!String(displaySpec(row) || '').trim() && !row.goods_id) {
      return toast('第 ' + rowNo + ' 行必须填写规格', 'err');
    }
    if (!String(row.unit || '').trim()) {
      return toast('第 ' + rowNo + ' 行必须选择单位', 'err');
    }
    const configured = (row.units || []).some(function (u) { return u.unit === row.unit; });
    if (!configured && row.goods_id && !String(row.spec || '').trim()) {
      const adopted = await adoptLegacyBaseUnit(row, rowNo, true);
      if (!adopted) return;
    } else if (!configured && (row.units || []).length) {
      return toast('第 ' + rowNo + ' 行单位「' + row.unit + '」未在商品资料中配置，不能按 1:1 记账；请先设置换算或改选已配置单位', 'err');
    }
  }
  const button = $('savePurchaseBtn');
  if (button) { button.disabled = true; button.textContent = '保存中…'; }
  const isEdit = !!purchaseEditingId;
  try {
    const result = await api(isEdit ? '/purchases/' + purchaseEditingId : '/purchases', {
      method: isEdit ? 'PUT' : 'POST',
      body: {
        purchase_no: $('purchaseNo').value.trim(),
        supplier: $('purchaseSupplier').value.trim(),
        bill_date: $('purchaseDate').value,
        remark: $('purchaseRemark').value.trim(),
        items: validRows.map(function (row) {
          return {
            goods_id: row.goods_id || null,
            goods_code: row.pid,
            goods_name: row.pname,
            spec: displaySpec(row),
            unit: row.unit,
            qty: Number(row.qty),
            price: Number(row.price),
            make_date: row.makeDate || null,
            exp_date: row.expDate || null,
            remark: row.remark
          };
        })
      }
    });
    toast((isEdit ? '进货单已更新' : '进货单保存成功') + '，金额 ￥' + money(result.total_amount), 'ok');
    clearPurchaseForm();
    await loadPurchases();
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = purchaseEditingId ? '保存修改' : '保存进货单';
    }
  }
}

function clearPurchaseForm() {
  purchaseEditingId = null;
  purchaseNameState = { index: null, items: [], active: -1, kw: '', loading: false };
  purchaseSpecState = { index: null, items: [], active: -1, name: '' };
  purchaseRows = [newPurchaseRow()];
  $('purchaseSupplier').value = '';
  $('purchaseRemark').value = '';
  $('purchaseDate').value = todayStr();
  $('purchaseNo').disabled = false;
  if ($('cancelPurchaseEditBtn')) $('cancelPurchaseEditBtn').classList.add('hidden');
  const button = $('savePurchaseBtn');
  if (button) button.textContent = '保存进货单';
  renderPurchaseRows();
  refreshPurchaseNo();
}

/* 批次模式：载入历史进货单明细到上面表单，可改数量/价格后保存 */
async function editPurchase(id) {
  if (stockConfig.mode !== 'batch') {
    return toast('加权模式的进货单不可编辑，请作废后重新开单', 'err');
  }
  try {
    const p = await api('/purchases/' + id);
    if (Number(p.is_void) === 1) return toast('已作废的进货单不能编辑', 'err');
    purchaseEditingId = Number(p.id);
    purchaseRows = (p.items || []).map(function (item) {
      const goods = findGoodsById(item.goods_id);
      return {
        goods_id: item.goods_id,
        pid: item.goods_code || '',
        pname: item.goods_name || '',
        spec: item.spec || '',
        unit: item.unit || '',
        units: goods ? (goods.units || []) : [],
        baseUnit: goods ? (goods.base_unit || goods.unit || '') : '',
        qty: item.qty,
        price: item.price,
        amount: item.amount,
        makeDate: item.make_date || '',
        expDate: item.exp_date || '',
        remark: item.remark || '',
        shelfLifeDays: goods ? Number(goods.shelf_life_days || 0) : 0
      };
    });
    if (!purchaseRows.length) purchaseRows = [newPurchaseRow()];
    $('purchaseNo').value = p.purchase_no;
    $('purchaseNo').disabled = true;
    $('purchaseSupplier').value = p.supplier || '';
    $('purchaseDate').value = p.bill_date || todayStr();
    $('purchaseRemark').value = p.remark || '';
    const button = $('savePurchaseBtn');
    if (button) button.textContent = '保存修改';
    if ($('cancelPurchaseEditBtn')) $('cancelPurchaseEditBtn').classList.remove('hidden');
    renderPurchaseRows();
    toast('已载入进货单 ' + p.purchase_no + '，修改后点“保存修改”', 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
}

function exitPurchaseEdit() {
  clearPurchaseForm();
  toast('已退出编辑', 'ok');
}

async function loadPurchases() {
  const tbody = $('purchaseListBody');
  if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="7" class="text-center text-gray-400 py-4">加载中…</td></tr>';
  try {
    const query = buildQuery({
      kw: $('purchaseKw').value.trim(),
      date_from: $('purchaseFrom').value,
      date_to: $('purchaseTo').value,
      goods_id: purchaseGoodsFilter.goodsId || '',
      goods_name: purchaseGoodsFilter.goodsId ? '' : (purchaseGoodsFilter.name || ''),
      spec: purchaseGoodsFilter.spec || '',
      page: 1,
      page_size: 200
    });
    const data = await api('/purchases?' + query);
    const filterLabel = purchaseGoodsFilter.name
      ? '（' + purchaseGoodsFilter.name + (purchaseGoodsFilter.spec ? ' / ' + purchaseGoodsFilter.spec : '') + '）'
      : '';
    $('purchaseCountHint').textContent = '共 ' + data.total + ' 单' + filterLabel;
    tbody.innerHTML = (data.items || []).length ? data.items.map(function (p) {
      const voided = Number(p.is_void) === 1;
      const canEdit = !voided && stockConfig.mode === 'batch';
      const ops = '<button onclick="event.stopPropagation();openPurchaseDetail(' + p.id + ')" class="text-primaryBlue mr-2">查看</button>' +
        (canEdit && canShow('purchase.edit') ? '<button onclick="event.stopPropagation();editPurchase(' + p.id + ')" class="' + (canDo('purchase.edit') ? 'text-primaryBlue' : 'text-gray-500') + ' mr-2">' + (canDo('purchase.edit') ? '编辑' : '查看') + '</button>' : '') +
        (voided || !canShow('purchase.void') ? '' : '<button onclick="event.stopPropagation();voidPurchase(' + p.id + ')" class="' + permButtonClass(['purchase.void'], 'text-red-500') + '"' + permButtonDisabled(['purchase.void']) + '>作废</button>');
      return '<tr class="border-b cursor-pointer hover:bg-blue-50 ' + (voided ? 'bg-gray-100 text-gray-400' : '') + '" onclick="openPurchaseDetail(' + p.id + ')">' +
        '<td class="border px-2 py-1 font-mono">' + esc(p.purchase_no) + '</td>' +
        '<td class="border px-2 py-1">' + esc(p.bill_date) + '</td>' +
        '<td class="border px-2 py-1">' + esc(p.supplier || '-') + '</td>' +
        '<td class="border px-2 py-1 text-center">' + p.total_qty + '</td>' +
        '<td class="border px-2 py-1 text-right">￥' + money(p.total_amount) + '</td>' +
        '<td class="border px-2 py-1 text-center">' + (voided ? '<span class="text-red-500">已作废</span>' : '<span class="text-green-600">正常</span>') + '</td>' +
        '<td class="border px-2 py-1 text-center">' + (ops || '-') + '</td>' +
        '</tr>';
    }).join('') : '<tr><td colspan="7" class="text-center text-gray-400 py-4">暂无进货单</td></tr>';
  } catch (err) {
    tbody.innerHTML = '<tr><td colspan="7" class="text-center text-red-500 py-4">' + esc(err.message) + '</td></tr>';
  }
}

async function voidPurchase(id) {
  if (!(await askConfirm('确定作废这笔进货单？批次模式会检查批次是否已出库，加权模式会回冲成本。'))) return;
  try {
    await api('/purchases/' + id + '/void', { method: 'POST' });
    toast('进货单已作废', 'ok');
    await loadPurchases();
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function openGoodsPurchaseHistory(goodsId, label) {
  const modal = $('goodsPurchaseModal');
  const body = $('goodsPurchaseBody');
  if (!modal || !body) return;
  closePurchaseNameSuggest();
  closePurchaseSpecSuggest();
  modal.classList.remove('hidden');
  modal.classList.add('flex');
  $('goodsPurchaseTitle').textContent = label || '加载中…';
  $('goodsPurchaseMeta').innerHTML = '';
  $('goodsPurchaseCount').textContent = '';
  body.innerHTML = '<tr><td colspan="11" class="text-center text-gray-400 py-6">加载中…</td></tr>';
  try {
    const data = await api('/purchases/goods/' + Number(goodsId) + '?limit=200');
    const goods = data.goods || {};
    const summary = data.summary || {};
    const title = (goods.name || '') + (goods.spec ? ' / ' + goods.spec : '');
    $('goodsPurchaseTitle').textContent = title || label || '';
    $('goodsPurchaseMeta').innerHTML =
      '<div class="grid grid-cols-2 md:grid-cols-4 gap-x-6 gap-y-1">' +
        '<div><span class="text-gray-500">商品编码：</span><span class="font-mono">' + esc(goods.code || '-') + '</span></div>' +
        '<div><span class="text-gray-500">有效进货单：</span>' + Number(summary.purchase_count || 0) + ' 张</div>' +
        '<div><span class="text-gray-500">累计进货金额：</span>￥' + money(summary.total_amount) + '</div>' +
        '<div><span class="text-gray-500">最近进货：</span>' + esc(summary.last_date || '-') + '</div>' +
        '<div><span class="text-gray-500">最近进货价：</span>' + (summary.last_price ? '￥' + money(summary.last_price) + ' / ' + esc(summary.last_unit || '') : '-') + '</div>' +
        '<div class="md:col-span-3"><span class="text-gray-500">最近供应商：</span>' + esc(summary.last_supplier || '-') + '</div>' +
      '</div>';
    const items = data.items || [];
    body.innerHTML = items.length ? items.map(function (item) {
      const voided = Number(item.is_void) === 1;
      return '<tr class="border-b hover:bg-blue-50 ' + (voided ? 'bg-gray-100 text-gray-400' : '') + '" onclick="openPurchaseDetail(' + Number(item.purchase_id) + ')">' +
        '<td class="border px-2 py-1 text-center">' + esc(item.bill_date || '-') + '</td>' +
        '<td class="border px-2 py-1 font-mono">' + esc(item.purchase_no || '') + '</td>' +
        '<td class="border px-2 py-1">' + esc(item.supplier || '-') + '</td>' +
        '<td class="border px-2 py-1 text-center">' + esc(item.unit || '') + '</td>' +
        '<td class="border px-2 py-1 text-right">' + (Math.round(Number(item.qty || 0) * 1000) / 1000) + '</td>' +
        '<td class="border px-2 py-1 text-right">￥' + money(item.price) + '</td>' +
        '<td class="border px-2 py-1 text-right">￥' + money(item.amount) + '</td>' +
        '<td class="border px-2 py-1 text-center">' + esc(item.make_date || '-') + '</td>' +
        '<td class="border px-2 py-1 text-center">' + esc(item.exp_date || '-') + '</td>' +
        '<td class="border px-2 py-1 text-center">' + (voided ? '<span class="text-red-500">已作废</span>' : '<span class="text-green-600">正常</span>') + '</td>' +
        '<td class="border px-2 py-1 text-center"><button type="button" onclick="event.stopPropagation();openPurchaseDetail(' + Number(item.purchase_id) + ')" class="text-primaryBlue">查看整单</button></td>' +
        '</tr>';
    }).join('') : '<tr><td colspan="11" class="text-center text-gray-400 py-6">该商品还没有进货记录</td></tr>';
    $('goodsPurchaseCount').textContent = '共 ' + items.length + ' 条进货明细';
  } catch (err) {
    $('goodsPurchaseTitle').textContent = '加载失败';
    body.innerHTML = '<tr><td colspan="11" class="text-center text-red-500 py-6">' + esc(err.message) + '</td></tr>';
  }
}

function closeGoodsPurchaseHistory() {
  const modal = $('goodsPurchaseModal');
  if (modal) {
    modal.classList.add('hidden');
    modal.classList.remove('flex');
  }
}

async function openPurchaseDetail(id) {
  const modal = $('purchaseDetailModal');
  const body = $('purchaseDetailBody');
  if (!modal || !body) return;
  modal.classList.remove('hidden');
  modal.classList.add('flex');
  $('purchaseDetailNo').textContent = '加载中…';
  $('purchaseDetailMeta').innerHTML = '';
  $('purchaseDetailCount').textContent = '';
  $('purchaseDetailTotal').textContent = '';
  body.innerHTML = '<tr><td colspan="10" class="text-center text-gray-400 py-6">加载中…</td></tr>';
  try {
    const p = await api('/purchases/' + id);
    $('purchaseDetailNo').textContent = p.purchase_no || '';
    const voided = Number(p.is_void) === 1;
    $('purchaseDetailMeta').innerHTML =
      '<div><span class="text-gray-500">进货日期：</span>' + esc(p.bill_date || '-') + '</div>' +
      '<div><span class="text-gray-500">供应商：</span>' + esc(p.supplier || '-') + '</div>' +
      '<div><span class="text-gray-500">状态：</span>' + (voided ? '<span class="text-red-500">已作废</span>' : '<span class="text-green-600">正常</span>') + '</div>' +
      '<div><span class="text-gray-500">录入人：</span>' + esc(p.created_by || '-') + '</div>' +
      (p.remark ? '<div class="col-span-2"><span class="text-gray-500">备注：</span>' + esc(p.remark) + '</div>' : '');
    const items = p.items || [];
    body.innerHTML = items.length ? items.map(function (item) {
      const goods = findGoodsById(item.goods_id) || {};
      const baseUnit = goods.base_unit || goods.unit || '';
      const baseQty = Number(item.base_qty || 0);
      const costBase = Number(item.cost_base || 0);
      return '<tr class="border-b">' +
        '<td class="border px-2 py-1 font-mono">' + esc(item.goods_code || '') + '</td>' +
        '<td class="border px-2 py-1">' + esc(item.goods_name || '') + '</td>' +
        '<td class="border px-2 py-1">' + esc(item.spec || '') + '</td>' +
        '<td class="border px-2 py-1 text-center">' + esc(item.unit || '') + '</td>' +
        '<td class="border px-2 py-1 text-right">' + (Math.round(Number(item.qty || 0) * 1000) / 1000) + '</td>' +
        '<td class="border px-2 py-1 text-right">￥' + money(item.price) + '</td>' +
        '<td class="border px-2 py-1 text-right">￥' + money(item.amount) + '</td>' +
        '<td class="border px-2 py-1 text-right">' + (baseQty ? (Math.round(baseQty * 1000) / 1000) + esc(baseUnit) + ' / ￥' + money(costBase) + '/' + esc(baseUnit) : '-') + '</td>' +
        '<td class="border px-2 py-1 text-center">' + esc(item.make_date || '-') + '</td>' +
        '<td class="border px-2 py-1 text-center">' + esc(item.exp_date || '-') + '</td>' +
        '</tr>';
    }).join('') : '<tr><td colspan="10" class="text-center text-gray-400 py-6">该进货单没有明细</td></tr>';
    $('purchaseDetailCount').textContent = '共 ' + items.length + ' 个商品';
    $('purchaseDetailTotal').textContent = '￥' + money(p.total_amount);
  } catch (err) {
    $('purchaseDetailNo').textContent = '加载失败';
    body.innerHTML = '<tr><td colspan="10" class="text-center text-red-500 py-6">' + esc(err.message) + '</td></tr>';
  }
}

function closePurchaseDetail() {
  const modal = $('purchaseDetailModal');
  if (modal) {
    modal.classList.add('hidden');
    modal.classList.remove('flex');
  }
}

/* ===== 进货单列表：按产品名称 + 规格查该商品的进货历史 ===== */
let purchaseGoodsFilter = { goodsId: 0, name: '', spec: '', items: [], active: -1, timer: null };

function purchaseFilterInput() { return $('purchaseGoodsKw'); }

function purchaseFilterPaintChip() {
  const clearBtn = $('purchaseGoodsClear');
  if (clearBtn) clearBtn.classList.toggle('hidden', !purchaseGoodsFilter.name);
  const historyBtn = $('purchaseGoodsHistoryBtn');
  if (historyBtn) historyBtn.classList.toggle('hidden', !(purchaseGoodsFilter.goodsId || purchaseGoodsFilter.name));
  const input = purchaseFilterInput();
  if (input) input.classList.toggle('border-orange-400', !!purchaseGoodsFilter.name);
}

function closePurchaseGoodsSuggest() {
  const box = $('purchaseGoodsSuggest');
  if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
  purchaseGoodsFilter.active = -1;
}

function onPurchaseFilterNameInput(value) {
  const raw = String(value || '');
  purchaseGoodsFilter.name = raw;
  if (!raw.trim()) {
    purchaseGoodsFilter.goodsId = 0;
    purchaseGoodsFilter.spec = '';
    fillPurchaseFilterSpecs([]);
    closePurchaseGoodsSuggest();
    purchaseFilterPaintChip();
    return;
  }
  purchaseGoodsFilter.goodsId = 0;
  purchaseGoodsFilter.spec = '';
  purchaseFilterPaintChip();
  clearTimeout(purchaseGoodsFilter.timer);
  purchaseGoodsFilter.timer = setTimeout(function () { searchPurchaseFilterNames(raw.trim()); }, 200);
}

async function searchPurchaseFilterNames(kw) {
  try {
    const data = await api('/goods/names?kw=' + encodeURIComponent(kw) + '&limit=20');
    purchaseGoodsFilter.items = data.items || [];
    purchaseGoodsFilter.active = -1;
    renderPurchaseGoodsSuggest();
  } catch (err) { /* 联想失败不阻塞，可直接按名称模糊查询 */ }
}

function onPurchaseFilterNameFocus() {
  if (purchaseGoodsFilter.items && purchaseGoodsFilter.items.length) renderPurchaseGoodsSuggest();
}

function renderPurchaseGoodsSuggest() {
  const box = $('purchaseGoodsSuggest');
  if (!box) return;
  const items = purchaseGoodsFilter.items || [];
  if (!items.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.innerHTML = items.map(function (item, i) {
    return '<div class="px-2 py-1 cursor-pointer hover:bg-blue-50 border-b last:border-0" data-index="' + i + '">' +
      '<div class="font-medium">' + esc(item.name) + '</div>' +
      '<div class="text-[11px] text-gray-500">' + (Number(item.spec_count) > 1 ? Number(item.spec_count) + ' 个规格' : '单一规格') +
      (item.sample_code ? ' · ' + esc(item.sample_code) : '') + '</div></div>';
  }).join('');
  box.classList.remove('hidden');
  box.querySelectorAll('[data-index]').forEach(function (el) {
    el.addEventListener('mousedown', function (event) {
      event.preventDefault();
      choosePurchaseFilterName(Number(el.dataset.index));
    });
  });
}

async function choosePurchaseFilterName(index) {
  const item = (purchaseGoodsFilter.items || [])[index];
  if (!item) return;
  closePurchaseGoodsSuggest();
  const input = purchaseFilterInput();
  if (input) input.value = item.name;
  purchaseGoodsFilter.name = item.name;
  purchaseGoodsFilter.goodsId = 0;
  purchaseGoodsFilter.spec = '';
  purchaseFilterPaintChip();
  try {
    const res = await api('/goods/specs?name=' + encodeURIComponent(item.name));
    const specs = (res && (res.items || res)) || [];
    fillPurchaseFilterSpecs(specs);
    if (specs.length === 1) {
      purchaseGoodsFilter.goodsId = Number(specs[0].goods_id) || 0;
      purchaseGoodsFilter.spec = specs[0].spec || '';
      const sel = $('purchaseSpecSel');
      if (sel) sel.value = String(specs[0].goods_id) + '|' + (specs[0].spec || '');
    }
  } catch (err) { fillPurchaseFilterSpecs([]); }
  loadPurchases();
}

function fillPurchaseFilterSpecs(specs) {
  const sel = $('purchaseSpecSel');
  if (!sel) return;
  const list = specs || [];
  sel.innerHTML = '<option value="">全部规格</option>' + list.map(function (item) {
    const units = item.units || [];
    let packUnit = null;
    units.forEach(function (u) {
      if (Number(u.factor) > 1 && (!packUnit || Number(u.factor) > Number(packUnit.factor))) packUnit = u;
    });
    const pack = packUnit
      ? '（1' + packUnit.unit + '=' + (Math.round(Number(packUnit.factor) * 1000) / 1000) + (item.base_unit || '') + '）'
      : '';
    return '<option value="' + Number(item.goods_id) + '|' + esc(item.spec || '') + '">' +
      esc(item.spec || '无规格') + pack + (item.code ? ' · ' + esc(item.code) : '') + '</option>';
  }).join('');
  sel.classList.toggle('hidden', false);
}

function onPurchaseFilterSpecChange() {
  const sel = $('purchaseSpecSel');
  const raw = sel ? sel.value : '';
  if (!raw) {
    purchaseGoodsFilter.spec = '';
    purchaseGoodsFilter.goodsId = 0;
  } else {
    const parts = raw.split('|');
    purchaseGoodsFilter.goodsId = Number(parts[0]) || 0;
    purchaseGoodsFilter.spec = parts.slice(1).join('|') || '';
  }
  purchaseFilterPaintChip();
  loadPurchases();
}

function onPurchaseFilterNameKeydown(event) {
  const items = purchaseGoodsFilter.items || [];
  const box = $('purchaseGoodsSuggest');
  const visible = box && !box.classList.contains('hidden');
  if (event.key === 'Escape') { closePurchaseGoodsSuggest(); return; }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (!visible || !items.length) return;
    event.preventDefault();
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    purchaseGoodsFilter.active = (purchaseGoodsFilter.active + delta + items.length) % items.length;
    Array.prototype.forEach.call(box.querySelectorAll('[data-index]'), function (el, i) {
      el.classList.toggle('bg-blue-100', i === purchaseGoodsFilter.active);
    });
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    if (visible && items.length) choosePurchaseFilterName(purchaseGoodsFilter.active >= 0 ? purchaseGoodsFilter.active : 0);
    else { closePurchaseGoodsSuggest(); loadPurchases(); }
  }
}

function clearPurchaseGoodsFilter() {
  purchaseGoodsFilter = { goodsId: 0, name: '', spec: '', items: [], active: -1, timer: null };
  const input = purchaseFilterInput();
  if (input) input.value = '';
  fillPurchaseFilterSpecs([]);
  closePurchaseGoodsSuggest();
  purchaseFilterPaintChip();
  loadPurchases();
}

/* 选中商品后直接看该商品的进货汇总（明细弹窗，可按规格切换） */
function openFilteredGoodsHistory() {
  if (purchaseGoodsFilter.goodsId) {
    const sel = $('purchaseSpecSel');
    const opt = sel && sel.selectedOptions && sel.selectedOptions[0];
    openGoodsPurchaseHistory(purchaseGoodsFilter.goodsId, (purchaseGoodsFilter.name || '') + (opt ? ' / ' + opt.textContent : ''));
    return;
  }
  if (purchaseGoodsFilter.name) {
    toast('请先在下拉里选一个具体规格，或直接看下方列表（已按品名筛选）', 'ok');
  }
}

function resetPurchaseFilters() {
  $('purchaseKw').value = '';
  $('purchaseFrom').value = '';
  $('purchaseTo').value = '';
  clearPurchaseGoodsFilter();
}

/* ==================== 库存与成本配置 ==================== */
async function loadStockConfig() {
  try {
    stockConfig = await api('/config/stock');
    if ($('setStockMode')) $('setStockMode').value = stockConfig.mode;
    if ($('setStockStrategy')) $('setStockStrategy').value = stockConfig.strategy;
    if ($('setAllowNegative')) $('setAllowNegative').checked = !!stockConfig.allow_negative;
    if ($('setCloseMonth')) $('setCloseMonth').value = stockConfig.close_month || '';
    if ($('stockModeNow')) $('stockModeNow').textContent = stockConfig.mode === 'batch' ? '批次模式' : '加权模式';
    if ($('purchaseModeHint')) {
      $('purchaseModeHint').textContent = stockConfig.mode === 'batch'
        ? '当前批次模式：数量可填，保存后生成批次库存，历史进货单可编辑'
        : '当前加权模式：数量不记（固定 1），保存后更新加权成本，利润按销量核算';
    }
    return stockConfig;
  } catch (err) {
    return stockConfig;
  }
}

async function saveStockConfig() {
  try {
    stockConfig = await api('/config/stock', {
      method: 'PUT',
      body: {
        stock_cost_mode: $('setStockMode').value,
        stock_out_strategy: $('setStockStrategy').value,
        allow_negative_stock: $('setAllowNegative').checked,
        close_account_month: $('setCloseMonth').value.trim()
      }
    });
    $('stockModeNow').textContent = stockConfig.mode === 'batch' ? '批次模式' : '加权模式';
    toast('库存与成本模式已保存，只影响之后的新单据', 'ok');
    if ($('purchaseTableBody')) renderPurchaseRows();
    if ($('purchaseListBody')) loadPurchases();
  } catch (err) {
    toast(err.message, 'err');
  }
}

function loadMemoGoodsSelect() {
  const select = $('clearMemoGoods');
  if (!select) return;
  const current = select.value;
  select.innerHTML = goodsList.map(function (g) {
    return '<option value="' + g.id + '">' + esc(g.code + ' ' + g.name) + '</option>';
  }).join('');
  if (current) select.value = current;
}

async function clearDateMemo(all) {
  if (all) {
    if (!(await askConfirm('确定清除全部商品的效期记忆？此操作不可恢复。'))) return;
    try {
      const data = await api('/goods/date-memo', { method: 'DELETE' });
      toast('已清除 ' + data.deleted + ' 条效期记忆', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
    return;
  }
  const goodsId = Number($('clearMemoGoods').value);
  if (!goodsId) return toast('请选择商品', 'err');
  try {
    const data = await api('/goods/' + goodsId + '/date-memo', { method: 'DELETE' });
    toast(data.deleted ? '该商品效期记忆已清除' : '该商品没有效期记忆', 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
}

/* ==================== 经营统计（新版在 analytics.js） ==================== */

/* ==================== 打印 ==================== */
const PAPER_SPECS = {
  a4: { label: 'A4 210×297', w: 210, h: 297, cls: 'paper-a4' },
  f1: { label: '一等分 241×280', w: 241, h: 280, cls: 'paper-f1' },
  f2: { label: '二等分 241×140', w: 241, h: 140, cls: 'paper-f2' },
  f3: { label: '三等分 241×93', w: 241, h: 93, cls: 'paper-f3' }
};
let currentPaper = localStorage.getItem('printPaper') || 'a4';
if (!PAPER_SPECS[currentPaper]) currentPaper = 'a4';

function applyPaper(key, remember) {
  const spec = PAPER_SPECS[key] || PAPER_SPECS.a4;
  currentPaper = key in PAPER_SPECS ? key : 'a4';
  if (remember !== false) {
    try { localStorage.setItem('printPaper', currentPaper); } catch (err) { /* ignore */ }
  }
  $('pageRule').textContent = '@page { size:' + spec.w + 'mm ' + spec.h + 'mm; margin:0; }';

  document.querySelectorAll('.paper-btn').forEach(function (btn) {
    btn.classList.toggle('active', btn.dataset.paper === currentPaper);
  });
  const hint = $('paperHint');
  if (hint) hint.textContent = spec.label;

  const sheet = $('printDom');
  if (sheet) {
    const widthPx = spec.w * 3.7795275591;
    const zoom = Math.min(1, 740 / widthPx);
    sheet.className = 'bill-doc ' + spec.cls;
    sheet.style.width = spec.w + 'mm';
    sheet.style.zoom = zoom.toFixed(3);
  }
  const area = $('printArea');
  if (area) area.className = spec.cls;
}

function onPaperChange(key) { applyPaper(key, true); }

function rmbUpper(n) {
  const cn = ['零', '壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖'];
  const iu = ['', '拾', '佰', '仟'];
  const gu = ['', '万', '亿', '万亿'];
  n = Math.round((Number(n) || 0) * 100) / 100;
  if (n === 0) return '零元整';
  const neg = n < 0;
  n = Math.abs(n);
  const integer = Math.floor(n);
  const jiao = Math.floor(n * 10) % 10;
  const fen = Math.round(n * 100) % 10;

  let out = '';
  if (integer > 0) {
    let s = '';
    const digits = String(integer);
    const len = digits.length;
    for (let k = 0; k < len; k += 1) {
      const d = Number(digits[k]);
      const pos = len - k - 1;
      const g = Math.floor(pos / 4);
      const p = pos % 4;
      s += (d === 0 ? '零' : cn[d] + iu[p]);
      if (p === 0 && g > 0) {
        s = s.replace(/零+$/g, '');
        s += gu[g];
      }
    }
    s = s.replace(/零{2,}/g, '零')
      .replace(/零(万|亿|万亿)/g, '$1')
      .replace(/^零+/, '')
      .replace(/零+$/, '');
    out = s + '元';
  }
  if (jiao === 0 && fen === 0) {
    out += '整';
  } else {
    if (jiao > 0) out += cn[jiao] + '角';
    else if (integer > 0) out += '零';
    if (fen > 0) out += cn[fen] + '分';
  }
  return (neg ? '负' : '') + out;
}

async function printSellBill() {
  if (printSaving) return;
  if (orderLoading) { toast('订单正在加载，请稍候再打印', 'err'); return; }
  printSaving = true;
  try {
    // 打印前自动保存：新单未点“保存单据”也先入库，避免打印后清空导致单据丢失
    if (!(editingOrderId && isOrderLocked())) {
      const saved = await saveSellOrder({ keepPage: true, silent: true, silentUI: true, allowWalkIn: true });
      if (!saved || typeof saved !== 'object') return;
    }
  } finally {
    printSaving = false;
  }
  const validRows = sellRows.filter(function (row) {
    return row.pid && Number(row.qty) > 0 && isValidPrice(row.price);
  });
  if (!validRows.length) return toast('没有可打印的有效商品行', 'err');
  auditOrder('print_attempt', {
    detail: {
      order_no: $('sellOrderNo').value,
      customer_name: $('sellCustomerInput').value || '散客',
      paper: currentPaper,
      all_rows: auditRowsSnapshot(),
      print_rows: validRows.map(function (row) {
        return auditRowSnapshot(row, sellRows.indexOf(row));
      })
    }
  });
  await flushOrderAudit();

  const voidMark = $('printVoidMark');
  if (voidMark) voidMark.classList.toggle('hidden', !(editingOrder && Number(editingOrder.is_void) === 1));

  const printTbody = $('print_tbody');
  printTbody.innerHTML = validRows.map(function (row) {
    return '<tr>' +
      '<td>' + esc(row.pid) + '</td>' +
      '<td>' + esc(row.pname) + '</td>' +
      '<td>' + esc(printSpec(row)) + '</td>' +
      '<td>' + esc(row.unit) + '</td>' +
      '<td>' + esc(row.qty) + '</td>' +
      '<td>' + money(row.price) + '</td>' +
      '<td>' + money(row.amount) + '</td>' +
      '<td>' + esc(row.makeDate) + '</td>' +
      '<td>' + esc(row.expDate) + '</td>' +
      '<td>' + esc(row.remark) + '</td>' +
      '</tr>';
  }).join('');

  const sumQty = validRows.reduce(function (sum, row) { return sum + Number(row.qty); }, 0);
  const sumAmt = validRows.reduce(function (sum, row) { return sum + Number(row.amount); }, 0);

  $('print_shopName').textContent = shopInfo.name || '中卫市源盛调味品店';
  $('print_shopAddr').textContent = shopInfo.addr || '中卫市沙坡头区文昌镇四季鲜批发市场19#S11';
  $('print_shopTel').textContent = shopInfo.tel || '13409552186';
  $('print_orderNo').textContent = $('sellOrderNo').value;
  $('print_billDate').textContent = $('sellDate').value;
  $('print_customer').textContent = $('sellCustomerInput').value || '散客';
  $('print_custAddr').textContent = $('custAddr').value;
  $('print_custTel').textContent = $('custTel').value;
  $('print_billRemark').textContent = $('billRemark').value;
  $('print_total').textContent = money(sumAmt);
  $('print_totalUpper').textContent = rmbUpper(sumAmt);
  $('print_totalQty').textContent = Math.round(sumQty * 100) / 100;

  applyPaper(currentPaper, false);
  fillPrintArea();

  const modal = $('printPreviewModal');
  modal.classList.remove('hidden');
  modal.classList.add('flex');
}

function closePrintPreview() {
  const modal = $('printPreviewModal');
  modal.classList.add('hidden');
  modal.classList.remove('flex');
}

function fillPrintArea() {
  let area = $('printArea');
  if (!area) {
    area = document.createElement('div');
    area.id = 'printArea';
    document.body.appendChild(area);
  }
  area.className = (PAPER_SPECS[currentPaper] || PAPER_SPECS.a4).cls;
  area.innerHTML = '<div class="bill-doc">' + $('printDom').innerHTML + '</div>';
  return area;
}

function desktopPaperMargins(spec) {
  if (spec.w === 241 && spec.h === 280) return { left_mm: 0, right_mm: 38, top_mm: 10, bottom_mm: 10 };
  if (spec.w === 241 && spec.h === 140) return { left_mm: 0, right_mm: 38, top_mm: 5, bottom_mm: 5 };
  if (spec.w === 241 && spec.h === 93) return { left_mm: 0, right_mm: 38, top_mm: 3, bottom_mm: 3 };
  return { left_mm: 10, right_mm: 10, top_mm: 12, bottom_mm: 12 };
}

function buildDesktopPrintJob(cfg) {
  const validRows = sellRows.filter(function (row) {
    return row.pid && Number(row.qty) > 0 && isValidPrice(row.price);
  });
  const cfgPaper = cfg && cfg.paper && Number(cfg.paper.width_mm) > 0 && Number(cfg.paper.height_mm) > 0
    ? { width_mm: Number(cfg.paper.width_mm), height_mm: Number(cfg.paper.height_mm) }
    : { width_mm: 241, height_mm: 93 };
  const paperSpec = { w: cfgPaper.width_mm, h: cfgPaper.height_mm };
  const sumQty = validRows.reduce(function (sum, row) { return sum + Number(row.qty); }, 0);
  const sumAmt = validRows.reduce(function (sum, row) { return sum + Number(row.amount); }, 0);
  const paper = { width_mm: paperSpec.w, height_mm: paperSpec.h };
  return {
    printer: (cfg && cfg.printer) || '',
    paper: paper,
    margins: (cfg && cfg.margins) || desktopPaperMargins(paperSpec),
    offset: (cfg && cfg.offset) || { x_mm: 0, y_mm: 0 },
    copies: (cfg && cfg.copies) || 1,
    font: (cfg && cfg.font) || { name: 'SimSun', size_pt: paperSpec.h < 180 ? 10.5 : 11 },
    header: {
      shop_name: shopInfo.name || '中卫市源盛调味品店',
      shop_info: (shopInfo.addr || '中卫市沙坡头区文昌镇四季鲜批发市场19#S11') +
        '  电话：' + (shopInfo.tel || '13409552186'),
      title: '销售单',
      order_no: $('sellOrderNo').value,
      date: $('sellDate').value,
      customer: $('sellCustomerInput').value || '散客',
      customer_addr: $('custAddr').value,
      customer_tel: $('custTel').value,
      customer_remark: $('billRemark').value
    },
    items: validRows.map(function (row) {
      return {
        code: row.pid,
        name: row.pname,
        spec: printSpec(row),
        unit: row.unit,
        qty: row.qty,
        price: money(row.price),
        amount: money(row.amount),
        make_date: row.makeDate,
        exp_date: row.expDate,
        remark: row.remark
      };
    }),
    totals: {
      qty: Math.round(sumQty * 100) / 100,
      amount: money(sumAmt),
      amount_upper: rmbUpper(sumAmt)
    },
    labels: {
      code: '编码', name: '品名', spec: '规格', unit: '单位', qty: '数量',
      price: '单价', amount: '金额', make_date: '生产日期', exp_date: '保质期至', remark: '备注',
      order_no: '单号', date: '日期', customer: '客户', addr: '地址', tel: '电话',
      total_qty: '合计数量', total_amount: '合计金额', total_upper: '大写',
      sign_left: '送货单位及经手人（盖章）：', sign_right: '收货单位及经手人（盖章）：', page: '页', empty: '无商品明细'
    },
    footer: {
      sign_left: '送货单位及经手人（盖章）：',
      sign_right: '收货单位及经手人（盖章）：'
    }
  };
}

async function doPrint() {
  fillPrintArea();
  auditOrder('print_start', {
    detail: {
      order_no: $('sellOrderNo').value,
      desktop: !!(window.billingDesktop && window.billingDesktop.openPrintSettings),
      paper: currentPaper,
      all_rows: auditRowsSnapshot()
    }
  });
  await flushOrderAudit();

  if (window.billingDesktop && window.billingDesktop.openPrintSettings) {
    try {
      const result = await window.billingDesktop.getConfig();
      if (!result.ok) return toast(result.error || '读取打印设置失败', 'err');
      const job = buildDesktopPrintJob(result.config);

      /* 防呆（第 1 关，纯本地、毫秒级，不联网）：这张单本机/手机已经打过就先问一句 */
      let alreadyAsked = false;
      if (window.billingDesktop.checkPrintState && job.header && job.header.order_no) {
        let state = null;
        try {
          state = await window.billingDesktop.checkPrintState(job.header.order_no, { network: false });
        } catch (err) { state = null; }
        if (state && state.printed) {
          alreadyAsked = true;
          const who = state.origin === 'mobile' ? '手机' : '本机';
          const ok = await askConfirm(
            '单号 ' + job.header.order_no + ' 在 ' + (state.at || '刚才') + ' 已经打印过（' + who + '）\n' +
            '同一张单再打会多出一张纸，确认要再打一张吗？',
            { confirmText: '仍要打印', cancelText: '不打了', danger: false }
          );
          if (!ok) return;
          job.force = true;
        }
      }

      const opened = await window.billingDesktop.openPrintSettings(job);
      if (!opened || opened.ok === false) return toast((opened && opened.error) || '打开打印设置失败', 'err');

      /* 防呆（第 2 关，后台核实换电脑/别处打印）：不阻塞打开窗口，最多等 700ms */
      if (!alreadyAsked && window.billingDesktop.checkPrintState && job.header && job.header.order_no) {
        window.billingDesktop.checkPrintState(job.header.order_no, { network: true }).then(function (state) {
          if (!state || !state.printed || state.local) return;
          var who = state.origin === 'mobile' ? '手机' : '另一台电脑';
          askConfirm(
            '单号 ' + job.header.order_no + ' 在 ' + (state.at || '刚才') + ' 已经在' + who + '上打印过\n' +
            '如果仍要打印，请在设置窗口点“打印当前单据”；不想打就点下面的取消。',
            { confirmText: '知道了', cancelText: '取消这次打印', danger: false }
          ).then(function (ok) {
            if (!ok && window.billingDesktop.closeSettings) {
              window.billingDesktop.closeSettings();
              toast('已取消这张单的打印', 'ok');
            }
          });
        }).catch(function () { /* 网络查不到就不打扰 */ });
      }

      return toast('已打开打印设置，请在设置窗口点击“打印当前单据”', 'ok');
    } catch (err) {
      return toast('打印失败：' + (err.message || err), 'err');
    }
  }

  closePrintPreview();
  setTimeout(function () { window.print(); }, 60);
  setTimeout(resetSaleAfterPrint, 400);
}

/* ==================== 启动 ==================== */
function boot() {
  bindMenuClick();
  bindCustomerInput();
  if (window.billingDesktop && window.billingDesktop.onPrintCompleted) {
    window.billingDesktop.onPrintCompleted(function () {
      resetSaleAfterPrint();
    });
  }
  $('sellDate').value = todayStr();
  applyPaper(currentPaper, false);
  initLoginAccounts();
  if (token) {
    restoreSession();
  } else {
    showLogin('');
  }
}

boot();

