/* 模型价格管理：本地模型自动匹配推荐 / 单条·批量应用 / 手动定价与覆盖 / 多源同步（LiteLLM·OpenRouter）。
 * 入口：洞察页「预估费用」KPI 与 用量页设置区；dialog 模式与 activity.js 同构。
 * 计价口径：config.prices = { 模型: [输入, 输出, 缓存读?, 缓存写?] }（¥/百万 tokens，缓存两位可选）；
 * 同步只更新参考目录，应用必须显式点击。 */
const pricing = { ticket: 0, data: null, editing: null, alt: {} };
const PRICE_SRC = { builtin: '内置参考', litellm: 'LiteLLM', openrouter: 'OpenRouter', manual: '手动' };
/* 首选推荐只认「同一模型」的条目（服务端 same_version：版本与档位都相同）。
 * 跨版本/档位的条目（如新模型对上一代、flash 对基础版）只是参考：留在备选里，应用必须逐条确认，
 * 「全部应用推荐」也不会碰它们——牌价在不同版本/档位之间可以差几倍。 */
function pricePrimary(m) { return (m?.recs || []).find(r => r.same_version) || null; }

async function openPricing() {
  hideTip();
  const ticket = ++pricing.ticket;
  pricing.data = null; pricing.editing = null; pricing.alt = {};
  const dialog = document.getElementById('priceDialog');
  if (!dialog.open) dialog.showModal();
  document.getElementById('priceSearch').value = '';
  patchHTML('priceModels', '<div class="loadingRows" role="status" aria-label="正在读取价格配置"><i></i><i></i><i></i></div>');
  try {
    const data = await callTool('get_pricing', {});
    if (ticket !== pricing.ticket || !dialog.open) return;
    pricing.data = data;
    renderPricing();
  } catch (e) {
    if (ticket === pricing.ticket) patchHTML('priceModels', `<div class="empty">${esc(e.message)}</div>`);
  }
}
async function refreshPricing() {
  const ticket = ++pricing.ticket;
  try {
    const data = await callTool('get_pricing', pricing.query ? { query: pricing.query } : {});
    if (ticket !== pricing.ticket) return;
    pricing.data = data;
    if (pricing.editing != null && !data.local_models[pricing.editing]) pricing.editing = null;
    renderPricing();
  } catch (e) { toast('价格数据刷新失败：' + e.message); }
}
function priceChip(rec, extra) {
  const pc = rec.price_cny || [];
  // 缓存段有则显示、无则兜底（setPrices 新语义允许 [in,out,null,cw]：缓存读未配置而缓存写已配置）
  const hasCache = pc[2] != null || pc[3] != null;
  const cacheTip = pc[2] != null
    ? `\n缓存读 ¥${pc[2]}${pc[3] != null ? ' · 缓存写 ¥' + pc[3] : ''}`
    : (pc[3] != null ? `\n缓存写 ¥${pc[3]}（缓存读按输入价估算）` : '\n缓存价未收录（按输入价估算）');
  // 与本地模型不是同一模型（版本或档位不同）的条目只是参考：不会被批量应用，应用前必须逐条确认
  const kind = rec.same_version ? '' : ' · 跨版本/档位参考，请确认';
  return `<span class="priceChip${extra || ''}${rec.same_version ? '' : ' ref'}" data-tip="${esc(rec.name)} · ${PRICE_SRC[rec.source] || rec.source}${rec.tier === 2 ? ' · 官方线' : ' · 中转参考'} · 置信 ${rec.confidence}%${kind}${hasCache ? ' · 含缓存价' : ''}${cacheTip}${rec.note ? '\n' + esc(rec.note) : ''}">¥${pc[0]} / ¥${pc[1]}</span>`;
}
// 价格数组的缓存段展示：「缓存 ¥2」（仅缓存读）、「缓存 ¥0.3 / ¥3.75」（读写都有）、
// 「缓存写 ¥3.75」（仅缓存写，内部 null 占位形态 [in,out,null,cw]）；全未配置返回空串
function cachePriceTxt(arr) {
  if (!Array.isArray(arr) || (arr[2] == null && arr[3] == null)) return '';
  if (arr[2] == null) return `缓存写 ¥${arr[3]}`; // 仅缓存写已配置（缓存读按输入价估算）
  return `缓存 ¥${arr[2]}${arr[3] != null ? ' / ¥' + arr[3] : ''}`;
}
function renderPricing() {
  const d = pricing.data;
  if (!d) return;
  document.getElementById('priceRate').value = d.usd_cny;
  const srcBits = Object.entries(d.catalog?.sources || {}).map(([k, s]) => `${s.label || k} ${Number(s.count || 0).toLocaleString('zh-CN')} 条${s.at ? ' · ' + agoTs(s.at) : '（未同步）'}`);
  document.getElementById('priceSync').textContent = `目录：内置 ${d.catalog?.builtin || 0} 条 · ` + (srcBits.join(' · ') || '尚未同步外部目录');
  const models = d.local_models || [];
  const unpricedWithRec = models.filter(m => !m.price && pricePrimary(m));
  const applyAll = document.getElementById('priceApplyAll');
  applyAll.disabled = !unpricedWithRec.length;
  applyAll.textContent = unpricedWithRec.length ? `全部应用推荐（${unpricedWithRec.length}）` : '全部应用推荐';
  patchHTML('priceModels', models.map((m, i) => {
    const rec = pricePrimary(m), refs = (m.recs || []).filter(r => r !== rec), altOpen = pricing.alt[i], editing = pricing.editing === i;
    const cacheUpdatable = m.price && (m.price[2] == null || m.price[3] == null) && rec?.price_cny && (rec.price_cny[2] != null || rec.price_cny[3] != null); // 本地缺缓存位而目录已收录
    // 现价是按别的模型条目应用来的（如旧版推荐把 glm-5.4 匹配到 glm-4.5 的价）：标出取自哪个条目，提示核实
    const offModel = m.price && m.price_off_model;
    const offTip = offModel ? `<span class="priceWarn" data-tip="这笔现价是按 ${m.meta.name} 的价应用来的，与 ${m.model} 不是同一版本/档位，费用估算可能偏差较大。请核实后手动定价，或移除后等待同版本价格收录">取自 ${esc(m.meta.name)}，非同一模型</span>` : '';
    const rows = [`<div class="priceRow${offModel ? ' offModel' : ''}" data-key="${esc(m.norm)}">`,
      `<div class="prMain"><div class="prName">${esc(m.model)}${m.price ? '<span class="badge active">已计价</span>' : '<span class="badge">未计价</span>'}</div>`,
      `<div class="prUse muted">${m.calls ? m.calls.toLocaleString('zh-CN') + ' 次调用 · 输入 ' + cnum(m.in_t) + ' · 输出 ' + cnum(m.out_t) : '本地无调用记录（仅配置）'}</div></div>`,
      `<div class="prCur">${m.price ? `<b>¥${m.price[0]} / ¥${m.price[1]}</b><span class="muted">每百万 tokens${cachePriceTxt(m.price) ? ' · ' + cachePriceTxt(m.price) : ' · 缓存按输入价'} · 来源 ${PRICE_SRC[m.meta?.source] || '手动'}${m.meta?.at ? ' · ' + agoTs(m.meta.at) : ''}</span>${offTip}` : '<span class="muted">未配置价格</span>'}</div>`,
      `<div class="prRec">${rec
        ? priceChip(rec) + `<button class="textButton" data-apply="${i}">应用</button>${refs.length ? `<button class="textButton" data-alt="${i}">${altOpen ? '收起' : '备选 ' + refs.length}</button>` : ''}`
        : (refs.length ? `<span class="muted">无同版本价格</span><button class="textButton" data-alt="${i}">${altOpen ? '收起参考' : '参考 ' + refs.length}</button>` : '<span class="muted">目录中无匹配</span>')}</div>`,
      `<div class="prOps"><button class="textButton" data-edit="${i}">${m.price ? '编辑' : '手动定价'}</button>${cacheUpdatable ? `<button class="textButton" data-cache="${i}" title="保留当前价格，仅补入目录收录而本地缺失的缓存读/写价">补缓存价</button>` : ''}${m.price ? `<button class="textButton" data-remove="${i}">移除</button>` : ''}</div>`,
      altOpen && refs.length ? `<div class="priceAlt">${refs.map((r) => `<div class="priceAltRow">${priceChip(r)}<span class="muted">${esc(r.name)} · ${PRICE_SRC[r.source]}${r.tier === 2 ? ' · 官方线' : ' · 中转'}</span><button class="textButton" data-apply-alt="${i}:${(m.recs || []).indexOf(r)}">应用</button></div>`).join('')}</div>` : '',
      editing ? `<div class="priceEdit"><input type="number" step="0.01" min="0" id="peIn" value="${m.price ? m.price[0] : rec?.price_cny[0] ?? ''}" placeholder="输入 ¥/百万"><input type="number" step="0.01" min="0" id="peOut" value="${m.price ? m.price[1] : rec?.price_cny[1] ?? ''}" placeholder="输出 ¥/百万"><input type="number" step="0.01" min="0" id="peCr" value="${m.price?.[2] ?? rec?.price_cny[2] ?? ''}" placeholder="缓存读（可选）"><input type="number" step="0.01" min="0" id="peCw" value="${m.price?.[3] ?? rec?.price_cny[3] ?? ''}" placeholder="缓存写（可选）"><button data-save="${i}">保存</button><button class="textButton" data-cancel="1">取消</button><span class="muted">口径：¥ 每百万 tokens · 缓存留空按输入价估算</span></div>` : '',
      `</div>`].join('');
    return rows;
  }).join('') || '<div class="empty">本地还没有模型调用记录。可在下方手动添加价格。</div>');
  renderPriceSearch();
}
function renderPriceSearch() {
  const out = document.getElementById('priceSearchOut');
  const results = pricing.data?.search;
  if (!results) { patchElement(out, ''); return; }
  patchElement(out, results.map((r, i) => `<div class="priceAltRow">${priceChip(r)}<span class="muted">${esc(r.name)} · ${PRICE_SRC[r.source] || r.source}${r.tier === 2 ? ' · 官方线' : ' · 中转'}${r.cur === 'USD' ? ` · $${r.in}/$${r.out}` : ''}${cachePriceTxt(r.price_cny) ? ' · ' + cachePriceTxt(r.price_cny) : ''}</span><button class="textButton" data-apply-search="${esc(r.key)}" data-price="${esc(JSON.stringify(r.price_cny))}">应用</button></div>`).join('') || '<div class="muted" style="padding:6px 0">目录中没有匹配的模型。</div>');
}
async function applyPrices(patch, meta) {
  try {
    const r = await callTool('set_prices', { prices: patch, meta: meta || undefined });
    toast(`已应用 ${r.applied} 条价格${r.removed ? `，移除 ${r.removed} 条` : ''}`);
    pricing.editing = null;
    await refreshPricing();
    if (state.tab === 'insights') loadInsights(true); // 费用 KPI / 日费用随之刷新
  } catch (e) { toast('保存失败：' + e.message); }
}
async function syncPriceSource(source, btn) {
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = '同步中…';
  document.getElementById('priceSync').textContent = `正在同步 ${source === 'litellm' ? 'LiteLLM' : 'OpenRouter'} 目录…`;
  try {
    const r = await callTool('sync_pricing', { source });
    toast(`${r.label} 已同步 ${r.count.toLocaleString('zh-CN')} 条参考价格`);
    await refreshPricing();
  } catch (e) {
    toast('同步失败：' + e.message);
    document.getElementById('priceSync').textContent = '同步失败：' + e.message;
  } finally { btn.disabled = false; btn.textContent = old; }
}
// 读取输入/输出（必填）+ 缓存读/写（可空）四个输入框，返回 2~4 元素价格数组；输入/输出非法时返回 null
function collectPriceInputs(inId = 'peIn', outId = 'peOut', crId = 'peCr', cwId = 'peCw') {
  const i = Number(document.getElementById(inId).value), o = Number(document.getElementById(outId).value);
  if (!(i >= 0) || !(o >= 0)) return null;
  const cr = document.getElementById(crId), cw = document.getElementById(cwId);
  const crv = cr && cr.value.trim() !== '' ? Number(cr.value) : null;
  const cwv = cw && cw.value.trim() !== '' ? Number(cw.value) : null;
  if (crv != null && !(crv >= 0)) return null;
  if (cwv != null && !(cwv >= 0)) return null;
  return crv == null && cwv == null ? [i, o] : [i, o, crv, cwv];
}
function bootPricing() {
  const dialog = document.createElement('dialog');
  dialog.id = 'priceDialog';
  dialog.className = 'inspectorDialog pricingDialog';
  dialog.setAttribute('aria-labelledby', 'priceTitle');
  dialog.innerHTML = `<div class="inspectorHead"><div><div class="muted">洞察 · 费用估算</div><h2 id="priceTitle">模型价格管理</h2></div><button class="closeButton" aria-label="关闭价格管理">×</button></div>
  <div class="priceToolbar">
    <label class="muted" for="priceRate">汇率 1 USD =</label><input id="priceRate" type="number" step="0.05" min="0.5" max="50" style="width:64px" aria-label="美元兑人民币汇率"><span class="muted">CNY · 用于换算目录美元价</span>
    <button data-sync="litellm" title="社区维护的全厂商价格目录（约 6000 条）">同步 LiteLLM</button>
    <button data-sync="openrouter" title="OpenRouter 直连/中转挂牌价（约 470 条）">同步 OpenRouter</button>
    <span id="priceSync" class="muted"></span>
    <button id="priceApplyAll" class="textButton" style="margin-left:auto">全部应用推荐</button>
  </div>
  <div id="priceBody"><div class="priceModels" id="priceModels"></div>
  <div class="priceSearchRow"><input type="search" id="priceSearch" class="searchInput" placeholder="搜索目录模型（gpt / claude / deepseek / glm …），回车查看参考价" aria-label="搜索价格目录"></div>
  <div id="priceSearchOut"></div>
  <div class="priceAdd">
    <input id="priceAddKey" class="searchInput" placeholder="手动添加：模型 key（glm-5.3 / deepseek-chat / *）">
    <input id="priceAddIn" type="number" step="0.01" min="0" placeholder="输入 ¥/百万">
    <input id="priceAddOut" type="number" step="0.01" min="0" placeholder="输出 ¥/百万">
    <input id="priceAddCr" type="number" step="0.01" min="0" placeholder="缓存读（可选）">
    <input id="priceAddCw" type="number" step="0.01" min="0" placeholder="缓存写（可选）">
    <button id="priceAddBtn">添加</button>
  </div>
  <div class="muted" style="margin-top:10px">价格保存在 ~/.glm-usage/config.json（仅本地）。费用 = 纯输入×输入价 + 输出×输出价 + 缓存读×缓存读价 + 缓存写×缓存写价；未配置缓存价时该部分按输入价估算（内置目录与同步目录已尽量收录官方缓存命中价）。同步只更新参考目录，不会自动改写已配置价格；内置参考价可在编辑中随时覆盖。</div></div>`;
  document.body.append(dialog);
  dialog.querySelector('.closeButton').onclick = () => dialog.close();
  dialog.addEventListener('close', () => { pricing.ticket++; hideTip(); });
  dialog.addEventListener('click', async e => {
    const sync = e.target.closest('[data-sync]');
    if (sync) { syncPriceSource(sync.dataset.sync, sync); return; }
    const apply = e.target.closest('[data-apply]');
    if (apply) {
      const m = pricing.data.local_models[Number(apply.dataset.apply)];
      const rec = pricePrimary(m);
      if (rec) applyPrices({ [m.norm]: rec.price_cny }, { [m.norm]: { source: rec.source, at: Date.now(), name: rec.name } });
      return;
    }
    const applyAlt = e.target.closest('[data-apply-alt]');
    if (applyAlt) {
      const [i, j] = applyAlt.dataset.applyAlt.split(':').map(Number);
      const m = pricing.data.local_models[i], rec = m?.recs?.[j];
      if (rec) applyPrices({ [m.norm]: rec.price_cny }, { [m.norm]: { source: rec.source, at: Date.now(), name: rec.name } });
      return;
    }
    const cacheBtn = e.target.closest('[data-cache]');
    if (cacheBtn) { // 逐位合并：已有缓存价保留，只补缺失的位（整体替换会静默丢掉已配的缓存写价）
      const m = pricing.data.local_models[Number(cacheBtn.dataset.cache)], rec = pricePrimary(m);
      if (m && rec) {
        const cur = m.price, ref = rec.price_cny;
        const arr = [cur[0], cur[1], cur[2] ?? ref[2] ?? null, cur[3] ?? ref[3] ?? null];
        applyPrices({ [m.norm]: arr }, { [m.norm]: { ...(m.meta || {}), at: Date.now(), note: '补缓存价（保留已有缓存位）' } });
      }
      return;
    }
    const applySearch = e.target.closest('[data-apply-search]');
    if (applySearch) {
      const b = applySearch;
      const key = b.dataset.applySearch;
      const pc = JSON.parse(b.dataset.price || '[]');
      // 目录参考价 [输入, 输出, 缓存读?, 缓存写?]；直接发送原始 4 元组（服务端只裁剪尾部 null，
      // 保留内部 null 占位，避免本地过滤把缓存写位移到缓存读位）
      applyPrices({ [key]: pc }, { [key]: { source: 'manual', at: Date.now(), note: '目录检索应用' } });
      return;
    }
    if (e.target.closest('#priceApplyAll')) {
      const patch = {}, meta = {};
      for (const m of pricing.data.local_models.filter(x => !x.price)) {
        const rec = pricePrimary(m);
        if (!rec) continue;
        patch[m.norm] = rec.price_cny;
        meta[m.norm] = { source: rec.source, at: Date.now(), name: rec.name };
      }
      if (Object.keys(patch).length) applyPrices(patch, meta);
      return;
    }
    const alt = e.target.closest('[data-alt]');
    if (alt) { const i = Number(alt.dataset.alt); pricing.alt[i] = !pricing.alt[i]; renderPricing(); return; }
    const edit = e.target.closest('[data-edit]');
    if (edit) { pricing.editing = Number(edit.dataset.edit); renderPricing(); setTimeout(() => document.getElementById('peIn')?.focus(), 30); return; }
    if (e.target.closest('[data-cancel]')) { pricing.editing = null; renderPricing(); return; }
    const save = e.target.closest('[data-save]');
    if (save) {
      const m = pricing.data.local_models[Number(save.dataset.save)];
      const arr = collectPriceInputs();
      if (!arr) { toast('请输入有效的价格（≥0）'); return; }
      applyPrices({ [m.norm]: arr }, { [m.norm]: { source: 'manual', at: Date.now() } });
      return;
    }
    const remove = e.target.closest('[data-remove]');
    if (remove) {
      const m = pricing.data.local_models[Number(remove.dataset.remove)];
      if (m) applyPrices({ [m.norm]: null });
      return;
    }
    if (e.target.closest('#priceAddBtn')) {
      const key = document.getElementById('priceAddKey').value.trim().toLowerCase();
      const arr = collectPriceInputs('priceAddIn', 'priceAddOut', 'priceAddCr', 'priceAddCw');
      if (!key || !arr) { toast('请填写模型 key 与输入/输出价格'); return; }
      applyPrices({ [key]: arr }, { [key]: { source: 'manual', at: Date.now() } });
      return;
    }
    if (e.target === dialog) {
      const r = dialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
    }
  });
  document.getElementById('priceRate').addEventListener('change', async e => {
    const v = Number(e.target.value);
    if (!(v >= 0.5 && v <= 50)) { toast('汇率需在 0.5~50 之间'); e.target.value = pricing.data?.usd_cny || 7.2; return; }
    try { await callTool('set_prices', { usd_cny: v }); toast(`汇率已设为 ${v}`); refreshPricing(); }
    catch (err) { toast('保存失败：' + err.message); }
  });
  let searchTimer = null;
  document.getElementById('priceSearch').addEventListener('input', e => {
    clearTimeout(searchTimer);
    const q = e.target.value.trim();
    searchTimer = setTimeout(() => { pricing.query = q; refreshPricing(); }, q ? 350 : 0);
  });
}
bootPricing();
