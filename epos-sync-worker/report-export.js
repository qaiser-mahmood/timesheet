'use strict';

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

function parseTransactionExport(text, { from, to, count, anchors = [] }) {
  const [header = [], ...rows] = csvRecords(text);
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

async function downloadTransactionExport(page) {
  const label = /^(?:export|download)(?:\s+(?:(?:the|as|to|all)\s+)*(?:transactions?|report|data|csv|file)(?:\s*\(csv\))?)*$/i;
  const control = page.getByRole('button', {name: label})
    .or(page.locator('button:has(svg[data-testid*="FileDownload"]), button:has(svg[data-testid="DownloadIcon"]), button[title*="export" i], button[aria-label*="export" i]'))
    .and(page.locator(':visible')).first();
  if (!await control.count()) return null;
  const original = await control.elementHandle();
  try {
    const pending = page.waitForEvent('download', {timeout:16000}).catch(() => null);
    await control.click({timeout:5000});
    const csv = page.getByRole('menuitem', {name:/csv/i}).or(page.getByRole('button', {name:/^(?:export (?:as |to )?|download )?csv(?: file)?$/i})).and(page.locator(':visible')).first();
    // Some versions download immediately, others show a CSV option.
    const choice = await Promise.race([pending.then(() => false), csv.waitFor({timeout:2200}).then(() => true, () => false)]);
    if (choice && !await csv.evaluate((el, original) => el === original, original)) await csv.click({timeout:5000});
    const download = await pending;
    if (!download) return null;
    try {
      if (!/\.csv$/i.test(download.suggestedFilename())) throw Error('Epos downloaded an unexpected report format.');
      const stream = await download.createReadStream();
      if (!stream) throw Error('Epos report download failed.');
      const chunks = []; let length = 0;
      for await (const chunk of stream) {
        length += chunk.length;
        if (length > 32 * 1024 * 1024) throw Error('Epos export exceeds the worker download size limit.');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString('utf8');
    } finally { await download.delete().catch(() => {}); }
  } finally { await original?.dispose(); }
}
async function readAsOnePage(page, count, anchors, readRows) {
  // Use this only when an offered page size fits the entire report.
  const footer = page.locator('.MuiTablePagination-root:visible').first();
  const selector = footer.getByRole('combobox').first();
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
  do {
    const label = (await footer.innerText()).replace(/,/g,'');
    const range = label.match(/\b(\d+)\s*[-–—]\s*(\d+)\s+(?:of|\/)\s*(\d+)/i);
    if (range && Number(range[1]) === 1 && Number(range[2]) === count && Number(range[3]) === count) {
      const rows = await readRows();
      const byId = new Map(rows.filter(r => r.eposId).map(r => [r.eposId, r]));
      if (rows.length === count && byId.size === count && anchors.every(r =>
        byId.get(r.eposId)?.date === r.date && byId.get(r.eposId)?.amount === r.amount)) return rows;
    }
    await page.waitForTimeout(300);
  } while (Date.now() < deadline);
  throw Error('Epos did not display the complete report at the selected page size. Partial sales were not saved.');
}
module.exports = {parseTransactionExport, downloadTransactionExport, readAsOnePage};
