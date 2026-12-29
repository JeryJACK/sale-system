/* ============================================================
 * 客户 × 商品交叉分析（独立实现）
 * 一个数据源：analytics/overview + customer/goods + lines
 * ============================================================ */

let anRequestSeq = 0;
let anTrends = null;   // 五种粒度的趋势一次取回，切粒度本地渲染
let anCustomerSeq = 0;
let anGoodsSeq = 0;
let anLineState = { offset: 0, limit: 200, total: 0, opts: null, rows: [], summary: null };

const AN_COLORS = ['#2f6fed', '#0e9e9a', '#f08a24', '#dc3545', '#7c5cff', '#14a3c7',
  '#b9770e', '#5f8f2f', '#c2418e', '#52657f', '#0f766e', '#7f56d9'];
const AN_METRIC_LABEL = { turnover: '销售额', profit: '毛利额', qty: '销量（最大单位）' };

function anLocalDate(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function anParseDate(text) {
  const d = new Date(String(text || '') + 'T00:00:00');
  return isNaN(d.getTime()) ? null : d;
}

function anMoney(value) {
  const n = Number(value) || 0;
  return '¥' + n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function anMoneyPlain(value) {
  const n = Number(value) || 0;
  return n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function anQty(value) {
  const n = Number(value) || 0;
  return n.toLocaleString('zh-CN', { maximumFractionDigits: 3 });
}

function anQtyUnit(value, unit) {
  const text = anQty(value);
  return unit ? text + ' ' + unit : text;
}

function anMaxUnit(row) {
  return {
    unit: (row && (row.max_unit || row.base_unit || row.unit)) || '',
    factor: Number((row && (row.max_factor || row.sale_factor)) || 1) || 1
  };
}

function anMixedQty(value, unit, baseUnit, factor) {
  const raw = Number(value) || 0;
  const f = Number(factor) || 1;
  const q = raw / f;
  if (f > 1 && Math.abs(q) >= 1) {
    const whole = q > 0 ? Math.floor(q + 1e-9) : Math.ceil(q - 1e-9);
    const rem = Math.round(Math.abs(raw - whole * f) * 1000) / 1000;
    if (rem > 1e-9) return anQty(whole) + ' ' + unit + ' + ' + anQty(rem) + (baseUnit ? ' ' + baseUnit : '');
  }
  if (f > 1 && Math.abs(q) < 1) return anQtyUnit(raw, baseUnit || unit);
  return anQtyUnit(q, unit);
}

function anQtyGroups(row) {
  const groups = (row && Array.isArray(row.qty_groups)) ? row.qty_groups : [];
  return groups.filter(function (g) { return Math.abs(Number(g.base) || 0) > 1e-9; });
}

function anQtyGroupsTitle(groups) {
  return groups.map(function (g) {
    return anMixedQty(g.base, g.unit, g.base_unit, g.factor) + (g.spec ? ' · ' + g.spec : '');
  }).join('\n');
}

function anMaxQty(value, row) {
  const groups = anQtyGroups(row);
  if (groups.length > 1) {
    const g = groups[0];
    return anMixedQty(value, g.unit, g.base_unit, g.factor);
  }
  const meta = anMaxUnit(row);
  const baseUnit = (row && (row.base_unit || row.unit)) || '';
  return anMixedQty(value, meta.unit, baseUnit, meta.factor);
}

function anBaseQty(value, row) {
  const meta = anMaxUnit(row);
  if (meta.factor <= 1) return '';
  return anQtyUnit(value, (row && (row.base_unit || row.unit)) || '');
}

function anMaxQtyDetail(value, row) {
  const text = anMaxQty(value, row);
  const base = anBaseQty(value, row);
  const baseUnit = (row && (row.base_unit || row.unit)) || '';
  if (!base) return text;
  return text + (baseUnit && text.indexOf(baseUnit) >= 0 ? '' : '（' + base + '）');
}

function anInt(value) {
  return (Number(value) || 0).toLocaleString('zh-CN');
}

function anPct(value) {
  const n = Number(value) || 0;
  return n.toFixed(2) + '%';
}

function anSigned(value, digits) {
  const n = Number(value) || 0;
  const text = Math.abs(n).toLocaleString('zh-CN', { minimumFractionDigits: digits === undefined ? 2 : digits, maximumFractionDigits: digits === undefined ? 2 : digits });
  return (n > 0 ? '+' : n < 0 ? '-' : '') + text;
}

function anRateText(gap) {
  if (!gap) return '—';
  if (gap.rate === null || gap.rate === undefined) return (Number(gap.diff) || 0) > 0 ? '新增' : '—';
  return (gap.rate > 0 ? '+' : '') + Number(gap.rate).toFixed(1) + '%';
}

function anDeltaClass(diff) {
  const n = Number(diff) || 0;
  return n > 0 ? 'an-delta-up' : n < 0 ? 'an-delta-down' : 'an-delta-flat';
}

function anEmptyHtml(text, sub) {
  return '<div class="an-empty"><b>' + esc(text || '暂无数据') + '</b>' + esc(sub || '调整筛选条件后再试') + '</div>';
}

/* ---------------- 初始化与筛选 ---------------- */
function initStatPage() {
  if (!$('anFrom')) return;
  if (!anOverview) {
    const now = new Date();
    $('anFrom').value = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-01';
    $('anTo').value = todayStr();
    anSyncCompare(true);
    anRenderChips();
  }
  anPopulateCategories();
  anBindOnce();
  anSyncViewVisibility();
  if (!anOverview) anLoad();
  else { anRenderAll(); anResizeCharts(); }
}

function anBindOnce() {
  if ($('anFrom').dataset.bound) return;
  ['anFrom', 'anTo'].forEach(function (id) {
    $(id).addEventListener('change', function () {
      anSyncCompare(true);
      anLoad();
    });
  });
  $('anCompareSel').addEventListener('change', function () {
    anSyncCompare(true);
    anLoad();
  });
  ['anSegment', 'anCategory', 'anProfitFilter', 'anMarket'].forEach(function (id) {
    if ($(id)) $(id).addEventListener('change', function () { anLoad(); });
  });
  if ($('anGran')) {
    $('anGran').addEventListener('change', function () {
      // 粒度切换优先用已取回的全粒度趋势，零请求即时重绘
      const gran = $('anGran').value || (anOverview && anOverview.trend && anOverview.trend.gran) || 'day';
      if (anTrends && anTrends[gran] && anOverview) {
        anOverview.trend = anTrends[gran];
        anRenderCharts();
        anRenderTables();
        return;
      }
      anLoad();
    });
  }
  $('anIncludeReturns').addEventListener('change', function () { anLoad(); });
  $('anQuick').addEventListener('click', function (event) {
    const btn = event.target.closest('[data-quick]');
    if (btn) anApplyQuick(btn.dataset.quick);
  });
  $('anViewTabs').addEventListener('click', function (event) {
    const btn = event.target.closest('[data-view]');
    if (btn) anSwitchView(btn.dataset.view);
  });
  $('anMetricTabs').addEventListener('click', function (event) {
    const btn = event.target.closest('[data-metric]');
    if (!btn) return;
    anState.metric = btn.dataset.metric;
    Array.from($('anMetricTabs').children).forEach(function (item) {
      item.classList.toggle('is-active', item === btn);
    });
    anRenderCharts();
    anRenderTables();
  });
  $('anDonutToggle').addEventListener('click', function (event) {
    const btn = event.target.closest('[data-donut]');
    if (!btn) return;
    anState.donutBy = btn.dataset.donut;
    Array.from($('anDonutToggle').children).forEach(function (item) {
      item.classList.toggle('is-active', item === btn);
    });
    anRenderCustomerDonut();
  });
  $('anCustomerSearch').addEventListener('input', anOpenCustomerMenu);
  $('anCustomerSearch').addEventListener('focus', anOpenCustomerMenu);
  $('anCustomerSearch').addEventListener('blur', function () { setTimeout(anHideCustomerMenu, 160); });
  $('anCustomerSearch').addEventListener('keydown', function (event) {
    if (event.key === 'Escape') anHideCustomerMenu();
  });
  $('anGoodsSearch').addEventListener('input', anOpenGoodsMenu);
  $('anGoodsSearch').addEventListener('focus', anOpenGoodsMenu);
  $('anGoodsSearch').addEventListener('blur', function () { setTimeout(anHideGoodsMenu, 160); });
  $('anGoodsSearch').addEventListener('keydown', function (event) {
    if (event.key === 'Escape') anHideGoodsMenu();
  });
  $('anFrom').dataset.bound = '1';
}

function anPopulateCategories() {
  const select = $('anCategory');
  if (!select) return;
  const selected = select.value;
  const values = {};
  (goodsList || []).forEach(function (g) {
    const category = (g.category || '').trim();
    if (category) values[category] = true;
  });
  const categories = Object.keys(values).sort(function (a, b) { return a.localeCompare(b, 'zh-CN'); });
  select.innerHTML = '<option value="">全部分类</option>' +
    categories.map(function (c) { return '<option value="' + esc(c) + '">' + esc(c) + '</option>'; }).join('');
  select.value = selected && values[selected] ? selected : '';
}

function anApplyQuick(type) {
  const today = new Date();
  let start = new Date(today);
  let end = new Date(today);
  if (type === 'yesterday') {
    start.setDate(start.getDate() - 1);
    end = new Date(start);
  } else if (type === 'last7') {
    start.setDate(start.getDate() - 6);
  } else if (type === 'last30') {
    start.setDate(start.getDate() - 29);
  } else if (type === 'thisMonth') {
    start = new Date(today.getFullYear(), today.getMonth(), 1);
  } else if (type === 'lastMonth') {
    start = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    end = new Date(today.getFullYear(), today.getMonth(), 0);
  }
  $('anFrom').value = anLocalDate(start);
  $('anTo').value = anLocalDate(end);
  anSyncCompare(true);
  anLoad();
}

function anSyncCompare() {
  const start = $('anFrom').value;
  const end = $('anTo').value;
  if (start && end) {
    const s = anParseDate(start);
    const e = anParseDate(end);
    const days = s && e ? Math.round((e - s) / 86400000) + 1 : 0;
    $('anPeriodDays').textContent = days ? '共 ' + days + ' 天' : '';
  }
}

function anRenderChips() {
  const goodsWrap = $('anGoodsChips');
  const customerWrap = $('anCustomerChips');
  if (goodsWrap) {
    goodsWrap.innerHTML = anGoodsIds.map(function (id) {
      return '<span class="an-chip"><b>' + esc(anGoodsLabel(id)) + '</b><button type="button" onclick="anRemoveGoods(\'' + esc(String(id)) + '\')">×</button></span>';
    }).join('');
  }
  if (customerWrap) {
    customerWrap.innerHTML = anCustomerNos.map(function (no) {
      return '<span class="an-chip"><b>' + esc(anCustomerLabel(no)) + '</b><button type="button" onclick="anRemoveCustomer(\'' + esc(String(no)) + '\')">×</button></span>';
    }).join('');
  }
}

function anGoodsLabel(id) {
  const g = (goodsList || []).find(function (item) { return String(item.id) === String(id); });
  return g ? g.code + ' ' + g.name : String(id);
}

function anCustomerLabel(no) {
  const c = (customers || []).find(function (item) { return String(item.customer_no) === String(no); });
  return c ? c.customer_no + ' ' + c.name : String(no);
}

function anHideGoodsMenu() { const m = $('anGoodsMenu'); if (m) m.classList.add('hidden'); }
function anHideCustomerMenu() { const m = $('anCustomerMenu'); if (m) m.classList.add('hidden'); }

function anOpenGoodsMenu() {
  const menu = $('anGoodsMenu');
  const input = $('anGoodsSearch');
  if (!menu || !input) return;
  const query = input.value.trim().toLowerCase();
  const matches = (goodsList || []).filter(function (g) {
    if (anGoodsIds.indexOf(String(g.id)) >= 0) return false;
    if (!query) return true;
    return [g.code, g.name, g.spec, g.category].join(' ').toLowerCase().indexOf(query) >= 0;
  }).slice(0, 30);
  menu.innerHTML = matches.length ? matches.map(function (g) {
    return '<button type="button" class="an-picker-item" onmousedown="event.preventDefault()" onclick="anPickGoods(\'' + g.id + '\')">' +
      '<b>' + esc(g.code) + '</b>' + esc(g.name) + (g.spec ? ' <span class="an-muted">' + esc(g.spec) + '</span>' : '') + '</button>';
  }).join('') : '<div class="an-picker-empty">没有匹配的商品</div>';
  menu.classList.remove('hidden');
}

function anOpenCustomerMenu() {
  const menu = $('anCustomerMenu');
  const input = $('anCustomerSearch');
  if (!menu || !input) return;
  const query = input.value.trim().toLowerCase();
  const matches = (customers || []).filter(function (c) {
    if (!query) return true;
    return [c.customer_no, c.name, c.tel, c.addr].join(' ').toLowerCase().indexOf(query) >= 0;
  }).slice(0, 30);
  menu.innerHTML = matches.length ? matches.map(function (c) {
    return '<button type="button" class="an-picker-item" onmousedown="event.preventDefault()" onclick="anPickCustomer(\'' + c.customer_no + '\')">' +
      '<b>' + esc(c.customer_no) + '</b>' + esc(c.name) + '</button>';
  }).join('') : '<div class="an-picker-empty">没有匹配的客户</div>';
  menu.classList.remove('hidden');
}

function anPickGoods(id) {
  const value = String(id);
  if (anGoodsIds.indexOf(value) < 0) anGoodsIds.push(value);
  $('anGoodsSearch').value = '';
  anHideGoodsMenu();
  anRenderChips();
  anLoad();
}

function anRemoveGoods(id) {
  anGoodsIds = anGoodsIds.filter(function (value) { return value !== String(id); });
  anRenderChips();
  anLoad();
}

function anPickCustomer(no) {
  anCustomerNos = [String(no)];
  $('anCustomerSearch').value = '';
  anHideCustomerMenu();
  anRenderChips();
  anLoad();
}

function anRemoveCustomer(no) {
  anCustomerNos = anCustomerNos.filter(function (value) { return value !== String(no); });
  anRenderChips();
  anLoad();
}

function anReset() {
  const now = new Date();
  $('anFrom').value = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-01';
  $('anTo').value = todayStr();
  $('anCompareSel').value = 'none';
  $('anSegment').value = 'all';
  $('anCategory').value = '';
  $('anIncludeReturns').checked = true;
  $('anProfitFilter').value = 'all';
  if ($('anGran')) $('anGran').value = '';
  if ($('anMarket')) $('anMarket').value = 'all';
  $('anGoodsSearch').value = '';
  $('anCustomerSearch').value = '';
  anGoodsIds = [];
  anCustomerNos = [];
  anState.view = 'customer';
  anState.metric = 'turnover';
  anState.focusCustomer = 0;
  anState.focusGoods = 0;
  anState.donutBy = 'goods';
  anState.jumpFrom = null;
  anState.keepJump = false;
  anOverview = null;
  anTrends = null;
  anCustomer = null;
  anGoods = null;
  anRenderChips();
  anSyncViewVisibility();
  anSyncCompare(true);
  anLoad();
}

/* ---------------- 请求 ---------------- */
function anCompareMode() {
  const sel = $('anCompareSel');
  return sel ? sel.value : 'none';
}

function anBaseQuery(extra) {
  const params = {
    date_from: $('anFrom').value,
    date_to: $('anTo').value,
    compare: anCompareMode() === 'none' ? 'false' : 'true',
    compare_mode: anCompareMode() === 'prev' ? 'prev' : 'yoy',
    customer_ids: anCustomerNos.join(','),
    segment: $('anSegment').value,
    goods_ids: anGoodsIds.join(','),
    category: $('anCategory').value,
    include_returns: $('anIncludeReturns').checked ? 'true' : 'false',
    profit_filter: $('anProfitFilter').value,
    market: $('anMarket') ? $('anMarket').value : 'all'
  };
  const gran = $('anGran') ? $('anGran').value : '';
  if (gran) params.gran = gran;
  if (extra) Object.keys(extra).forEach(function (key) {
    if (extra[key] !== undefined && extra[key] !== null && extra[key] !== '') params[key] = extra[key];
  });
  return buildQuery(params);
}

/* 首屏只算“概览/趋势/市场/品类”，排行·矩阵·组合等重段放到空闲再补（首屏小、快） */
const AN_FAST_SECTIONS = 'totals,trend,trends,zones,category_rank';
const AN_HEAVY_SECTIONS = 'customer_rank,goods_rank,matrix,top_pairs,negative';

function anFillHeavyPlaceholders() {
  if (!anOverview) return;
  if (!anOverview.customer_rank) anOverview.customer_rank = [];
  if (!anOverview.goods_rank) anOverview.goods_rank = [];
  if (!anOverview.top_pairs) anOverview.top_pairs = [];
  if (!anOverview.matrix) anOverview.matrix = { customers: [], goods: [], cells: [] };
  if (anOverview.negative_pairs === undefined) anOverview.negative_pairs = 0;
  if (anOverview.negative_turnover === undefined) anOverview.negative_turnover = 0;
}

async function anLoadHeavy(seq) {
  let rest = null;
  try {
    rest = await api('/analytics/overview?' + anBaseQuery({ all_grans: '0', sections: AN_HEAVY_SECTIONS }));
  } catch (err) {
    return;
  }
  if (seq !== anRequestSeq || !anOverview) return;
  Object.keys(rest).forEach(function (key) {
    if (key !== 'meta') anOverview[key] = rest[key];
  });
  anFillHeavyPlaceholders();
  anResolveFocus();
  if (anState.view === 'customer' && !anCustomer) await anLoadCustomer();
  if (anState.view === 'goods' && !anGoods) await anLoadGoods();
  anRenderAll();
  const tot2 = anOverview.totals && anOverview.totals.current;
  if (tot2) {
    $('anFilterStatus').textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) +
      ' · ' + anInt(tot2.customers) + ' 个客户 / ' + anInt(tot2.goods) + ' 个商品';
  }
}

async function anLoad() {
  if (!anOverview && !$('anFrom').value) return;
  const seq = ++anRequestSeq;
  anCustomerSeq++;
  anGoodsSeq++;
  if (!anState.keepJump) anState.jumpFrom = null;
  anState.keepJump = false;
  anCustomer = null;
  anGoods = null;
  anState.loading = true;
  $('anFilterStatus').textContent = '正在计算…';
  try {
    const data = await api('/analytics/overview?' + anBaseQuery({ all_grans: '1', sections: AN_FAST_SECTIONS }));
    if (seq !== anRequestSeq) return;
    anOverview = data;
    anTrends = data.trends && Object.keys(data.trends).length ? data.trends : null;
    anFillHeavyPlaceholders();
    anState.loading = false;
    anRenderAll();
    const tot = data.totals && data.totals.current;
    $('anFilterStatus').textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) +
      (tot ? ' · ' + anInt(tot.customers) + ' 个客户 / ' + anInt(tot.goods) + ' 个商品' : '') + ' · 明细加载中…';
    anLoadHeavy(seq);
  } catch (err) {
    anState.loading = false;
    $('anFilterStatus').textContent = err.message;
    toast(err.message, 'err');
  }
}

function anResolveFocus() {
  const cr = (anOverview && anOverview.customer_rank) || [];
  const gr = (anOverview && anOverview.goods_rank) || [];
  if (anState.focusCustomer === -1 && cr.some(function (row) { return Number(row.id) === 0; })) {
    // 明确锁定散客
  } else if (!cr.some(function (row) { return Number(row.id) === Number(anState.focusCustomer); })) {
    anState.focusCustomer = cr.length ? Number(cr[0].id) : 0;
  }
  if (!gr.some(function (row) { return Number(row.id) === Number(anState.focusGoods); })) {
    anState.focusGoods = gr.length ? Number(gr[0].id) : 0;
  }
}

async function anLoadCustomer() {
  const seq = ++anCustomerSeq;
  try {
    const data = await api('/analytics/customer?' + anBaseQuery({ customer_no: anState.focusCustomer || 0 }));
    if (seq !== anCustomerSeq) return;
    anCustomer = data;
    if (data.meta && data.meta.focus_id) anState.focusCustomer = Number(data.meta.focus_id);
  } catch (err) {
    anCustomer = null;
    toast(err.message, 'err');
  }
}

async function anLoadGoods() {
  const seq = ++anGoodsSeq;
  try {
    const data = await api('/analytics/goods?' + anBaseQuery({ goods_id: anState.focusGoods || 0 }));
    if (seq !== anGoodsSeq) return;
    anGoods = data;
    if (data.meta && data.meta.focus_id) anState.focusGoods = Number(data.meta.focus_id);
  } catch (err) {
    anGoods = null;
    toast(err.message, 'err');
  }
}

async function anSwitchView(view) {
  if (view === anState.view) return;
  anState.view = view;
  anSyncViewVisibility();
  if (view === 'customer' && !anCustomer) await anLoadCustomer();
  if (view === 'goods' && !anGoods) await anLoadGoods();
  anRenderAll();
  anResizeCharts();
}

function anSyncViewVisibility() {
  ['rank', 'customer', 'goods', 'cross'].forEach(function (view) {
    const el = $('anView' + view.charAt(0).toUpperCase() + view.slice(1));
    if (el) el.classList.toggle('hidden', anState.view !== view);
    const btn = $('anViewTabs') && $('anViewTabs').querySelector('[data-view="' + view + '"]');
    if (btn) btn.classList.toggle('is-active', anState.view === view);
  });
  const metricBtn = $('anMetricTabs') && $('anMetricTabs').querySelector('[data-metric="' + anState.metric + '"]');
  if (metricBtn) {
    Array.from($('anMetricTabs').children).forEach(function (item) { item.classList.toggle('is-active', item === metricBtn); });
  }
}

/* ---------------- 渲染 ---------------- */
function anRenderAll() {
  anRenderKpis();
  anRenderZoneCompare();
  anRenderPeriod();
  if (anState.view === 'rank') {
    anRenderRankChart();
    anRenderRankTable();
  } else if (anState.view === 'customer') {
    anRenderCustomerFocus();
    anRenderCustomerDonut();
    anRenderCustomerTrend();
    anRenderCustomerRank();
    anRenderCustomerTable();
  } else if (anState.view === 'goods') {
    anRenderGoodsFocus();
    anRenderGoodsDonut();
    anRenderGoodsTrend();
    anRenderGoodsRank();
    anRenderGoodsTable();
  } else {
    anRenderHeatmap();
    anRenderCategoryChart();
    anRenderCrossTable();
  }
  anResizeCharts();
}

function anPickZone(zone) {
  const sel = $('anMarket');
  if (!sel) return;
  sel.value = zone;
  anLoad();
}

function anZoneRate(gap) {
  if (!gap || gap.rate === null || gap.rate === undefined) return '';
  const up = gap.rate >= 0;
  return ' <span class="' + (up ? 'text-green-600' : 'text-red-500') + ' text-xs">' +
    (up ? '↑' : '↓') + Math.abs(gap.rate).toFixed(1) + '%</span>';
}

function anRenderZoneCompare() {
  const box = $('anZoneCompare');
  if (!box) return;
  const zones = (anOverview && anOverview.zones) || [];
  if (!zones.length) { box.innerHTML = ''; return; }
  const compare = !!(anOverview.meta && anOverview.meta.compare_enabled);
  const active = $('anMarket') ? $('anMarket').value : 'all';
  const colorOf = { in: '#16a34a', out: '#f97316', none: '#94a3b8' };
  const rows = zones.map(function (z) {
    const cur = z.current || {};
    const cls = active === z.zone ? ' is-active' : '';
    return '<tr class="an-zone-row' + cls + '" onclick="anPickZone(\'' + z.zone + '\')" title="点击只看这一段">' +
      '<td class="an-zone-name"><i style="background:' + (colorOf[z.zone] || '#94a3b8') + '"></i>' + z.label + '</td>' +
      '<td class="text-right font-medium">￥' + money(cur.turnover) + (compare ? anZoneRate(z.turnover) : '') + '</td>' +
      '<td class="text-right">' + Number(z.share || 0).toFixed(1) + '%</td>' +
      '<td class="text-right">￥' + money(cur.cost) + '</td>' +
      '<td class="text-right">￥' + money(cur.profit) + '</td>' +
      '<td class="text-right">' + Number(cur.margin || 0).toFixed(2) + '%</td>' +
      '<td class="text-right">' + anInt(cur.orders) + '</td>' +
      '<td class="text-right">' + anInt(z.customers) + '</td>' +
      '<td class="text-right">￥' + money(cur.avg_order) + '</td>' +
      '</tr>';
  }).join('');
  const unknown = zones.filter(function (z) { return z.zone === 'none'; })[0];
  const tip = unknown && Number(unknown.current && unknown.current.turnover || 0) > 0
    ? '<span class="an-zone-tip">未标注客户还有营业额，去「客户管理」按市场归属标记后对比才准</span>' : '';
  box.innerHTML = '<div class="an-zone-head"><b>市场内外对比</b>' + tip +
    (active !== 'all' ? '<button type="button" class="an-zone-clear" onclick="anPickZone(\'all\')">显示全部市场</button>' : '') +
    '</div>' +
    '<table class="an-zone-table"><thead><tr>' +
    '<th>市场</th><th class="text-right">销售额</th><th class="text-right">占比</th><th class="text-right">成本</th>' +
    '<th class="text-right">毛利</th><th class="text-right">毛利率</th><th class="text-right">订单</th>' +
    '<th class="text-right">客户数</th><th class="text-right">客单价</th>' +
    '</tr></thead><tbody>' + rows + '</tbody></table>';
}

function anRenderPeriod() {
  const meta = anOverview && anOverview.meta;  if (!meta) { $('anPeriodLabel').textContent = ''; return; }
  let text = meta.from + ' ~ ' + meta.to;
  if (meta.compare_enabled) text += '　对比 ' + meta.compare_from + ' ~ ' + meta.compare_to;
  $('anPeriodLabel').textContent = text;
}

function anViewTotals() {
  if (anState.view === 'customer' && anCustomer) return anCustomer.totals;
  if (anState.view === 'goods' && anGoods) return anGoods.totals;
  return anOverview ? anOverview.totals : null;
}

function anKpiCard(label, key, totals, type, color, unit, baseUnit, factor) {
  if (!totals) return '';
  const compare = !!(anOverview && anOverview.meta.compare_enabled);
  const cur = totals.current || {};
  const old = totals.compare || {};
  const gap = totals[key] || { diff: 0, rate: null };
  const f = Number(factor) || 1;
  const qtyValue = function (value) { return anQtyUnit((Number(value) || 0) / f, unit); };
  const value = type === 'money' ? anMoney(cur[key]) :
    type === 'qty' ? qtyValue(cur[key]) :
    type === 'pct' ? anPct(cur[key]) : anInt(cur[key]);
  const oldText = type === 'money' ? anMoney(old[key]) :
    type === 'qty' ? qtyValue(old[key]) :
    type === 'pct' ? anPct(old[key]) : anInt(old[key]);
  const diffText = type === 'money' ? anMoney(gap.diff) :
    type === 'qty' ? qtyValue(gap.diff) :
    type === 'pct' ? (Number(gap.diff) > 0 ? '+' : '') + Number(gap.diff).toFixed(2) + 'pp' :
    (Number(gap.diff) > 0 ? '+' : '') + anInt(gap.diff);
  const alt = type === 'qty' && f > 1 ? '基础 ' + anQtyUnit(cur[key], baseUnit) : '';
  return '<div class="an-kpi" style="--k-color:' + color + '">' +
    '<div class="an-kpi-label"><i></i>' + esc(label) + '</div>' +
    '<div class="an-kpi-value">' + value + '</div>' +
    (alt ? '<div class="an-kpi-alt">' + alt + '</div>' : '') +
    (compare ? '<div class="an-kpi-compare">对比 ' + oldText + '</div>' +
    '<div class="an-kpi-delta ' + anDeltaClass(gap.diff) + '">' + diffText + '<span class="rate">' + anRateText(gap) + '</span></div>' : '') +
    '</div>';
}

function anRenderKpis() {
  const totals = anViewTotals();
  if (!totals) { $('anKpis').innerHTML = ''; return; }
  let cards = [];
  if (anState.view === 'customer') {
    cards = [
      ['消费额', 'turnover', 'money', '#2f6fed'], ['成本', 'cost', 'money', '#f08a24'],
      ['毛利', 'profit', 'money', '#0e9e9a'], ['毛利率', 'margin', 'pct', '#7c5cff'],
      ['订单数', 'orders', 'int', '#52657f'], ['客单价', 'avg_order', 'money', '#dc3545'],
      ['销量·基础单位合计', 'qty', 'qty', '#14a3c7']
    ];
  } else if (anState.view === 'goods') {
    cards = [
      ['销售额', 'turnover', 'money', '#2f6fed'], ['成本', 'cost', 'money', '#f08a24'],
      ['毛利', 'profit', 'money', '#0e9e9a'], ['毛利率', 'margin', 'pct', '#7c5cff'],
      ['销量（最大单位）', 'qty', 'qty', '#14a3c7'], ['订单数', 'orders', 'int', '#52657f'],
      ['客单价', 'avg_order', 'money', '#dc3545']
    ];
  } else {
    cards = [
      ['营业额', 'turnover', 'money', '#2f6fed'], ['成本', 'cost', 'money', '#f08a24'],
      ['毛利', 'profit', 'money', '#0e9e9a'], ['毛利率', 'margin', 'pct', '#7c5cff'],
      ['订单数', 'orders', 'int', '#52657f'], ['客单价', 'avg_order', 'money', '#dc3545'],
      ['销量·基础单位合计', 'qty', 'qty', '#14a3c7']
    ];
  }
  $('anKpis').innerHTML = cards.map(function (item) {
    const meta = anState.view === 'goods' && anGoods && anGoods.meta ? anGoods.meta : {};
    return anKpiCard(item[0], item[1], totals, item[2], item[3], meta.max_unit, meta.base_unit, meta.max_factor);
  }).join('');
}

function anCustomerFocusData() {
  return anCustomer || null;
}

function anRenderCustomerFocus() {
  const data = anCustomer;
  const wrap = $('anCustomerFocus');
  if (!data) { wrap.innerHTML = anEmptyHtml('暂无客户数据'); return; }
  const meta = data.meta || {};
  const total = data.totals.current || {};
  const name = meta.focus_name || '客户';
  const top = (data.top_goods || []).map(function (row) {
    return '<span class="an-focus-chip" title="' + esc(row.name) + '">★ ' + esc(row.name) + '</span>';
  }).join('');
  const jump = anState.jumpFrom && anState.jumpFrom.type === 'goods'
    ? '<div class="an-focus-sub">来源商品：' + esc(anState.jumpFrom.name) + ' · 该客户在该商品占 ' + anPct(anState.jumpFrom.share) + '</div>'
    : '';
  wrap.innerHTML = '<div class="an-focus-avatar">' + esc(String(name).slice(0, 1)) + '</div>' +
    '<div class="an-focus-main"><div class="an-focus-name">' + esc(name) +
      '<span class="tag">' + esc(meta.focus_segment || '') + '</span>' +
      (top ? '<span class="an-focus-top"><span class="star">★</span>' + top + '</span>' : '') + '</div>' +
      '<div class="an-focus-sub">客户消费占筛选范围 ' + anPct(data.share) + ' · 本期 ' + anInt(total.orders) + ' 单' +
      (data.negative_count ? '<span class="an-focus-warning">负毛利商品 ' + data.negative_count + ' 个</span>' : '') + '</div>' + jump +
    '</div>' +
    '<div class="an-focus-stats"><div><strong>' + anMoney(total.turnover) + '</strong><span>消费额</span></div>' +
      '<div><strong>' + anMoney(total.profit) + '</strong><span>毛利</span></div></div>' +
    '<button type="button" class="an-focus-jump" onclick="anOpenLines({customerNo:anState.focusCustomer,title:\'客户全部流水\'})">全部流水</button>';
}

function anRenderGoodsFocus() {
  const data = anGoods;
  const wrap = $('anGoodsFocus');
  if (!data) { wrap.innerHTML = anEmptyHtml('暂无商品数据'); return; }
  const meta = data.meta || {};
  const total = data.totals.current || {};
  const name = meta.focus_name || (meta.name || '商品');
  const top = (data.top_customers || []).map(function (row) {
    return '<span class="an-focus-chip" title="' + esc(row.name) + '">★ ' + esc(row.name) + '</span>';
  }).join('');
  const jump = anState.jumpFrom && anState.jumpFrom.type === 'customer'
    ? '<div class="an-focus-sub">来源客户：' + esc(anState.jumpFrom.name) + ' · 该客户在该商品占 ' + anPct(anState.jumpFrom.share) + '</div>'
    : '';
  wrap.innerHTML = '<div class="an-focus-avatar">' + esc(String(name).slice(0, 1)) + '</div>' +
    '<div class="an-focus-main"><div class="an-focus-name">' + esc(name) +
      '<span class="tag">' + esc(meta.category || meta.focus_category || '') + '</span>' +
      (top ? '<span class="an-focus-top"><span class="star">★</span>' + top + '</span>' : '') + '</div>' +
      '<div class="an-focus-sub">' + esc(meta.code || '') + (meta.spec ? ' · ' + esc(meta.spec) : '') +
      ' · 商品销售占筛选范围 ' + anPct(data.share) +
      (data.negative_count ? '<span class="an-focus-warning">负毛利客户 ' + data.negative_count + ' 个</span>' : '') + '</div>' + jump +
    '</div>' +
    '<div class="an-focus-stats"><div><strong>' + anMoney(total.turnover) + '</strong><span>销售额</span></div>' +
      '<div><strong>' + anMaxQty(total.qty, meta) + '</strong><span>销量</span>' +
        (anBaseQty(total.qty, meta) ?
          '<em class="an-qty-alt">' + anBaseQty(total.qty, meta) + '</em>' : '') +
      '</div></div>' +
    '<button type="button" class="an-focus-jump" onclick="anOpenLines({goodsId:anState.focusGoods,title:\'商品全部流水\'})">全部流水</button>';
}

/* ---------------- 图表工具 ---------------- */
function anChart(id) {
  if (!window.echarts) return null;
  const el = document.getElementById(id);
  if (!el) return null;
  if (!anCharts[id]) {
    anCharts[id] = echarts.init(el);
    el.dataset.anChart = '1';
  }
  return anCharts[id];
}

function anPlaceholder(id, text) {
  const chart = anChart(id);
  if (!chart) return;
  chart.clear();
  chart.setOption({
    title: {
      text: text || '暂无数据',
      left: 'center',
      top: '45%',
      textStyle: { color: '#98a5b7', fontSize: 12, fontWeight: 500 }
    }
  }, true);
}

function anResizeCharts() {
  Object.keys(anCharts).forEach(function (id) {
    try {
      const el = document.getElementById(id);
      if (el && el.offsetParent) anCharts[id].resize();
    } catch (e) {}
  });
}

function anChartGrid() {
  return { left: 10, right: 22, top: 24, bottom: 10, containLabel: true };
}

function anMoneyAxis(value) {
  const n = Number(value) || 0;
  if (Math.abs(n) >= 10000) return (n / 10000).toFixed(1) + '万';
  return n.toFixed(0);
}

function anMetricValue(item) {
  return Number((item || {})[anState.metric]) || 0;
}

function anMetricFormat(value) {
  if (anState.metric === 'qty') return anQty(value);
  return anMoney(value);
}

/* ---------------- 环形图 ---------------- */
function anDonutRows(rows, type) {
  const source = (rows || []).filter(function (row) {
    return Number(row.current && row.current.turnover) || Number(row.compare && row.compare.turnover);
  });
  const sorted = source.slice().sort(function (a, b) {
    const av = Math.max(Number(a.current.turnover) || 0, Number(a.compare && a.compare.turnover) || 0);
    const bv = Math.max(Number(b.current.turnover) || 0, Number(b.compare && b.compare.turnover) || 0);
    return bv - av;
  });
  const top = sorted.slice(0, 10);
  const others = sorted.slice(10);
  const result = top.map(function (row) {
    return {
      name: row.name || '未命名',
      id: row.id,
      type: type,
      turnover: Number(row.current.turnover) || 0,
      compare: Number((row.compare || {}).turnover) || 0,
      profit: Number(row.current.profit) || 0,
      margin: Number(row.current.margin) || 0
    };
  });
  if (others.length) {
    result.push({
      name: '其他 ' + others.length + ' 项',
      id: null,
      type: type,
      turnover: others.reduce(function (sum, row) { return sum + (Number(row.current.turnover) || 0); }, 0),
      compare: others.reduce(function (sum, row) { return sum + (Number((row.compare || {}).turnover) || 0); }, 0),
      profit: others.reduce(function (sum, row) { return sum + (Number(row.current.profit) || 0); }, 0),
      margin: 0
    });
  }
  return result;
}

function anDonutOption(rows, type) {
  const compare = !!(anOverview && anOverview.meta.compare_enabled);
  const curData = anDonutRows(rows, type);
  const oldData = curData.map(function (row) {
    return { name: row.name, id: row.id, type: type, value: row.compare, margin: 0 };
  });
  if (!curData.length) return null;
  const total = curData.reduce(function (s, r) { return s + r.turnover; }, 0);
  const oldTotal = oldData.reduce(function (s, r) { return s + r.value; }, 0);
  const oldEmpty = compare && oldTotal <= 0;
  const series = [{
    name: '本期',
    type: 'pie',
    radius: compare ? ['34%', '56%'] : ['39%', '64%'],
    center: compare ? ['26%', '54%'] : ['50%', '53%'],
    avoidLabelOverlap: true,
    itemStyle: { borderColor: '#fff', borderWidth: 2, borderRadius: 4 },
    label: { show: true, formatter: function (p) { return p.percent >= 6 ? p.name + '\n' + p.percent.toFixed(0) + '%' : ''; }, fontSize: 9, color: '#40516a', lineHeight: 14 },
    labelLine: { length: 8, length2: 8, lineStyle: { color: '#c8d4e5' } },
    emphasis: { scale: true, scaleSize: 5, itemStyle: { shadowBlur: 12, shadowColor: 'rgba(30,60,110,.18)' } },
    data: curData.map(function (row, index) {
      return {
        name: row.name,
        value: row.turnover,
        id: row.id,
        type: type,
        margin: row.margin,
        itemStyle: { color: AN_COLORS[index % AN_COLORS.length] }
      };
    })
  }];
  if (compare) {
    series.push({
      name: '对比期',
      type: 'pie',
      radius: ['34%', '56%'],
      center: ['74%', '54%'],
      itemStyle: { borderColor: '#fff', borderWidth: 2, borderRadius: 4 },
      label: { show: true, formatter: function (p) { return p.percent >= 8 ? p.percent.toFixed(0) + '%' : ''; }, fontSize: 9, color: '#7b8ca2' },
      labelLine: { length: 5, length2: 5, lineStyle: { color: '#d8e0ec' } },
      data: oldEmpty ? [{
        name: '暂无数据', value: 1, empty: true,
        itemStyle: { color: '#edf1f7' }, label: { show: false }, labelLine: { show: false }
      }] : curData.map(function (row, index) {
        return { name: row.name, value: row.compare, id: row.id, type: type, itemStyle: { color: AN_COLORS[index % AN_COLORS.length], opacity: .82 } };
      })
    });
  }
  return {
    color: AN_COLORS,
    tooltip: {
      trigger: 'item',
      backgroundColor: 'rgba(18,35,63,.94)',
      borderWidth: 0,
      textStyle: { color: '#fff', fontSize: 11 },
      formatter: function (p) {
        const row = p.data;
        if (row.empty) return '对比期暂无数据';
        const totalValue = p.seriesName === '对比期' ? oldTotal : total;
        const pct = totalValue ? (Number(row.value) / totalValue * 100) : 0;
        return '<b>' + esc(row.name) + '</b><br/>' +
          (p.seriesName === '对比期' ? '对比期金额 ' : '本期金额 ') + anMoney(row.value) +
          (row.type === 'goods' ? '<br/>毛利率 ' + anPct(row.margin) : '') +
          '<br/>占比 ' + pct.toFixed(2) + '%';
      }
    },
    graphic: compare ? [
      { type: 'text', left: '26%', top: 3, style: { text: '本期', fill: '#21324d', fontSize: 10, fontWeight: 700, textAlign: 'center' } },
      { type: 'text', left: '74%', top: 3, style: { text: '对比期', fill: '#8392a7', fontSize: 10, fontWeight: 600, textAlign: 'center' } }
    ].concat(oldEmpty ? [{ type: 'text', left: '74%', top: '52%', style: { text: '无数据', fill: '#a5b2c4', fontSize: 10, textAlign: 'center' } }] : []) : [],
    series: series
  };
}

function anBindDonutClick(id, mode) {
  const chart = anChart(id);
  if (!chart) return;
  chart.off('click');
  chart.on('click', function (params) {
    const data = params.data || {};
    if (!data.id) {
      if (mode === 'customer' && data.type === 'category' && data.name) {
        const name = String(data.name).replace(/^其他 .*/, '');
        if (name) {
          $('anCategory').value = name;
          anLoad();
        }
      }
      return;
    }
    if (mode === 'customer') {
      if (data.type === 'goods') anJumpToGoods(data.id, data.name);
      else if (data.type === 'category') {
        $('anCategory').value = data.name;
        anLoad();
      }
    } else if (mode === 'goods') {
      anJumpToCustomer(data.id, data.name);
    }
  });
}

function anRenderCustomerDonut() {
  const data = anCustomer;
  if (!data) return anPlaceholder('anCustomerDonut');
  const rows = anState.donutBy === 'category' ? (data.category_breakdown || []) : (data.goods_breakdown || []);
  const option = anDonutOption(rows, anState.donutBy === 'category' ? 'category' : 'goods');
  if (!option) return anPlaceholder('anCustomerDonut', '所选周期暂无消费');
  const chart = anChart('anCustomerDonut');
  if (!chart) return;
  chart.setOption(option, true);
  anBindDonutClick('anCustomerDonut', 'customer');
}

function anRenderGoodsDonut() {
  const data = anGoods;
  if (!data) return anPlaceholder('anGoodsDonut');
  const option = anDonutOption(data.customer_breakdown || [], 'customer');
  if (!option) return anPlaceholder('anGoodsDonut', '所选周期暂无销售');
  const chart = anChart('anGoodsDonut');
  if (!chart) return;
  chart.setOption(option, true);
  anBindDonutClick('anGoodsDonut', 'goods');
}

/* ---------------- 趋势图 ---------------- */
function anTrendQtyText(value, meta) {
  const f = Number(meta.max_factor) || 1;
  const unit = meta.max_unit || '';
  return anQty((Number(value) || 0) / f) + (unit ? ' ' + unit : '');
}

function anTrendValueText(value, metric, meta) {
  return metric === 'qty' ? anTrendQtyText(value, meta) : anMoney(value);
}

function anTrendRate(cur, old) {
  if (!Number(old)) return Number(cur) ? '新增' : '—';
  const rate = (Number(cur) - Number(old)) / Math.abs(Number(old)) * 100;
  return (rate > 0 ? '+' : '') + rate.toFixed(1) + '%';
}

function anTrendArrow(diff) {
  if (Number(diff) > 0) return ' ↑';
  if (Number(diff) < 0) return ' ↓';
  return '';
}

function anTrendSum(list, metric) {
  return (list || []).reduce(function (sum, row) {
    return sum + (Number(row && row[metric]) || 0);
  }, 0);
}

/* 趋势卡顶部概览：本期合计 / 对比合计 / 差额 / 增速
   对比合计优先取 totals.compare（上期整段的权威数字）。
   环比 + 日粒度时趋势点是“今天比昨天”，把逐点相加得到的是错的口径，
   不能拿它当“环比期合计”（曾出现本期 3 万、环比期 36 万的假差额）。 */
function anTrendStripHtml(trend, meta, totals) {
  const metric = anState.metric;
  const compare = !!(trend && trend.compare && trend.compare.length);
  const hasTotals = !!(totals && totals.current);
  const tcur = hasTotals ? Number(totals.current[metric]) : NaN;
  const tcmp = hasTotals && totals.compare ? Number(totals.compare[metric]) : NaN;
  const cur = isFinite(tcur) ? tcur : anTrendSum(trend && trend.current, metric);
  const old = compare && isFinite(tcmp) ? tcmp : anTrendSum(trend && trend.compare, metric);
  const diff = cur - old;
  const modeLabel = trend && trend.compare_mode === 'prev' ? '环比' : '同比';
  const items = [
    '<span class="an-trend-sum-item"><i>本期合计</i><b>' + esc(anTrendValueText(cur, metric, meta || {})) + '</b></span>'
  ];
  if (compare) {
    items.push('<span class="an-trend-sum-item"><i>' + modeLabel + '期合计</i><b>' + esc(anTrendValueText(old, metric, meta || {})) + '</b></span>');
    items.push('<span class="an-trend-sum-item ' + anDeltaClass(diff) + '"><i>差额</i><b>' +
      esc((diff > 0 ? '+' : diff < 0 ? '-' : '') + anTrendValueText(Math.abs(diff), metric, meta || {}) + anTrendArrow(diff)) + '</b></span>');
    items.push('<span class="an-trend-sum-item ' + anDeltaClass(diff) + '"><i>' + modeLabel + '增速</i><b>' +
      esc(anTrendRate(cur, old)) + '</b></span>');
  } else {
    const avg = trend && trend.current && trend.current.length ? cur / trend.current.length : 0;
    items.push('<span class="an-trend-sum-item"><i>期均</i><b>' + esc(anTrendValueText(avg, metric, meta || {})) + '</b></span>');
  }
  return items.join('');
}

function anTrendTooltipHtml(index, labels, current, old, compare, metric, meta) {
  const row = current[index] || {};
  const cmp = old[index] || {};
  let text = '<div style="font-weight:700;margin-bottom:4px">' + esc(labels[index] || '') + '</div>';
  text += '<div>本期 <b>' + esc(anTrendValueText(row[metric], metric, meta)) + '</b></div>';
  if (compare && cmp.label) {
    const diff = (Number(row[metric]) || 0) - (Number(cmp[metric]) || 0);
    const color = diff > 0 ? '#ff8f8f' : diff < 0 ? '#63e0a4' : '#cfd8e6';
    text += '<div>对比 ' + esc(cmp.label) + ' ' + esc(anTrendValueText(cmp[metric], metric, meta)) + '</div>';
    text += '<div style="margin-top:4px">差额 <span style="color:' + color + '">' +
      esc((diff > 0 ? '+' : diff < 0 ? '-' : '') + anTrendValueText(Math.abs(diff), metric, meta) + anTrendArrow(diff)) +
      '</span></div>';
    text += '<div>增速 <span style="color:' + color + '">' + esc(anTrendRate(row[metric], cmp[metric])) + '</span></div>';
  }
  return text;
}

function anTrendOption(trend, meta) {
  meta = meta || {};
  const compare = !!(trend && trend.compare && trend.compare.length);
  const current = (trend && trend.current) || [];
  const old = (trend && trend.compare) || [];
  const labels = current.length ? current.map(function (r) { return r.label; }) : old.map(function (r) { return r.label; });
  if (!labels.length) return null;
  const metric = anState.metric;
  const f = metric === 'qty' ? (Number(meta.max_factor) || 1) : 1;
  const curValues = labels.map(function (_, index) { return current[index] ? (Number(current[index][metric]) || 0) / f : null; });
  const oldValues = labels.map(function (_, index) { return old[index] && old[index].label ? (Number(old[index][metric]) || 0) / f : null; });
  const compareLabel = trend && trend.compare_mode === 'prev' ? '环比' : '同比';
  const dense = labels.length > 12;
  return {
    animationDuration: 420,
    tooltip: {
      trigger: 'axis',
      backgroundColor: 'rgba(18,35,63,.95)',
      borderWidth: 0,
      padding: [8, 10],
      textStyle: { color: '#fff', fontSize: 11, lineHeight: 17 },
      axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(47,111,237,.07)' } },
      formatter: function (params) {
        const index = params[0] ? params[0].dataIndex : 0;
        return anTrendTooltipHtml(index, labels, current, old, compare, metric, meta);
      }
    },
    legend: compare ? {
      top: 0, right: 8, itemWidth: 12, itemHeight: 8, itemGap: 14,
      textStyle: { fontSize: 10, color: '#61728a' },
      data: ['本期', compareLabel]
    } : undefined,
    grid: { left: 12, right: 22, top: compare ? 34 : 20, bottom: dense ? 46 : 26, containLabel: true },
    xAxis: {
      type: 'category',
      data: labels,
      axisLine: { lineStyle: { color: '#dfe6f0' } },
      axisTick: { show: false },
      axisLabel: {
        color: '#8a98ab', fontSize: 9,
        interval: dense ? 'auto' : 0,
        rotate: labels.length > 14 ? 40 : 0,
        hideOverlap: true
      }
    },
    yAxis: {
      type: 'value',
      splitLine: { lineStyle: { color: '#eff3f8' } },
      axisLabel: { color: '#8a98ab', fontSize: 9, formatter: metric === 'qty' ? anQty : anMoneyAxis }
    },
    series: [
      {
        name: '本期',
        type: 'bar',
        barMaxWidth: 26,
        barCategoryGap: '35%',
        itemStyle: {
          borderRadius: [3, 3, 0, 0],
          color: {
            type: 'linear', x: 0, y: 0, x2: 0, y2: 1,
            colorStops: [{ offset: 0, color: '#5b8ff0' }, { offset: 1, color: '#cfe0ff' }]
          }
        },
        emphasis: { itemStyle: { color: '#2f6fed' } },
        label: anState.trendLabels && labels.length <= 40 ? {
          show: true,
          position: 'top',
          distance: 2,
          color: '#5b708b',
          fontSize: 9,
          formatter: function (p) {
            const v = Number(p.value) || 0;
            return metric === 'qty' ? anQty(v) : anMoneyAxis(v);
          }
        } : { show: false },
        data: curValues,
        markLine: labels.length >= 3 ? {
          silent: true, symbol: 'none',
          lineStyle: { type: 'dashed', color: '#c3ccda', width: 1 },
          label: {
            color: '#8a98ab', fontSize: 9, position: 'insideEndTop',
            formatter: function () { return '均值 ' + anTrendValueText(anTrendSum(current, metric) / (current.length || 1), metric, meta); }
          },
          data: [{ type: 'average' }]
        } : undefined
      }
    ].concat(compare ? [{
      name: compareLabel,
      type: 'line',
      smooth: false,
      symbol: 'circle',
      symbolSize: labels.length > 20 ? 0 : 5,
      showSymbol: labels.length <= 20,
      connectNulls: false,
      lineStyle: { width: 1.8, type: 'dashed', color: AN_COLORS[2] },
      itemStyle: { color: AN_COLORS[2], borderColor: '#fff', borderWidth: 1 },
      data: oldValues,
      z: 6
    }] : [])
  };
}

function anBindTrendClick(id, trend) {
  const chart = anChart(id);
  if (!chart) return;
  chart.off('click');
  chart.on('click', function (params) {
    if (params.seriesName !== '本期') return;
    const current = (trend && trend.current) || [];
    const row = current[params.dataIndex];
    if (!row) return;
    let from = row.key;
    let to = row.key;
    if (trend.gran === 'week') {
      to = anLocalDate(new Date(anParseDate(from).getTime() + 6 * 86400000));
    } else if (trend.gran === 'month') {
      const s = anParseDate(from + '-01');
      const e = new Date(s.getFullYear(), s.getMonth() + 1, 0);
      from = anLocalDate(s);
      to = anLocalDate(e);
    } else if (trend.gran === 'quarter') {
      const year = Number(from.slice(0, 4));
      const q = Number(from.slice(-1));
      from = year + '-' + String((q - 1) * 3 + 1).padStart(2, '0') + '-01';
      to = anLocalDate(new Date(year, q * 3, 0));
    } else if (trend.gran === 'year') {
      from = from + '-01-01';
      to = from.slice(0, 4) + '-12-31';
    }
    anOpenLines({
      customerNo: anState.view === 'customer' ? anState.focusCustomer : 0,
      goodsId: anState.view === 'goods' ? anState.focusGoods : 0,
      dateFrom: from,
      dateTo: to,
      title: '趋势日流水 ' + row.label
    });
  });
}

function anRenderCustomerTrend() {
  const data = anCustomer;
  const hint = $('anCustomerTrendHint');
  if (!data) return anPlaceholder('anCustomerTrend');
  const option = anTrendOption(data.trend, data.meta || {});
  if (!option) { hint.textContent = '暂无趋势'; return anPlaceholder('anCustomerTrend'); }
  hint.textContent = anTrendHintText(data.trend);
  const strip = $('anCustomerTrendStrip');
  if (strip) strip.innerHTML = anTrendStripHtml(data.trend, data.meta || {}, data.totals);
  anChart('anCustomerTrend').setOption(option, true);
  anBindTrendClick('anCustomerTrend', data.trend);
}

function anRenderGoodsTrend() {
  const data = anGoods;
  const hint = $('anGoodsTrendHint');
  if (!data) return anPlaceholder('anGoodsTrend');
  const option = anTrendOption(data.trend, data.meta || {});
  if (!option) { hint.textContent = '暂无趋势'; return anPlaceholder('anGoodsTrend'); }
  hint.textContent = anTrendHintText(data.trend);
  const strip = $('anGoodsTrendStrip');
  if (strip) strip.innerHTML = anTrendStripHtml(data.trend, data.meta || {}, data.totals);
  anChart('anGoodsTrend').setOption(option, true);
  anBindTrendClick('anGoodsTrend', data.trend);
}

function anGranLabel(gran) {
  return { day: '按日', week: '按周', month: '按月', quarter: '按季度', year: '按年' }[gran] || '按日';
}

function anGranUnit(gran) {
  return { day: '同一天', week: '第几周', month: '第几月', quarter: '第几季度', year: '第几年' }[gran] || '同一天';
}

function anSyncTrendLabelBtn() {
  Array.prototype.forEach.call(document.querySelectorAll('.an-trend-label-btn'), function (btn) {
    btn.textContent = anState.trendLabels ? '隐藏数值' : '显示数值';
    btn.classList.toggle('is-active', !!anState.trendLabels);
  });
}

function anToggleTrendLabels() {
  anState.trendLabels = !anState.trendLabels;
  anSyncTrendLabelBtn();
  anRenderCharts();
}

function anExportTrend(which) {
  const data = which === 'goods' ? anGoods : anCustomer;
  const trend = (data && data.trend) || null;
  if (!trend || !(trend.current || []).length) { toast('当前没有可导出的趋势数据', 'warn'); return; }
  const meta = (data && data.meta) || {};
  const metric = anState.metric;
  const metricLabel = metric === 'qty' ? '销量' + (meta.max_unit ? '（' + meta.max_unit + '）' : '') : (metric === 'profit' ? '毛利额' : '销售额');
  const factor = metric === 'qty' ? (Number(meta.max_factor) || 1) : 1;
  const compareMode = trend.compare_mode === 'prev' ? '环比' : '同比';
  const hasCompare = !!(trend.compare && trend.compare.length);
  const headers = ['期间', '本期' + metricLabel];
  if (hasCompare) headers.push(compareMode + '期间', compareMode + '值', '差额', '增速');
  const rows = (trend.current || []).map(function (row, index) {
    const curValue = Math.round((Number(row[metric]) || 0) / factor * 100) / 100;
    const line = [row.label, curValue];
    if (hasCompare) {
      const cmp = (trend.compare || [])[index] || {};
      const oldValue = Math.round((Number(cmp[metric]) || 0) / factor * 100) / 100;
      const diff = Math.round((curValue - oldValue) * 100) / 100;
      const rate = oldValue ? ((diff / Math.abs(oldValue)) * 100).toFixed(2) + '%' : (curValue ? '新增' : '');
      line.push(cmp.label || '', oldValue, diff, rate);
    }
    return line;
  });
  const scope = which === 'goods'
    ? '商品_' + ((meta.name || meta.goods_name || '') || '未命名')
    : '客户_' + ((meta.focus_name || '') || '全部');
  anDownloadCsv('趋势数据_' + scope + '_' + metricLabel + '_' + $('anFrom').value + '_' + $('anTo').value + '.csv', headers, rows);
}

function anTrendHintText(trend) {
  if (!trend) return '';
  const hasCompare = !!(trend.compare && trend.compare.length);
  if (!hasCompare) return '粒度：' + anGranLabel(trend.gran);
  const label = trend.compare_mode === 'prev' ? '环比' : '同比';
  const how = trend.aligned_by === 'offset' ? '按上一周期同位置对齐' : '按年内' + anGranUnit(trend.gran) + '对齐';
  return '粒度：' + anGranLabel(trend.gran) + '（' + label + '，' + how + '）';
}

/* ---------------- 排行柱状图 ---------------- */
function anRowQty(value, row) {
  return anMaxQty(value, row);
}

function anRowQtyAlt(value, row) {
  const base = anBaseQty(value, row);
  if (!base) return '';
  const baseUnit = (row && (row.base_unit || row.unit)) || '';
  return baseUnit && anMaxQty(value, row).indexOf(baseUnit) >= 0 ? '' : base;
}

function anRankOption(rows, type, unitMeta) {
  unitMeta = unitMeta || {};
  const compare = !!(anOverview && anOverview.meta.compare_enabled);
  const metric = anState.metric;
  const top = (rows || []).slice().sort(function (a, b) {
    return (Number(b.current[metric]) || 0) - (Number(a.current[metric]) || 0);
  }).slice(0, 12).reverse();
  if (!top.length) return null;
  const names = top.map(function (row) {
    const text = row.name || '';
    return text.length > 13 ? text.slice(0, 13) + '…' : text;
  });
  return {
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      backgroundColor: 'rgba(18,35,63,.94)',
      borderWidth: 0,
      textStyle: { color: '#fff', fontSize: 11 },
      formatter: function (params) {
        const row = top[params[0].dataIndex];
        const unitRow = Object.assign({}, unitMeta, row);
        let text = '<b>' + esc(row.name) + '</b>';
        if (metric === 'qty') {
          const alt = anRowQtyAlt(row.current[metric], unitRow);
          text += '<br/>本期销量（最大单位） ' + anRowQty(row.current[metric], unitRow) + (alt ? '（' + alt + '）' : '');
          if (compare) text += '<br/>对比期 ' + anRowQty(row.compare[metric], unitRow);
        } else {
          text += '<br/>本期' + AN_METRIC_LABEL[metric] + ' ' + anMetricFormat(row.current[metric]);
          if (compare) text += '<br/>对比期 ' + anMetricFormat(row.compare[metric]);
        }
        return text;
      }
    },
    legend: compare ? { top: 0, right: 8, itemWidth: 12, itemHeight: 8, textStyle: { fontSize: 9, color: '#61728a' } } : undefined,
    grid: { left: 8, right: 76, top: compare ? 28 : 12, bottom: 12, containLabel: true },
    xAxis: {
      type: 'value',
      splitLine: { lineStyle: { color: '#eff3f8' } },
      axisLabel: { color: '#8a98ab', fontSize: 9, formatter: metric === 'qty' ? anQty : anMoneyAxis }
    },
    yAxis: {
      type: 'category',
      data: names,
      inverse: true,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: '#4e607a', fontSize: 10, width: 110, overflow: 'truncate' }
    },
    series: [
      {
        name: '本期',
        type: 'bar',
        barMaxWidth: compare ? 14 : 18,
        itemStyle: { color: metric === 'profit' ? AN_COLORS[1] : metric === 'qty' ? AN_COLORS[5] : AN_COLORS[0], borderRadius: [0, 4, 4, 0] },
        label: { show: true, position: 'right', fontSize: 9, color: '#52647e', formatter: function (p) {
          const row = top[p.dataIndex];
          const unitRow = Object.assign({}, unitMeta, row);
          return metric === 'qty' ? anMaxQty(row.current[metric], unitRow) : anMetricFormat(p.value);
        } },
        data: top.map(function (row) {
          const merged = Object.assign({}, unitMeta, row);
          const mu = anMaxUnit(merged);
          return { value: metric === 'qty' ? (Number(row.current[metric]) || 0) / mu.factor : (Number(row.current[metric]) || 0),
            id: row.id, name: row.name,
            base_unit: merged.base_unit, max_unit: mu.unit, max_factor: mu.factor };
        })
      }
    ].concat(compare ? [{
      name: '对比期',
      type: 'bar',
      barMaxWidth: 14,
      itemStyle: { color: '#c7d3e4' },
      data: top.map(function (row) {
        const merged = Object.assign({}, unitMeta, row);
        const mu = anMaxUnit(merged);
        return metric === 'qty' ? (Number(row.compare[metric]) || 0) / mu.factor : (Number(row.compare[metric]) || 0);
      })
    }] : [])
  };
}

function anBindRankClick(id, type) {
  const chart = anChart(id);
  if (!chart) return;
  chart.off('click');
  chart.on('click', function (params) {
    if (params.seriesName !== '本期') return;
    const data = params.data || {};
    if (!data.id) return;
    if (type === 'customer') {
      anOpenLines({ customerNo: anState.focusCustomer, goodsId: data.id, title: data.name + ' · 客户流水' });
    } else {
      anOpenLines({ goodsId: anState.focusGoods, customerNo: data.id, title: data.name + ' · 商品流水' });
    }
  });
}

function anRenderCustomerRank() {
  const data = anCustomer;
  if (!data) return anPlaceholder('anCustomerRank');
  $('anCustomerRankHint').textContent = '按本期' + AN_METRIC_LABEL[anState.metric] + '排序' +
    (anState.metric === 'qty' ? '，柱值按各商品最大包装单位显示' : '') + '，点击柱体下钻流水';
  const option = anRankOption(data.goods_breakdown || [], 'customer');
  if (!option) return anPlaceholder('anCustomerRank');
  anChart('anCustomerRank').setOption(option, true);
  anBindRankClick('anCustomerRank', 'customer');
}

function anRenderGoodsRank() {
  const data = anGoods;
  if (!data) return anPlaceholder('anGoodsRank');
  $('anGoodsRankHint').textContent = '按本期' + AN_METRIC_LABEL[anState.metric] + '排序' +
    (anState.metric === 'qty' ? '，柱值按当前商品最大包装单位显示' : '') + '，点击柱体下钻流水';
  const option = anRankOption(data.customer_breakdown || [], 'goods', data.meta || {});
  if (!option) return anPlaceholder('anGoodsRank');
  anChart('anGoodsRank').setOption(option, true);
  anBindRankClick('anGoodsRank', 'goods');
}

function anRenderCharts() {
  anSyncTrendLabelBtn();
  if (anState.view === 'rank') {
    anRenderRankChart();
  } else if (anState.view === 'customer') {
    anRenderCustomerDonut();
    anRenderCustomerTrend();
    anRenderCustomerRank();
  } else if (anState.view === 'goods') {
    anRenderGoodsDonut();
    anRenderGoodsTrend();
    anRenderGoodsRank();
  } else {
    anRenderHeatmap();
    anRenderCategoryChart();
  }
}

/* ---------------- 交叉热力 / 品类 ---------------- */
function anRenderHeatmap() {
  const data = anOverview;
  if (!data || !data.matrix) return anPlaceholder('anHeatmap');
  const matrix = data.matrix;
  const customers = matrix.customers || [];
  const goods = matrix.goods || [];
  if (!customers.length || !goods.length) {
    $('anHeatHint').textContent = '';
    return anPlaceholder('anHeatmap', '筛选范围暂无交叉数据');
  }
  const metric = anState.metric;
  const cells = (matrix.cells || []).map(function (cell) {
    const x = goods.findIndex(function (g) { return Number(g.id) === Number(cell.goods_id); });
    const y = customers.findIndex(function (c) { return Number(c.id) === Number(cell.customer_no); });
    if (x < 0 || y < 0) return null;
    const good = goods[x];
    const raw = Number(cell.current[metric]) || 0;
    if (!raw) return null;
    const value = metric === 'qty' ? raw / anMaxUnit(good).factor : raw;
    return { value: [x, y, value], cell: cell };
  }).filter(Boolean);
  if (!cells.length) {
    $('anHeatHint').textContent = '';
    return anPlaceholder('anHeatmap', '本期所选指标暂无交叉数据');
  }
  const max = cells.reduce(function (m, cell) { return Math.max(m, Number(cell.value[2]) || 0); }, 0);
  const min = Math.min(0, cells.reduce(function (m, cell) { return Math.min(m, Number(cell.value[2]) || 0); }, 0));
  cells.forEach(function (cell) {
    cell.label = { color: Number(cell.value[2]) >= (max || 1) * 0.42 ? '#ffffff' : '#324762' };
  });
  $('anHeatHint').textContent = '有销售组合 ' + cells.length + ' 个 · ' + customers.length + ' 客户 × ' + goods.length + ' 商品';
  const chart = anChart('anHeatmap');
  if (!chart) return;
  chart.setOption({
    tooltip: {
      position: 'top',
      confine: true,
      backgroundColor: 'rgba(18,35,63,.94)',
      borderWidth: 0,
      textStyle: { color: '#fff', fontSize: 11 },
      extraCssText: 'max-width:280px;white-space:normal;line-height:1.6;',
      formatter: function (p) {
        const cell = p.data && p.data.cell;
        if (!cell) return '';
        const customer = customers.find(function (c) { return Number(c.id) === Number(cell.customer_no); }) || {};
        const good = goods.find(function (g) { return Number(g.id) === Number(cell.goods_id); }) || {};
        let text = '<b>' + esc(customer.name || '') + ' × ' + esc(good.name || '') + '</b>';
        if (metric === 'qty') {
          const alt = anRowQtyAlt(cell.current[metric], good);
          text += '<br/>本期销量（最大单位） ' + anRowQty(cell.current[metric], good) + (alt ? '（' + alt + '）' : '');
          if (anOverview.meta.compare_enabled) text += '<br/>对比期 ' + anRowQty((cell.compare || {})[metric], good);
        } else {
          text += '<br/>本期' + AN_METRIC_LABEL[metric] + ' ' + anMetricFormat(cell.current[metric]) +
            '<br/>对比 ' + anMetricFormat((cell.compare || {})[metric]);
        }
        return text + '<br/>点击进入客户视角';
      }
    },
    grid: { left: 10, right: 18, top: 10, bottom: 76, containLabel: true },
    xAxis: {
      type: 'category',
      data: goods.map(function (g) { return (g.name || '').length > 8 ? g.name.slice(0, 8) + '…' : g.name; }),
      splitArea: { show: true },
      axisLabel: { color: '#52647e', fontSize: 9, interval: 0, rotate: 32 },
      axisLine: { lineStyle: { color: '#dfe6f0' } },
      axisTick: { show: false }
    },
    yAxis: {
      type: 'category',
      data: customers.map(function (c) { return (c.name || '').length > 8 ? c.name.slice(0, 8) + '…' : c.name; }),
      splitArea: { show: true },
      axisLabel: { color: '#52647e', fontSize: 9 },
      axisLine: { show: false },
      axisTick: { show: false }
    },
    visualMap: {
      min: min,
      max: max || 1,
      calculable: false,
      orient: 'horizontal',
      left: 'center',
      bottom: 18,
      itemWidth: 10,
      itemHeight: 90,
      textStyle: { color: '#8795a9', fontSize: 9 },
      inRange: { color: ['#f4f8ff', '#dbe8ff', '#9dc0f8', '#4f87df', '#204a93'] }
    },
    series: [{
      name: '交叉贡献',
      type: 'heatmap',
      data: cells,
      label: { show: customers.length <= 12 && goods.length <= 12, fontSize: 8, formatter: function (p) {
        const cell = p.data && p.data.cell;
        const good = cell ? goods.find(function (g) { return Number(g.id) === Number(cell.goods_id); }) : null;
        return metric === 'qty' ? (cell ? anMaxQty(cell.current[metric], good) : anQty(p.value[2])) : anMetricFormat(p.value[2]);
      } },
      emphasis: { itemStyle: { shadowBlur: 8, shadowColor: 'rgba(20,45,85,.24)' } }
    }]
  }, true);
  chart.off('click');
  chart.on('click', function (params) {
    const cell = params.data && params.data.cell;
    if (!cell) return;
    const good = goods.find(function (g) { return Number(g.id) === Number(cell.goods_id); }) || {};
    const share = good.current && good.current.turnover ? (Number(cell.current.turnover) / Number(good.current.turnover) * 100) : 0;
    anJumpToCustomer(cell.customer_no, cell.goods_id, good.name, share);
  });
}

function anRenderCategoryChart() {
  const rows = (anOverview && anOverview.category_rank) || [];
  if (!rows.length) return anPlaceholder('anCategoryChart');
  const top = rows.slice().sort(function (a, b) { return b.current.turnover - a.current.turnover; }).slice(0, 10).reverse();
  const chart = anChart('anCategoryChart');
  if (!chart) return;
  chart.setOption({
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      backgroundColor: 'rgba(18,35,63,.94)',
      borderWidth: 0,
      textStyle: { color: '#fff', fontSize: 11 },
      formatter: function (params) {
        const row = top[params[0].dataIndex];
        return '<b>' + esc(row.name) + '</b><br/>本期销售额 ' + anMoney(row.current.turnover) +
          '<br/>毛利 ' + anMoney(row.current.profit) + ' · 毛利率 ' + anPct(row.current.margin) +
          '<br/>点击按品类筛选';
      }
    },
    grid: { left: 8, right: 20, top: 12, bottom: 10, containLabel: true },
    xAxis: { type: 'value', splitLine: { lineStyle: { color: '#eff3f8' } }, axisLabel: { color: '#8a98ab', fontSize: 9, formatter: anMoneyAxis } },
    yAxis: { type: 'category', data: top.map(function (r) { return r.name; }), inverse: true, axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: '#52647e', fontSize: 9, width: 80, overflow: 'truncate' } },
    series: [{
      type: 'bar',
      barMaxWidth: 18,
      itemStyle: { color: AN_COLORS[1], borderRadius: [0, 4, 4, 0] },
      label: { show: true, position: 'right', fontSize: 9, color: '#52647e', formatter: function (p) { return anMoney(p.value); } },
      data: top.map(function (r) { return { value: r.current.turnover, name: r.name }; })
    }]
  }, true);
  chart.off('click');
  chart.on('click', function (params) {
    const name = params.data && params.data.name;
    if (!name) return;
    const select = $('anCategory');
    const found = Array.from(select.options).some(function (option) { return option.value === name; });
    if (found) {
      select.value = name;
      anLoad();
    }
  });
}

/* ---------------- 表格 ---------------- */
function anSort(kind, key) {
  const st = anTableState[kind];
  if (!st) return;
  if (st.sort === key) st.dir = -st.dir;
  else { st.sort = key; st.dir = -1; }
  st.page = 1;
  if (kind === 'rank') anRenderRankTable();
  else if (kind === 'customer') anRenderCustomerTable();
  else if (kind === 'goods') anRenderGoodsTable();
  else anRenderCrossTable();
}

function anTh(label, key, kind, state, small) {
  const sorted = state.sort === key;
  return '<th class="' + (sorted ? 'is-sorted' : '') + '" onclick="anSort(\'' + kind + '\',\'' + key + '\')">' +
    esc(label) + '<span class="sort">' + (sorted ? (state.dir > 0 ? '↑' : '↓') : '↕') + '</span></th>';
}

function anCellValue(row, key) {
  const values = (row && row.current) || {};
  if (key === 'name') return row && row.name || '';
  return Number(values[key]) || 0;
}

function anSortRows(rows, st) {
  return (rows || []).slice().sort(function (a, b) {
    if (st.sort === 'name') return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN') * st.dir;
    return (anCellValue(a, st.sort) - anCellValue(b, st.sort)) * st.dir;
  });
}

function anDual(cur, old, type, unit, baseUnit, factor, groups) {
  const compare = !!(anOverview && anOverview.meta.compare_enabled);
  const fmt = type === 'money' ? anMoney : type === 'qty' ? anQty : type === 'pct' ? anPct : anInt;
  const f = Number(factor) || 1;
  const list = type === 'qty' ? anQtyGroups({ qty_groups: groups }) : [];
  const qtyText = function (value) {
    if (type !== 'qty') return fmt(value);
    if (list.length > 1) return anMixedQty(value, list[0].unit, list[0].base_unit, list[0].factor);
    return anMixedQty(value, unit, baseUnit, f);
  };
  const mixedQty = type === 'qty' && f > 1 && baseUnit && qtyText(cur).indexOf(baseUnit) >= 0;
  const qtyAlt = type === 'qty' && f > 1 && !mixedQty ? '基础 ' + anQtyUnit(cur, baseUnit) : '';
  const moreSpecs = list.length > 1
    ? '<em class="an-qty-alt" title="' + esc(anQtyGroupsTitle(list)) + '">另 ' + (list.length - 1) + ' 种规格 · ' + esc(list[0].spec || '') + '</em>'
    : '';
  const gap = Number(cur) - Number(old);
  const rate = compare && Number(old) ? gap / Math.abs(Number(old)) * 100 : null;
  const rateText = !compare ? '' : rate === null ? (gap > 0 ? ' · 新增' : '') : ' · ' + (rate > 0 ? '+' : '') + rate.toFixed(0) + '%';
  const title = compare ? '<span>对比 ' + qtyText(old) + ' <i class="' + (gap > 0 ? 'up' : gap < 0 ? 'down' : '') + '">' +
    anSigned(gap, type === 'pct' ? 2 : type === 'qty' ? 2 : 0) + (type === 'pct' ? 'pp' : '') + rateText + '</i></span>' : '';
  return '<span class="an-dual"><b>' + qtyText(cur) + '</b>' +
    (qtyAlt ? '<em class="an-qty-alt">' + qtyAlt + '</em>' : '') + moreSpecs + title + '</span>';
}

function anAnomaly(cur, old, type) {
  if (!(anOverview && anOverview.meta.compare_enabled)) return '';
  cur = Number(cur) || 0;
  old = Number(old) || 0;
  if (old <= 0 || Math.abs(cur - old) < 50) return '';
  const rate = (cur - old) / Math.abs(old) * 100;
  if (Math.abs(rate) < 50) return '';
  return '<span class="an-alert ' + (rate < 0 ? 'is-drop' : 'is-jump') + '" title="较对比期' +
    (rate > 0 ? '上涨 ' : '下滑 ') + Math.abs(rate).toFixed(0) + '%">!</span>';
}

function anShareCell(value, total) {
  return anPct(total ? value / total * 100 : 0);
}

function anPager(kind, total) {
  const st = anTableState[kind];
  const pages = Math.max(1, Math.ceil(total / st.size));
  if (st.page > pages) st.page = pages;
  return '<span class="an-page-info">共 ' + anInt(total) + ' 行 · 第 ' + st.page + '/' + pages + ' 页</span>' +
    '<button type="button" onclick="anPage(\'' + kind + '\',-1)" ' + (st.page <= 1 ? 'disabled' : '') + '>上一页</button>' +
    '<button type="button" onclick="anPage(\'' + kind + '\',1)" ' + (st.page >= pages ? 'disabled' : '') + '>下一页</button>';
}

function anPage(kind, delta) {
  const st = anTableState[kind];
  st.page += delta;
  if (kind === 'rank') anRenderRankTable();
  else if (kind === 'customer') anRenderCustomerTable();
  else if (kind === 'goods') anRenderGoodsTable();
  else anRenderCrossTable();
}

function anRenderCustomerTable() {
  const data = anCustomer;
  if (!data) {
    $('anCustomerHead').innerHTML = '';
    $('anCustomerBody').innerHTML = '<tr><td colspan="8">' + anEmptyHtml('暂无客户商品明细') + '</td></tr>';
    $('anCustomerPager').innerHTML = '';
    return;
  }
  const rows = data.goods_breakdown || [];
  const st = anTableState.customer;
  const sorted = anSortRows(rows, st);
  const pageRows = sorted.slice((st.page - 1) * st.size, st.page * st.size);
  const total = data.totals.current || {};
  $('anCustomerHead').innerHTML = '<tr>' +
    anTh('商品', 'name', 'customer', st) +
    anTh('销量（最大单位）', 'qty', 'customer', st) +
    anTh('销售额', 'turnover', 'customer', st) +
    anTh('毛利', 'profit', 'customer', st) +
    anTh('毛利率', 'margin', 'customer', st) +
    anTh('订单次数', 'orders', 'customer', st) +
    '<th>占客户消费</th><th style="text-align:right">操作</th></tr>';
  $('anCustomerTableHint').textContent = '共 ' + rows.length + ' 个商品';
  $('anCustomerBody').innerHTML = pageRows.length ? pageRows.map(function (row) {
    const cur = row.current || {};
    const old = row.compare || {};
    const share = total.turnover ? cur.turnover / total.turnover * 100 : 0;
    const overall = (anOverview.goods_rank || []).find(function (g) { return Number(g.id) === Number(row.id); });
    const goodsShare = overall && overall.current.turnover ? cur.turnover / overall.current.turnover * 100 : 0;
    return '<tr class="' + (cur.profit < 0 ? 'is-negative' : '') + '">' +
      '<td><div class="an-name">' + esc(row.name) + anAnomaly(cur.turnover, old.turnover) + '</div><span class="an-sub">' + esc(row.code || '') +
        (row.spec ? ' · ' + esc(row.spec) : '') + ' · ' + esc(row.category || '未分类') + '</span></td>' +
      '<td>' + anDual(cur.qty, old.qty, 'qty', row.max_unit, row.base_unit, row.max_factor, cur.qty_groups) + '</td>' +
      '<td>' + anDual(cur.turnover, old.turnover, 'money') + '</td>' +
      '<td>' + anDual(cur.profit, old.profit, 'money') + '</td>' +
      '<td>' + anDual(cur.margin, old.margin, 'pct') + '</td>' +
      '<td>' + anDual(cur.orders, old.orders, 'int') + '</td>' +
      '<td>' + anPct(share) + '</td>' +
      '<td><div class="an-row-actions">' +
        '<button class="an-row-btn" onclick="anOpenLines({customerNo:' + anState.focusCustomer + ',goodsId:' + row.id + ',title:\'' + esc(row.name) + ' · 客户流水\'})">流水</button>' +
        '<button class="an-row-btn primary" onclick="anJumpToGoods(' + row.id + ',\'' + esc(row.name) + '\',' + goodsShare.toFixed(2) + ')">商品视角</button>' +
      '</div></td></tr>';
  }).join('') : '<tr><td colspan="8">' + anEmptyHtml('暂无商品明细') + '</td></tr>';
  $('anCustomerPager').innerHTML = anPager('customer', sorted.length);
}

function anRenderGoodsTable() {
  const data = anGoods;
  if (!data) {
    $('anGoodsHead').innerHTML = '';
    $('anGoodsBody').innerHTML = '<tr><td colspan="8">' + anEmptyHtml('暂无商品客户明细') + '</td></tr>';
    $('anGoodsPager').innerHTML = '';
    return;
  }
  const rows = data.customer_breakdown || [];
  const st = anTableState.goods;
  const sorted = anSortRows(rows, st);
  const pageRows = sorted.slice((st.page - 1) * st.size, st.page * st.size);
  const total = data.totals.current || {};
  $('anGoodsHead').innerHTML = '<tr>' +
    anTh('客户', 'name', 'goods', st) +
    anTh('购买次数', 'orders', 'goods', st) +
    anTh('购买数量（最大单位）', 'qty', 'goods', st) +
    anTh('销售额', 'turnover', 'goods', st) +
    anTh('毛利', 'profit', 'goods', st) +
    anTh('毛利率', 'margin', 'goods', st) +
    '<th>占商品销售</th><th style="text-align:right">操作</th></tr>';
  $('anGoodsTableHint').textContent = '共 ' + rows.length + ' 个客户';
  $('anGoodsBody').innerHTML = pageRows.length ? pageRows.map(function (row) {
    const cur = row.current || {};
    const old = row.compare || {};
    const share = total.turnover ? cur.turnover / total.turnover * 100 : 0;
    return '<tr class="' + (cur.profit < 0 ? 'is-negative' : '') + '">' +
      '<td><div class="an-name">' + esc(row.name) + anAnomaly(cur.turnover, old.turnover) + '</div><span class="an-sub">' + (row.segment === '散客' ? '散客' : '编号 ' + esc(row.id)) + '</span></td>' +
      '<td>' + anDual(cur.orders, old.orders, 'int') + '</td>' +
      '<td>' + anDual(cur.qty, old.qty, 'qty', data.meta.max_unit, data.meta.base_unit, data.meta.max_factor, cur.qty_groups || data.meta.qty_groups) + '</td>' +
      '<td>' + anDual(cur.turnover, old.turnover, 'money') + '</td>' +
      '<td>' + anDual(cur.profit, old.profit, 'money') + '</td>' +
      '<td>' + anDual(cur.margin, old.margin, 'pct') + '</td>' +
      '<td>' + anPct(share) + '</td>' +
      '<td><div class="an-row-actions">' +
        '<button class="an-row-btn" onclick="anOpenLines({goodsId:' + anState.focusGoods + ',customerNo:' + row.id + ',title:\'' + esc(row.name) + ' · 商品流水\'})">流水</button>' +
        '<button class="an-row-btn primary" onclick="anJumpToCustomer(' + row.id + ',\'' + esc(row.name) + '\',' + share.toFixed(2) + ')">客户视角</button>' +
      '</div></td></tr>';
  }).join('') : '<tr><td colspan="8">' + anEmptyHtml('暂无客户明细') + '</td></tr>';
  $('anGoodsPager').innerHTML = anPager('goods', sorted.length);
}

function anRankRows() {
  return (anOverview && anOverview.customer_rank) || [];
}

function anRankMetricValue(row) {
  return Number((row.current || {})[anState.metric]) || 0;
}

function anRenderRankChart() {
  const chart = anChart('anRankChart');
  if (!chart) return;
  const rows = anRankRows();
  if (!rows.length) return anPlaceholder('anRankChart', '暂无客户排行数据');
  const metric = anState.metric;
  const top = rows.slice().sort(function (a, b) { return anRankMetricValue(b) - anRankMetricValue(a); }).slice(0, 15).reverse();
  $('anRankChartHint').textContent = '按当前' + AN_METRIC_LABEL[anState.metric] + '展示前 15 位客户，点击柱体可下钻交叉分析';
  const fmt = function (v) { return metric === 'qty' ? anQty(v) : metric === 'orders' ? anInt(v) : anMoney(v); };
  const color = function (row) {
    if (metric === 'profit') return Number(row.current.profit) < 0 ? AN_COLORS[3] : AN_COLORS[2];
    if (metric === 'qty') return AN_COLORS[5];
    if (metric === 'orders') return AN_COLORS[9];
    return AN_COLORS[0];
  };
  chart.setOption({
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      backgroundColor: 'rgba(18,35,63,.94)',
      borderWidth: 0,
      textStyle: { color: '#fff', fontSize: 11 },
      formatter: function (params) {
        const row = top[params[0].dataIndex];
        if (!row) return '';
        const cur = row.current || {};
        return '<b>' + esc(row.name) + '</b><br/>' +
          '本期营业额 ' + anMoney(cur.turnover) + '<br/>毛利 ' + anMoney(cur.profit) +
          ' · 毛利率 ' + anPct(cur.margin) + '<br/>订单 ' + anInt(cur.orders) +
          ' · 销量 ' + anQty(cur.qty) + '<br/>点击进入客户 × 商品交叉明细';
      }
    },
    grid: { left: 8, right: 58, top: 12, bottom: 12, containLabel: true },
    xAxis: {
      type: 'value',
      splitLine: { lineStyle: { color: '#eff3f8' } },
      axisLabel: { color: '#8a98ab', fontSize: 9, formatter: metric === 'qty' ? anQty : anMoneyAxis }
    },
    yAxis: {
      type: 'category',
      data: top.map(function (r) { return r.name && r.name.length > 13 ? r.name.slice(0, 13) + '…' : r.name; }),
      inverse: true,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: '#4e607a', fontSize: 10, width: 110, overflow: 'truncate' }
    },
    series: [{
      type: 'bar',
      barMaxWidth: 18,
      itemStyle: { borderRadius: [0, 4, 4, 0] },
      label: { show: true, position: 'right', fontSize: 9, color: '#52647e', formatter: function (p) { return fmt(p.value); } },
      data: top.map(function (row) {
        return { value: anRankMetricValue(row), id: row.id, name: row.name, itemStyle: { color: color(row) } };
      })
    }]
  }, true);
  chart.off('click');
  chart.on('click', function (params) {
    const data = params.data || {};
    if (data.id === undefined || data.id === null) return;
    const row = top.find(function (r) { return Number(r.id) === Number(data.id); });
    const share = row && anOverview.totals.current.turnover ? row.current.turnover / anOverview.totals.current.turnover * 100 : 0;
    anJumpToCustomer(row.id, '', row.name, share, 'rank');
  });
}

function anRenderRankTable() {
  const rows = anRankRows();
  const st = anTableState.rank;
  const wrap = $('anRankBody');
  if (!rows.length) {
    $('anRankHead').innerHTML = '';
    wrap.innerHTML = '<tr><td colspan="12">' + anEmptyHtml('暂无客户排行') + '</td></tr>';
    $('anRankPager').innerHTML = '';
    $('anRankTableHint').textContent = '';
    return;
  }
  const sorted = anSortRows(rows, st);
  const pageRows = sorted.slice((st.page - 1) * st.size, st.page * st.size);
  const total = anOverview.totals.current || {};
  $('anRankHead').innerHTML = '<tr>' +
    '<th>排名</th>' +
    anTh('客户', 'name', 'rank', st) +
    '<th>类型</th>' +
    anTh('营业额', 'turnover', 'rank', st) +
    anTh('成本', 'cost', 'rank', st) +
    anTh('毛利', 'profit', 'rank', st) +
    anTh('毛利率', 'margin', 'rank', st) +
    anTh('订单数', 'orders', 'rank', st) +
    anTh('销量·基础合计', 'qty', 'rank', st) +
    anTh('客单价', 'avg_order', 'rank', st) +
    '<th>营业额占比</th><th style="text-align:right">操作</th></tr>';
  $('anRankTableHint').textContent = '共 ' + rows.length + ' 个客户';
  $('anRankHint').textContent = '按本期' + AN_METRIC_LABEL[anState.metric] + '排序，点击“交叉明细”进入客户 × 商品分析';
  wrap.innerHTML = pageRows.map(function (row, idx) {
    const cur = row.current || {};
    const old = row.compare || {};
    const rank = (st.page - 1) * st.size + idx + 1;
    const share = total.turnover ? cur.turnover / total.turnover * 100 : 0;
    const negative = Number(cur.profit) < 0;
    return '<tr class="' + (negative ? 'is-negative' : '') + '">' +
      '<td><span class="an-rank-no">' + rank + '</span></td>' +
      '<td><div class="an-name">' + esc(row.name) + anAnomaly(cur.turnover, old.turnover) + '</div><span class="an-sub">' + (row.id ? '编号 ' + esc(row.id) : '散客') + '</span></td>' +
      '<td><span class="tag">' + esc(row.segment || '已建档') + '</span></td>' +
      '<td>' + anDual(cur.turnover, old.turnover, 'money') + '</td>' +
      '<td>' + anMoney(cur.cost) + '</td>' +
      '<td class="' + (negative ? 'an-neg' : 'an-pos') + '">' + anDual(cur.profit, old.profit, 'money') + '</td>' +
      '<td>' + anDual(cur.margin, old.margin, 'pct') + '</td>' +
      '<td>' + anDual(cur.orders, old.orders, 'int') + '</td>' +
      '<td>' + anQty(cur.qty) + '</td>' +
      '<td>' + anMoney(cur.avg_order) + '</td>' +
      '<td>' + anPct(share) + '</td>' +
      '<td><div class="an-row-actions">' +
        '<button class="an-row-btn" onclick="anOpenLines({customerNo:' + row.id + ',title:\'' + esc(row.name) + ' · 客户流水\'})">流水</button>' +
        '<button class="an-row-btn primary" onclick="anJumpToCustomer(' + row.id + ',\'\',\'' + esc(row.name) + '\',' + share.toFixed(2) + ',\'rank\')">交叉明细</button>' +
      '</div></td></tr>';
  }).join('');
  $('anRankPager').innerHTML = anPager('rank', sorted.length);
}

function anCrossRows() {
  return (anOverview && anOverview.top_pairs) || [];
}

function anRenderCrossTable() {
  const rows = anCrossRows();
  const st = anTableState.cross;
  if (!rows.length) {
    $('anCrossHead').innerHTML = '';
    $('anCrossBody').innerHTML = '<tr><td colspan="7">' + anEmptyHtml('暂无交叉组合') + '</td></tr>';
    $('anCrossPager').innerHTML = '';
    $('anCrossTableHint').textContent = '';
    return;
  }
  const sorted = rows.slice().sort(function (a, b) {
    if (st.sort === 'name') return String(a.goods_name).localeCompare(String(b.goods_name), 'zh-CN') * st.dir;
    return ((Number(a.current[st.sort]) || 0) - (Number(b.current[st.sort]) || 0)) * st.dir;
  });
  const pageRows = sorted.slice((st.page - 1) * st.size, st.page * st.size);
  $('anCrossHead').innerHTML = '<tr>' +
    '<th>客户</th><th>商品</th>' +
    anTh('本期销售额', 'turnover', 'cross', st) +
    '<th>对比期</th>' +
    anTh('本期毛利', 'profit', 'cross', st) +
    anTh('毛利率', 'margin', 'cross', st) +
    '<th style="text-align:right">操作</th></tr>';
  $('anCrossTableHint').textContent = '共 ' + rows.length + ' 个组合';
  $('anCrossBody').innerHTML = pageRows.map(function (row) {
    const cur = row.current || {};
    const old = row.compare || {};
    const share = row.goods_id && anOverview.goods_rank.find(function (g) { return Number(g.id) === Number(row.goods_id); });
    const goodsShare = share && share.current.turnover ? cur.turnover / share.current.turnover * 100 : 0;
    return '<tr class="' + (cur.profit < 0 ? 'is-negative' : '') + '">' +
      '<td><div class="an-name">' + esc(row.customer_name) + anAnomaly(cur.turnover, old.turnover) + '</div><span class="an-sub">' + (row.customer_no ? '编号 ' + esc(row.customer_no) : '散客') + '</span></td>' +
      '<td><div class="an-name">' + esc(row.goods_name) + '</div><span class="an-sub">' + esc(row.goods_code || '') + ' · ' + esc(row.category || '') + '</span></td>' +
      '<td>' + anMoney(cur.turnover) + '<span class="an-sub">占商品 ' + anPct(goodsShare) + '</span></td>' +
      '<td>' + anMoney(old.turnover) + '</td>' +
      '<td class="' + (cur.profit < 0 ? 'an-neg' : 'an-pos') + '">' + anMoney(cur.profit) + '</td>' +
      '<td>' + anPct(cur.margin) + '</td>' +
      '<td><div class="an-row-actions">' +
        '<button class="an-row-btn" onclick="anOpenLines({customerNo:' + row.customer_no + ',goodsId:' + row.goods_id + ',title:\'' + esc(row.customer_name) + ' × ' + esc(row.goods_name) + '\'})">流水</button>' +
        '<button class="an-row-btn primary" onclick="anJumpToCustomer(' + row.customer_no + ',\'' + esc(row.goods_id) + '\',' + goodsShare.toFixed(2) + ')">客户视角</button>' +
      '</div></td></tr>';
  }).join('');
  $('anCrossPager').innerHTML = anPager('cross', sorted.length);
}

function anRenderTables() {
  if (anState.view === 'rank') anRenderRankTable();
  else if (anState.view === 'customer') anRenderCustomerTable();
  else if (anState.view === 'goods') anRenderGoodsTable();
  else anRenderCrossTable();
}

/* ---------------- 双向穿透 ---------------- */
function anJumpToGoods(goodsId, goodsName, share) {
  if (!goodsId) return;
  anCustomerNos = [];
  anGoodsIds = [];
  $('anCustomerSearch').value = '';
  $('anGoodsSearch').value = '';
  anRenderChips();
  anState.focusGoods = Number(goodsId);
  anState.view = 'goods';
  anState.jumpFrom = { type: 'customer', name: (anCustomer && anCustomer.meta && anCustomer.meta.focus_name) || '当前客户', share: Number(share) || 0 };
  anState.keepJump = true;
  anCustomer = null;
  anGoods = null;
  anSyncViewVisibility();
  anLoad();
}

function anJumpToCustomer(customerNo, goodsId, goodsName, share, sourceType) {
  if (customerNo === undefined || customerNo === null) return;
  const sourceName = goodsName || (anGoods && anGoods.meta && anGoods.meta.focus_name) || '';
  anCustomerNos = [];
  anGoodsIds = [];
  $('anCustomerSearch').value = '';
  $('anGoodsSearch').value = '';
  anRenderChips();
  anState.focusCustomer = Number(customerNo) === 0 ? -1 : Number(customerNo);
  anState.view = 'customer';
  anState.jumpFrom = { type: sourceType || 'goods', id: Number(goodsId) || 0, name: sourceName, share: Number(share) || 0 };
  anState.keepJump = true;
  anCustomer = null;
  anGoods = null;
  anSyncViewVisibility();
  anLoad();
}

/* ---------------- 下钻流水 ---------------- */
function anOpenLines(opts) {
  opts = opts || {};
  if (Object.prototype.hasOwnProperty.call(opts, 'customerNo') && Number(opts.customerNo) === 0) {
    opts.customerNo = -1;
  }
  anLineState = { offset: 0, limit: 200, total: 0, opts: opts, rows: [], summary: null };
  $('anLineTitle').textContent = opts.title || '单据流水';
  $('anLineSummary').textContent = '正在读取…';
  $('anLineBody').innerHTML = '<tr><td colspan="9" class="an-empty">加载中…</td></tr>';
  $('anLineFoot').innerHTML = '';
  $('anLineModal').classList.remove('hidden');
  anFetchLines(0);
}

function anLineQuery(offset, limit) {
  const opts = anLineState.opts || {};
  const extra = {
    customer_no: opts.customerNo || '',
    goods_id: opts.goodsId || '',
    period: 'current',
    offset: offset,
    limit: limit
  };
  if (opts.dateFrom) {
    extra.date_from = opts.dateFrom;
    extra.date_to = opts.dateTo || opts.dateFrom;
  }
  return anBaseQuery(extra);
}

async function anFetchLines(offset) {
  anLineState.offset = offset;
  $('anLineBody').innerHTML = '<tr><td colspan="9" class="an-empty">加载中…</td></tr>';
  try {
    const data = await api('/analytics/lines?' + anLineQuery(offset, anLineState.limit));
    anLineState.total = data.total;
    anLineState.rows = data.list || [];
    anLineState.summary = data.summary || null;
    anRenderLines();
  } catch (err) {
    $('anLineBody').innerHTML = '<tr><td colspan="9">' + anEmptyHtml(err.message) + '</td></tr>';
  }
}

function anRenderLines() {
  const data = anLineState;
  const summary = data.summary || {};
  $('anLineSummary').textContent = '共 ' + anInt(data.total) + ' 条明细 · 金额 ' + anMoney(summary.turnover) +
    ' · 毛利 ' + anMoney(summary.profit) + ' · ' + anInt(summary.orders) + ' 张单据' +
    (summary.cost_missing_items ? ' · 成本缺失 ' + summary.cost_missing_items + ' 条' : '');
  $('anLineBody').innerHTML = data.rows.length ? data.rows.map(function (row) {
    const margin = Number(row.margin) || 0;
    return '<tr class="' + (row.is_return ? 'is-return ' : '') + (row.profit < 0 ? 'is-negative' : '') + '">' +
      '<td>' + esc(row.date) + '</td>' +
      '<td><button class="an-order-link" onclick="anOpenOrder(\'' + esc(row.order_no) + '\')">' + esc(row.order_no) + '</button>' +
        (row.is_return ? '<span class="an-sub">退货</span>' : '') + '</td>' +
      '<td>' + esc(row.customer_name) + '</td>' +
      '<td><div class="an-name">' + esc(row.goods_name) + '</div><span class="an-sub">' + esc(row.code || row.goods_code) +
        (row.spec ? ' · ' + esc(row.spec) : '') + '</span></td>' +
      '<td>' + anQty(row.qty) + ' ' + esc(row.unit) +
        (row.base_unit && Math.abs(Number(row.qty_base) - Number(row.qty)) > 0.0001
          ? '<span class="an-sub">基础 ' + anQty(row.qty_base) + ' ' + esc(row.base_unit) + '</span>' : '') + '</td>' +
      '<td>' + anMoney(row.price) + '</td>' +
      '<td>' + anMoney(row.turnover) + '</td>' +
      '<td class="' + (row.profit < 0 ? 'an-neg' : 'an-pos') + '">' + anMoney(row.profit) + '</td>' +
      '<td>' + anPct(margin) + '</td></tr>';
  }).join('') : '<tr><td colspan="9">' + anEmptyHtml('该组合暂无流水', '换一个客户 / 商品或调整周期') + '</td></tr>';
  const pages = Math.max(1, Math.ceil(data.total / data.limit));
  const page = Math.floor(data.offset / data.limit) + 1;
  $('anLineFoot').innerHTML = '<span class="an-page-info">第 ' + page + '/' + pages + ' 页 · 每页 ' + data.limit + ' 条</span>' +
    '<button type="button" onclick="anFetchLines(' + Math.max(0, data.offset - data.limit) + ')" ' + (data.offset <= 0 ? 'disabled' : '') + '>上一页</button>' +
    '<button type="button" onclick="anFetchLines(' + (data.offset + data.limit) + ')" ' + (data.offset + data.limit >= data.total ? 'disabled' : '') + '>下一页</button>';
}

function anCloseLines() {
  $('anLineModal').classList.add('hidden');
}

function anOpenOrder(orderNo) {
  anCloseLines();
  if (typeof viewOrder === 'function') viewOrder(orderNo);
}

/* ---------------- 导出 ---------------- */
function anDownloadCsv(filename, headers, rows) {
  filename = String(filename).replace(/[\\/:*?"<>|]/g, '_');
  const csv = '\ufeff' + [headers].concat(rows).map(function (row) {
    return row.map(function (value) {
      const text = value === null || value === undefined ? '' : String(value);
      return '"' + text.replace(/"/g, '""') + '"';
    }).join(',');
  }).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(function () { URL.revokeObjectURL(url); }, 800);
}

function anExport(kind) {
  const meta = (anOverview && anOverview.meta) || {};
  if (kind === 'rank') {
    const total = (anOverview.totals.current) || {};
    const rows = anRankRows().map(function (row) {
      const cur = row.current || {};
      const old = row.compare || {};
      const share = total.turnover ? (cur.turnover / total.turnover * 100).toFixed(2) + '%' : '0%';
      return [row.id, row.name, row.segment, cur.turnover, old.turnover, cur.cost, cur.profit, old.profit,
        cur.margin, cur.orders, old.orders, cur.qty, cur.avg_order, share];
    });
    anDownloadCsv('客户营业额利润排行_' + meta.from + '_' + meta.to + '.csv',
      ['客户编号', '客户名称', '类型', '本期营业额', '对比营业额', '本期成本', '本期毛利', '对比毛利',
        '本期毛利率(%)', '本期订单数', '对比订单数', '本期销量(基础单位合计)', '客单价', '营业额占比'], rows);
  } else if (kind === 'customer' && anCustomer) {
    const total = anCustomer.totals.current || {};
    const rows = (anCustomer.goods_breakdown || []).map(function (row) {
      const f = Number(row.max_factor) || 1;
      return [row.code, row.name, row.spec, row.category, row.base_unit, row.max_unit,
        Number(((Number(row.current.qty) || 0) / f).toFixed(3)), row.current.qty,
        row.compare.qty, row.current.turnover, row.compare.turnover,
        row.current.cost, row.compare.cost, row.current.profit, row.compare.profit,
        row.current.margin, row.current.orders,
        total.turnover ? (row.current.turnover / total.turnover * 100).toFixed(2) + '%' : '0%'];
    });
    anDownloadCsv('客户商品分析_' + meta.from + '_' + meta.to + '.csv',
      ['商品编码', '商品名称', '规格', '品类', '基础单位', '最大单位', '本期销量(最大单位)', '本期销量(基础单位)',
        '对比销量(基础单位)', '本期销售额', '对比销售额', '本期成本', '对比成本', '本期毛利', '对比毛利', '本期毛利率(%)', '订单次数', '占客户消费'], rows);
  } else if (kind === 'goods' && anGoods) {
    const total = anGoods.totals.current || {};
    const baseUnit = anGoods.meta.base_unit || '';
    const maxUnit = anGoods.meta.max_unit || baseUnit;
    const factor = Number(anGoods.meta.max_factor) || 1;
    const rows = (anGoods.customer_breakdown || []).map(function (row) {
      return [row.id, row.name, row.current.orders, row.compare.orders,
        Number(((Number(row.current.qty) || 0) / factor).toFixed(3)), row.current.qty,
        Number(((Number(row.compare.qty) || 0) / factor).toFixed(3)), row.compare.qty,
        row.current.turnover, row.compare.turnover,
        row.current.profit, row.compare.profit, row.current.margin,
        total.turnover ? (row.current.turnover / total.turnover * 100).toFixed(2) + '%' : '0%'];
    });
    anDownloadCsv('商品客户分析_' + meta.from + '_' + meta.to + '.csv',
      ['客户编号', '客户名称', '本期购买次数', '对比购买次数', '本期数量(' + maxUnit + ')', '本期数量(' + baseUnit + ')',
        '对比数量(' + maxUnit + ')', '对比数量(' + baseUnit + ')',
        '本期销售额', '对比销售额', '本期毛利', '对比毛利', '本期毛利率(%)', '占商品销售'], rows);
  } else {
    const rows = anCrossRows().map(function (row) {
      const f = Number(row.max_factor) || 1;
      return [row.customer_no, row.customer_name, row.goods_code, row.goods_name, row.category, row.base_unit, row.max_unit,
        Number(((Number(row.current.qty) || 0) / f).toFixed(3)), row.current.qty,
        row.current.turnover, row.compare.turnover, row.current.profit, row.compare.profit, row.current.margin];
    });
    anDownloadCsv('客户商品交叉_' + meta.from + '_' + meta.to + '.csv',
      ['客户编号', '客户名称', '商品编码', '商品名称', '品类', '基础单位', '最大单位', '本期销量(最大单位)', '本期销量(基础单位)',
        '本期销售额', '对比销售额', '本期毛利', '对比毛利', '本期毛利率(%)'], rows);
  }
}

async function anExportLines() {
  if (!anLineState.opts) return;
  try {
    const rows = [];
    let offset = 0;
    const limit = 500;
    let total = 1;
    while (offset < total && offset < 5000) {
      const data = await api('/analytics/lines?' + anLineQuery(offset, limit));
      total = data.total;
      rows.push.apply(rows, data.list || []);
      offset += limit;
    }
    anDownloadCsv('单据流水_' + (anLineState.opts.title || '') + '.csv',
      ['日期', '单号', '类型', '客户', '商品编码', '商品名称', '规格', '单位', '数量', '最大单位数量', '最大单位', '基础数量', '基础单位', '单价', '金额', '成本', '毛利', '毛利率(%)'],
      rows.map(function (row) {
        const f = Number(row.max_factor) || 1;
        return [row.date, row.order_no, row.is_return ? '退货' : '销售', row.customer_name, row.goods_code, row.goods_name,
          row.spec, row.unit, row.qty, Number(((Number(row.qty_base) || 0) / f).toFixed(3)), row.max_unit, row.qty_base, row.base_unit,
          row.price, row.turnover, row.cost, row.profit, row.margin];
      }));
  } catch (err) {
    toast(err.message, 'err');
  }
}
