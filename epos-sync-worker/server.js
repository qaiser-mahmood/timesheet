require('dotenv').config();
const express = require('express');
const cron = require('node-cron');
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createSessionStore } = require('./session-store');
const { parseTransactionExport, downloadTransactionExport, readAsOnePage, observeReportCounts, observedCount, reportNavigation, fullReportRows } = require('./report-export');

function numberOrDefault(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function rosterHours(total, tax, cash, store, name) {
  const totalUnits = Math.max(0, Math.round(numberOrDefault(total) * 100));
  let taxUnits = 0;
  let cashUnits = 0;
  if (String(name).trim().toLowerCase() !== 'qaiser') {
    if (store !== 'green_juice') {
      // Older rows may have only the cash allocation. Explicit zero tax is meaningful.
      const assignedTax = numberOrDefault(tax, totalUnits / 100 - numberOrDefault(cash));
      taxUnits = Math.min(totalUnits, Math.max(0, Math.round(assignedTax * 100)));
    }
    cashUnits = totalUnits - taxUnits;
  }
  return { total_hours: totalUnits / 100, tax_hours: taxUnits / 100, cash_hours: cashUnits / 100 };
}

function staffRates(staff) {
  const isOwner = String(staff.name ?? staff.name_key).trim().toLowerCase() === 'qaiser';
  const cashRate = isOwner ? 0 : numberOrDefault(staff.cash_rate, 25);
  const taxRate = isOwner ? 0 : numberOrDefault(staff.tax_rate, 30);
  const gjCashRate = isOwner ? 0 : numberOrDefault(staff.gj_cash_rate, cashRate);
  const gjSundayRate = isOwner ? 0 : numberOrDefault(staff.gj_sunday_rate, gjCashRate);
  return { cashRate, taxRate, gjCashRate, gjSundayRate };
}

async function loadRosterRates() {
  const rows = await supabaseServerFetchAll('staff_rate_history?select=*&order=name_key.asc,effective_from.desc');
  const history = new Map();
  for (const row of rows) {
    if (!history.has(row.name_key)) history.set(row.name_key, []);
    history.get(row.name_key).push(row);
  }
  return history;
}

function ratesForShift(history, name, store, date, savedCashRate, savedTaxRate) {
  const key = String(name).trim().toLowerCase();
  if (key === 'qaiser') return { cashRate: 0, taxRate: 0 };
  const isGj = store === 'green_juice';
  const record = history.get(key)?.find(r => r.effective_from <= date);
  if (!record) {
    return { cashRate: numberOrDefault(savedCashRate), taxRate: isGj ? 0 : numberOrDefault(savedTaxRate) };
  }
  const rates = staffRates(record);
  if (!isGj) return { cashRate: rates.cashRate, taxRate: rates.taxRate };
  const sunday = new Date(date + 'T12:00:00Z').getUTCDay() === 0;
  return { cashRate: sunday ? rates.gjSundayRate : rates.gjCashRate, taxRate: 0 };
}

// Configuration
const PORT = process.env.PORT || 3000;
const EPOS_USERNAME = process.env.EPOS_USERNAME || '';
const EPOS_PASSWORD = process.env.EPOS_PASSWORD || '';
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://ckyutsdgpdamnhsqoail.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || '';
const TIMEZONE = process.env.TIMEZONE || process.env.TZ || 'Australia/Perth';
const OPERATING_START_HOUR = parseInt(process.env.OPERATING_START_HOUR || '9', 10); // 9 AM
const OPERATING_END_HOUR = parseInt(process.env.OPERATING_END_HOUR || '20', 10);    // 8 PM (20:00)
const PEAK_START_HOUR = parseInt(process.env.PEAK_START_HOUR || '11', 10); // 11 AM
const PEAK_END_HOUR = parseInt(process.env.PEAK_END_HOUR || '15', 10);     // 3 PM
const PEAK_INTERVAL_MINUTES = parseInt(process.env.PEAK_INTERVAL_MINUTES || '5', 10);
const OFFPEAK_INTERVAL_MINUTES = parseInt(process.env.OFFPEAK_INTERVAL_MINUTES || '15', 10);
const sessionStore = createSessionStore({
  file: path.join(__dirname, 'storageState.json'),
  username: EPOS_USERNAME,
  bucket: process.env.EPOS_SESSION_BUCKET,
  encryptionKey: process.env.EPOS_SESSION_KEY,
  projectUrl: process.env.SUPABASE_URL,
  serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY
});
const TARGET_URL = 'https://reporting.eposnowhq.com/transactions';

// Loyverse POS Configuration (Green Juice Bar)
const LOYVERSE_TOKEN = process.env.LOYVERSE_TOKEN || '';
const LOYVERSE_API_BASE = 'https://api.loyverse.com/v1.0';

// Learned Expense Rules Persistence
const LEARNED_RULES_FILE = path.join(__dirname, 'learned_expense_rules.json');
let learnedExpenseRules = [];
function loadLearnedExpenseRules() {
  try {
    if (fs.existsSync(LEARNED_RULES_FILE)) {
      learnedExpenseRules = JSON.parse(fs.readFileSync(LEARNED_RULES_FILE, 'utf8'));
    }
  } catch (e) {
    console.warn('Could not load learned_expense_rules.json:', e.message);
  }
}
loadLearnedExpenseRules();

function saveLearnedExpenseRules() {
  try {
    fs.writeFileSync(LEARNED_RULES_FILE, JSON.stringify(learnedExpenseRules, null, 2), 'utf8');
  } catch (e) {
    console.warn('Could not save learned_expense_rules.json:', e.message);
  }
}

// Whitelisted management email accounts (Server-enforced, configurable via Render Env Var or code)
const DEFAULT_MANAGERS = [
  'hqmahmood@gmail.com',
  'anatolyakebabs@gmail.com'
];
const AUTHORIZED_MANAGERS = process.env.AUTHORIZED_MANAGERS
  ? process.env.AUTHORIZED_MANAGERS.split(',').map(e => e.trim().toLowerCase()).filter(Boolean)
  : DEFAULT_MANAGERS;

// State tracker
const appState = {
  browser: null,
  context: null,
  activePage: null,
  isSyncing: false,
  isLoggingIn: false,
  isPaused: false,
  pending2FACode: null,
  lastSyncTime: null,
  lastSyncResult: null,
  isAuthenticated: false,
  consecutiveFailures: 0,
  autoLoginRetryAfter: 0,
  telegramOffset: 0,
  activeSyncProgress: {
    isSyncing: false,
    currentChunk: 0,
    totalChunks: 0,
    currentRange: '',
    totalTx: 0,
    status: 'idle'
  }
};

// Express App
const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// CORS Middleware for web browser calls from Timesheet dashboard
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// Google / Firebase ID Token Verification Cache
let cachedGoogleCerts = null;
let googleCertsExpiry = 0;

async function getGooglePublicCerts() {
  const now = Date.now();
  if (cachedGoogleCerts && now < googleCertsExpiry) {
    return cachedGoogleCerts;
  }
  try {
    const res = await fetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com');
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching Google certs`);
    const cacheControl = res.headers.get('cache-control') || '';
    const maxAgeMatch = cacheControl.match(/max-age=(\d+)/);
    const maxAgeMs = maxAgeMatch ? parseInt(maxAgeMatch[1], 10) * 1000 : 6 * 3600 * 1000;
    cachedGoogleCerts = await res.json();
    googleCertsExpiry = now + maxAgeMs;
    return cachedGoogleCerts;
  } catch (err) {
    console.error('Failed to load Google certificates:', err.message);
    if (cachedGoogleCerts) return cachedGoogleCerts;
    throw err;
  }
}

async function verifyGoogleIdToken(token) {
  if (!token || typeof token !== 'string') {
    throw new Error('ID token is missing or invalid');
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed ID token structure');
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  let header, payload;
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch (e) {
    throw new Error('Failed to parse token segments');
  }

  if (header.alg !== 'RS256') {
    throw new Error(`Unsupported token algorithm: ${header.alg}`);
  }
  if (!header.kid) {
    throw new Error('Token header is missing kid');
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (payload.exp && payload.exp < nowSeconds) {
    throw new Error('Token has expired');
  }

  const expectedProjectId = 'anatolya-staff-portal';
  if (payload.iss !== `https://securetoken.google.com/${expectedProjectId}`) {
    throw new Error(`Invalid token issuer: ${payload.iss}`);
  }
  if (payload.aud !== expectedProjectId) {
    throw new Error(`Invalid token audience: ${payload.aud}`);
  }

  const certs = await getGooglePublicCerts();
  const cert = certs[header.kid];
  if (!cert) {
    throw new Error(`No certificate found matching key ID ${header.kid}`);
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  const isValid = verifier.verify(cert, signatureB64, 'base64url');
  if (!isValid) {
    throw new Error('Cryptographic signature verification failed');
  }

  return payload;
}

// Authentication Middleware: Verifies Google token & enforces manager whitelist
async function requireAuthorizedManager(req, res, next) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Missing or malformed Authorization header. Expected Bearer <ID_TOKEN>.'
    });
  }

  const idToken = authHeader.slice(7).trim();
  try {
    const claims = await verifyGoogleIdToken(idToken);
    const email = (claims.email || '').trim().toLowerCase();

    const isWhitelisted = AUTHORIZED_MANAGERS.some(m => m.toLowerCase() === email);
    if (!isWhitelisted) {
      console.warn(`[Security] Denied access to non-whitelisted account: ${email}`);
      return res.status(403).json({
        error: 'Forbidden',
        message: `Account '${email}' is not authorized to access management data.`
      });
    }

    req.user = claims;
    next();
  } catch (err) {
    console.warn(`[Security] Token verification failed: ${err.message}`);
    return res.status(401).json({
      error: 'Unauthorized',
      message: `Invalid or expired session token: ${err.message}`
    });
  }
}

// Supabase query helper on the server using service role / backend key
async function supabaseServerFetch(path, options = {}) {
  const url = `${SUPABASE_URL}/rest/v1/${path}`;
  const headers = {
    'apikey': SUPABASE_KEY,
    'Authorization': `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json',
    ...(options.headers || {})
  };
  const res = await fetch(url, { ...options, headers });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Supabase query failed [${res.status}]: ${errText}`);
  }
  const contentType = res.headers.get('content-type');
  if (contentType && contentType.includes('application/json')) {
    return await res.json();
  }
  return null;
}

// Automatically paginate through PostgREST 1000-row cap to retrieve complete datasets
async function supabaseServerFetchAll(path, options = {}) {
  let allRows = [];
  let offset = 0;
  const pageSize = 1000;
  while (true) {
    const sep = path.includes('?') ? '&' : '?';
    const pagePath = `${path}${sep}limit=${pageSize}&offset=${offset}`;
    const rows = await supabaseServerFetch(pagePath, options);
    if (!Array.isArray(rows) || rows.length === 0) break;
    allRows = allRows.concat(rows);
    if (rows.length < pageSize) break;
    offset += pageSize;
  }
  return allRows;
}

// Instant reset endpoint if sync ever gets stuck
app.get('/sync-reset', requireAuthorizedManager, async (req, res) => {
  if (resettingBrowser) return res.status(409).json({ status: 'in_progress' });
  resettingBrowser = true;
  try {
    const page = await pageOpening?.catch(() => null);
    const context = appState.context || page?.context();
    appState.pending2FACode?.reject(new Error('Login cancelled by sync reset.'));
    if (context) await context.close();
  } catch (err) {
    return res.status(500).json({ error: err.message });
  } finally {
    resettingBrowser = false;
  }
  res.json({ status: 'ok', message: 'Sync state reset successfully' });
});

// Live debug screenshot endpoint (view in browser)
app.get('/debug/screenshot', requireAuthorizedManager, async (req, res) => {
  try {
    const page = await getActivePage();
    const buf = await page.screenshot({ fullPage: false });
    res.setHeader('Content-Type', 'image/png');
    res.send(buf);
  } catch (err) {
    res.status(500).send('Screenshot error: ' + err.message);
  }
});

// Live debug screentext endpoint (inspect text in browser)
app.get('/debug/screentext', requireAuthorizedManager, async (req, res) => {
  try {
    const page = await getActivePage();
    const text = await page.innerText('body');
    const url = page.url();
    res.json({ url, length: text.length, preview: text.slice(0, 3000) });
  } catch (err) {
    res.status(500).send('Screen text error: ' + err.message);
  }
});

// Live debug DOM inspection endpoint
app.get('/debug/dom-inspect', requireAuthorizedManager, async (req, res) => {
  try {
    const page = await getActivePage();
    const elements = await page.evaluate(() => {
      const items = [];
      const all = document.querySelectorAll('*');
      for (let i = 0; i < all.length; i++) {
        const el = all[i];
        const text = (el.innerText || el.textContent || '').trim();
        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute('role') || '';
        const ariaLabel = el.getAttribute('aria-label') || '';
        const placeholder = el.getAttribute('placeholder') || '';
        const id = el.id || '';
        const cls = el.className ? String(el.className) : '';

        // Only look for relevant UI elements
        if (
          /filters?|today|yesterday|period|custom|apply|search/i.test(text) ||
          /filters?|today|yesterday|period|custom|apply|search/i.test(ariaLabel) ||
          /filters?|today|yesterday|period|custom|apply|search/i.test(placeholder)
        ) {
          const rect = el.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0 && el.children.length <= 3) {
            items.push({
              tag,
              id,
              cls: cls.slice(0, 80),
              role,
              text: text.slice(0, 80),
              ariaLabel,
              rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) }
            });
          }
        }
      }
      return items;
    });
    res.json({ url: page.url(), count: elements.length, elements });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Live debug trigger login endpoint
app.get('/debug/login', requireAuthorizedManager, async (req, res) => {
  if (appState.isSyncing || filteringReport || resettingBrowser) return res.status(409).json({ error: 'Browser is busy.' });
  try {
    const page = await ensureLoggedIn(false, false);
    res.json({ success: true, url: page.url(), authenticated: appState.isAuthenticated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Live debug apply-filter endpoint
app.get('/debug/apply-filter', requireAuthorizedManager, async (req, res) => {
  if (appState.isSyncing || filteringReport || resettingBrowser) return res.status(409).json({ error: 'Browser is busy.' });
  filteringReport = true;
  try {
    const notify = req.query.notify === 'true' || req.query.notify === '1';
    const page = await ensureLoggedIn(false, false);
    if (!page.url().includes('/transactions')) {
      await page.goto(TARGET_URL, { waitUntil: 'load', timeout: 45000 });
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(2000);
    }
    const from = req.query.from || '2026-09-20';
    const to = req.query.to || '2026-09-20';
    if (notify) {
      await sendStepScreenshot(page, `🌐 Step 1: Navigated to Epos Now Transactions\nTesting filter: ${from} to ${to}`);
    }
    await applyEposDateFilter(page, from, to, notify);
    let scrapeResult = null;
    if (req.query.scrape === 'true') {
      scrapeResult = await scrapeAndSaveCurrentPage(page, `${from} to ${to}`, notify);
    }
    const text = await page.innerText('body');
    res.json({ success: true, from, to, url: page.url(), scrapeResult, preview: text.slice(0, 1500) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  } finally {
    filteringReport = false;
  }
});

// Health endpoint for keep-alive cron & monitoring (Public)
app.get(['/', '/health'], async (req, res) => {
  const { hour, minute, formatted } = getLocalTimeParts();
  const isOperating = (hour >= OPERATING_START_HOUR && hour < OPERATING_END_HOUR) || (hour === OPERATING_END_HOUR && minute === 0);
  const isPeak = (hour >= PEAK_START_HOUR && hour < PEAK_END_HOUR);

  const pageInfo = { url: appState.activePage?.url().split(/[?#]/)[0] || 'none', title: appState.pageTitle || 'none' };

  res.json({
    status: 'ok',
    service: 'epos-sync-worker',
    time: new Date().toISOString(),
    localTime: formatted,
    timezone: TIMEZONE,
    isOperatingHours: isOperating,
    isPeakHours: isPeak,
    uptimeSeconds: Math.floor(process.uptime()),
    syncState: {
      isSyncing: appState.isSyncing,
      isLoggingIn: appState.isLoggingIn,
      isAuthenticated: appState.isAuthenticated,
      isPaused: appState.isPaused,
      consecutiveFailures: appState.consecutiveFailures,
      lastSyncTime: appState.lastSyncTime,
      lastSyncResult: appState.lastSyncResult,
      lastError: appState.lastError || null,
      page: pageInfo
    }
  });
});

// Real-time sync progress status for Timesheet Dashboard
app.get('/sync-status', requireAuthorizedManager, (req, res) => {
  const isSyncActive = appState.isSyncing || !!(appState.activeSyncProgress && appState.activeSyncProgress.isSyncing);
  res.json({
    isSyncing: isSyncActive,
    progress: appState.activeSyncProgress,
    lastSyncTime: appState.lastSyncTime,
    lastSyncResult: appState.lastSyncResult
  });
});

// Secure Data Retrieval (Staff, Roster, Hourly Sales, Expenses)
app.post('/api/data', requireAuthorizedManager, async (req, res) => {
  try {
    const [staffRows, rosterRows, salesRows, expenseRows, rateHistory] = await Promise.all([
      supabaseServerFetch('staff?select=*&order=name.asc'),
      supabaseServerFetchAll('roster?select=*&order=date.asc'),
      supabaseServerFetchAll('hourly_sales?select=*&order=date.asc'),
      supabaseServerFetchAll('expenses?select=*&order=date.desc'),
      loadRosterRates()
    ]);

    const cleanDateStr = (d) => {
      if (!d) return '';
      let str = d.toString().trim();
      if (str.includes('T')) return str.split('T')[0];
      const match = str.match(/(\d{4})-(\d{2})-(\d{2})/);
      return match ? match[0] : str;
    };

    const logs = (rosterRows || []).map(r => {
      const hours = rosterHours(r.total_hours, r.tax_hours, r.cash_hours, r.store_id, r.name);
      return {
        date: r.date,
        weekCommencing: r.week_commencing || r.date,
        name: r.name,
        from: r.shift_from || '',
        to: r.shift_to || '',
        ...ratesForShift(rateHistory, r.name, r.store_id, r.date, r.cash_rate, r.tax_rate),
        totalHours: hours.total_hours,
        cashHours: hours.cash_hours,
        taxHours: hours.tax_hours,
        store_id: r.store_id || 'anatolya'
      };
    });

    const today = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(new Date());
    const staff = (staffRows || []).map(s => {
      const history = rateHistory.get(s.name.trim().toLowerCase()) || [];
      const current = history.find(r => r.effective_from <= today);
      return {
        name: s.name,
        ...staffRates(current || s),
        rateHistory: history.map(r => ({ effectiveFrom: r.effective_from, ...staffRates(r) })),
        stores: s.stores || 'anatolya,green_juice',
        status: s.status || 'Active'
      };
    });

    const sales = (salesRows || []).map(s => {
      const tot = Number(s.total_sales) || 0;
      let h = s.hourly || {};
      if (typeof h === 'string') {
        try { h = JSON.parse(h); } catch (_) { h = {}; }
      }
      let card = null;
      let cash = null;
      let uber = null;

      if (s.card_sales !== undefined && s.card_sales !== null && Number(s.card_sales) > 0) {
        card = Number(s.card_sales);
      } else if (h._cardSales !== undefined && h._cardSales !== null) {
        card = Number(h._cardSales);
      }

      if (s.cash_sales !== undefined && s.cash_sales !== null && Number(s.cash_sales) > 0) {
        cash = Number(s.cash_sales);
      } else if (h._cashSales !== undefined && h._cashSales !== null) {
        cash = Number(h._cashSales);
      }

      if (s.uber_sales !== undefined && s.uber_sales !== null && Number(s.uber_sales) > 0) {
        uber = Number(s.uber_sales);
      } else if (h._uberSales !== undefined && h._uberSales !== null) {
        uber = Number(h._uberSales);
      }

      if (card === null && cash === null && uber === null) {
        card = tot;
        cash = 0;
        uber = 0;
      } else {
        if (cash === null) cash = 0;
        if (uber === null) uber = 0;
        if (card === null) card = Math.max(0, tot - cash - uber);
      }

      return {
        date: s.date,
        totalSales: tot,
        cardSales: Math.round(card * 100) / 100,
        cashSales: Math.round(cash * 100) / 100,
        uberSales: Math.round((uber || 0) * 100) / 100,
        hourly: h,
        store_id: s.store_id || 'anatolya',
        updatedAt: s.updated_at || ''
      };
    });

    const expenses = (expenseRows || []).filter(x => {
      const isGj = (x.store_id === 'green_juice');
      if (isGj && (x.category || '').toLowerCase() === 'wages') return false;
      return true;
    }).map(x => ({
      id: x.id,
      date: cleanDateStr(x.date),
      category: x.category || 'Others',
      amount: Number(x.amount) || 0,
      notes: x.notes || '',
      store_id: x.store_id || 'anatolya'
    }));

    res.json({ logs, staff, sales, expenses, learnedRules: learnedExpenseRules });
  } catch (err) {
    console.error('Error in /api/data:', err);
    res.status(500).json({ error: 'Failed to fetch data', message: err.message });
  }
});

// Secure Data Mutations (Save/Delete shifts, expenses, sales, copy week)
app.post('/api/mutate', requireAuthorizedManager, async (req, res) => {
  const payload = req.body;
  if (!payload || !payload.action) {
    return res.status(400).json({ error: 'Missing mutation action' });
  }

  const cleanDateStr = (d) => {
    if (!d) return '';
    let str = d.toString().trim();
    if (str.includes('T')) return str.split('T')[0];
    const match = str.match(/(\d{4})-(\d{2})-(\d{2})/);
    return match ? match[0] : str;
  };

  const getMondayString = (d) => {
    const dt = new Date(d + 'T12:00:00Z');
    const day = dt.getUTCDay();
    const diff = (day === 0 ? -6 : 1) - day;
    dt.setUTCDate(dt.getUTCDate() + diff);
    return dt.toISOString().split('T')[0];
  };

  const addDaysString = (dateStr, days) => {
    const d = new Date(dateStr + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().split('T')[0];
  };

  try {
    if (payload.action === 'save' && payload.entry) {
      const e = payload.entry;
      const cleanD = cleanDateStr(e.date);
      const isGj = (e.store_id === 'green_juice');
      const row = {
        date: cleanD,
        week_commencing: e.weekCommencing || getMondayString(cleanD),
        name: e.name.toString().trim(),
        shift_from: e.from || '',
        shift_to: e.to || '',
        cash_rate: Number(e.cashRate) || 0,
        tax_rate: isGj ? 0 : (Number(e.taxRate) || 0),
        ...rosterHours(e.totalHours, e.taxHours, e.cashHours, e.store_id, e.name),
        store_id: e.store_id || 'anatolya',
        updated_at: new Date().toISOString()
      };
      await supabaseServerFetch('roster?on_conflict=date,name,store_id', {
        method: 'POST', headers: { 'Prefer': 'resolution=merge-duplicates' }, body: JSON.stringify(row)
      });
      return res.json({ status: 'success' });
    }

    if (payload.action === 'update_expense_entity' && payload.id && payload.store_id) {
      const patchRes = await supabaseServerFetch(`expenses?id=eq.${payload.id}`, {
        method: 'PATCH',
        headers: { 'Prefer': 'return=representation' },
        body: JSON.stringify({ store_id: payload.store_id })
      });
      return res.json({ status: 'success', item: patchRes && patchRes[0] ? patchRes[0] : null });
    }

    if (payload.action === 'save_expense' && payload.expense) {
      const x = payload.expense;
      const sId = x.store_id || 'anatolya';
      if (sId === 'green_juice' && (x.category || '').toLowerCase() === 'wages') {
        return res.status(400).json({ error: 'Green Juice wages are calculated from roster only; bank wages cannot be logged.' });
      }
      const row = {
        date: cleanDateStr(x.date),
        category: x.category || 'Others',
        amount: Number(x.amount) || 0,
        notes: x.notes || '',
        store_id: sId
      };
      let result;
      if (x.id) {
        result = await supabaseServerFetch(`expenses?id=eq.${x.id}`, {
          method: 'PATCH',
          headers: { 'Prefer': 'return=representation' },
          body: JSON.stringify(row)
        });
        return res.json({ status: 'success', item: result && result[0] ? result[0] : { ...row, id: x.id } });
      }
      result = await supabaseServerFetch('expenses', { method: 'POST', headers: { 'Prefer': 'return=representation' }, body: JSON.stringify(row) });
      return res.json({ status: 'success', item: result && result[0] ? result[0] : row });
    }

    if (payload.action === 'batch_save_expenses' && Array.isArray(payload.expenses) && payload.expenses.length > 0) {
      const rows = payload.expenses.map(x => ({
        date: cleanDateStr(x.date),
        category: x.category || 'Others',
        amount: Math.abs(Number(x.amount)) || 0,
        notes: (x.notes || '').slice(0, 300),
        store_id: x.store_id || 'anatolya'
      }));
      let result;
      result = await supabaseServerFetch('expenses', { method: 'POST', headers: { 'Prefer': 'return=representation' }, body: JSON.stringify(rows) });
      return res.json({ status: 'success', count: rows.length, items: result || rows });
    }

    if (payload.action === 'delete_expense' && payload.id) {
      await supabaseServerFetch(`expenses?id=eq.${payload.id}`, {
        method: 'DELETE'
      });
      return res.json({ status: 'success' });
    }

    if (payload.action === 'delete') {
      const cleanD = cleanDateStr(payload.date);
      const nameEnc = encodeURIComponent(payload.name.toString().trim());
      const storeId = payload.store_id || 'anatolya';
      if (!['anatolya', 'green_juice'].includes(storeId)) throw new Error('Invalid roster store');
      await supabaseServerFetch('roster?date=eq.' + cleanD + '&name=eq.' + nameEnc + '&store_id=eq.' + storeId, { method: 'DELETE' });
      return res.json({ status: 'success' });
    }

    if (payload.action === 'save_staff' && payload.staff) {
      const s = payload.staff;
      const isOwner = (s.name && s.name.toString().trim().toLowerCase() === 'qaiser');
      const cRate = isOwner ? 0 : (Number(s.cash_rate !== undefined ? s.cash_rate : s.cashRate) || 0);
      const tRate = isOwner ? 0 : (Number(s.tax_rate !== undefined ? s.tax_rate : s.taxRate) || 0);
      const gjCRate = isOwner ? 0 : numberOrDefault(s.gj_cash_rate !== undefined ? s.gj_cash_rate : s.gjCashRate, cRate);
      const gjSunRate = isOwner ? 0 : numberOrDefault(s.gj_sunday_rate !== undefined ? s.gj_sunday_rate : s.gjSundayRate, gjCRate);
      
      let storesVal = s.stores || 'anatolya,green_juice';
      if (Array.isArray(storesVal)) storesVal = storesVal.join(',');

      const effectiveFrom = s.effectiveFrom ?? new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(new Date());
      if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom) ||
          !Number.isFinite(Date.parse(effectiveFrom)) ||
          new Date(effectiveFrom).toISOString().slice(0, 10) !== effectiveFrom) {
        return res.status(400).json({ error: 'Choose a valid effective date for the staff rates.' });
      }
      const row = {
        rate_effective_from: effectiveFrom,
        name: s.name.toString().trim(),
        cash_rate: cRate,
        tax_rate: tRate,
        gj_cash_rate: gjCRate,
        gj_sunday_rate: gjSunRate,
        stores: storesVal,
        status: s.status || 'Active'
      };
      await supabaseServerFetch('staff?on_conflict=name', {
        method: 'POST',
        headers: { 'Prefer': 'resolution=merge-duplicates' },
        body: JSON.stringify(row)
      });
      return res.json({ status: 'success' });
    }

    if (payload.action === 'save_hourly_sales') {
      const cleanD = cleanDateStr(payload.date);
      let h = payload.hourly || {};
      if (typeof h === 'string') {
        try { h = JSON.parse(h); } catch (_) { h = {}; }
      }
      if (payload.cardSales !== undefined) h._cardSales = Number(payload.cardSales) || 0;
      if (payload.cashSales !== undefined) h._cashSales = Number(payload.cashSales) || 0;
      if (payload.uberSales !== undefined) h._uberSales = Number(payload.uberSales) || 0;
      const row = {
        date: cleanD,
        store_id: payload.store_id || 'anatolya',
        total_sales: Number(payload.totalSales) || 0,
        hourly: h,
        updated_at: new Date().toISOString()
      };
      await supabaseServerFetch('hourly_sales?on_conflict=date,store_id', {
        method: 'POST',
        headers: { 'Prefer': 'resolution=merge-duplicates' },
        body: JSON.stringify(row)
      });
      return res.json({ status: 'success' });
    }

    if (payload.action === 'copy_previous_week') {
      const targetMon = payload.targetWeekMonday;
      const prevMon = addDaysString(targetMon, -7);
      const storeParam = payload.store_id && payload.store_id !== 'all' ? `&store_id=eq.${payload.store_id}` : '';
      const prevShifts = await supabaseServerFetch(`roster?week_commencing=eq.${prevMon}${storeParam}`);
      if (!prevShifts || prevShifts.length === 0) {
        return res.json({ status: 'success', count: 0 });
      }
      const rateHistory = await loadRosterRates();
      const copied = prevShifts.map(s => {
        const nextDate = addDaysString(s.date, 7);
        const sStore = s.store_id || 'anatolya';
        const { cashRate, taxRate } = ratesForShift(rateHistory, s.name, sStore, nextDate, s.cash_rate, s.tax_rate);
        return {
          date: nextDate,
          week_commencing: targetMon,
          name: s.name,
          shift_from: s.shift_from || '',
          shift_to: s.shift_to || '',
          cash_rate: cashRate,
          tax_rate: taxRate,
          ...rosterHours(s.total_hours, s.tax_hours, s.cash_hours, sStore, s.name),
          store_id: sStore,
          updated_at: new Date().toISOString()
        };
      });
      await supabaseServerFetch('roster?on_conflict=date,name,store_id', {
        method: 'POST', headers: { 'Prefer': 'resolution=merge-duplicates' }, body: JSON.stringify(copied)
      });
      return res.json({ status: 'success', count: copied.length });
    }

    if (payload.action === 'save_learned_rule' && payload.rule && payload.rule.keyword) {
      const kw = payload.rule.keyword.toString().trim().toLowerCase();
      const existingIdx = learnedExpenseRules.findIndex(r => (r.keyword || '').toLowerCase() === kw);
      const ruleObj = {
        keyword: kw,
        label: (payload.rule.label || payload.rule.keyword).toString().trim(),
        entity: payload.rule.entity || 'anatolya',
        category: payload.rule.category || 'Others',
        updated_at: new Date().toISOString()
      };
      if (existingIdx >= 0) {
        learnedExpenseRules[existingIdx] = ruleObj;
      } else {
        learnedExpenseRules.unshift(ruleObj);
      }
      saveLearnedExpenseRules();
      return res.json({ status: 'success', rule: ruleObj, totalRules: learnedExpenseRules.length });
    }

    if (payload.action === 'delete_learned_rule' && payload.keyword) {
      const kw = payload.keyword.toString().trim().toLowerCase();
      learnedExpenseRules = learnedExpenseRules.filter(r => (r.keyword || '').toLowerCase() !== kw);
      saveLearnedExpenseRules();
      return res.json({ status: 'success', totalRules: learnedExpenseRules.length });
    }

    return res.status(400).json({ error: `Unknown action ${payload.action}` });
  } catch (err) {
    console.error('Error in /api/mutate:', err);
    res.status(500).json({ error: 'Mutation failed', message: err.message });
  }
});

// Endpoint to retrieve learned expense rules
app.get('/api/learned-rules', requireAuthorizedManager, (req, res) => {
  res.json({ status: 'success', rules: learnedExpenseRules });
});

// Endpoint for high-accuracy Vision AI document & screenshot parser using Gemini 2.0 Flash
app.post('/api/expenses/parse-document', requireAuthorizedManager, async (req, res) => {
  try {
    const { fileBase64, mimeType, fileName } = req.body;
    if (!fileBase64) {
      return res.status(400).json({ error: 'Missing fileBase64' });
    }

    const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
    if (!apiKey) {
      return res.status(503).json({
        error: 'NO_API_KEY',
        message: 'GEMINI_API_KEY is not configured on the server. Please add GEMINI_API_KEY to Render environment variables or enter it in the app settings.'
      });
    }

    const prompt = `Extract all business expenses and transactions from this receipt, invoice, or bank screenshot.
Return ONLY a valid JSON array of objects with the following schema:
[
  {
    "date": "YYYY-MM-DD",
    "amount": 123.45,
    "supplier": "Supplier or description",
    "entity": "anatolya" or "green_juice" or "company_shared",
    "category": "Meat" or "Fruit & Vegies" or "Bread" or "Packaging" or "Campbells" or "Drinks" or "Ice Cream" or "Rent" or "Consumables" or "Fuel & Vehicle" or "R & M" or "Wages" or "Super" or "Insurance" or "Accounting" or "Others",
    "isDeposit": false
  }
]
Critical Rules:
- For bank screenshots, extract EVERY single transaction row listed on the screen.
- Date: Use the section date header above the transactions (e.g. "Thu 24 Sep 2026" -> "2026-09-24") unless an individual transaction date is specified.
- Amount: Extract the debit/credit change (e.g., -$184.74 or +$650.69). DO NOT confuse it with the running account balance (e.g. $1,422.01).
- Positive amounts with a '+' or incoming settlements (e.g. Adyen, EFTPOS settlement, customer deposit) must have "isDeposit": true. Debits/expenses with a '-' sign must have "isDeposit": false.
- Entity & Category classification:
  - Spudshed, Local Fresh Gourmet, Thanh Doan -> entity "green_juice", category "Fruit & Vegies"
  - Bake Boss, Majors, Royal Foods, Gelato -> entity "green_juice", category "Ice Cream"
  - Westfield Carousel -> entity "green_juice", category "Rent"
  - Woolworths Carousel -> entity "green_juice", category "Consumables"
  - Woolworths Innaloo -> entity "anatolya", category "Consumables"
  - Balcatta Cash, Canning Vale Cash, Campbells, Wing Ki Chan -> entity "anatolya", category "Campbells"
  - ISM Holdings, halal meat, chicken, beef -> entity "anatolya", category "Meat"
  - Westfield Innaloo -> entity "anatolya", category "Rent"
  - Adhiraj, Rekha, Aayush, Rawat, staff transfers -> entity "anatolya", category "Wages"
  - SuperChoice, Sunsuper, Australian Super, superannuation -> entity "company_shared", category "Super"
  - Car, fuel, BP, Ampol, Vibe Petroleum, ATO, tax, insurance, accounting -> entity "company_shared", category "Fuel & Vehicle" or "Insurance" or "Accounting" or "Others"
Do not include markdown fences.`;

    const candidateModels = [
      'gemini-3.1-flash-lite',
      'gemini-3.5-flash-lite',
      'gemini-3.8-flash',
      'gemini-flash-latest'
    ];

    let geminiResp = null;
    let lastErrText = '';
    for (const model of candidateModels) {
      try {
        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const resp = await fetch(geminiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mimeType || 'image/png', data: fileBase64 } }
              ]
            }]
          })
        });

        if (resp.ok) {
          geminiResp = resp;
          break;
        } else {
          lastErrText = await resp.text();
          console.warn(`[Gemini Vision] Model ${model} returned ${resp.status}: ${lastErrText.slice(0, 100)}, trying next...`);
        }
      } catch (callErr) {
        lastErrText = callErr.message;
        console.warn(`[Gemini Vision] Failed trying model ${model}:`, callErr.message);
      }
    }

    if (!geminiResp) {
      return res.status(502).json({ error: 'Gemini API Error', details: lastErrText });
    }

    const data = await geminiResp.json();
    const candidateText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const cleanJson = candidateText.replace(/\`\`\`json/g, '').replace(/\`\`\`/g, '').trim();
    const startIdx = cleanJson.indexOf('[');
    const endIdx = cleanJson.lastIndexOf(']');
    if (startIdx === -1 || endIdx === -1) {
      return res.status(500).json({ error: 'AI did not return a valid transaction array', raw: candidateText });
    }
    const parsed = JSON.parse(cleanJson.substring(startIdx, endIdx + 1));

    res.json({ status: 'success', rows: parsed });
  } catch (err) {
    console.error('Error in /api/expenses/parse-document:', err);
    res.status(500).json({ error: 'Parsing failed', message: err.message });
  }
});

// Upload-only authorization; never expose a manager token on the POS site.
const bookmarkletTokens = new Map();
const BOOKMARKLET_TOKENS_PATH = path.join(__dirname, '.bookmarklet-tokens.json');

function loadBookmarkletTokensFromDisk() {
  try {
    if (fs.existsSync(BOOKMARKLET_TOKENS_PATH)) {
      const data = JSON.parse(fs.readFileSync(BOOKMARKLET_TOKENS_PATH, 'utf8'));
      const now = Date.now();
      for (const [t, exp] of Object.entries(data)) {
        if (typeof exp === 'number' && exp > now) {
          bookmarkletTokens.set(t, exp);
        }
      }
    }
  } catch (_) {}
}

function saveBookmarkletTokensToDisk() {
  try {
    const data = {};
    for (const [t, exp] of bookmarkletTokens) {
      data[t] = exp;
    }
    fs.writeFileSync(BOOKMARKLET_TOKENS_PATH, JSON.stringify(data), 'utf8');
  } catch (_) {}
}

loadBookmarkletTokensFromDisk();

function pruneBookmarkletTokens() {
  let changed = false;
  for (const [token, expires] of bookmarkletTokens) {
    if (expires <= Date.now()) {
      bookmarkletTokens.delete(token);
      changed = true;
    }
  }
  if (changed) saveBookmarkletTokensToDisk();
}

app.post('/api/bookmarklet-token', requireAuthorizedManager, (req, res) => {
  pruneBookmarkletTokens();
  if (bookmarkletTokens.size >= 500) return res.status(429).json({ error: 'Too many active upload tokens' });
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = Date.now() + 15 * 60 * 1000;
  bookmarkletTokens.set(token, expiresAt);
  saveBookmarkletTokensToDisk();
  res.setHeader('Cache-Control', 'no-store');
  res.json({ token, expiresAt });
});

function requireBookmarkletUpload(req, res, next) {
  pruneBookmarkletTokens();
  const token = (req.headers.authorization || '').replace(/^Bearer /, '');
  if (!bookmarkletTokens.has(token)) return res.status(401).json({ error: 'Upload access expired. Copy a fresh bookmarklet from the portal.' });
  next();
}

// Endpoint for browser bookmarklet sync (e.g. past months or custom ranges scraped directly by user in browser)
app.post('/api/bookmarklet-sync', requireBookmarkletUpload, async (req, res) => {
  try {
    const { days, transactions } = req.body;
    if (!days || !Array.isArray(days)) {
      return res.status(400).json({ error: 'Missing or invalid days array' });
    }

    console.log(`[BookmarkletSync] Received ${days.length} day(s) and ${transactions ? transactions.length : 0} transactions.`);

    // 1. Upsert hourly_sales rows
    const hsRows = days.map(d => {
      let h = d.hourly || {};
      if (typeof h === 'string') {
        try { h = JSON.parse(h); } catch (_) { h = {}; }
      }
      const cardVal = d.cardSales !== undefined ? Number(d.cardSales) : (h._cardSales !== undefined ? Number(h._cardSales) : Number(d.totalSales || 0));
      const cashVal = d.cashSales !== undefined ? Number(d.cashSales) : (h._cashSales !== undefined ? Number(h._cashSales) : 0);
      h._cardSales = Math.round(cardVal * 100) / 100;
      h._cashSales = Math.round(cashVal * 100) / 100;

      return {
        date: d.date,
        store_id: 'anatolya',
        total_sales: Number(d.totalSales) || 0,
        card_sales: h._cardSales,
        cash_sales: h._cashSales,
        hourly: h,
        updated_at: new Date().toISOString()
      };
    });

    await supabaseServerFetch('hourly_sales?on_conflict=date,store_id', {
      method: 'POST',
      headers: { 'Prefer': 'resolution=merge-duplicates' },
      body: JSON.stringify(hsRows)
    });

    // 2. Upsert raw_transactions if provided (in concurrent chunks for speed)
    let txCount = 0;
    if (transactions && Array.isArray(transactions) && transactions.length > 0) {
      const chunks = [];
      for (let i = 0; i < transactions.length; i += 200) {
        chunks.push(transactions.slice(i, i + 200));
      }
      for (let c = 0; c < chunks.length; c += 4) {
        const group = chunks.slice(c, c + 4);
        await Promise.all(group.map(async batch => {
          const formatted = batch.map(t => ({
            id: t.id || `${t.date}_${(t.time || '').replace(/[^a-zA-Z0-9]/g, '')}_${Number(t.amount).toFixed(2)}_${(t.raw || '').slice(0, 30)}`.replace(/[^a-z0-9_]/gi, '-').slice(0, 120),
            date: t.date,
            time: t.time || '',
            amount: Number(t.amount) || 0,
            payment_method: t.payment_method || (t.isCash ? 'Cash' : 'Card'),
            raw_line: (t.raw || '').slice(0, 200)
          }));
          return supabaseServerFetch('raw_transactions?on_conflict=id', {
            method: 'POST',
            headers: { 'Prefer': 'resolution=merge-duplicates' },
            body: JSON.stringify(formatted)
          });
        }));
      }
      txCount = transactions.length;
    }

    console.log(`[BookmarkletSync] Successfully synced ${days.length} day(s) to Supabase.`);
    return res.json({
      status: 'success',
      daysCount: days.length,
      txCount: txCount,
      days: days.map(d => d.date)
    });
  } catch (err) {
    console.error('[BookmarkletSync] Error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// Manual HTTP trigger (Protected by manager whitelist - Scrapes Today's Live Sales)
app.all('/sync', requireAuthorizedManager, async (req, res) => {
  const shouldWait = req.query.wait === 'true' || req.query.wait === '1';
  const notifyTelegram = req.query.notify === 'true' || req.query.notify === '1';

  const from = req.query.from || null;
  const to = req.query.to || null;
  try { if (from || to) validateSyncRange(from, to); }
  catch (err) { return res.status(400).json({ status: 'error', message: err.message }); }
  if (appState.isSyncing || resettingBrowser || filteringReport) return res.status(409).json({ status: 'in_progress', message: 'A sync is already running. Wait before starting another range.' });

  if (shouldWait) {
    try {
      await runSync(true, notifyTelegram, from, to);
      return res.json({
        status: 'ok',
        message: 'Sync completed',
        lastSyncResult: appState.lastSyncResult,
        lastSyncTime: appState.lastSyncTime
      });
    } catch (err) {
      return res.status(500).json({ status: 'error', message: err.message });
    }
  } else {
    runSync(true, notifyTelegram, from, to).catch(console.error);
    return res.json({ 
      status: 'triggered', 
      message: 'Live sync for Today initiated' 
    });
  }
});

// ----------------------------------------------------
// Loyverse POS Sync Engine (Green Juice Bar)
// ----------------------------------------------------
async function syncLoyverseSales(startDateIso = null, endDateIso = null) {
  if (!LOYVERSE_TOKEN) {
    console.log('[LoyverseSync] LOYVERSE_TOKEN not configured. Skipping Loyverse sync.');
    return { status: 'skipped', message: 'LOYVERSE_TOKEN not configured in environment' };
  }

  const now = new Date();
  const todayPerth = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(now);
  let start = startDateIso || todayPerth;
  const end = endDateIso || todayPerth;

  const msPerDay = 86400000;
  const startDateObj = new Date(`${start}T00:00:00+08:00`);
  const daysAgo = Math.floor((now.getTime() - startDateObj.getTime()) / msPerDay);

  let limitReached = false;
  let originalStart = start;

  // Loyverse Free API strictly enforces a 31-day history limit. Auto-clamp if exceeded.
  if (daysAgo > 30) {
    const thirtyDaysAgo = new Date(now.getTime() - 29 * msPerDay);
    const clampedDate = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(thirtyDaysAgo);
    console.log(`[LoyverseSync] Requested start date ${start} is ${daysAgo} days ago (Loyverse free API limit is 31 days). Auto-clamping to ${clampedDate}.`);
    start = clampedDate;
    limitReached = true;
  }

  console.log(`[LoyverseSync] Starting sync for Green Juice Bar (${start} to ${end})...`);

  try {
    const minIso = new Date(`${start}T00:00:00+08:00`).toISOString();
    const maxIso = new Date(`${end}T23:59:59+08:00`).toISOString();

    let allReceipts = [];
    let cursor = null;
    let pageCount = 0;
    const seenCursors = new Set();

    do {
      if (cursor) {
        if (seenCursors.has(cursor)) throw new Error('Loyverse repeated a cursor; partial sales were not saved.');
        seenCursors.add(cursor);
      }
      pageCount++;
      const url = new URL(`${LOYVERSE_API_BASE}/receipts`);
      url.searchParams.set('created_at_min', minIso);
      url.searchParams.set('created_at_max', maxIso);
      url.searchParams.set('limit', '250');
      if (cursor) url.searchParams.set('cursor', cursor);

      const res = await fetch(url.toString(), {
        headers: {
          'Authorization': `Bearer ${LOYVERSE_TOKEN}`,
          'Content-Type': 'application/json'
        }
      });

      if (!res.ok) {
        const errTxt = await res.text();
        if (res.status === 402 && (errTxt.includes('31 days') || errTxt.includes('PAYMENT_REQUIRED'))) {
          if (!limitReached) {
            limitReached = true;
            const safeDaysAgo = new Date(now.getTime() - 28 * msPerDay);
            start = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(safeDaysAgo);
            console.warn(`[LoyverseSync] 402 received. Retrying with safe window starting ${start}...`);
            const retryMinIso = new Date(`${start}T00:00:00+08:00`).toISOString();
            url.searchParams.set('created_at_min', retryMinIso);
            const retryRes = await fetch(url.toString(), {
              headers: {
                'Authorization': `Bearer ${LOYVERSE_TOKEN}`,
                'Content-Type': 'application/json'
              }
            });
            if (retryRes.ok) {
              const retryData = await retryRes.json();
              const receipts = retryData.receipts || [];
              allReceipts = allReceipts.concat(receipts);
              cursor = retryData.cursor || null;
              continue;
            }
          }
          throw new Error(`Loyverse API 402 (Payment Required): Loyverse requires a paid subscription to access receipts older than 31 days via API. Please use the CSV Import below to load earlier dates for free.`);
        }
        throw new Error(`Loyverse API error [${res.status}]: ${errTxt}`);
      }

      const data = await res.json();
      const receipts = data.receipts || [];
      allReceipts = allReceipts.concat(receipts);
      cursor = data.cursor || null;
    } while (cursor && pageCount < 1000);
    if (cursor) throw new Error('Loyverse pagination limit reached; partial sales were not saved.');

    console.log(`[LoyverseSync] Fetched ${allReceipts.length} receipts from Loyverse.`);

    // Group receipts by date (Perth time) and hour
    const daysGroup = {};
    const perthFormatter = new Intl.DateTimeFormat('en-AU', {
      timeZone: TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    });

    for (const r of allReceipts) {
      if (!r.created_at) continue;
      const rDate = new Date(r.created_at);
      const parts = perthFormatter.formatToParts(rDate);
      const y = parts.find(p => p.type === 'year').value;
      const m = parts.find(p => p.type === 'month').value;
      const d = parts.find(p => p.type === 'day').value;
      const hr = parts.find(p => p.type === 'hour').value;
      const dateKey = `${y}-${m}-${d}`;
      const hourKey = `${hr}:00`;

      if (!daysGroup[dateKey]) {
        daysGroup[dateKey] = { totalSales: 0, cardSales: 0, cashSales: 0, uberSales: 0, count: 0, hourly: {} };
      }

      const isRefund = (r.receipt_type === 'REFUND');
      const multiplier = isRefund ? -1 : 1;
      const money = (Number(r.total_money) || 0) * multiplier;

      daysGroup[dateKey].count++;
      daysGroup[dateKey].totalSales += money;

      // Classify payment methods
      const payments = r.payments || [];
      if (payments.length > 0) {
        for (const p of payments) {
          const pType = (p.type || '').toUpperCase();
          const pName = (p.name || '').toUpperCase();
          const pAmount = (Number(p.money_amount) || 0) * multiplier;
          if (pType === 'CASH' || pName === 'CASH') {
            daysGroup[dateKey].cashSales += pAmount;
          } else if (pName.includes('UBER') || pType.includes('UBER')) {
            daysGroup[dateKey].uberSales += pAmount;
          } else {
            daysGroup[dateKey].cardSales += pAmount;
          }
        }
      } else {
        daysGroup[dateKey].cardSales += money;
      }

      daysGroup[dateKey].hourly[hourKey] = (daysGroup[dateKey].hourly[hourKey] || 0) + money;
    }

    const rows = [];
    for (const [dKey, val] of Object.entries(daysGroup)) {
      val.totalSales = Math.round(val.totalSales * 100) / 100;
      val.cardSales = Math.round(val.cardSales * 100) / 100;
      val.cashSales = Math.round(val.cashSales * 100) / 100;
      val.uberSales = Math.round((val.uberSales || 0) * 100) / 100;
      for (const hKey in val.hourly) {
        val.hourly[hKey] = Math.round(val.hourly[hKey] * 100) / 100;
      }
      val.hourly._cardSales = val.cardSales;
      val.hourly._cashSales = val.cashSales;
      val.hourly._uberSales = val.uberSales;

      rows.push({
        date: dKey,
        store_id: 'green_juice',
        total_sales: val.totalSales,
        card_sales: val.cardSales,
        cash_sales: val.cashSales,
        hourly: val.hourly,
        updated_at: new Date().toISOString()
      });
    }

    if (rows.length > 0) {
      await supabaseServerFetch('hourly_sales?on_conflict=date,store_id', {
        method: 'POST',
        headers: { 'Prefer': 'resolution=merge-duplicates' },
        body: JSON.stringify(rows)
      });
      console.log(`[LoyverseSync] Successfully upserted ${rows.length} day(s) for Green Juice Bar.`);
    }

    const totalSales = rows.reduce((s, r) => s + (r.total_sales || 0), 0);
    const totalCard = rows.reduce((s, r) => s + (r.card_sales || 0), 0);
    const totalCash = rows.reduce((s, r) => s + (r.cash_sales || 0), 0);
    const totalUber = rows.reduce((s, r) => s + ((r.hourly && r.hourly._uberSales) || 0), 0);

    return {
      status: 'success',
      store: 'green_juice',
      receiptsCount: allReceipts.length,
      totalReceipts: allReceipts.length,
      daysCount: rows.length,
      totalSales: Math.round(totalSales * 100) / 100,
      totalCard: Math.round(totalCard * 100) / 100,
      totalCash: Math.round(totalCash * 100) / 100,
      totalUber: Math.round(totalUber * 100) / 100,
      days: rows.map(r => ({
        date: r.date,
        total: r.total_sales,
        card: r.card_sales,
        cash: r.cash_sales,
        uber: (r.hourly && r.hourly._uberSales) || 0
      })),
      limitReached,
      requestedStart: originalStart,
      clampedStart: start
    };
  } catch (err) {
    console.error('[LoyverseSync] Error:', err);
    throw err;
  }
}

// Endpoint to trigger Loyverse sync (Protected by manager whitelist)
app.all('/api/loyverse/sync', requireAuthorizedManager, async (req, res) => {
  try {
    const from = req.query.from || req.query.startDate || (req.body && (req.body.from || req.body.startDate));
    const to = req.query.to || req.query.endDate || (req.body && (req.body.to || req.body.endDate));
    console.log(`[LoyverseSync Endpoint] Received request with from=${from}, to=${to}`);
    const result = await syncLoyverseSales(from, to);
    res.json(result);
  } catch (err) {
    console.error('[LoyverseSync Endpoint] Error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// Webhook for instant real-time POS transaction updates from Loyverse
app.post('/api/loyverse/webhook', async (req, res) => {
  try {
    const eventType = req.body && req.body.event ? req.body.event : 'pos_event';
    console.log(`[LoyverseWebhook] Received webhook event from Loyverse POS: ${eventType}`);
    // Respond immediately with 200 OK so Loyverse POS doesn't retry or timeout
    res.status(200).json({ status: 'ok', received: true });
    // Trigger background sync for today's transactions
    syncLoyverseSales().catch(err => console.error('[LoyverseWebhook] Error syncing on webhook event:', err.message));
  } catch (err) {
    console.error('[LoyverseWebhook] Webhook handling error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------
// Telegram Bot Helpers (Resilient with auto plain-text fallback)
// ----------------------------------------------------
async function sendTelegramMessage(text, parseMode = 'Markdown') {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: TELEGRAM_CHAT_ID,
        text,
        ...(parseMode ? { parse_mode: parseMode } : {})
      })
    });
    const data = await res.json();
    if (!data.ok && parseMode) {
      console.warn('Telegram Markdown parse error, retrying plain text:', data.description);
      const plainText = text.replace(/[*_`\[\]]/g, '');
      const retryRes = await fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: TELEGRAM_CHAT_ID,
          text: plainText
        })
      });
      return await retryRes.json();
    }
    return data;
  } catch (err) {
    console.error('Failed to send Telegram message:', err.message);
  }
}

async function sendTelegramPhoto(photoBuffer, caption = '') {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  try {
    const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendPhoto`;
    const formData = new FormData();
    formData.append('chat_id', TELEGRAM_CHAT_ID);
    formData.append('photo', new Blob([photoBuffer], { type: 'image/png' }), 'screen.png');
    if (caption) formData.append('caption', caption.slice(0, 1024));

    const res = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      body: formData
    });
    const data = await res.json();
    if (!data.ok) {
      console.error('Telegram photo upload error:', data.description);
    }
    return data;
  } catch (err) {
    console.error('Failed to send Telegram photo:', err.message);
  }
}

// Captures and sends step-by-step progress screenshot to Telegram (Disabled per user request)
async function sendStepScreenshot(page, caption = '') {
  return;
}

async function handleTelegramUpdate(update, reply = sendTelegramMessage, webhook = false) {
  if (!update.message || !update.message.text) return;
  const fromId = String(update.message.from.id);
  const text = update.message.text.trim();

  // Only respond to authorized chat ID
  if (fromId !== String(TELEGRAM_CHAT_ID) || String(update.message.chat?.id) !== String(TELEGRAM_CHAT_ID)) {
    console.log(`Ignored message from unauthorized chat: ${fromId}`);
    return;
  }

  // Check if 2FA is pending and user entered 4-8 digits
  const cleanDigits = text.replace(/\s+/g, '');
  if (/^\d{4,8}$/.test(cleanDigits)) {
    if (appState.pending2FACode) {
      appState.pending2FACode.resolve(cleanDigits);
      if (webhook && loginPromise) {
        const currentLogin = loginPromise;
        const outcome = await boundedLoginOutcome(currentLogin);
        if (outcome === 'pending') currentLogin.then(() => sendTelegramMessage('Logged in to Epos Now. The transactions report is ready.')).catch(() => {});
        await reply(outcome === 'ready' ? 'Logged in to Epos Now. The transactions report is ready.' :
          outcome === 'failed' ? 'Epos login did not complete. Use /status to check the worker.' :
          'Verification submitted. Use /status to check when the transactions report is ready.');
      } else await reply('Code received. Submitting to Epos Now.');
      return;
    } else {
      await reply(
        `⚠️ No active login session is waiting for a code right now (the previous prompt may have expired).\n\n` +
        `Type */login* to start a fresh login flow and generate a new code!`
      );
      return;
    }
  }

  const cmd = text.toLowerCase();
  if (cmd === '/start' || cmd === '/help') {
    await reply(
      `🤖 *Epos Now Cloud Sync Bot*\n\n` +
      `Commands:\n` +
      `• /login - Start fresh login and trigger SMS 2FA\n` +
      `• /sync - Run immediate sync to Supabase\n` +
      `• /status - Check status & last sync\n` +
      `• /screenshot - View live browser screen\n` +
      `• /screentext - View text on current screen\n` +
      `• /pause - Pause all automatic sync & SMS prompts\n` +
      `• /resume - Resume automatic sync schedule\n\n` +
      `When 2FA SMS is requested, reply directly here with your 6-digit code.`
    );
  } else if (cmd === '/pause' || cmd === '/stop') {
    appState.isPaused = true;
    await reply(
      `⏸️ *Scheduled Sync PAUSED*\n\n` +
      `• Background scraping and automatic 2FA prompts are stopped.\n` +
      `• No further SMS messages will be triggered.\n\n` +
      `Type */resume* whenever you want to restart automatic sync, or */login* to log in manually.`
    );
  } else if (cmd === '/resume') {
    appState.isPaused = false;
    appState.autoLoginRetryAfter = 0;
    await reply(`▶️ *Scheduled Sync RESUMED*\n\nAutomatic schedule is active.`);
  } else if (cmd === '/status') {
    const { hour, minute, formatted } = getLocalTimeParts();
    const isOperating = (hour >= OPERATING_START_HOUR && hour < OPERATING_END_HOUR) || (hour === OPERATING_END_HOUR && minute === 0);
    const isPeak = (hour >= PEAK_START_HOUR && hour < PEAK_END_HOUR);
    const mode = appState.isPaused 
      ? '⏸️ PAUSED by user' 
      : (!isOperating ? '🌙 Sleep Mode (8pm–9am, keep-alive only)' : (isPeak ? '⚡ Peak (5-min sync)' : '🔄 Standard (15-min sync)'));
    await reply(
      `📊 *Worker Status*\n\n` +
      `• Local Time: ${formatted} (${TIMEZONE})\n` +
      `• Current Mode: ${mode}\n` +
      `• Sync Paused: ${appState.isPaused ? '⏸️ YES (Use /resume)' : '▶️ Active'}\n` +
      `• Operating Hours: 9:00 AM – 8:00 PM\n` +
      `• Authenticated: ${appState.isAuthenticated ? '✅ Yes' : '⚠️ No'}\n` +
      `• Waiting for an SMS code: ${appState.pending2FACode ? 'Yes' : 'No'}\n` +
      `• Login in progress: ${appState.isLoggingIn ? '⏳ Yes' : 'No'}\n` +
      `• Sync in progress: ${appState.isSyncing ? '⏳ Yes' : 'No'}\n` +
      `• Last Sync: ${appState.lastSyncTime || 'None yet'}\n` +
      `• Account: ${EPOS_USERNAME}`
    );
  } else if (cmd.startsWith('/sync')) {
    const parts = text.split(/\s+/);
    let sDate = null;
    let eDate = null;
    if (parts.length >= 3 && /^\d{4}-\d{2}-\d{2}$/.test(parts[1]) && /^\d{4}-\d{2}-\d{2}$/.test(parts[2])) {
      sDate = parts[1];
      eDate = parts[2];
      await reply(`⏳ Starting sync for date range ${sDate} to ${eDate} (chunked in <=31 days)...`);
    } else {
      await reply('⏳ Starting sync process for today\'s live transactions...');
    }
    runSync(true, true, sDate, eDate).catch(async (e) => {
      await sendTelegramMessage(`❌ Sync failed: ${e.message}`);
    });
  } else if (cmd === '/login') {
    if (appState.isLoggingIn || appState.isSyncing || filteringReport || resettingBrowser) {
      await reply('A login or sync is in progress. Use /status to check it.');
    } else {
      await reply('Starting Epos login. If Epos sends an SMS, reply here with the code within five minutes. You can check progress with /status.');
      ensureLoggedIn(true, true, webhook).catch(async (e) => {
        const stackTop = e.stack ? e.stack.split('\n')[1].trim() : '';
        await sendTelegramMessage(`❌ Login error: ${e.message}\n${stackTop}`);
      });
    }
  } else if (cmd === '/screenshot') {
    if (!webhook) await reply('📸 Capturing screenshot...');
    try {
      const page = await getActivePage();
      const buf = await page.screenshot({ fullPage: false, timeout:5000 });
      const title = await page.title().catch(() => 'Epos Now');
      const url = page.url().split(/[?#]/)[0];
      const sent = await sendTelegramPhoto(buf, `📸 ${title}\nURL: ${url}`);
      if (!sent?.ok) {
        const labels = await getDialogLabels(page);
        await reply('Telegram could not deliver the screenshot. ' + (labels || 'No dialog is open. Use /screentext for the current report.'));
      }
    } catch (err) {
      await reply(`❌ Screenshot failed: ${err.message}`);
    }
  } else if (cmd === '/screentext') {
    try {
      const page = await getActivePage();
      const labels = await getDialogLabels(page);
      if (labels) { await reply(labels); return; }
      const text = await page.innerText('body');
      const clean = text.replace(/\n\s*\n/g, '\n').slice(0, 900);
      await reply(`📄 *Current Screen Text:*\n\n${clean}`);
    } catch (err) {
      await reply(`❌ Error reading text: ${err.message}`);
    }
  } else if (cmd.startsWith('/click ')) {
    const target = text.slice(7).trim();
    try {
      const page = await getActivePage();
      const el = page.locator(`button:has-text("${target}"), a:has-text("${target}"), input[value*="${target}" i]`).first();
      if (await el.count() > 0) {
        await el.click();
        await page.waitForTimeout(2500);
        const buf = await page.screenshot();
        await sendTelegramPhoto(buf, `✅ Clicked "${target}"`);
      } else {
        await reply(`⚠️ Button matching "${target}" not found on screen.`);
      }
    } catch (err) {
      await reply(`❌ Click error: ${err.message}`);
    }
  }
}

async function getDialogLabels(page) {
  const dialog = page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible, dialog[open]:visible').last();
  if (!await dialog.count()) return '';
  return dialog.evaluate(el => {
    const clean = s => String(s || '').replace(/\s+/g,' ').trim().slice(0,90);
    const title = clean(el.querySelector('h1,h2,h3,[role="heading"]')?.textContent || el.getAttribute('aria-label'));
    const buttons = Array.from(el.querySelectorAll('button,[role="button"]')).filter(b=>b.getClientRects().length)
      .map(b=>clean(b.getAttribute('aria-label') || b.innerText)).filter(Boolean).slice(0,8);
    return 'Open dialog: ' + (title || '(untitled)') + '. Buttons: ' + (buttons.join(', ') || '(none visible)');
  });
}

const webhookSecret = crypto.createHmac('sha256', TELEGRAM_BOT_TOKEN).update('telegram-webhook-v1').digest('hex');
const recentUpdates = new Set();
app.post('/telegram/webhook', async (req, res) => {
  const supplied = Buffer.from(String(req.headers['x-telegram-bot-api-secret-token'] || ''));
  const expected = Buffer.from(webhookSecret);
  if (!TELEGRAM_BOT_TOKEN || supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return res.status(403).send('Forbidden');
  const id = req.body?.update_id;
  if (!Number.isSafeInteger(id)) return res.status(400).send('Invalid update');
  if (recentUpdates.has(id)) return res.send('OK');
  recentUpdates.add(id);
  if (recentUpdates.size > 2048) recentUpdates.delete(recentUpdates.values().next().value);
  try {
    let message;
    const reply = async text => {
      if (!message) message = { method: 'sendMessage', chat_id: TELEGRAM_CHAT_ID, text };
      return { ok: true };
    };
    await handleTelegramUpdate(req.body, reply, true);
    return message ? res.json(message) : res.send('OK');
  } catch {
    recentUpdates.delete(id);
    return res.status(500).send('Command failed');
  }
});

async function startTelegram() {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  if (!process.env.RENDER_EXTERNAL_URL) return pollTelegram();
  try {
    const response = await fetch('https://api.telegram.org/bot' + TELEGRAM_BOT_TOKEN + '/setWebhook', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ url: new URL('/telegram/webhook', process.env.RENDER_EXTERNAL_URL).href,
        secret_token: webhookSecret, allowed_updates: ['message'], max_connections: 1 })
    });
    if (!response.ok || !(await response.json()).ok) throw new Error('Registration failed');
    console.log('[Telegram] Webhook registered.');
  } catch {
    console.warn('[Telegram] Webhook registration failed. Retrying in 30 seconds.');
    setTimeout(startTelegram, 30000);
  }
}

// Telegram polling loop
async function pollTelegram() {
  if (!TELEGRAM_BOT_TOKEN) return;
  const pollUrl = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates?offset=${appState.telegramOffset}&timeout=25`;
  try {
    const res = await fetch(pollUrl, { signal: AbortSignal.timeout(35000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (data.ok && Array.isArray(data.result)) {
      for (const update of data.result) {
        appState.telegramOffset = update.update_id + 1;
        await handleTelegramUpdate(update);
      }
    }
  } catch (err) {
    console.warn('[Telegram] Poll interrupted:', err.message);
  } finally {
    setTimeout(pollTelegram, 2000);
  }
}

// ----------------------------------------------------
// Playwright Browser & Session Management
// ----------------------------------------------------
let pageOpening = null;
let loginPromise = null;
let heartbeatPromise = null;
let resettingBrowser = false;
let filteringReport = false;

async function openWorkerPage() {
  let browser = appState.browser;
  if (!browser?.isConnected()) {
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-first-run', '--no-zygote']
    });
    appState.browser = browser;
    browser.once('disconnected', () => {
      if (appState.browser === browser) {
        appState.browser = null;
        appState.context = null;
        appState.pending2FACode?.reject(new Error('Browser disconnected during verification.'));
        appState.activePage = null;
        appState.isAuthenticated = false;
        appState.pageTitle = null;
      }
    });
  }
  let context = appState.context;
  if (!context) {
    const options = { viewport: { width: 1280, height: 800 }, timezoneId: TIMEZONE };
    const storageState = await sessionStore.load();
    try {
      context = await browser.newContext({ ...options, storageState });
    } catch (err) {
      if (!storageState || !browser.isConnected()) throw err;
      console.warn('[Session] Could not restore browser state. Starting a new session.');
      context = await browser.newContext(options);
    }
    appState.context = context;
    context.once('close', () => {
      if (appState.context !== context) return;
      appState.pending2FACode?.reject(new Error('Browser context closed during verification.'));
      appState.context = null;
      appState.activePage = null;
      appState.isAuthenticated = false;
      appState.pageTitle = null;
    });
  }
  const page = await context.newPage();
  observeReportCounts(page);
  appState.activePage = page;
  function forgetPage() {
    if (appState.activePage !== page) return;
    appState.activePage = null;
    appState.isAuthenticated = false;
    appState.pageTitle = null;
    appState.pending2FACode?.reject(new Error('Browser page closed during verification.'));
  }
  page.once('close', forgetPage);
  page.once('crash', () => {
    forgetPage();
    page.close().catch(() => {});
  });
  return page;
}

async function getActivePage() {
  if (resettingBrowser) throw new Error('Browser reset in progress.');
  if (appState.browser?.isConnected() && appState.activePage && !appState.activePage.isClosed()) return appState.activePage;
  if (!pageOpening) pageOpening = openWorkerPage().finally(() => { pageOpening = null; });
  return pageOpening;
}

function waitFor2FACode(timeoutMs = 300000) {
  return new Promise((resolve, reject) => {
    function finish(callback, value) {
      clearTimeout(timer);
      appState.pending2FACode = null;
      callback(value);
    }
    const timer = setTimeout(() => finish(reject, new Error('Timed out waiting for 2FA code from Telegram (5 minutes expired)')), timeoutMs);
    appState.pending2FACode = {
      resolve: code => finish(resolve, code),
      reject: err => finish(reject, err)
    };
  });
}

const REPORT_SELECTOR = '.MuiDataGrid-root, button[aria-label="Filters"], #period, .MuiTablePagination-root';
const USER_SELECTOR = '#username:visible, input[name="username"]:visible, input[type="email"]:visible';
const SSO_URL = 'https://www.eposnowhq.com/sso/Auth/SignIn';

// This predicate runs in the page and is re-evaluated through SSO redirects.
function detectLoginScreen({ phase, reportSelector }) {
  const visible = selector => Array.from(document.querySelectorAll(selector)).some(el => el.getClientRects().length);
  const { hostname, pathname, protocol } = location;
  if (protocol !== 'https:' || !(hostname === 'eposnowhq.com' || hostname.endsWith('.eposnowhq.com'))) return false;
  if (hostname === 'login.eposnowhq.com' && /^\/error\/?$/i.test(pathname)) return 'sso-error';
  if (hostname === 'reporting.eposnowhq.com' && /^\/transactions\/?$/i.test(pathname) && visible(reportSelector)) return 'report';
  if (hostname === 'organisations.eposnowhq.com' || /^\/dashboard\b/i.test(pathname)) return 'dashboard';
  const text = document.body?.innerText || '';
  if (/invalid username or password|incorrect username or password|check your details|invalid login|we could not find your account/i.test(text)) return 'credentials-rejected';
  if (/invalid code|incorrect code|code (?:has )?expired|too many attempts/i.test(text)) return 'code-rejected';
  if (phase === 'initial' && visible('input[type="password"]') &&
      visible('#username, input[name="username"], input[type="email"]')) return 'credentials';
  if (phase !== 'after-code' && (/twofactor|verification|challenge|2fa/i.test(pathname) ||
      /verification code|security code|enter code|sent a code|text message|\bsms\b/i.test(text) ||
      visible('input[autocomplete="one-time-code"]'))) return 'challenge';
  if (phase === 'initial' && visible('#username, input[name="username"], input[type="email"]')) return 'credentials';
  return false;
}

async function waitForLoginScreen(page, phase) {
  let handle;
  try {
    handle = await page.waitForFunction(detectLoginScreen, { phase, reportSelector: REPORT_SELECTOR }, { timeout: 35000 });
  } catch (err) {
    if (err.name === 'TimeoutError') throw new Error('Timed out waiting for an Epos login form, verification challenge or transactions report (' + phase + ').');
    throw err;
  }
  try { return await handle.jsonValue(); }
  finally { await handle.dispose(); }
}

async function openReport(page) {
  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
  return waitForLoginScreen(page, 'initial');
}

async function boundedLoginOutcome(promise) {
  let timer;
  try {
    return await Promise.race([promise.then(() => 'ready', () => 'failed'),
      new Promise(resolve => { timer = setTimeout(() => resolve('pending'), 6000); })]);
  } finally { clearTimeout(timer); }
}

async function ensureLoggedIn(force = false, isManual = false, webhookInstructions = false) {
  if (appState.isPaused && !isManual) throw new Error('Sync worker is paused. Type /resume to enable.');
  if (!loginPromise) {
    appState.isLoggingIn = true;
    loginPromise = loginToReport(force, isManual, webhookInstructions).finally(() => {
      loginPromise = null;
      appState.isLoggingIn = false;
    });
  }
  return loginPromise;
}

async function loginToReport(force, isManual, webhookInstructions) {
  try {
    await heartbeatPromise;
    const page = await getActivePage();
    let screen;
    if (force) {
      await page.goto(SSO_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
      screen = await waitForLoginScreen(page, 'initial');
    } else {
      screen = await openReport(page);
    }
    if (screen === 'dashboard') screen = await openReport(page);

    if (screen !== 'report') {
      appState.isAuthenticated = false;
      if (!isManual) {
        if (['credentials', 'challenge', 'credentials-rejected', 'code-rejected', 'sso-error'].includes(screen)) {
          const error = new Error(screen === 'sso-error'
            ? 'Epos redirected the report to its sign-in error page. Send /login in Telegram to reconnect.'
            : 'Epos requires sign-in. Send /login in Telegram, then sync again.');
          error.code = 'EPOS_OFFLINE';
          throw error;
        }
        throw new Error('Epos did not open the transactions report. Please retry the sync.');
      }
    }
    if (screen === 'sso-error' && !force) {
      await page.goto(SSO_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
      screen = await waitForLoginScreen(page, 'initial');
    }
    let completedLogin = false, verifiedViaWebhook = false;
    if (screen === 'credentials') {
      if (!EPOS_USERNAME || !EPOS_PASSWORD) throw new Error('Configure EPOS_USERNAME and EPOS_PASSWORD in the worker environment.');
      try {
        await page.locator(USER_SELECTOR).first().fill(EPOS_USERNAME);
        await page.locator('input[type="password"]:visible').first().fill(EPOS_PASSWORD);
      } catch {
        // Playwright fill errors can include the supplied value in their call log.
        throw new Error('Could not enter the Epos login credentials.');
      }
      appState.autoLoginRetryAfter = Date.now() + 30 * 60000;
      await page.locator('button[type="submit"]:visible, .submission-form__btn:visible, input[type="submit"]:visible').first().click();
      screen = await waitForLoginScreen(page, 'after-credentials');
      completedLogin = true;
    }
    if (screen === 'credentials-rejected') throw new Error('Epos Now rejected credentials. Check the configured username and password.');
    if (screen === 'challenge') {
      if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) throw new Error('Epos requires 2FA. Configure TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID.');
      appState.autoLoginRetryAfter = Date.now() + 30 * 60000;
      const sendCode = page.getByRole('button', { name: /^(send sms|send code|text me)$/i })
        .or(page.getByRole('link', { name: /^(send sms|send code)$/i })).first();
      // Register the waiter before requesting delivery or notifying Telegram.
      const codePromise = waitFor2FACode();
      let code;
      try {
        [code] = await Promise.all([codePromise, (async () => {
          if (await sendCode.isVisible()) await sendCode.click();
          if (!webhookInstructions) {
            // Outbound delivery can fail while inbound codes still arrive through the webhook.
            await sendTelegramMessage('Epos Now requires SMS verification. Reply with your code within 5 minutes.').catch(() => {});
          }
        })()]);
      } finally {
        appState.pending2FACode?.reject(new Error('2FA request ended.'));
      }

      const trustDevice = page.getByRole('checkbox', { name: /remember|trust/i }).first();
      if (await trustDevice.isVisible()) await trustDevice.check();

      const namedCodeSelector = 'input[autocomplete="one-time-code"]:visible, input[name*="code" i]:visible, input[id*="code" i]:visible';
      const codeFields = page.locator(namedCodeSelector + ', input[maxlength="1"]:visible, input[type="tel"]:visible, input[type="number"]:visible, input[type="text"]:visible');
      try {
        await codeFields.first().waitFor({ state: 'visible', timeout: 15000 });
        if (await codeFields.count() === code.length) {
          for (let i = 0; i < code.length; i++) await codeFields.nth(i).fill(code[i]);
        } else {
          const namedField = page.locator(namedCodeSelector).first();
          await (await namedField.isVisible() ? namedField : codeFields.first()).fill(code);
        }
      } catch {
        // A Playwright fill error can include the value. Keep the SMS code out of error reports.
        throw new Error('Could not enter the verification code on the Epos challenge screen.');
      }
      // Some Epos forms submit automatically on the last digit.
      if (await codeFields.first().isVisible()) {
        const verify = page.locator('button[type="submit"]:visible, input[type="submit"]:visible')
          .or(page.getByRole('button', { name: /^(verify|submit|continue|log in|next)$/i })).first();
        if (await verify.isVisible()) await verify.click();
        else await codeFields.first().press('Enter');
      }
      screen = await waitForLoginScreen(page, 'after-code');
      verifiedViaWebhook = webhookInstructions;
      completedLogin = true;
    }
    if (screen === 'code-rejected') throw new Error('Epos Now rejected the verification code. Use /login to try again.');
    if (screen === 'dashboard') screen = await openReport(page);
    if (screen !== 'report') throw new Error('Login did not reach the Epos transactions report.');

    appState.isAuthenticated = true;
    appState.autoLoginRetryAfter = 0;
    appState.pageTitle = await page.title();
    await sessionStore.save(await page.context().storageState());
    if (isManual || appState.offlineNotified !== false) {
      await supabaseServerFetch('epos_offline_alert?id=eq.1', { method: 'DELETE' });
      appState.offlineNotified = false;
    }
    if ((force || completedLogin) && !verifiedViaWebhook) await sendTelegramMessage('Logged in to Epos Now. The transactions report is ready.');
    return page;
  } catch (err) {
    appState.isAuthenticated = false;
    appState.lastError = err.message;
    console.warn('[Login]', err.message);
    throw err;
  }
}

// ----------------------------------------------------
// Sync Engine (Runs Scraper, Filter & Upserts to Supabase)
// ----------------------------------------------------

// Splits any date range into sequential chunks of max 31 days (Epos Now limit)
function splitDateRangeIntoChunks(startDateStr, endDateStr, maxDays = 31) {
  const chunks = [];
  const start = new Date(startDateStr + 'T00:00:00Z');
  const end = new Date(endDateStr + 'T00:00:00Z');

  if (isNaN(start.getTime()) || isNaN(end.getTime()) || start > end) {
    return [{ from: startDateStr, to: endDateStr }];
  }

  let currStart = new Date(start);
  while (currStart <= end) {
    let currEnd = new Date(currStart);
    currEnd.setUTCDate(currEnd.getUTCDate() + (maxDays - 1));
    if (currEnd > end) {
      currEnd = new Date(end);
    }

    chunks.push({
      from: currStart.toISOString().split('T')[0],
      to: currEnd.toISOString().split('T')[0]
    });

    currStart = new Date(currEnd);
    currStart.setUTCDate(currStart.getUTCDate() + 1);
  }
  return chunks;
}

// Interacts with Epos Now Filters: Time Period -> Today / Yesterday / Custom -> Start & End Date -> Apply
async function applyEposDateFilter(page, fromIso, toIso, notifyTelegram = true) {
  console.log('[EposFilter] ==========================================');
  console.log(`[EposFilter] Setting Epos Now Filter: ${fromIso} to ${toIso}...`);

  const now = new Date();
  const todayIso = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(now);
  const yDate = new Date(now);
  yDate.setDate(yDate.getDate() - 1);
  const yesterdayIso = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(yDate);

  // Distinguish Today vs Yesterday vs Custom
  const isToday = (fromIso === toIso && fromIso === todayIso);
  const isYesterday = !isToday && (fromIso === toIso && fromIso === yesterdayIso);

  let targetPeriod = 'custom';
  let targetPeriodLabel = 'Custom';
  if (isToday) {
    targetPeriod = 'today';
    targetPeriodLabel = 'Today';
  } else if (isYesterday) {
    targetPeriod = 'yesterday';
    targetPeriodLabel = 'Yesterday';
  }

  const [fYear, fMonth, fDay] = fromIso.split('-');
  const [tYear, tMonth, tDay] = toIso.split('-');
  const fromFormatted = `${fDay}/${fMonth}/${fYear}`;
  const toFormatted = `${tDay}/${tMonth}/${tYear}`;

  try {
    // Step 1: Ensure Filters drawer is open
    console.log('[EposFilter] Step 1: Checking if Filters drawer is open...');
    let isFilterOpen = (await page.locator('#period, button:has-text("Apply")').count()) > 0;

    if (!isFilterOpen) {
      console.log('[EposFilter] Filters drawer is closed. Clicking "Filters" button...');
      const filterBtn = page.locator('button[aria-label="Filters"], button:has-text("Filters")').first();
      await filterBtn.click({ force: true });
      await page.waitForTimeout(1000);
    } else {
      console.log('[EposFilter] Filters drawer is already open.');
    }

    if (notifyTelegram) {
      await sendStepScreenshot(page, `📂 Step 2: Filters Drawer Opened\nSetting period to "${targetPeriodLabel}" (${fromIso} to ${toIso})`);
    }

    // Step 2: Open "Time period" dropdown in MUI drawer
    console.log('[EposFilter] Step 2: Opening Time Period dropdown...');
    const periodCombobox = page.locator('.MuiDrawer-root #period, .MuiDrawer-root div[role="combobox"], [role="presentation"] #period, [role="presentation"] div[role="combobox"], #period, div[role="combobox"]').first();
    await periodCombobox.click({ force: true });
    await page.waitForTimeout(600);

    // Step 3: Select target period ('today', 'yesterday' or 'custom')
    console.log(`[EposFilter] Step 3: Selecting period option "${targetPeriod}"...`);
    const optLocator = page.locator(`li[data-value="${targetPeriod}"], [role="option"][data-value="${targetPeriod}"], li:has-text("${targetPeriodLabel}")`).first();
    if (await optLocator.count() > 0) {
      await optLocator.click({ force: true });
      console.log(`[EposFilter] Clicked dropdown option "${targetPeriod}".`);
      await page.waitForTimeout(800);
    } else {
      const selected = await page.evaluate((val) => {
        const lis = Array.from(document.querySelectorAll('li[role="option"], .MuiMenuItem-root'));
        for (const li of lis) {
          if (li.getAttribute('data-value') === val || (li.innerText || '').toLowerCase().includes(val)) {
            li.click();
            return true;
          }
        }
        return false;
      }, targetPeriod);
      if (!selected) throw new Error('Could not select Epos report period');
      await page.waitForTimeout(800);
    }

    // Step 4: If "Custom", set Start Date & End Date
    if (targetPeriod === 'custom') {
      console.log(`[EposFilter] Step 4: Setting Custom dates: ${fromFormatted} to ${toFormatted}...`);
      const dateInputs = page.locator('.MuiDrawer-root input[placeholder*="DD" i], [role="presentation"] input[placeholder*="DD" i], input[placeholder*="DD" i], .MuiDrawer-root input[type="text"]');
      if (await dateInputs.count() >= 2) {
        await dateInputs.nth(0).fill(`${fDay} / ${fMonth} / ${fYear} 12:00 AM`);
        await dateInputs.nth(1).fill(`${tDay} / ${tMonth} / ${tYear} 11:59 PM`);
      } else {
        const datesSet = await page.evaluate(({ fDay, fMonth, fYear, tDay, tMonth, tYear }) => {
          const inps = Array.from(document.querySelectorAll('.MuiDrawer-root input, [role="presentation"] input, form input, input')).filter(i => /dd|mm|yyyy/i.test(i.placeholder || '') || (i.type === 'text' && !i.readOnly));
          function setVal(el, val) {
            if (!el) return;
            el.focus();
            el.value = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('blur', { bubbles: true }));
          }
          if (inps.length >= 2) {
            setVal(inps[0], `${fDay} / ${fMonth} / ${fYear} 12:00 AM`);
            setVal(inps[1], `${tDay} / ${tMonth} / ${tYear} 11:59 PM`);
          }
          return inps.length >= 2;
        }, { fDay, fMonth, fYear, tDay, tMonth, tYear });
        if (!datesSet) throw new Error('Could not find both Epos date inputs');
      }
      await page.waitForTimeout(600);
    } else {
      console.log(`[EposFilter] Step 4: Selected native "${targetPeriodLabel}" period; Epos Now auto-populated date range.`);
    }

    if (notifyTelegram) {
      await sendStepScreenshot(page, `📅 Step 3: Selected Period "${targetPeriodLabel}"\nRange: ${fromFormatted} to ${toFormatted}\nReady to apply...`);
    }

    // Step 5: Click Apply button
    console.log('[EposFilter] Step 5: Clicking "Apply" button...');
    const applyClicked = await page.evaluate(() => {
      const btn = document.querySelector('[data-qa-id="filterApplyButton"]') ||
                  Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').trim() === 'Apply');
      if (btn) {
        btn.scrollIntoView({ behavior: 'instant', block: 'center' });
        btn.click();
        return true;
      }
      return false;
    });
    if (!applyClicked) {
      const applyBtn = page.locator('[data-qa-id="filterApplyButton"], button:has-text("Apply")').last();
      await applyBtn.scrollIntoViewIfNeeded().catch(() => {});
      await applyBtn.click({ force: true });
    }
    console.log('[EposFilter] Clicked Apply button.');

    // Step 6: Wait for table reload
    console.log('[EposFilter] Step 6: Waiting for filtered report table reload...');
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(3000);
    console.log('[EposFilter] Filter setup complete.');

    if (notifyTelegram) {
      await sendStepScreenshot(page, `📊 Step 4: Applied "${targetPeriodLabel}" Filter\nTable reloaded for ${fromIso} to ${toIso}.`);
    }

  } catch (err) {
    console.warn(`[EposFilter] Warning applying date filter (${fromIso} to ${toIso}):`, err.message);
    if (notifyTelegram) {
      await sendStepScreenshot(page, `⚠️ Warning in Step: ${err.message}`);
    }
    throw err;
  }
}

// Read the current report one page at a time.
async function scrapeAndSaveCurrentPage(page, chunkLabel = '', notifyTelegram = true, expectedFrom = null, expectedTo = null) {
  console.log(`[EposScrape] Scraping transactions view (${chunkLabel})...`);

  const now = new Date();
  const defaultDateIso = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(now);
  const yDate = new Date(now);
  yDate.setDate(yDate.getDate() - 1);
  const yesterdayIso = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(yDate);
  const defaultYear = parseInt(defaultDateIso.slice(0, 4), 10);

  // Keep the report's selected page size so its footer and rows describe the same page.
  let allTxList = [];
  const seenIds = new Map();
  let pageNum = 0;
  const maxPages = 1000; // Abort before saving if this safety limit is reached.

    // Extract rows from current page DOM (including scrolling through virtualized scroller if present)
    const readRows = () => page.evaluate(async ({ defaultYear, defaultDateIso, yesterdayIso } = {}) => {
      function toIso(y, m, d) {
        return String(y) + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
      }

      var defDate = defaultDateIso || new Intl.DateTimeFormat('en-CA').format(new Date());
      var defYr = defaultYear || parseInt(defDate.slice(0, 4), 10);
      var yDef = yesterdayIso || new Date(Date.now() - 86400000).toISOString().slice(0, 10);

      var months = ['january','february','march','april','may','june','july','august','september','october','november','december'];
      var sMonths = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];

      function parseAnyDate(str) {
        if (!str) return null;
        var s = str.trim();
        if (/\btoday\b/i.test(s)) return defDate;
        if (/\byesterday\b/i.test(s)) return yDef;

        var mIso = s.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
        if (mIso) return mIso[0];

        // DD/MM/YYYY or DD/MM/YY
        var mSlash = s.match(/\b(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})\b/);
        if (mSlash) {
          var d = parseInt(mSlash[1], 10);
          var mo = parseInt(mSlash[2], 10);
          if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) {
            var yr3 = mSlash[3].length === 2 ? '20' + mSlash[3] : mSlash[3];
            return toIso(yr3, mo, d);
          }
        }

        // DD/MM without year (e.g. 14/11 or 14/11 22:30, avoiding times like 10:30)
        var mSlashNoYr = s.match(/\b(\d{1,2})[\/\-](\d{1,2})(?![\/\-\d:])\b/);
        if (mSlashNoYr) {
          var d2 = parseInt(mSlashNoYr[1], 10);
          var mo2 = parseInt(mSlashNoYr[2], 10);
          if (d2 >= 1 && d2 <= 31 && mo2 >= 1 && mo2 <= 12) {
            return toIso(defYr, mo2, d2);
          }
        }

        // Word month: '14 Nov 2026', '14 Nov 26', '14 Nov 22:30'
        // Using (\d{4}|\d{2}(?!:)) so hours like 22:30 are NEVER captured as 2-digit years!
        var mWord = s.match(/\b(\d{1,2})(?:st|nd|rd|th)?[\s\-\/]+([A-Za-z]{3,9})(?:[\s\-\/,]+(\d{4}|\d{2}(?!:)))?\b/i);
        if (mWord) {
          var mName = mWord[2].toLowerCase();
          var mIdx = months.indexOf(mName);
          if (mIdx === -1) mIdx = sMonths.indexOf(mName.slice(0, 3));
          if (mIdx !== -1) {
            var yr2 = mWord[3] ? (mWord[3].length === 2 ? '20' + mWord[3] : mWord[3]) : String(defYr);
            return toIso(yr2, mIdx + 1, parseInt(mWord[1], 10));
          }
        }

        // Word month first: 'Nov 14 2026', 'Nov 14 22:30'
        var mWord2 = s.match(/\b([A-Za-z]{3,9})[\s\-\/]+(\d{1,2})(?:st|nd|rd|th)?(?:[\s\-\/,]+(\d{4}|\d{2}(?!:)))?\b/i);
        if (mWord2) {
          var mName2 = mWord2[1].toLowerCase();
          var mIdx2 = months.indexOf(mName2);
          if (mIdx2 === -1) mIdx2 = sMonths.indexOf(mName2.slice(0, 3));
          if (mIdx2 !== -1) {
            var yr4 = mWord2[3] ? (mWord2[3].length === 2 ? '20' + mWord2[3] : mWord2[3]) : String(defYr);
            return toIso(yr4, mIdx2 + 1, parseInt(mWord2[2], 10));
          }
        }

        return null;
      }

      function parseTimeStr(timeStr) {
        if (!timeStr) return null;
        var tm = timeStr.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([apAP][mM]))?/i);
        if (!tm) return null;
        var h = parseInt(tm[1], 10);
        var ampm = tm[4] ? tm[4].toUpperCase() : '';
        if (ampm === 'PM' && h < 12) h += 12;
        if (ampm === 'AM' && h === 12) h = 0;
        return String(h).padStart(2, '0') + ':00';
      }

      function extractMountedRows() {
        const batch = [];
        const gridRows = document.querySelectorAll('.MuiDataGrid-row, tr[data-id], [role="row"], table tbody tr');
        for (let i = 0; i < gridRows.length; i++) {
          const r = gridRows[i];
          const rText = (r.innerText || r.textContent || '').replace(/\s+/g, ' ').trim();
          if (!rText || rText.toLowerCase().includes('transaction report')) continue;

          const eposId = r.getAttribute('data-id') || '';
          const cells = Array.from(r.querySelectorAll('.MuiDataGrid-cell, td, [role="cell"], [role="gridcell"]'));
          let dateStr = '', timeStr = '', amountVal = null, payStr = '', staffStr = '', pspStr = '';

          cells.forEach(c => {
            const f = (c.getAttribute('data-field') || '').toLowerCase();
            const t = c.innerText.trim();
            if (f.includes('date') || f.includes('time')) {
              if (parseAnyDate(t)) dateStr = t;
              const tMatch = t.match(/(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[apAP][mM])?)/i);
              if (tMatch) timeStr = tMatch[1];
            }
            else if (f.includes('amount') || f.includes('total') || f.includes('value')) {
              const m = t.replace(/,/g, '').match(/^\s*(-?)\s*[$£€]?\s*(-?\d+(?:\.\d{1,2})?)\s*$/);
              if (m) amountVal = Number(m[1] + m[2]);
            }
            else if (f.includes('pay') || f.includes('tender') || f.includes('method')) payStr = t;
            else if (f.includes('staff')) staffStr = t;
            else if (f.includes('psp') || f.includes('ref')) pspStr = t;
          });

          if (!timeStr) {
            const tM = rText.match(/(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[apAP][mM])?)/i);
            if (tM) timeStr = tM[1];
          }
          if (amountVal === null) {
            const currency = rText.match(/(-?)\s*[$£€]\s*(-?\d[\d,]*(?:\.\d{1,2})?)/);
            const decimal = rText.match(/\b(\d+\.\d{2})\b/);
            if (currency) amountVal = Number((currency[1] + currency[2]).replace(/,/g, ''));
            else if (decimal) amountVal = Number(decimal[1]);
          }
          if (!payStr) {
            if (/\bcash\b/i.test(rText)) payStr = 'Cash';
            else if (/\bcard\b|\beftpos\b|\bvisa\b|\bmastercard\b/i.test(rText)) payStr = 'Card';
          }

          const isoDate = parseAnyDate(dateStr) || parseAnyDate(rText);
          const hourStr = parseTimeStr(timeStr);
          const isCash = payStr.toLowerCase().includes('cash') || (/\bcash\b/i.test(rText) && !/\bcard\b/i.test(rText));

          if (isoDate && amountVal !== null && !isNaN(amountVal)) {
            batch.push({
              eposId: eposId,
              date: isoDate,
              time: timeStr || '',
              hour: hourStr || '12:00',
              amount: amountVal,
              isCash: isCash,
              raw: rText
            });
          }
        }
        return batch;
      }

      const rowsMap = new Map();
      function ingest(arr) {
        for (let i = 0; i < arr.length; i++) {
          const item = arr[i];
          const k = item.eposId ? ('epos_' + item.eposId) : (item.date + '_' + item.time + '_' + item.amount.toFixed(2) + '_' + item.raw);
          if (!rowsMap.has(k)) {
            rowsMap.set(k, item);
          }
        }
      }

      // Initial collection
      ingest(extractMountedRows());

      // If virtual scroller exists (MUI DataGrid), scroll down incrementally to mount all virtualized rows
      const mountedRow = document.querySelector('.MuiDataGrid-row, tr[data-id], tbody tr') ||
        document.querySelector('[role="rowgroup"] [role="row"]');
      const virtual = mountedRow?.closest?.('.MuiDataGrid-root')?.querySelector('.MuiDataGrid-virtualScroller');
      let scroller = virtual && virtual.scrollHeight > virtual.clientHeight + 1 ? virtual : mountedRow?.parentElement;
      while (scroller && scroller !== document.documentElement) {
        if (scroller.clientHeight && scroller.scrollHeight > scroller.clientHeight + 1 &&
            (scroller === virtual || /^(auto|scroll|overlay)$/.test(getComputedStyle(scroller).overflowY))) break;
        scroller = scroller.parentElement;
      }
      if (scroller && scroller !== document.documentElement) {
        scroller.scrollTop = 0;
        await new Promise(r => setTimeout(r, 70));
        ingest(extractMountedRows());
        const step = Math.max(1, Math.floor(scroller.clientHeight * 0.7));
        const maxScroll = scroller.scrollHeight;
        for (let top = step; top <= maxScroll + step; top += step) {
          scroller.scrollTop = Math.min(top, maxScroll);
          await new Promise(r => setTimeout(r, 70));
          ingest(extractMountedRows());
        }
        scroller.scrollTop = 0;
      }

      // Fallback: If no grid rows found, try regular tr rows
      if (rowsMap.size === 0) {
        const trs = document.querySelectorAll('tbody tr, table tr');
        for (let i = 0; i < trs.length; i++) {
          const rText = trs[i].innerText.replace(/\s+/g, ' ').trim();
          if (!rText || rText.toLowerCase().includes('transaction report')) continue;
          const iso = parseAnyDate(rText);
          const tM = rText.match(/(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[apAP][mM])?)/i);
          const aM = rText.match(/(?:[\$£€]\s*)?([0-9]+\.[0-9]{2})/);
          if (iso && tM && aM) {
            const hr = parseTimeStr(tM[1]);
            const amt = parseFloat(aM[1]);
            const isCash = /\bcash\b/i.test(rText);
            if (iso && !isNaN(amt)) {
              ingest([{
                eposId: '',
                date: iso,
                time: tM[1],
                hour: hr || '12:00',
                amount: amt,
                isCash: isCash,
                raw: rText
              }]);
            }
          }
        }
      }

      return Array.from(rowsMap.values());
    }, { defaultYear, defaultDateIso, yesterdayIso });

  const keyFor = r => r.eposId ? `epos_${r.eposId}` : `${r.date}_${r.time}_${r.amount.toFixed(2)}_${r.raw}`;
  let nextRows, reportTotal = null;
  while (pageNum < maxPages) {
    pageNum++;

    if (typeof page.waitForSelector === 'function') {
      await page.waitForSelector('.MuiDataGrid-row, tr[data-id], [role="row"], table tbody tr', { timeout: 8000 }).catch(() => {});
    }

    let pageRows = nextRows || await readRows();
    nextRows = null;
    if (!pageRows.length && pageNum === 1 && typeof page.waitForFunction === 'function') {
      // The grid header can mount before any transactions or the empty-state message.
      const deadline = Date.now() + 12000;
      const empty = page.getByText(/^(?:no transaction found|no (?:rows|results|data|records|transactions)(?: (?:found|available|to (?:display|show)))?|0\s*[–-]\s*0 of 0)[.!]?$/i).first();
      for (let attempt = 0; attempt < 30 && Date.now() < deadline && !pageRows.length; attempt++) {
        if (await empty.isVisible() && !await page.locator('[aria-busy="true"]:visible, [role="progressbar"]:visible').count()) break;
        await page.waitForTimeout(400);
        pageRows = await readRows();
      }
    }
    const dates = [...new Set(pageRows.map(r => r.date))].sort();
    if (dates.length) console.log(`[EposScrape] Page ${pageNum} dates: ${dates[0]} to ${dates[dates.length - 1]}`);
    if (pageNum === 1 && expectedFrom && expectedTo && dates.length && dates.every(d => d < expectedFrom || d > expectedTo)) {
      throw new Error('Epos returned transactions outside the selected range. Sales were not saved.');
    }

    if (pageRows.length === 0) {
      const reportUrl = new URL(page.url());
      const emptyReport = page.getByText(/^(no transaction found|no (?:rows|results|data|records|transactions)(?: (?:found|available|to (?:display|show)))?|0\s*[–-]\s*0 of 0)[.!]?$/i).first();
      if (pageNum !== 1 || reportUrl.origin + reportUrl.pathname.replace(/\/$/, '') !== TARGET_URL ||
          !(await emptyReport.isVisible()) || await page.locator('[aria-busy="true"]:visible, [role="progressbar"]:visible').count()) {
        throw new Error('Epos report has no readable transaction rows or confirmed empty state. Sales were not saved.');
      }
      return { daysBatch: [], txRows: [], totalTx: 0, pagesLoaded: 1 };
    }

    let addedThisPage = 0;
    for (const r of pageRows) {
      const uniqueKey = keyFor(r);
      if (!seenIds.has(uniqueKey)) {
        seenIds.set(uniqueKey, r.raw);
        allTxList.push(r);
        addedThisPage++;
      }
    }

    console.log(`[EposScrape] Page ${pageNum}: found ${pageRows.length} rows, added ${addedThisPage} new (total: ${allTxList.length})`);

    if (addedThisPage === 0 && pageNum > 1) {
      throw new Error('Epos repeated a transaction page. Partial sales were not saved.');
    }

    const metadataCount = pageNum === 1 ? observedCount(page, pageRows) : null;
    const navigation = await page.evaluate(reportNavigation, {
      parsedRows: pageRows.length, collected: seenIds.size, priorTotal: metadataCount ?? reportTotal
    });
    if (!navigation) break;
    if (navigation.total != null) reportTotal = navigation.total;
    if (pageNum === 1 && navigation.total && expectedFrom && expectedTo && pageRows.every(r => r.eposId)) {
      const options = {from:expectedFrom,to:expectedTo,count:navigation.total,anchors:pageRows};
      let sourceRows = fullReportRows(page, options);
      const sourceReady = () => Boolean(sourceRows || (sourceRows = fullReportRows(page, options)));
      const csv = sourceRows ? null : await downloadTransactionExport(page, sourceReady);
      if (sourceReady()) {
        allTxList = sourceRows;
        console.log('[EposScrape] Verified complete report response:', allTxList.length, 'distinct transactions.');
        break;
      }
      if (csv !== null) {
        allTxList = parseTransactionExport(csv, {from: expectedFrom, to: expectedTo, count: navigation.total, anchors: pageRows});
        console.log('[EposScrape] Verified report export against the footer and first page:', allTxList.length, 'transactions.');
        break;
      }
      const singlePage = await readAsOnePage(page, navigation.total, pageRows, () => fullReportRows(page, options) || readRows());
      if (singlePage) {
        if (singlePage.some(r => r.date < expectedFrom || r.date > expectedTo))
          throw Error('Epos returned transactions outside the selected range. Sales were not saved.');
        allTxList = singlePage;
        console.log('[EposScrape] Verified all', allTxList.length, 'distinct transactions on one report page.');
        break;
      }
    }
    if (navigation.issue) throw Error(navigation.issue + ' Partial sales were not saved.');
    if (navigation.unavailable) {
      throw Error('Epos could not verify the complete transaction count using its export, report total or page controls. Partial sales were not saved.');
    }
    const button = page.locator('[data-epos-sync-next="active"]').first();
    try { await button.click({timeout:10000}); }
    catch {
      throw Error('Epos did not make the next page accessible. The worker could not verify the complete report, so no sales were saved.');
    }
    await page.evaluate(() => document.querySelector('[data-epos-sync-next="active"]')?.removeAttribute('data-epos-sync-next'));
    const deadline = Date.now() + 30000;
    let footerAdvanced = false;
    let counts;
    for (let attempt = 0; attempt < 85 && Date.now() < deadline; attempt++) {
      await page.waitForTimeout(350);
      let expectedCount = null;
      if (navigation.nextStart) {
        const range = await page.evaluate(reportNavigation, {rangeOnly:true});
        if (range?.start !== navigation.nextStart) continue;
        footerAdvanced = true;
        expectedCount = range.end - range.start + 1;
      }
      const candidate = await readRows();
      const fresh = candidate.filter(r => !seenIds.has(keyFor(r)));
      counts = { expected: expectedCount, parsed: candidate.length, newRows: fresh.length,
        withId: candidate.filter(r => r.eposId).length,
        previousIdDifferentText: candidate.filter(r => seenIds.has(keyFor(r)) && seenIds.get(keyFor(r)) !== r.raw).length };
      if (!fresh.length || (expectedCount !== null && fresh.length !== expectedCount)) continue;
      // Some grids retain earlier pages in the DOM. Only the new rows belong to this footer range.
      nextRows = expectedCount === null ? candidate : fresh;
      break;
    }
    if (!nextRows) {
      if (footerAdvanced && counts) {
        const dom = await page.evaluate(() => {
          const rows = Array.from(document.querySelectorAll('.MuiDataGrid-row, tr[data-id], [role="row"], table tbody tr'))
            .filter(r => r.getClientRects().length && !r.closest('thead'));
          return { visibleRows: rows.length, gridIds: rows.filter(r => r.hasAttribute('data-id')).length,
            decimalAmounts: rows.filter(r => /\d+\.\d{2}\b/.test(r.innerText)).length,
            currencyAmounts: rows.filter(r => /[$£€]\s*[-\d]/.test(r.innerText)).length,
            timeLabels: rows.filter(r => /\d{1,2}:\d{2}/.test(r.innerText)).length,
            fields: Array.from(new Set(rows.flatMap(r => Array.from(r.querySelectorAll('[data-field]'),
              c => c.getAttribute('data-field')).filter(f => /^[a-zA-Z_]{1,35}$/.test(f))))).slice(0,25) };
        });
        console.warn('[EposScrape] Page transition counts:', JSON.stringify({...counts, ...dom}));
      }
      const detail = footerAdvanced ? 'footer advanced but the new transaction rows were not readable' : 'pagination did not advance to readable new transactions';
      throw new Error(`Epos ${detail} after ${navigation.rangeText}. Partial sales were not saved.`);
    }
    if (pageNum === maxPages) throw new Error('Epos pagination limit reached. Partial sales were not saved.');
    await page.waitForTimeout(200);
  }

  // Step 3: Group transactions by date
  const daysGroup = {};
  for (let i = 0; i < allTxList.length; i++) {
    const tx = allTxList[i];
    const dKey = tx.date;
    if (!daysGroup[dKey]) {
      daysGroup[dKey] = { totalSales: 0, cardSales: 0, cashSales: 0, count: 0, hourly: {} };
    }
    daysGroup[dKey].count++;
    daysGroup[dKey].totalSales += tx.amount;
    if (tx.isCash) {
      daysGroup[dKey].cashSales += tx.amount;
    } else {
      daysGroup[dKey].cardSales += tx.amount;
    }
    daysGroup[dKey].hourly[tx.hour] = (daysGroup[dKey].hourly[tx.hour] || 0) + tx.amount;
  }

  let daysBatch = [];
  const sortedDays = Object.keys(daysGroup).sort().reverse();
  for (let d = 0; d < sortedDays.length; d++) {
    const dayDate = sortedDays[d];
    daysGroup[dayDate].totalSales = Math.round(daysGroup[dayDate].totalSales * 100) / 100;
    daysGroup[dayDate].cardSales = Math.round(daysGroup[dayDate].cardSales * 100) / 100;
    daysGroup[dayDate].cashSales = Math.round(daysGroup[dayDate].cashSales * 100) / 100;
    for (const hk in daysGroup[dayDate].hourly) {
      daysGroup[dayDate].hourly[hk] = Math.round(daysGroup[dayDate].hourly[hk] * 100) / 100;
    }
    daysGroup[dayDate].hourly._cardSales = daysGroup[dayDate].cardSales;
    daysGroup[dayDate].hourly._cashSales = daysGroup[dayDate].cashSales;
    daysBatch.push({
      date: dayDate,
      totalSales: daysGroup[dayDate].totalSales,
      cardSales: daysGroup[dayDate].cardSales,
      cashSales: daysGroup[dayDate].cashSales,
      count: daysGroup[dayDate].count,
      hourly: daysGroup[dayDate].hourly
    });
  }

  if (expectedFrom && expectedTo) {
    const outOfRange = daysBatch.filter(d => d.date < expectedFrom || d.date > expectedTo);
    if (outOfRange.length === daysBatch.length) {
      throw new Error('Epos returned transactions outside the selected range. Sales were not saved.');
    }
    if (outOfRange.length > 0) {
      console.warn(`[EposScrape] Filtered out ${outOfRange.length} out-of-range day(s) outside [${expectedFrom}, ${expectedTo}].`);
      daysBatch = daysBatch.filter(d => d.date >= expectedFrom && d.date <= expectedTo);
      allTxList = allTxList.filter(t => t.date >= expectedFrom && t.date <= expectedTo);
    }
  }

  const txRows = allTxList.map((t, idx) => {
    const rawC = (t.raw || '').replace(/\s+/g, ' ').trim();
    const uid = t.eposId
      ? `epos_${t.eposId}`
      : `${t.date}_${(t.time || '').replace(/[^a-zA-Z0-9]/g, '')}_${t.amount.toFixed(2)}_${idx}`.slice(0, 120).toLowerCase().replace(/[^a-z0-9_]/g, '-');
    return {
      id: uid,
      date: t.date,
      time: t.time || '',
      amount: t.amount,
      payment_method: t.isCash ? 'Cash' : 'Card',
      store_id: 'anatolya',
      raw_line: rawC
    };
  });

  const scrapeResult = { daysBatch, txRows, totalTx: allTxList.length, pagesLoaded: pageNum };

  console.log(`Scraped ${scrapeResult.totalTx} transactions across ${scrapeResult.pagesLoaded} batches for ${scrapeResult.daysBatch.length} day(s) (${chunkLabel}).`);

  if (scrapeResult.totalTx === 0) {
    return scrapeResult;
  }

  // Upsert hourly_sales to Supabase (attempting dedicated card_sales & cash_sales columns with automatic fallback)
  const hsPayloadWithColumns = scrapeResult.daysBatch.map(d => ({
    date: d.date,
    store_id: 'anatolya',
    total_sales: d.totalSales,
    card_sales: d.cardSales,
    cash_sales: d.cashSales,
    hourly: d.hourly,
    updated_at: new Date().toISOString()
  }));

  let hsRes = await fetch(`${SUPABASE_URL}/rest/v1/hourly_sales?on_conflict=date,store_id`, {
    method: 'POST',
    signal: AbortSignal.timeout(30000),
    headers: {
      'apikey': SUPABASE_KEY,
      'Authorization': `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      'Prefer': 'resolution=merge-duplicates'
    },
    body: JSON.stringify(hsPayloadWithColumns)
  });

  if (!hsRes.ok) {
    const txt = await hsRes.text();
    if (txt.includes('card_sales') || txt.includes('cash_sales')) {
      console.warn('Supabase hourly_sales table lacks card_sales/cash_sales columns; retrying with standard hourly JSON payload.');
      const fallbackPayload = scrapeResult.daysBatch.map(d => ({
        date: d.date,
        store_id: 'anatolya',
        total_sales: d.totalSales,
        hourly: d.hourly,
        updated_at: new Date().toISOString()
      }));
      hsRes = await fetch(`${SUPABASE_URL}/rest/v1/hourly_sales?on_conflict=date,store_id`, {
        method: 'POST',
        signal: AbortSignal.timeout(30000),
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(fallbackPayload)
      });
    } else {
      console.error('Supabase hourly_sales upsert failed:', txt);
    }
  }
  if (!hsRes.ok) throw new Error('Sales database write failed: ' + hsRes.status);
  if (hsRes.ok) {
    console.log(`Successfully upserted ${scrapeResult.daysBatch.length} day(s) to hourly_sales.`);
  }

  // Upsert raw_transactions in chunks of 100 (with automatic fallback if payment_method column does not exist)
  let insertedTx = 0;
  for (let i = 0; i < scrapeResult.txRows.length; i += 100) {
    const chunk = scrapeResult.txRows.slice(i, i + 100);
    let txRes = await fetch(`${SUPABASE_URL}/rest/v1/raw_transactions?on_conflict=id`, {
      method: 'POST',
      signal: AbortSignal.timeout(30000),
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': `Bearer ${SUPABASE_KEY}`,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates'
      },
      body: JSON.stringify(chunk)
    });
    if (!txRes.ok) {
      const errTxt = await txRes.text();
      if (errTxt.includes('payment_method') || errTxt.includes('store_id')) {
        const strippedChunk = chunk.map(c => {
          const row = { id: c.id, date: c.date, time: c.time, amount: c.amount, raw_line: c.raw_line };
          if (!errTxt.includes('payment_method')) row.payment_method = c.payment_method;
          if (!errTxt.includes('store_id')) row.store_id = c.store_id;
          return row;
        });
        txRes = await fetch(`${SUPABASE_URL}/rest/v1/raw_transactions?on_conflict=id`, {
          method: 'POST',
          signal: AbortSignal.timeout(30000),
          headers: {
            'apikey': SUPABASE_KEY,
            'Authorization': `Bearer ${SUPABASE_KEY}`,
            'Content-Type': 'application/json',
            'Prefer': 'resolution=merge-duplicates'
          },
          body: JSON.stringify(strippedChunk)
        });
      }
    }
    if (!txRes.ok) throw new Error('Raw transaction database write failed: ' + txRes.status);
    insertedTx += chunk.length;
  }
  console.log(`Successfully upserted ${insertedTx} raw transactions (${chunkLabel}).`);

  if (notifyTelegram) {
    if (scrapeResult.totalTx > 0) {
      const cardTotal = scrapeResult.daysBatch.reduce((sum, d) => sum + (d.cardSales || 0), 0);
      const cashTotal = scrapeResult.daysBatch.reduce((sum, d) => sum + (d.cashSales || 0), 0);
      const salesTotal = scrapeResult.daysBatch.reduce((sum, d) => sum + (d.totalSales || 0), 0);
      await sendStepScreenshot(page,
        `📸 Step 5: Finished Scraping (${chunkLabel})!\n` +
        `• Synced: ${scrapeResult.totalTx} txs across ${scrapeResult.pagesLoaded} page(s)\n` +
        `• 💳 Card: $${cardTotal.toFixed(2)}\n` +
        `• 💵 Cash: $${cashTotal.toFixed(2)}\n` +
        `• 💰 Total: $${salesTotal.toFixed(2)}`
      );
    } else {
      await sendStepScreenshot(page, `📸 Step 5: Finished Scraping (${chunkLabel})\n⚠️ 0 transactions found on this page.`);
    }
  }

  return scrapeResult;
}

// Main Sync Engine: Scrapes Today's live transactions
function validateSyncRange(from, to) {
  const valid = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  if (!valid(from) || !valid(to) || from > to) throw new Error('Invalid sync date range');
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > 366) throw new Error('Select at most 367 days');
}
async function runSync(isManual = false, notifyTelegram = false, from = null, to = null) {
  if (from || to) validateSyncRange(from, to);
  if (isManual) {
    appState.isPaused = false;
  }
  if (appState.isPaused && !isManual) {
    console.log('Sync is paused by user command (/pause). Skipping.');
    return;
  }

  // A requested sync may recheck the saved session without starting a login.
  if (appState.offlineNotified && !isManual) return;

  if (appState.isSyncing || appState.isLoggingIn || filteringReport || resettingBrowser) {
    if (isManual) throw new Error('Another browser operation is in progress.');
    console.log('Browser is busy. Skipping scheduled sync.');
    return;
  }
  appState.isSyncing = true;

  try {
    console.log(`\n============================\nStarting sync run at ${new Date().toISOString()}...\nMode: Today's Live Sales\n============================`);
    let page;
    try {
      page = await ensureLoggedIn(false, false);
    } catch (err) {
      if (!/target page, context or browser has been closed|browser (?:has )?disconnected/i.test(err.message)) throw err;
      page = await ensureLoggedIn(false, false);
    }

    const today = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(new Date());
    const ranges = splitDateRangeIntoChunks(from || today, to || today, 31);
    const scrapeResult = { daysBatch: [], totalTx: 0, pagesLoaded: 0 };
    for (const range of ranges) {
      const isTodayOnly = range.from === today && range.to === today;
      // A fresh report opens on Today. Avoid the fragile period dropdown for live syncs.
      // The scraper still rejects out-of-range rows before writing any sales.
      if (!isTodayOnly) await applyEposDateFilter(page, range.from, range.to, notifyTelegram);
      let result;
      try {
        result = await scrapeAndSaveCurrentPage(page, range.from + ' to ' + range.to, false, range.from, range.to);
      } catch (scrapeErr) {
        if (isTodayOnly && scrapeErr.message && scrapeErr.message.includes('outside the selected range')) {
          console.log(`[EposSync] Page date mismatch during today sync (${scrapeErr.message}). Applying date filter for ${range.from} and re-scraping...`);
          await applyEposDateFilter(page, range.from, range.to, notifyTelegram);
          result = await scrapeAndSaveCurrentPage(page, range.from + ' to ' + range.to, false, range.from, range.to);
        } else {
          throw scrapeErr;
        }
      }
      scrapeResult.daysBatch.push(...result.daysBatch);
      scrapeResult.totalTx += result.totalTx;
      scrapeResult.pagesLoaded += result.pagesLoaded;
    }
    appState.lastSyncTime = new Date().toISOString();
    appState.lastSyncResult = {
      days: scrapeResult.daysBatch.length,
      txCount: scrapeResult.totalTx,
      batches: scrapeResult.pagesLoaded,
      topDay: scrapeResult.daysBatch[0] ? `${scrapeResult.daysBatch[0].date}: $${scrapeResult.daysBatch[0].totalSales}` : 'N/A'
    };
    appState.consecutiveFailures = 0;
    appState.lastError = null;

    // Send completion summary only if notifyTelegram is explicitly requested (e.g. via Telegram /sync command)
    if (notifyTelegram) {
      const summaryLines = scrapeResult.daysBatch.map(d => `• *${d.date}*: $${d.totalSales.toFixed(2)} (Card: $${d.cardSales.toFixed(2)} | Cash: $${d.cashSales.toFixed(2)})`);
      await sendTelegramMessage(
        `✅ *Today's Live Sync Complete!*\n\n` +
        `Synced *${scrapeResult.totalTx}* transactions across *${scrapeResult.daysBatch.length}* day(s) to Supabase:\n\n` +
        summaryLines.join('\n')
      );
    }
    return appState.lastSyncResult;
  } catch (err) {
    if (err.code === 'EPOS_OFFLINE') {
      appState.lastError = err.message;
      if (!appState.offlineNotified) {
        const inserted = await supabaseServerFetch('epos_offline_alert?on_conflict=id', {
          method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
          body: JSON.stringify({ id: 1 })
        });
        appState.offlineNotified = true;
        if (inserted?.length) await sendTelegramMessage('Epos sync is offline. Send /login when you want to reconnect.');
      }
      if (isManual) throw err;
      return;
    }
    appState.consecutiveFailures++;
    appState.lastError = err.message;
    console.error('Sync failed:', err);
    throw err;
  } finally {
    appState.isSyncing = false;
    if (appState.activeSyncProgress) {
      appState.activeSyncProgress.isSyncing = false;
      appState.activeSyncProgress.status = 'idle';
    }
  }
}

// ----------------------------------------------------
// Keep-Alive Heartbeat (Maintains active Epos Now session 24/7)
// ----------------------------------------------------
async function sessionHeartbeat() {
  if (!appState.isAuthenticated || appState.isSyncing || appState.isLoggingIn || appState.isPaused ||
      filteringReport || resettingBrowser || heartbeatPromise) return;
  const page = appState.activePage;
  if (!page || page.isClosed()) return;
  heartbeatPromise = (async () => {
    try {
      // Refresh the report so the browser can renew its cookies. Only loginToReport submits forms.
      appState.isAuthenticated = await openReport(page) === 'report';
      if (appState.isAuthenticated) await sessionStore.save(await page.context().storageState());
    } catch (err) {
      appState.isAuthenticated = false;
      console.warn('[Heartbeat] Could not verify the report:', err.message);
    }
  })().finally(() => { heartbeatPromise = null; });
  return heartbeatPromise;
}

// Helper to get local time in configured timezone (default Australia/Perth)
function getLocalTimeParts() {
  try {
    const formatter = new Intl.DateTimeFormat('en-AU', {
      timeZone: TIMEZONE,
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23'
    });
    const parts = formatter.formatToParts(new Date());
    const hour = parseInt(parts.find(p => p.type === 'hour').value, 10);
    const minute = parseInt(parts.find(p => p.type === 'minute').value, 10);
    return { hour, minute, formatted: formatter.format(new Date()) };
  } catch (e) {
    const now = new Date();
    const hour = (now.getUTCHours() + 8) % 24;
    const minute = now.getUTCMinutes();
    return { hour, minute, formatted: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` };
  }
}

// Smart Cron: Evaluates every 5 minutes whether to sync based on Operating Hours (9am-8pm) & Peak (11am-3pm)
cron.schedule('*/5 * * * *', () => {
  if (appState.isPaused) {
    console.log('[Cron] Sync is paused by user command (/pause).');
    return;
  }
  const { hour, minute, formatted } = getLocalTimeParts();

  // Operating window: 9:00 AM to 8:00 PM (hour 9 through 19, plus final sync at 20:00)
  const isOperatingHours = (hour >= OPERATING_START_HOUR && hour < OPERATING_END_HOUR) || (hour === OPERATING_END_HOUR && minute === 0);

  if (!isOperatingHours) {
    console.log(`[Cron] Local Time (${TIMEZONE}) ${formatted} -> Outside operating hours (8:00 PM - 9:00 AM). Scraping paused; keeping session alive.`);
    return;
  }

  // Peak sale hours: 11:00 AM to 3:00 PM (hours 11, 12, 13, 14)
  const isPeak = (hour >= PEAK_START_HOUR && hour < PEAK_END_HOUR);

  if (isPeak) {
    console.log(`[Cron] Local Time (${TIMEZONE}) ${formatted} -> Peak hours (${PEAK_START_HOUR}:00 - ${PEAK_END_HOUR}:00). Running Anatolya 5-min sync.`);
    runSync(false, false).catch(console.error);
  } else {
    // Outside peak hours: run Anatolya sync every 15 minutes (at :00, :15, :30, :45)
    if (minute % OFFPEAK_INTERVAL_MINUTES === 0) {
      console.log(`[Cron] Local Time (${TIMEZONE}) ${formatted} -> Standard operating hours. Running Anatolya ${OFFPEAK_INTERVAL_MINUTES}-min sync.`);
      runSync(false, false).catch(console.error);
    } else {
      console.log(`[Cron] Local Time (${TIMEZONE}) ${formatted} -> Standard operating hours. Skipping Anatolya (next sync at :${String(Math.ceil((minute + 1) / OFFPEAK_INTERVAL_MINUTES) * OFFPEAK_INTERVAL_MINUTES % 60).padStart(2, '0')}).`);
    }
  }

  // Green Juice: Fully driven by real-time Loyverse POS webhooks. Run a daily reconciliation at 8:00 PM close of business.
  if (hour === OPERATING_END_HOUR && minute === 0) {
    console.log(`[Cron] Local Time (${TIMEZONE}) ${formatted} -> End of day. Reconciling Green Juice Loyverse sales.`);
    syncLoyverseSales().catch(err => console.error('[Cron] Loyverse end-of-day reconciliation error:', err.message));
  }
});

// Schedule Heartbeat every 10 minutes to keep session alive 24/7
cron.schedule('*/10 * * * *', () => {
  sessionHeartbeat().catch(() => {});
});

// ----------------------------------------------------
// Start Application
// ----------------------------------------------------
async function resumeSavedReport() {
  const {hour} = getLocalTimeParts();
  if (hour < OPERATING_START_HOUR || hour >= OPERATING_END_HOUR || appState.isPaused ||
      !process.env.EPOS_SESSION_BUCKET || !process.env.EPOS_SESSION_KEY) return;
  if ((await supabaseServerFetch('epos_offline_alert?id=eq.1&select=id'))?.length || !await sessionStore.load()) return;
  if (!appState.lastSyncTime && !appState.isSyncing && !appState.isLoggingIn) await runSync(false, false);
}
app.listen(PORT, '0.0.0.0', () => {
  console.log(`=============================================`);
  console.log(`Epos Now Sync Worker listening on port ${PORT}`);
  console.log(`Supabase Target: ${SUPABASE_URL}`);
  console.log(`Epos Username: ${EPOS_USERNAME}`);
  console.log(`Operating Hours: ${OPERATING_START_HOUR}:00 to ${OPERATING_END_HOUR}:00 (${TIMEZONE})`);
  console.log(`Schedule: Every ${PEAK_INTERVAL_MINUTES} min (Peak ${PEAK_START_HOUR}:00 - ${PEAK_END_HOUR}:00), every ${OFFPEAK_INTERVAL_MINUTES} min (Off-Peak)`);
  console.log(`Keep-Alive: 24/7 session heartbeat active`);
  console.log(`=============================================`);

  startTelegram();
  setTimeout(() => resumeSavedReport().catch(() => console.warn('[EposSync] Could not resume the saved report; the regular schedule remains active.')), 20000);

});
