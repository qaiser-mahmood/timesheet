'use strict';

const observedReports = new WeakMap();
function observeReportCounts(page) {
  if (observedReports.has(page)) return;
  const state = { generation: 0, counts: [], batches: [] };
  observedReports.set(page, state);
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) { state.generation++; state.counts = []; state.batches = []; }
  });
  page.on('response', async res => {
    const generation = state.generation;
    try {
      const url = new URL(res.url());
      if (page.url?.().startsWith('https://reporting.eposnowhq.com/transactions') &&
          /^(?:xhr|fetch)$/.test(res.request?.().resourceType()) && /transaction|report|export/i.test(url.pathname)) {
        const kind = /export/i.test(url.pathname) ? 'export' : /transaction/i.test(url.pathname) ? 'transactions' : 'report';
        const domain = url.hostname.replace(/[^.]+(?=\.[^.]+\.[^.]+$)/,'service').split('.').slice(-3).join('.');
        console.log('[EposSource] Report request:', kind, domain, res.status(), (res.headers()['content-type'] || '').split(';')[0]);
      }
      if (url.protocol !== 'https:' || !/(?:^|\.)(?:eposnowhq|eposnow)\.com$/i.test(url.hostname) ||
          !/transaction/i.test(url.pathname) || res.status() !== 200 ||
          !/json/i.test(res.headers()['content-type'] || '') || Number(res.headers()['content-length']) > 4000000) return;
      const bytes = await res.body();
      if (bytes.length > 4000000 || generation !== state.generation) return;
      const payload = JSON.parse(bytes.toString('utf8'));
      if (Array.isArray(payload?.transaction) && payload.transaction.length && payload.transaction.length <= 30000) {
        // Keep only the six fields needed for sales. Staff, customer and receipt details stay out of the cache.
        const project = (v, keys) => {
          if (Array.isArray(v)) return v.map(e => typeof e === 'object' && e ? keys.map(k=>e[k]).find(s=>typeof s==='string') : e).join(', ');
          if (v && typeof v==='object') return keys.map(k=>v[k]).find(s=>typeof s==='string' || typeof s==='number');
          return v;
        };
        const batch = payload.transaction.map(r => [
          typeof r?.transactionId === 'number' && !Number.isSafeInteger(r.transactionId) ? '' : r?.transactionId,
          r?.date, project(r?.location,['name','locationName']), project(r?.paymentMethod,['name','paymentMethod','type']),
          project(r?.amount,['amount','value']), project(r?.currency,['code','currencyCode'])].map(v=>String(v ?? '').trim()));
        state.batches = [batch,...state.batches].slice(0,3);
      }
      const fields = obj => Object.keys(obj && typeof obj === 'object' ? obj : {}).filter(k =>
        /^(?:transaction|id|date|time|amount|value|tax|tender|payment|page|limit|offset|size|total|count|record|data|result|list|item|sale|gross|net|currency|location|device|name|type|method|details|status|meta|has|more|next|created|at|summary|response|number|entries|s|_)+$/i.test(k)).slice(0,30);
      const groups = [payload, payload?.data, payload?.result].filter(Boolean).flatMap(obj =>
        Array.isArray(obj) ? [obj] : Object.values(obj).filter(Array.isArray));
      console.log('[EposSource] Report structure:', JSON.stringify({fields:fields(payload),
        dataFields:fields(payload?.data), lists:groups.slice(0,4).map(list=>({count:list.length,fields:fields(list[0])}))}));
      const result = transactionPageCount(payload);
      if (result) state.counts = [result, ...state.counts].slice(0, 5);
    } catch { /* Report metadata is optional. Never log response bodies or headers. */ }
  });
}
function transactionPageCount(payload) {
  if (!payload || typeof payload !== 'object') return;
  for (const scope of [payload, payload.data, payload.result]) {
    if (!scope || typeof scope !== 'object') continue;
    const rows = [scope.transactions, scope.items, scope.results, scope.data].find(Array.isArray);
    const value = scope.totalCount ?? scope.totalRecords ?? scope.totalItems ?? scope.pagination?.totalCount ?? scope.pagination?.totalItems;
    if (!Array.isArray(rows) || !rows.length || !Number.isSafeInteger(value) || value < rows.length) continue;
    if (!rows.every(r => r && /^\d+$/.test(r.transactionId ?? r.TransactionId ?? '') && (r.date || r.Date))) continue;
    return {total: value, ids:new Set(rows.map(r => String(r.transactionId ?? r.TransactionId)))};
  }
}
function observedCount(page, anchors) {
  if (!anchors.length) return null;
  const totals = new Set((observedReports.get(page)?.counts || [])
    .filter(r => anchors.every(a => a.eposId && r.ids.has(a.eposId))).map(r => r.total));
  return totals.size === 1 ? [...totals][0] : null;
}

// Executed in the report tab. Read the range independently of the Next control.
function reportNavigation({parsedRows, collected, rangeOnly, priorTotal}) {
  const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const root = document.querySelector('main, [role="main"]') || document.body;
  const footer = Array.from(root.querySelectorAll('.MuiTablePagination-root, .MuiDataGrid-footerContainer')).find(visible);
  const labelRange = /(?:^|\b)(\d+)\s*(?:[-–—]|to)\s*(\d+)\s*(?:of|\/)\s*(\d+)(?!\d)/i;
  const texts = Array.from(root.querySelectorAll('[role="status"], [aria-live], nav[aria-label], .MuiTablePagination-displayedRows, p, span'))
    .filter(visible).map(el => (el.innerText || '').trim().replace(/,/g,'')).filter(t => t.length < 100);
  const matches = texts.map(t => /^(?:showing\s+)?\d+\s*(?:[-–—]|to)\s*\d+\s*(?:of|\/)\s*\d+(?:\s+(?:transactions?|rows?|entries|results?))?\.?$/i.test(t) && t.match(labelRange)).filter(Boolean);
  const range = (footer?.innerText || '').replace(/,/g,'').match(labelRange) ||
    (new Set(matches.map(m=>m.slice(1).join('/'))).size === 1 ? matches[0] : null);
  if (rangeOnly) return range ? {start:Number(range[1]),end:Number(range[2])} : null;
  const totalLabels = texts.map(t => t.match(/^(?:total\s+)?(\d+)\s+transactions?(?:\s+in total)?$/i) ||
    t.match(/^total transactions?\s*[:(]?\s*(\d+)\)?$/i)).filter(Boolean);
  const explicit = new Set(totalLabels.map(m => Number(m[1])));
  const total = range ? Number(range[3]) : explicit.size === 1 ? [...explicit][0] : priorTotal;
  const rangeText = range ? range[0] : 'unknown range';
  const issue = range && (parsedRows !== Number(range[2])-Number(range[1])+1 || collected !== Number(range[2]))
    ? 'Epos displayed ' + rangeText + ', but the readable transaction count did not match.' : null;
  if (!issue && total != null && collected === total && (!range || Number(range[2]) === total)) return null;
  const names = el => [el.getAttribute('aria-label'), el.title, el.innerText].filter(Boolean);
  const buttons = Array.from(root.querySelectorAll('button, [role="button"], a[rel="next"]')).filter(visible);
  const next = btn => names(btn).some(n => /^(?:go to (?:the )?)?next(?: page)?$/i.test(n.trim())) ||
    (footer?.contains(btn) && btn.querySelector('svg[data-testid="KeyboardArrowRightIcon"], svg[data-testid="NavigateNextIcon"]'));
  const control = buttons.find(b => footer?.contains(b) && next(b)) ||
    buttons.find(b => names(b).some(n => /^(?:go to (?:the )?)?next page$/i.test(n.trim()))) ||
    buttons.find(b => b.matches('a[rel="next"]') && b.closest('nav[aria-label*="pagination" i]') && b.origin === location.origin && b.pathname === location.pathname) ||
    (!footer && buttons.find(b => names(b).some(n => /^(?:load|show) more(?: transactions)?$|^more transactions$/i.test(n.trim()))));
  const unavailable = !control || control.disabled || control.getAttribute('aria-disabled') === 'true';
  if (!unavailable) control.setAttribute('data-epos-sync-next','active');
  return {total, rangeText, issue, unavailable:!!unavailable, nextStart: range ? Number(range[2])+1 : null};
}

// Read the standard Transactions export. Keep IDs as strings and ignore customer/staff columns.
function csvRecords(text) {
  const records = [];
  let row = [], field = '', quoted = false, closed = false;
  const endField = () => { row.push(field.trim()); field = ''; closed = false; };
  const endRow = () => { endField(); if (row.some(Boolean)) records.push(row); row = []; };
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (c === ',') endField();
    else if (c === '\r' || c === '\n') { if (c === '\r' && text[i + 1] === '\n') i++; endRow(); }
    else if (c === '"' && !field && !closed) quoted = true;
    else if (closed || c === '"') throw Error('Invalid quoting in Epos export.');
    else field += c;
  }
  if (quoted) throw Error('Incomplete quoted field in Epos export.');
  endRow();
  return records;
}

function parseTransactionExport(text, options) {
  return parseReportRecords(csvRecords(text), options);
}
function parseReportRecords(records, { from, to, count, anchors = [] }) {
  const [header = [], ...rows] = records;
  const fields = header.map(x => x.toLowerCase());
  for (const f of ['transactionid','date','amount','paymentmethod','currency','location']) {
    if (fields.filter(h => h === f).length !== 1) throw Error('Epos export is missing an unambiguous ' + f + ' column.');
  }
  if (!Number.isSafeInteger(count) || count <= 0 || rows.length !== count)
    throw Error('Epos export has ' + rows.length + ' records but the report shows ' + count + '.');
  const byId = new Map();
  for (const row of rows) {
    const get = f => row[fields.indexOf(f)];
    const id = get('transactionid'), amount = get('amount'), dateTime = get('date');
    const ts = /^(\d{4}-\d\d-\d\d)[T ]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.\d+)?)?$/.exec(dateTime);
    if (row.length !== header.length || !/^\d+$/.test(id) || byId.has(id) || !ts ||
        !Number.isFinite(Date.parse(ts[1])) || new Date(ts[1]).toISOString().slice(0,10) !== ts[1] ||
        ts[1] < from || ts[1] > to || !/^-?\d+(?:\.\d{1,2})?$/.test(amount) ||
        !Number.isSafeInteger(Math.round(Number(amount) * 100)) ||
        get('currency') !== 'AUD' || get('location').trim().toLowerCase() !== 'anatolya kebabs') {
      throw Error('Epos export contains an invalid, duplicate, wrong-shop or out-of-range transaction.');
    }
    const method = get('paymentmethod');
    if (!/^(cash|card|eftpos|visa|mastercard)$/i.test(method))
      throw Error('Epos export contains a split or unrecognised payment method. Verify its tender amounts before saving.');
    const time = ts.slice(2).filter(Boolean).join(':');
    byId.set(id, { eposId: id, date: ts[1], time, hour: ts[2] + ':00', amount: Number(amount),
      isCash: /^cash$/i.test(method), raw: [ts[1], time, method, amount].join(' ') });
  }
  if (anchors.some(a => { const t = byId.get(a.eposId); return !t || t.date !== a.date ||
    Math.round(t.amount * 100) !== Math.round(a.amount * 100); })) {
    throw Error('Epos export does not match the transactions visible on the report.');
  }
  return Array.from(byId.values());
}

function fullReportRows(page, options) {
  const {count, anchors} = options;
  if (!anchors?.length || !anchors.every(r => r.eposId && r.time)) return null;
  const header=['transactionId','date','location','paymentMethod','amount','currency'];
  const targetTime = str => {
    const m = String(str).trim().match(/^(\d{1,2}):(\d\d)(?::\d\d)?\s*([ap]m)?$/i);
    if (!m) return null;
    const h = m[3] ? (Number(m[1])%12 + (/^p/i.test(m[3]) ? 12 : 0)) : Number(m[1]);
    return String(h).padStart(2,'0') + ':' + m[2];
  };
  const perth = new Intl.DateTimeFormat('sv-SE',{timeZone:'Australia/Perth',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  for (const batch of observedReports.get(page)?.batches || []) {
    if (batch.length !== count) continue;
    const ids = new Set(batch.map(r=>r[0]));
    if (!anchors.every(r=>ids.has(r.eposId))) continue;
    let lastError = 'timestamps do not match the displayed report';
    for (const naiveUtc of [false,true]) {
      try {
        const converted=batch.map(([id,date,shop,pay,amount,currency])=>{
          const zoned=/(?:Z|[+-]\d\d:\d\d)$/i.test(date);
          const stamp = zoned || naiveUtc ? perth.format(new Date(zoned ? date : date+'Z')) : date;
          return [id,stamp,shop,pay,amount,currency];
        });
        const rows=parseReportRecords([header,...converted],options), byId=new Map(rows.map(r=>[r.eposId,r]));
        if (anchors.every(a=>targetTime(a.time)===targetTime(byId.get(a.eposId)?.time))) return rows;
      } catch (e) {lastError=e.message;}
    }
    console.warn('[EposSource] Response validation counts:', JSON.stringify({rows:batch.length,
      ids:ids.size, shopMatches:batch.filter(r=>r[2].toLowerCase()==='anatolya kebabs').length,
      aud:batch.filter(r=>r[5]==='AUD').length, money:batch.filter(r=>/^-?\d+(?:\.\d{1,2})?$/.test(r[4])).length,
      tender:batch.filter(r=>/^(cash|card|eftpos|visa|mastercard)$/i.test(r[3])).length,
      isoDates:batch.filter(r=>/^\d{4}-\d\d-\d\d[T ]/.test(r[1])).length}));
    throw Error('Epos returned a complete report response, but verification failed: ' + lastError);
  }
  return null;
}

async function downloadTransactionExport(page, sourceReady = () => false) {
  const label = /^(?:export|download)(?:\s+(?:(?:the|as|to|all)\s+)*(?:transactions?|report|data|csv|file)(?:\s*\(csv\))?)*$/i;
  const control = page.getByRole('button', {name: label})
    .or(page.locator('button:has(svg[data-testid*="FileDownload"]), button:has(svg[data-testid="DownloadIcon"]), button[title*="export" i], button[aria-label*="export" i]'))
    .and(page.locator(':visible')).first();
  if (!await control.count()) return null;
  const dialog = page.getByRole('dialog').or(page.getByRole('alertdialog')).and(page.locator(':visible')).last();
  // Only interact with a dialog opened by this export action.
  if (await dialog.count()) throw Error('An existing dialog is covering the Epos report. No sales were saved.');
  let file, confirmed = false, described = false;
  const onDownload = item => { file = item; };
  page.on('download', onDownload);
  try {
    await control.click({timeout:5000});
    const started = Date.now();
    for (let poll = 0; poll < 180 && !file && !sourceReady() && Date.now() - started < (confirmed ? 45000 : 9000); poll++) {
      if (!confirmed && await dialog.count()) {
        const body = await dialog.innerText();
        if (!described) {
          const words = s => (String(s || '').toLowerCase().match(/[a-z]+/g) || []).filter(w=>
            /^(?:export|download|request|csv|as|report|transactions?|to|file|confirm|cancel|close|ok|save|generate|select|columns?|include|email|send|next|back|details?|summary|all|yes|continue|data|current|filtered|view|format|print|custom|date|range|selected|settings|options?|default|time|start|end)$/.test(w)).join(' ');
          const labels = await dialog.getByRole('button').allTextContents();
          console.log('[EposSource] Export dialog actions:', JSON.stringify(labels.slice(0,12).map(words)));
          described = true;
        }
        if (/\b(?:export|download|csv)\b/i.test(body) && !await dialog.locator('input[type="email"]:visible').count() &&
            !/(?:sent|delivered?|send) (?:to .*?email|(?:by|via) e-?mail)|email you (?:a|the) (?:link|report)/i.test(body)) {
          const csv = dialog.getByRole('radio', {name:/^csv(?: file)?$/i}).first();
          if (await csv.count() && !await csv.isChecked()) await csv.check({timeout:3000});
          const action = dialog.getByRole('button', {name:label}).or(dialog.getByRole('link', {name:label}))
            .or(dialog.getByRole('button', {name:/^(?:csv|confirm|save|continue|generate|yes|ok|generate (?:csv|report)|(?:confirm|request) (?:export|download)|yes,? (?:export|download))$/i})).and(page.locator(':visible')).last();
          if (await action.count() && await action.isEnabled()) { await action.click({timeout:4000}); confirmed = true; }
        }
      } else if (!confirmed) {
        const menu = page.getByRole('menuitem', {name:/csv/i}).and(page.locator(':visible')).first();
        if (await menu.count()) { await menu.click({timeout:4000}); confirmed = true; }
      }
      if (!file) await page.waitForTimeout(250);
    }
    if (!file) {
      if (sourceReady()) return null;
      if (await dialog.count()) {
        const close = dialog.getByRole('button', {name:/^(cancel|close|done|ok)$/i}).and(page.locator(':visible')).first();
        if (await close.count()) await close.click({timeout:3500});
        else await page.keyboard.press('Escape');
        await dialog.waitFor({state:'hidden',timeout:3500}).catch(() => {
          throw Error('Epos did not finish or close its export dialog. No sales were saved.');
        });
      }
      return null;
    }
    if (!/\.csv$/i.test(file.suggestedFilename())) throw Error('Epos downloaded an unexpected report format.');
    const stream = await file.createReadStream();
    if (!stream) throw Error('Epos report download failed.');
    const chunks = []; let length = 0;
    for await (const chunk of stream) {
      length += chunk.length;
      if (length > 32 * 1024 * 1024) throw Error('Epos export exceeds the worker download size limit.');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    page.off('download', onDownload);
    if (file) await file.delete().catch(() => {});
  }
}
async function readAsOnePage(page, count, anchors, readRows) {
  // Use this only when an offered page size fits the entire report.
  const footer = page.locator('.MuiTablePagination-root:visible').first();
  const selector = footer.getByRole('combobox').or(footer.locator('[aria-haspopup="listbox"], select')).and(page.locator(':visible')).first();
  if (!await selector.count()) return null;
  let sizes;
  if (await selector.evaluate(e => e.tagName === 'SELECT')) {
    sizes = await selector.locator('option').allTextContents();
  } else {
    await selector.click({timeout:5000});
    const list = page.getByRole('listbox').last();
    await list.waitFor({timeout:3000});
    sizes = await list.getByRole('option').allTextContents();
  }
  const size = sizes.map(s => s.trim()).filter(s => /^\d+$/.test(s) && Number(s) >= count)
    .sort((a,b) => Number(a) - Number(b))[0];
  const native = await selector.evaluate(e => e.tagName === 'SELECT');
  if (!size) { if (!native) await page.keyboard.press('Escape'); return null; }
  if (native) await selector.selectOption({label:size});
  else await page.getByRole('listbox').last().getByRole('option', {name:size, exact:true}).click();
  const deadline = Date.now() + 12000;
  let lastRange, lastCount;
  do {
    const label = (await footer.innerText()).replace(/,/g,'');
    const range = label.match(/\b(\d+)\s*[-–—]\s*(\d+)\s+(?:of|\/)\s*(\d+)/i);
    lastRange = range?.[0];
    if (range && Number(range[1]) === 1 && Number(range[2]) === count && Number(range[3]) === count) {
      const rows = await readRows();
      lastCount = rows.length;
      const byId = new Map(rows.filter(r => r.eposId).map(r => [r.eposId, r]));
      if (rows.length === count && byId.size === count && anchors.every(r =>
        byId.get(r.eposId)?.date === r.date && byId.get(r.eposId)?.amount === r.amount)) return rows;
    }
    await page.waitForTimeout(300);
  } while (Date.now() < deadline);
  console.warn('[EposSource] Expanded page:', JSON.stringify({requested:size,expected:count,range:lastRange,readable:lastCount}));
  throw Error('Epos did not display the complete report at the selected page size. Partial sales were not saved.');
}
module.exports = {parseTransactionExport, downloadTransactionExport, readAsOnePage, observeReportCounts, observedCount, transactionPageCount, reportNavigation, fullReportRows};
