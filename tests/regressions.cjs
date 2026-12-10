'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const server = fs.readFileSync(path.join(root, 'epos-sync-worker/server.js'), 'utf8');
function sourceBetween(source, start, end) {
 const a = source.indexOf(start); assert.notEqual(a, -1, start);
 const b = source.indexOf(end, a + start.length); assert.notEqual(b, -1, end);
 return source.slice(a, b);
}
function worker({ env = {}, chromium = {}, sessionStore = { load: async () => undefined, save: async () => {} } } = {}) {
 const routes = [];
 const app = {use(){},listen(){}};
 for (const method of ['get','post','all']) app[method] = (route,...handlers) => routes.push({method,route,handlers});
 const express = () => app; express.json = express.urlencoded = () => () => {};
 let clock = Date.now();
 const context = {
  require: name => name === 'express' ? express : name === 'dotenv' ? {config(){}} :
   name === 'node-cron' ? {schedule(){}} : name === 'playwright' ? {chromium} :
   name === './session-store' ? {createSessionStore:()=>sessionStore} :
   name === './report-export' ? require('../epos-sync-worker/report-export') :
   name === 'fs' ? {existsSync:()=>false,writeFileSync(){}} : require(name),
  process:{env:{LOYVERSE_TOKEN:'test',SUPABASE_SERVICE_ROLE_KEY:'test',...env},uptime:()=>0},
  __dirname:path.join(root,'epos-sync-worker'), Buffer,URL,Intl,AbortSignal,
  Date:class extends Date {static now(){return clock;}},
  console:{log(){},warn(){},error(){}},setTimeout,clearTimeout,
  fetch:async()=>{throw Error('Unexpected network call');}
 };
 vm.createContext(context);vm.runInContext(server,context);
 return {context,routes,advance:ms=>{clock+=ms;},route:p=>{const r=routes.find(r=>r.route===p);assert.ok(r,p);return r;}};
}
function response() {
 return {statusCode:200,body:null,headers:{},status(n){this.statusCode=n;return this;},
 json(v){this.body=v;return this;},send(v){this.body=v;return this;},
 setHeader(k,v){this.headers[k]=v;}};
}
function dbResponse(value=[],ok=true) {
 return {ok,status:ok?200:400,headers:{get:()=> 'application/json'},json:async()=>value,text:async()=> 'schema error'};
}
test('dangerous runtime evaluators are absent and operational routes require manager login',async()=>{
 const w=worker();
 assert.ok(!w.routes.some(r=>['/debug/eval','/debug/eval-node'].includes(r.route)));
 for(const p of ['/debug/screenshot','/debug/screentext','/debug/dom-inspect','/debug/login','/debug/apply-filter','/sync-reset','/sync-status','/api/expenses/parse-document','/api/bookmarklet-token']){
  const r=w.route(p);assert.equal(r.handlers[0],w.context.requireAuthorizedManager,p);
  const res=response();let next=false;
  await r.handlers[0]({headers:{}},res,()=>{next=true;});
  assert.equal(res.statusCode,401,p);assert.equal(next,false);
 }
});
test('Telegram registers the Render webhook and processes an authorized status update once', async () => {
 const w = worker({env:{TELEGRAM_BOT_TOKEN:'test-token',TELEGRAM_CHAT_ID:'42',RENDER_EXTERNAL_URL:'https://fixture.onrender.com'}});
 let registration;
 w.context.fetch = async (_, options) => { registration = JSON.parse(options.body); return dbResponse({ok:true}); };
 await w.context.startTelegram();
 assert.equal(registration.url,'https://fixture.onrender.com/telegram/webhook');
 const messages=[];
 w.context.sendTelegramMessage = async text => messages.push(text);
 const handle=w.route('/telegram/webhook').handlers[0];
 const req={headers:{},body:{update_id:1,message:{from:{id:42},chat:{id:42},text:'/status'}}};
 const denied=response();
 await handle(req,denied);
 assert.equal(denied.statusCode,403);
 req.headers['x-telegram-bot-api-secret-token']=registration.secret_token;
 const status=response(),duplicate=response();
 await handle(req,status);
 await handle(req,duplicate);
 assert.equal(status.body.method,'sendMessage');assert.equal(status.body.chat_id,'42');
 assert.match(status.body.text,/Worker Status/);
 assert.equal(duplicate.body,'OK');
 req.body.update_id=2;
 req.body.message.chat.id=-42;
 const unauthorized=response();await handle(req,unauthorized);
 assert.equal(unauthorized.body,'OK');assert.equal(messages.length,0);
});

test('webhook login accepts the SMS code and confirms a verified report with outbound Telegram unavailable',async()=>{
 const w=worker({env:{TELEGRAM_BOT_TOKEN:'test-token',TELEGRAM_CHAT_ID:'42'}});
 w.context.sendTelegramMessage=async()=>{throw Error('Outbound Telegram unavailable');};
 w.context.supabaseServerFetch=async()=>[];
 let entered='';
 const field={first(){return this;},or(){return this;},isVisible:async()=>false,waitFor:async()=>{},count:async()=>1,fill:async digits=>{entered=digits;}};
 const page={goto:async()=>{},locator:()=>field,getByRole:()=>field,title:async()=>'Transactions',context:()=>({storageState:async()=>({})})};
 w.context.getActivePage=async()=>page;
 w.context.waitForLoginScreen=async(_,phase)=>phase==='initial'?'challenge':'report';
 const handle=w.route('/telegram/webhook').handlers[0];
 const secret=vm.runInContext('webhookSecret',w.context);
 const command=async(id,text)=>{const res=response();await handle({headers:{'x-telegram-bot-api-secret-token':secret},
   body:{update_id:id,message:{from:{id:42},chat:{id:42},text}}},res);return res.body;};
 assert.match((await command(1,'/login')).text,/reply here with the code/i);
 await new Promise(setImmediate);
 assert.match((await command(2,'/status')).text,/Waiting for an SMS code: Yes/);
 const confirmed=await command(3,'123456');
 assert.match(confirmed.text,/report is ready/);assert.ok(!confirmed.text.includes('123456'));
 assert.equal(entered,'123456');assert.equal(vm.runInContext('appState.isAuthenticated',w.context),true);
 assert.equal(await command(3,'123456'),'OK');
});
test('failed screenshot delivery returns dialog labels instead of a permanent capturing message',async()=>{
 const w=worker({env:{TELEGRAM_CHAT_ID:'42',TELEGRAM_BOT_TOKEN:'test-token'}});
 w.context.getActivePage=async()=>({screenshot:async()=>Buffer.from('fixture'),title:async()=>'Reporting',url:()=>'https://example.invalid/report'});
 w.context.sendTelegramPhoto=async()=>undefined;
 w.context.getDialogLabels=async()=>'Open dialog: Export report. Buttons: Cancel, Download';
 const res=response();await w.route('/telegram/webhook').handlers[0]({headers:{'x-telegram-bot-api-secret-token':vm.runInContext('webhookSecret',w.context)},
   body:{update_id:7,message:{from:{id:42},chat:{id:42},text:'/screenshot'}}},res);
 assert.match(res.body.text,/could not deliver.*Cancel, Download/);assert.doesNotMatch(res.body.text,/Capturing/);
});
test('sync keeps the report page size and waits for new rows on all five pages with earlier rows retained and whole-dollar amounts', {skip:process.env.EPOS_TEST_CHROMIUM !== '1'}, async t => {
 const {chromium}=require('../epos-sync-worker/node_modules/playwright');
 const browser=await chromium.launch();
 t.after(()=>browser.close());
 const page=await browser.newPage();
 await page.setContent('<button id="decoy">Show more</button><table><tbody></tbody></table><div class="MuiTablePagination-root"><select aria-label="rows per page"><option>10</option><option>100</option></select><span class="MuiTablePagination-displayedRows"></span><button aria-label="Next page">Next</button></div>');
 await page.evaluate(()=>{
  function render(start,end){
   document.querySelector('tbody').innerHTML+=Array.from({length:end-start+1},(_,i)=>
    '<tr data-id="'+(start+i)+'"><th scope="row">Sale</th><td>2026-12-09 10:00 $2 Cash</td></tr>').join('');
   document.querySelector('span').textContent=start+'–'+end+' of 42';
  }
  render(1,10);
  let last=10;
  document.querySelector('[aria-label="Next page"]').onclick=e=>{
   if(!e.isTrusted)return;
   const start=last+1;last=Math.min(42,last+10);
   document.querySelector('span').textContent=start+'–'+last+' of 42';
   setTimeout(()=>render(start,last),650);
  };
 });
 const w=worker();w.context.fetch=async()=>dbResponse();
 const result=await w.context.scrapeAndSaveCurrentPage(page,'test',false);
 assert.equal(await page.locator('select').inputValue(),'10');
 assert.equal(result.totalTx,42);
 assert.equal(result.daysBatch[0].totalSales,84);
});
test('bookmarklet tokens are upload-only and expire',async()=>{
 const w=worker(),r=w.route('/api/bookmarklet-sync');
 let res=response(),next=false;
 r.handlers[0]({headers:{}},res,()=>next=true);
 assert.equal(res.statusCode,401);assert.equal(next,false);
 res=response();w.route('/api/bookmarklet-token').handlers[1]({},res);
 const token=res.body.token;assert.match(token,/^[a-f0-9]{64}$/);
 res=response();r.handlers[0]({headers:{authorization:'Bearer '+token}},res,()=>next=true);assert.equal(next,true);
 res=response();await w.context.requireAuthorizedManager({headers:{authorization:'Bearer '+token}},res,()=>assert.fail('upload token granted manager access'));assert.equal(res.statusCode,401);
 w.advance(15*60*1000+1);res=response();r.handlers[0]({headers:{authorization:'Bearer '+token}},res,()=>assert.fail('expired token accepted'));assert.equal(res.statusCode,401);
});
test('roster writes and deletes never drop the shop scope on failure',async()=>{
 const w=worker();let calls=[];w.context.fetch=async(url,opts)=>{calls.push({url,opts});return dbResponse([],false);};
 const handler=w.route('/api/mutate').handlers[1];
 let res=response();
 await handler({body:{action:'save',entry:{date:'2026-10-19',name:'Staff',store_id:'green_juice',totalHours:8}}},res);
 assert.equal(res.statusCode,500);assert.equal(calls.length,1);assert.ok(calls[0].url.includes('on_conflict=date,name,store_id'));
 calls=[];res=response();
 await handler({body:{action:'delete',date:'2026-10-19',name:'Staff',store_id:'green_juice'}},res);
 assert.equal(res.statusCode,500);assert.equal(calls.length,1);assert.ok(calls[0].url.includes('store_id=eq.green_juice'));assert.ok(calls[0].url.includes('name=eq.'));
});
test('zero staff rates survive data loading',async()=>{
 const w=worker();
 w.context.fetch=async url=>dbResponse(url.includes('/staff?')?[{name:'Staff',cash_rate:0,tax_rate:0,gj_cash_rate:0,gj_sunday_rate:0}]:[]);
 const res=response();await w.route('/api/data').handlers[1]({},res);
 assert.equal(res.statusCode,200);
 const staff=res.body.staff[0];
 for(const key of ['cashRate','taxRate','gjCashRate','gjSundayRate'])assert.equal(staff[key],0,key);
});
test('roster reads and saves use assigned tax hours and allocate the remaining shift to cash',async()=>{
 const w=worker();
 const fixtures=[
  {store:'anatolya',total:7.5,tax:6,cash:0,expected:[6,1.5]},
  {store:'anatolya',total:5,tax:5.5,cash:0,expected:[5,0]},
  {store:'anatolya',total:7.5,tax:0,cash:5,expected:[0,7.5]},
  {store:'anatolya',total:8,tax:null,cash:3,expected:[5,3]},
  {store:'green_juice',total:7.25,tax:4,cash:1,expected:[0,7.25]},
  {store:'green_juice',name:'Qaiser',total:8,tax:0,cash:8,expected:[0,0]}
 ];
 for (const f of fixtures) {
  const name=f.name || 'Staff';
  let written;
  w.context.fetch=async(url,opts)=>{
   if (opts?.method==='POST') written=JSON.parse(opts.body);
   return dbResponse(url.includes('/roster?') ? [{name,store_id:f.store,total_hours:f.total,tax_hours:f.tax,cash_hours:f.cash}] : []);
  };
  const read=response();await w.route('/api/data').handlers[1]({},read);
  assert.equal(read.statusCode,200);
  assert.deepEqual([read.body.logs[0].taxHours, read.body.logs[0].cashHours],f.expected);
  const saved=response();
  await w.route('/api/mutate').handlers[1]({body:{action:'save',entry:{name,date:'2026-12-01',store_id:f.store,totalHours:f.total,taxHours:f.tax,cashHours:f.cash}}},saved);
  assert.equal(saved.statusCode,200);
  assert.deepEqual([written.tax_hours,written.cash_hours],f.expected);
 }
});
test('weekly rates fix an existing 36-hour roster and keep its pay stable after a later raise', async () => {
 const w = worker();
 const dates = ['2026-12-01','2026-12-02','2026-12-04','2026-12-05','2026-12-06'];
 const hours = [7.5,7.5,5.5,8,7.5];
 const roster = dates.map((date,i) => ({date, name:'STAFF', store_id:'anatolya', total_hours:hours[i],
  tax_hours:0, cash_hours:hours[i], cash_rate:i === 3 ? 22 : 23}));
 roster.push({date:'2026-11-29', name:'Staff', store_id:'anatolya', total_hours:5, tax_hours:0, cash_rate:21});
 roster.push({date:'2026-12-07', name:'Staff', store_id:'anatolya', total_hours:5, tax_hours:0, cash_rate:22});
 const rates = [
  {name_key:'staff', effective_from:'2026-12-07', cash_rate:24},
  {name_key:'staff', effective_from:'2026-11-30', cash_rate:23}
 ];
 w.context.fetch = async url => dbResponse(url.includes('/staff_rate_history?') ? rates : url.includes('/roster?') ? roster : []);
 const res = response();
 await w.route('/api/data').handlers[1]({},res);
 assert.equal(res.statusCode,200);
 const week = res.body.logs.slice(0,5);
 assert.equal(week.reduce((sum,s) => sum + s.cashHours,0),36);
 assert.equal(week.reduce((sum,s) => sum + s.cashHours*s.cashRate,0),828);
 assert.equal(res.body.logs[5].cashRate,21);
 assert.equal(res.body.logs[6].cashRate,24);
});
test('each shift uses its effective date including midweek changes and Green Juice Sundays', async () => {
 const w = worker();
 const base = {name_key:'staff',effective_from:'2026-11-30',cash_rate:23,tax_rate:30,gj_cash_rate:25,gj_sunday_rate:28};
 const changes = [{...base,effective_from:'2026-12-04',cash_rate:24,tax_rate:32,gj_cash_rate:26,gj_sunday_rate:31},base];
 const rows = [];
 for (const date of ['2026-11-29','2026-12-03','2026-12-04','2026-12-06']) {
  for (const store_id of ['anatolya','green_juice']) rows.push({name:'Staff',date,store_id,cash_rate:21,tax_rate:27,total_hours:8,tax_hours:3,cash_hours:5});
 }
 w.context.fetch = async url => dbResponse(url.includes('/staff_rate_history?') ? changes : url.includes('/roster?') ? rows : []);
 const res = response();await w.route('/api/data').handlers[1]({},res);
 assert.equal(res.statusCode,200);
 const amounts = Array.from(res.body.logs, s => [s.cashHours * s.cashRate, s.taxHours * s.taxRate]);
 assert.deepEqual(amounts, [[105,81],[168,0],[115,90],[200,0],[120,96],[208,0],[120,96],[248,0]]);
});
test('saving staff rates sends the selected date in the same write and rejects invalid dates', async () => {
 const w = worker();
 const writes = [];
 w.context.fetch = async (url, opts) => { writes.push(JSON.parse(opts.body)); return dbResponse(); };
 const save = async effectiveFrom => {
  const res = response();
  await w.route('/api/mutate').handlers[1]({body:{action:'save_staff',staff:{name:'Staff',effectiveFrom,cashRate:23,taxRate:30,gjCashRate:25,gjSundayRate:27}}},res);
  return res.statusCode;
 };
 assert.equal(await save('2026-12-04'),200);
 assert.equal(await save('2026-02-30'),400);
 assert.equal(writes.length,1);
 assert.equal(writes[0].rate_effective_from,'2026-12-04');
 assert.equal(writes[0].gj_sunday_rate,27);
});
test('copying a new roster week applies current shop and Sunday rates in one write',async()=>{
 const w=worker();
 const shifts = [
  {date:'2099-11-28',store_id:'anatolya'},
  {date:'2099-11-28',store_id:'green_juice'},
  {date:'2099-11-29',store_id:'green_juice'}
 ].map(row=>({...row,name:'Staff',total_hours:8,tax_hours:0,cash_hours:7,cash_rate:22,tax_rate:27}));
 let writes=[];
 w.context.fetch=async(url,opts)=>{
  if (opts?.method==='POST') { writes.push(JSON.parse(opts.body)); return dbResponse(); }
  if (url.includes('/staff_rate_history?')) return dbResponse([{name_key:'staff',effective_from:'2099-11-30',cash_rate:23,tax_rate:30,gj_cash_rate:25,gj_sunday_rate:0}]);
  return dbResponse(shifts);
 };
 const res=response();await w.route('/api/mutate').handlers[1]({body:{action:'copy_previous_week',targetWeekMonday:'2099-11-30'}},res);
 assert.equal(res.statusCode,200);
 assert.equal(writes.length,1);
 assert.deepEqual(writes[0].map(s=>[s.cash_rate,s.tax_rate,s.cash_hours]),[[23,30,8],[25,0,8],[0,0,8]]);
});
test('Loyverse fetches beyond 5,000 receipts before saving complete totals',async()=>{
 const w=worker();let pages=0,writes=[];
 w.context.fetch=async(url,opts)=>{
  if(url.includes('api.loyverse.com')) {
   pages++;return dbResponse({receipts:Array.from({length:250},()=>({created_at:new Date().toISOString(),total_money:1,payments:[]})),cursor:pages<21?'page-'+pages:null});
  }
  writes.push(JSON.parse(opts.body));return dbResponse();
 };
 const result=await w.context.syncLoyverseSales();
 assert.equal(pages,21);assert.equal(result.totalSales,5250);assert.equal(writes.length,1);
});
test('Loyverse repeated cursor fails before saving partial totals',async()=>{
 const w=worker();let writes=0;
 w.context.fetch=async(url)=> {
  if(url.includes('api.loyverse.com'))return dbResponse({receipts:[{created_at:new Date().toISOString(),total_money:1}],cursor:'stuck'});
  writes++;return dbResponse();
 };
 await assert.rejects(w.context.syncLoyverseSales(),/repeated a cursor/);
 assert.equal(writes,0);
});
test('Epos range validation and splitting preserve requested dates',()=>{
 const w=worker();
 assert.throws(()=>w.context.validateSyncRange('2026-02-30','2026-03-01'));
 assert.throws(()=>w.context.validateSyncRange('2026-10-25','2026-10-01'));
 w.context.validateSyncRange('2026-09-01','2026-10-25');
 const ranges=w.context.splitDateRangeIntoChunks('2026-09-01','2026-10-25',31);
 assert.equal(ranges[0].from,'2026-09-01');assert.equal(ranges.at(-1).to,'2026-10-25');
});
test('calendar dates and business today use intended calendar without UTC shifts',()=>{
 const source=sourceBetween(html,'        function toLocalDateIso(', '        let isShareModeActive');
 const today=sourceBetween(html,'                function getLocalTodayIso()', '                window.getLocalTodayIso');
 const c={Intl,Date};vm.createContext(c);vm.runInContext(source+today,c);
 assert.equal(c.toLocalDateIso(new Date(2026,9,1)), '2026-10-01');
 assert.equal(c.getLocalTodayIso(),new Intl.DateTimeFormat('en-CA',{timeZone:'Australia/Perth'}).format(new Date()));
});
test('HTML escaping protects notes and attribute values',()=>{
 const source=sourceBetween(html,'        function escapeHtml(', '        function numberOrDefault(');
 const c={};vm.createContext(c);vm.runInContext(source,c);
 const escaped=c.escapeHtml('<img src=x onerror="bad()"> & \'');
 assert.equal(escaped,'&lt;img src=x onerror=&quot;bad()&quot;&gt; &amp; &#39;');
 assert.ok(html.includes('x.notes ? escapeHtml(x.notes)'));
 assert.ok(html.includes('const safeNotes = escapeHtml(r.notes'));
 assert.ok(html.includes('deleteLearnedRule(this.dataset.keyword)'));
});
test('failed mutation performs one request and never retries direct database writes',async()=>{
 const src=sourceBetween(html,'                async function callSheetApi(', '                let isCloudLoading');
 let calls=0;
 const c={auth:{currentUser:{email:'manager',getIdToken:async()=> 'token'}},isAuthorizedEmail:()=>true,AbortController,setTimeout,clearTimeout,EPOS_WORKER_URL:'https://example.invalid',fetch:async()=>{calls++;throw new TypeError('network');},TypeError};
 vm.createContext(c);vm.runInContext(src,c);
 await assert.rejects(c.callSheetApi({action:'save_expense',expense:{amount:100}}),/Refresh and check/);assert.equal(calls,1);
 assert.ok(!html.includes('async function supabaseFetch'));
});
test('BAS actual payroll defaults to unknown, preserves explicit zero, resets between periods',()=>{
 const fields={basActualW1:{value:''},basActualW2:{value:''}};
 const c={document:{getElementById:id=>fields[id]},currentStore:'anatolya',currentBasFY:'2026',currentBasQuarter:'Q1'};
 vm.createContext(c);vm.runInContext(sourceBetween(html,'        function getBasSalesBreakdown(', '        function renderBasReportView()'),c);
 assert.equal(c.getBasPayrollActuals().w2,null);
 fields.basActualW1.value='1000';fields.basActualW2.value='0';
 assert.equal(c.getBasPayrollActuals().w1,1000);assert.equal(c.getBasPayrollActuals().w2,0);
 c.currentBasQuarter='Q2';assert.equal(c.getBasPayrollActuals().w2,null);
 assert.ok(html.includes('const totalSalesG1 = totalIncludedSales;'));
 assert.ok(!html.includes('ESTIMATED_TAX_RATE'));
 assert.ok(html.includes('netGstBox3 + payrollActuals.w2'));
});

test('Epos sync applies every requested range and records a fresh result',async()=>{
 const w=worker(),applied=[];
 w.context.ensureLoggedIn=async()=>({goto:async()=>{},waitForLoadState:async()=>{},waitForTimeout:async()=>{}});
 w.context.applyEposDateFilter=async(page,from,to)=>applied.push({from,to});
 w.context.scrapeAndSaveCurrentPage=async(page,label,notify,from,to)=>({daysBatch:[{date:from,totalSales:10}],totalTx:1,pagesLoaded:1});
 const result=await w.context.runSync(true,false,'2026-09-01','2026-10-25');
 assert.equal(applied.length,2);assert.equal(applied[0].from,'2026-09-01');assert.equal(applied[1].to,'2026-10-25');assert.equal(result.txCount,2);
});
test('a verified report clears the SMS cooldown and scheduled sync reuses it', async () => {
  const w = worker();
  w.context.supabaseServerFetch = async () => [];
  const page = { title: async () => 'Transactions', context: () => ({ storageState: async () => ({}) }) };
  w.context.getActivePage = async () => page;
  w.context.openReport = async () => 'report';
  vm.runInContext('appState.autoLoginRetryAfter = Date.now() + 1800000', w.context);
  assert.equal(await w.context.ensureLoggedIn(), page);
  assert.equal(vm.runInContext('appState.autoLoginRetryAfter', w.context), 0);
  assert.equal(vm.runInContext('appState.isAuthenticated', w.context), true);
});

test('a failed challenge cools down credential submission without counting skipped runs as failures', async () => {
  const w = worker();
  w.context.supabaseServerFetch = async () => [{id:1}];
  let alerts = 0; w.context.sendTelegramMessage = async () => { alerts++; };
  w.context.getActivePage = async () => ({});
  w.context.openReport = async () => 'credentials';
  vm.runInContext('appState.autoLoginRetryAfter = Date.now() + 1800000', w.context);
  await w.context.runSync();
  assert.equal(vm.runInContext('appState.consecutiveFailures', w.context), 0);
  assert.equal(vm.runInContext('appState.isSyncing', w.context), false);
  w.advance(1800001);
  await w.context.runSync();
  assert.equal(alerts,1);
  await assert.rejects(w.context.ensureLoggedIn(), /requires sign-in/);
});

test('credential-entry failures expose only a safe message to status, logs and Telegram', async () => {
  const env = { EPOS_USERNAME: 'fixture-user', EPOS_PASSWORD: 'fixture-password' };
  const safeMessage = 'Could not enter the Epos login credentials.';
  for (const failingField of Object.values(env)) {
    const w = worker({ env });
    const diagnostics = [];
    w.context.console.warn = w.context.console.error = (...args) => diagnostics.push(args.join(' '));
    w.context.sendTelegramMessage = async message => diagnostics.push(message);
    const field = {
      first() { return this; },
      async fill(value) {
        if (value === failingField) throw new Error('Sensitive field diagnostic: ' + value);
      }
    };
    w.context.getActivePage = async () => ({ locator: () => field });
    w.context.openReport = async () => 'credentials';
    await assert.rejects(w.context.ensureLoggedIn(false, true), { message: safeMessage });
    const health = w.routes.find(r => Array.isArray(r.route) && r.route.includes('/health'));
    const res = response();
    await health.handlers[0]({}, res);
    assert.equal(res.body.syncState.lastError, safeMessage);
    assert.ok(diagnostics.some(message => message.includes(safeMessage)));
    assert.ok(diagnostics.every(message => !message.includes(failingField)));
  }
});

test('Chromium submits an SMS field named code with no explicit type', { skip: process.env.EPOS_TEST_CHROMIUM !== '1' }, async t => {
  const { chromium } = require('../epos-sync-worker/node_modules/playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const reportUrl = 'https://reporting.eposnowhq.com/transactions';
  const challengeUrl = 'https://login.eposnowhq.com/challenge';
  let submitted = false;
  await page.route('**/*', async route => {
    const request = route.request();
    let body;
    if (request.url() === reportUrl) {
      body = submitted ? '<div class="MuiDataGrid-root">Transactions</div>' : '<script>location.replace("' + challengeUrl + '")</script>';
    } else if (request.url() === challengeUrl) {
      body = '<form method="post" action="/verify"><label>Verification code<input name="code" inputmode="numeric"></label><button type="submit">Verify</button></form>';
    } else if (request.url() === 'https://login.eposnowhq.com/verify') {
      submitted = request.method() === 'POST' && new URLSearchParams(request.postData()).get('code') === '123456';
      body = '<script>location.replace("' + reportUrl + '")</script>';
    } else {
      return route.abort();
    }
    return route.fulfill({ contentType: 'text/html', body });
  });
  const w = worker({ env: { TELEGRAM_BOT_TOKEN: 'test', TELEGRAM_CHAT_ID: 'test' } });
  w.context.supabaseServerFetch = async () => [];
  w.context.getActivePage = async () => page;
  w.context.sendTelegramMessage = async message => {
    if (message.includes('Reply with your code')) vm.runInContext("appState.pending2FACode.resolve('123456')", w.context);
    return { ok: true };
  };
  assert.equal(await w.context.ensureLoggedIn(false, true), page);
  assert.equal(submitted, true);
  assert.equal(page.url(), reportUrl);
});

test('concurrent login callers share one verification challenge, including an immediate Telegram reply', async () => {
  const w = worker({ env: { TELEGRAM_BOT_TOKEN: 'test', TELEGRAM_CHAT_ID: 'test' } });
  let prompts = 0;
  let reportChecks = 0;
  let digits = '';
  const control = {
    first() { return this; }, or() { return this; }, isVisible: async () => false,
    count: async () => 1, waitFor: async () => {}, fill: async value => { digits = value; }
  };
  const page = { getByRole: () => control, locator: () => control, title: async () => 'Transactions',
    context: () => ({ storageState: async () => ({}) }) };
  w.context.supabaseServerFetch = async () => [];
  w.context.getActivePage = async () => page;
  w.context.openReport = async () => { reportChecks++; return 'challenge'; };
  w.context.waitForLoginScreen = async (_, phase) => {
    assert.equal(phase, 'after-code');
    assert.equal(digits, '123456');
    return 'report';
  };
  w.context.sendTelegramMessage = async message => {
    if (message.includes('Reply with your code')) {
      prompts++;
      vm.runInContext("appState.pending2FACode.resolve('123456')", w.context);
    }
    return { ok: true };
  };
  const results = await Promise.all([w.context.ensureLoggedIn(false, true), w.context.ensureLoggedIn(false, true)]);
  assert.deepEqual(results, [page, page]);
  assert.equal(prompts, 1);
  assert.equal(reportChecks, 1);
  assert.equal(vm.runInContext('appState.pending2FACode', w.context), null);
});

test('a report redirect to the Epos sign-in error page sends one offline alert and waits for manual login', async () => {
  const w = worker();
  let reportChecks = 0;
  const messages = [];
  w.context.getActivePage = async () => ({ goto: () => assert.fail('a sync must never start login') });
  w.context.openReport = async () => { reportChecks++; return 'sso-error'; };
  w.context.supabaseServerFetch = async () => [{ id: 1 }];
  w.context.sendTelegramMessage = async msg => messages.push(msg);
  await w.context.runSync();
  await w.context.runSync();
  await assert.rejects(w.context.runSync(true, false), { code: 'EPOS_OFFLINE' });
  assert.equal(reportChecks, 2);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /offline.*\/login/i);
});

test('an SSO error uses the sign-in portal once and an unverified dashboard never saves a session', async () => {
  let saves = 0;
  const w = worker({ sessionStore: { save: async () => { saves++; } } });
  const urls = [];
  w.context.supabaseServerFetch = async () => [];
  w.context.getActivePage = async () => ({ goto: async url => { urls.push(url); } });
  w.context.openReport = async () => 'sso-error';
  w.context.waitForLoginScreen = async () => 'dashboard';
  await assert.rejects(w.context.ensureLoggedIn(false, true), /did not reach/);
  assert.deepEqual(urls, ['https://www.eposnowhq.com/sso/Auth/SignIn']);
  assert.equal(saves, 0);
});

test('a Chromium disconnect releases stale handles and concurrent callers open just one replacement', async () => {
  const { EventEmitter } = require('node:events');
  const browsers = [];
  let pages = 0;
  const chromium = { launch: async () => {
    const browser = new EventEmitter();
    browser.isConnected = () => true;
    browser.newContext = async () => {
      const context = new EventEmitter();
      context.newPage = async () => { pages++; return Object.assign(new EventEmitter(), { isClosed: () => false }); };
      return context;
    };
    browsers.push(browser);
    return browser;
  } };
  const w = worker({ chromium });
  const first = await w.context.getActivePage();
  browsers[0].emit('disconnected');
  const [second, shared] = await Promise.all([w.context.getActivePage(), w.context.getActivePage()]);
  assert.notEqual(first, second);
  assert.equal(second, shared);
  assert.equal(browsers.length, 2);
  assert.equal(pages, 2);
});

test('only a confirmed empty transactions report completes without writing sales', async () => {
  const w = worker();
  let loading = false;
  const locator = { first() { return this; }, count: async () => 0 };
  let message = 'No transaction found';
  let url = 'https://reporting.eposnowhq.com/transactions';
  const page = { locator: selector => selector.includes('aria-busy') ? { count: async () => Number(loading) } : locator,
    evaluate: async () => [], url: () => url,
    getByText: pattern => ({ first() { return this; }, isVisible: async () => pattern.test(message) }) };
  const scrape = () => w.context.scrapeAndSaveCurrentPage(page, 'today', false, '2026-12-01', '2026-12-01');
  assert.equal((await scrape()).totalTx, 0);
  message = 'No transactions found';
  assert.equal((await scrape()).totalTx, 0);
  message = 'Please try again with different search criteria.';
  await assert.rejects(scrape(), /no readable transaction rows/);
  message = 'No transaction found';
  loading = true;
  await assert.rejects(scrape(), /no readable transaction rows/);
  loading = false;
  url = 'https://login.eposnowhq.com/login';
  await assert.rejects(scrape(), /no readable transaction rows/);
});

test('scheduled Today sync accepts the Epos empty report without changing stored sales', { skip: process.env.EPOS_TEST_CHROMIUM !== '1' }, async t => {
  const { chromium } = require('../epos-sync-worker/node_modules/playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', route => {
    if (route.request().url() !== 'https://reporting.eposnowhq.com/transactions') return route.abort();
    return route.fulfill({ contentType: 'text/html', body: `<main>
      <h1>Transactions</h1><button aria-label="Filters">Filters</button><span>Today</span>
      <section><strong>No transaction found</strong><p>Please try again with different search criteria.</p></section>
    </main>` });
  });
  const w = worker();
  w.context.getActivePage = async () => page;
  let requests = 0;
  w.context.fetch = async (url, options) => {
    if (url.includes('/epos_offline_alert?') && options.method === 'DELETE') return dbResponse();
    requests++; throw new Error('Unexpected worker request');
  };
  const result = await w.context.runSync();
  assert.equal(result.txCount, 0);
  assert.equal(result.days, 0);
  assert.equal(requests, 0);
  assert.ok(vm.runInContext('appState.lastSyncTime', w.context));
});

test('a row with a month name followed by a time uses the report year', async () => {
  const w = worker();
  w.context.fetch = async () => dbResponse();
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Australia/Perth', day: 'numeric', month: 'short' });
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Perth' }).format(new Date());
  const row = { innerText: parts.format(new Date()) + ' 09:30 $12.00 Card', getAttribute: () => 'sale', querySelectorAll: () => [] };
  const document = { querySelector: () => null, querySelectorAll: selector => selector.startsWith('.MuiDataGrid-row') ? [row] : [] };
  const locator = { first() { return this; }, count: async () => 0 };
  const page = { locator: () => locator,
    evaluate: (fn, args) => fn.name === 'reportNavigation' ? null : vm.runInNewContext('(' + fn.toString() + ')(args)', { document, args }) };
  const result = await w.context.scrapeAndSaveCurrentPage(page, 'today', false, date, date);
  assert.equal(result.daysBatch[0].date, date);
  assert.equal(result.daysBatch[0].hourly['09:00'], 12);
});

test('the local session cache requires a matching account and ignores untagged legacy state', async t => {
  const { createSessionStore } = require('../epos-sync-worker/session-store');
  const temp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'epos-local-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const file = path.join(temp, 'storageState.json');
  const store = username => createSessionStore({ file, username });
  const state = { cookies: [{ name: 'session', value: 'local-fixture' }], origins: [] };
  await store('first').save(state);
  assert.deepEqual(await store(' First ').load(), state);
  assert.equal(await store('second').load(), undefined);
  assert.equal(await store(' ').load(), undefined);
  await store(' ').save({ cookies: [], origins: [] });
  assert.deepEqual(await store('first').load(), state);
  fs.writeFileSync(file, JSON.stringify(state));
  assert.equal(await store('first').load(), undefined);
});

test('a cold start restores an encrypted private backup and rejects altered or foreign backups', async t => {
  const { createSessionStore } = require('../epos-sync-worker/session-store');
  const temp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'epos-session-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const file = path.join(temp, 'storageState.json');
  const config = { file, bucket: 'epos', username: 'shop', encryptionKey: Buffer.alloc(32, 7).toString('base64'),
    projectUrl: 'https://example.invalid', serviceKey: 'test' };
  let backup;
  let writes = 0;
  let isPublic = false;
  const api = async (url, options) => {
    if (url.includes('/bucket/')) return Response.json({ public: isPublic });
    if (options.method === 'POST') { writes++; backup = Buffer.from(options.body); }
    return new Response(backup);
  };
  const state = { cookies: [{ name: 'session', value: 'test-cookie-value' }], origins: [] };
  const store = createSessionStore(config, api);
  isPublic = true;
  await store.save(state);
  assert.equal(writes, 0);
  isPublic = false;
  await store.save(state);
  await store.save(state);
  assert.equal(writes, 1);
  assert.equal(backup.includes('test-cookie-value'), false);
  fs.unlinkSync(file);
  assert.deepEqual(await createSessionStore(config, api).load(), state);
  await createSessionStore({ file, username: 'other' }).save({ cookies: [], origins: [] });
  assert.deepEqual(await store.load(), state);
  fs.writeFileSync(file, '{');
  assert.deepEqual(await createSessionStore(config, api).load(), state);
  assert.equal(await createSessionStore({ ...config, username: 'other' }, api).load(), undefined);
  backup[backup.length - 1] ^= 1;
  assert.equal(await store.load(), undefined);
});

test('busy sync is reported as in progress rather than a completed stale result',async()=>{
 const w=worker();vm.runInContext('appState.isSyncing = true;',w.context);
 const res=response();await w.route('/sync').handlers[1]({query:{wait:'true'}},res);
 assert.equal(res.statusCode,409);assert.equal(res.body.status,'in_progress');
});
test('filter failures stop the Epos scrape instead of saving the wrong period',async()=>{
 const w=worker();
 const locator={count:async()=>{throw Error('filter unavailable');}};
 await assert.rejects(w.context.applyEposDateFilter({locator:()=>locator},'2026-09-20','2026-09-20',false),/filter unavailable/);
 assert.ok(!server.includes("fromIso === '2026-09-20'"));assert.ok(!server.includes("fromIso === '2026-09-21'"));
});
test('Epos client includes the selected dates and shows failure when worker rejects the sync',async()=>{
 let requested,status=[];
 const element={disabled:false,innerText:'',classList:{add(){},remove(){}}};
 const c={auth:{currentUser:{email:'manager',getIdToken:async()=> 'manager-token'}},isAuthorizedEmail:()=>true,isCloudLoading:false,
 document:{getElementById:()=>element},URLSearchParams,AbortController,setTimeout:()=>0,clearTimeout(){},setRefreshSpinners(){},
 EPOS_WORKER_URL:'https://example.invalid',console:{error(){},warn(){}},loadCloudData:async()=>{},
 fetch:async url=>{requested=url;return {ok:false,json:async()=>({message:'Sync failed'})};}};
 vm.createContext(c);vm.runInContext(sourceBetween(html,'                async function syncDirectFromEpos(', '                function parseStoresList('),c);
 await c.syncDirectFromEpos('2026-09-01','2026-09-30');
 assert.ok(requested.includes('from=2026-09-01'));assert.ok(requested.includes('to=2026-09-30'));
 assert.ok(element.innerText.includes('Sync not completed'));
});
test('Epos CSV reads real record separators and quoted fields and verifies split payments before saving', async () => {
 const calls = [];
 const context = vm.createContext({document:{getElementById:()=>null}, prompt:()=> '3.25',
  callSheetApi:async args=>calls.push(args), hourlySalesStore:[], cleanDateStr:s=>s, selectDayInline(){}});
 vm.runInContext(sourceBetween(html,'        function readEposCsvRecords(', '        let currentAnalyticsTab'),context);
 for (const newline of ['\r\n','\n','\r']) {
  const csv = ['\uFEFFtransactionId,date,customer,paymentMethod,amount',
   '1,2026-11-15T10:10:47,"A ""name""'+newline+'here",Cash,7.50',
   '2,2026-11-15T11:05:00,,"Card, Cash",16',
   '3,2026-11-16T12:15:00,,Card,-1.50',''].join(newline);
  calls.length=0;
  await context.parseEposCsvAndSave(csv);
  assert.equal(calls.length,2);
  const day=calls.find(d=>d.date==='2026-11-15');
  assert.deepEqual([day.totalSales,day.cashSales,day.cardSales,day.hourly['11:00']],[23.5,10.75,12.75,16]);
  assert.equal(calls.find(d=>d.date==='2026-11-16').cardSales,-1.5);
  calls.length=0;context.prompt=()=>null;
  await assert.rejects(context.parseEposCsvAndSave(csv),/cancelled/);
  assert.equal(calls.length,0);
  context.prompt=()=> '3.25';
 }
});
test('Epos export requires the full footer count, actual IDs, matching first page, shop, date and payment amounts', () => {
 const {parseTransactionExport} = require('../epos-sync-worker/report-export');
 const h='transactionId,date,staff,location,customer,paymentMethod,amount,currency';
 const a='90071992547409931,2026-12-10T09:14:59,,"Anatolya Kebabs","example, ""one""",Card,12,AUD';
 const b='90071992547409932,2026-12-10T10:15:00,,Anatolya Kebabs,"two\r\nlines",Cash,-2.25,AUD';
 const opts={count:2,from:'2026-12-10',to:'2026-12-10',anchors:[{eposId:'90071992547409931',date:'2026-12-10',amount:12}]};
 const csv='\uFEFF'+[h,a,b].join('\r\n');
 const rows=parseTransactionExport(csv,opts);
 assert.equal(rows.length,2);assert.deepEqual([rows[1].amount,rows[1].isCash,rows[1].hour],[-2.25,true,'10:00']);
 assert.ok(rows.every(r=>!r.raw.includes('example')));
 for(const invalid of [csv.replace('90071992547409932','90071992547409931'),csv.replace('09:14','25:14'),
   csv.replace('12-10','12-09'),csv.replace('Anatolya Kebabs','Other shop'),csv.replace('Card,12','Card,13'),
   csv.replace('Cash,-2.25','"Cash, Card",-2.25'),[h,a].join('\n')]) assert.throws(()=>parseTransactionExport(invalid,opts));
});

test('worker saves a complete native export when Epos Next only changes the footer', {skip:process.env.EPOS_TEST_CHROMIUM !== '1'}, async t => {
 const {chromium}=require('../epos-sync-worker/node_modules/playwright');
 const browser=await chromium.launch();t.after(()=>browser.close());
 const page=await browser.newPage();
 const dt='2026-12-10', count=13;
 const csv='transactionId,date,location,paymentMethod,amount,currency\r\n'+Array.from({length:count},(_,i)=>
   [9000+i,dt+'T16:30:00','Anatolya Kebabs',i%2?'Card':'Cash',i+1,'AUD'].join(',')).join('\r\n');
 const table=Array.from({length:10},(_,i)=>'<tr data-id="'+(9000+i)+'"><td data-field="date">'+dt+' 16:30</td><td data-field="amount">$'+(i+1)+'</td></tr>').join('');
 await page.setContent('<table><tbody>'+table+'</tbody></table><div class="MuiTablePagination-root"><span>1–10 of 13</span><button aria-label="Next page" onclick="document.querySelector(\'span\').textContent=\'11–13 of 13\'">Next</button></div><button id="export">Export</button>');
 await page.evaluate(csv=>{document.querySelector('#export').onclick=()=>{
   const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([csv],{type:'text/csv'}));a.download='Transaction_Report.csv';a.click();
 };},csv);
 const w=worker(), writes=[];w.context.fetch=async(url,opts)=>{writes.push(JSON.parse(opts.body));return dbResponse()};
 const r=await w.context.scrapeAndSaveCurrentPage(page,'export',false,dt,dt);
 assert.equal(r.totalTx,count);assert.equal(r.daysBatch[0].totalSales,91);assert.equal(r.daysBatch[0].cashSales,49);
 assert.equal(writes[1].length,13);assert.equal(writes[1][12].id,'epos_9012');
 assert.equal(await page.locator('.MuiTablePagination-root span').innerText(),'1–10 of 13');
 for (const controls of [
   '<div class="MuiTablePagination-root">1–10 of 13</div>',
   '<div class="MuiTablePagination-root">1–10 of 13<button disabled aria-label="Next page">Next</button></div>',
   '<p role="status">Showing 1 to 10 of 13 entries</p><button hidden aria-label="Next page">Next</button>',
   '<span>13 transactions</span>']) {
   await page.evaluate(markup=>{
     document.querySelector('#controls')?.remove();
     document.querySelector('.MuiTablePagination-root')?.remove();
     const el=document.createElement('section');el.id='controls';el.innerHTML=markup;document.body.append(el);
   },controls);
   writes.length=0;
   assert.equal((await w.context.scrapeAndSaveCurrentPage(page,'export',false,dt,dt)).totalTx,count);
   assert.equal(writes[1].length,count);
 }
 await page.locator('#controls').evaluate(el=>el.remove());
 writes.length=0;
 await assert.rejects(w.context.scrapeAndSaveCurrentPage(page,'export',false,dt,dt), /complete transaction count/);
 assert.equal(writes.length,0);
});

test('report metadata supplies an independent count only for matching transaction IDs on the same navigation', async () => {
 const {EventEmitter}=require('node:events');
 const {observeReportCounts,observedCount}=require('../epos-sync-worker/report-export');
 const page=new EventEmitter();page.mainFrame=()=>page;
 observeReportCounts(page);
 const reply=(host,payload)=>({url:()=>host+'/transactions',status:()=>200,headers:()=>({'content-type':'application/json'}),body:async()=>Buffer.from(JSON.stringify(payload))});
 const payload={data:{items:[{transactionId:'123',date:'2026-12-10'}],totalCount:69}};
 const anchors=[{eposId:'123'}];
 page.emit('response',reply('https://elsewhere.example',payload));await new Promise(setImmediate);
 assert.equal(observedCount(page,anchors),null);
 page.emit('response',reply('https://reporting.eposnowhq.com',payload));await new Promise(setImmediate);
 assert.equal(observedCount(page,anchors),69);assert.equal(observedCount(page,[{eposId:'999'}]),null);
 page.emit('framenavigated',page);assert.equal(observedCount(page,anchors),null);
});

test('startup can resume a saved report during trading hours without starting login or reopening an offline episode',async()=>{
 const w=worker({env:{EPOS_SESSION_BUCKET:'test',EPOS_SESSION_KEY:'test'},sessionStore:{load:async()=>({cookies:[],origins:[]})}});
 let offline=[],hour=14;const calls=[];
 w.context.getLocalTimeParts=()=>({hour});w.context.supabaseServerFetch=async()=>offline;
 w.context.runSync=async(...args)=>calls.push(args);
 await w.context.resumeSavedReport();offline=[{id:1}];await w.context.resumeSavedReport();
 offline=[];hour=21;await w.context.resumeSavedReport();assert.deepEqual(calls,[[false,false]]);
});

test('69 native transactions reconcile to the footer and the ten visible IDs, amounts, dates and Perth minutes', async () => {
 const {EventEmitter}=require('node:events');
 const {observeReportCounts,fullReportRows}=require('../epos-sync-worker/report-export');
 const page=new EventEmitter();page.mainFrame=()=>page;observeReportCounts(page);
 const rows=Array.from({length:69},(_,i)=>({transactionId:12000+i,date:'2026-12-10T01:31:05Z',
   location:'Anatolya Kebabs',paymentMethod:i%2?'Cash':'Card',amount:i+1,currency:'AUD',customer:'Private fixture'}));
 const receive=async list=>{page.emit('response',{url:()=>'https://reporting.eposnowhq.com/transactions',status:()=>200,
  headers:()=>({'content-type':'application/json'}),body:async()=>Buffer.from(JSON.stringify({transaction:list}))});await new Promise(setImmediate);};
 const opt={count:69,from:'2026-12-10',to:'2026-12-10',
   anchors:rows.slice(0,10).map(r=>({eposId:String(r.transactionId),time:'9:31 AM',amount:r.amount,date:'2026-12-10'}))};
 await receive(rows.slice(0,50));assert.equal(fullReportRows(page,opt),null);
 await receive(rows);const verified=fullReportRows(page,opt);
 assert.equal(verified.length,69);assert.equal(verified[20].hour,'09:00');
 assert.equal(verified.reduce((n,r)=>n+r.amount,0),2415);assert.ok(!JSON.stringify(verified).includes('Private fixture'));
 assert.throws(()=>fullReportRows(page,{...opt,anchors:[{...opt.anchors[0],time:'10:31 AM'}]}), /verification failed/);
 page.emit('framenavigated',page);assert.equal(fullReportRows(page,opt),null);
});

test('a loading report header is not treated as an empty or failed day', {skip:process.env.EPOS_TEST_CHROMIUM !== '1'}, async t => {
 const {chromium}=require('../epos-sync-worker/node_modules/playwright');
 const browser=await chromium.launch();t.after(()=>browser.close());const page=await browser.newPage();
 await page.setContent('<main><table><thead><tr role="row"><th>Amount</th></tr></thead><tbody></tbody></table><p>1 transaction</p></main>');
 await page.evaluate(()=>setTimeout(()=>{ document.querySelector('tbody').innerHTML='<tr data-id="123"><td>2026-12-10 13:00 $12.00 Card</td></tr>'; },750));
 const w=worker();const writes=[];w.context.fetch=async(url,opts)=>{writes.push(JSON.parse(opts.body));return dbResponse()};
 const result=await w.context.scrapeAndSaveCurrentPage(page,'loading',false,'2026-12-10','2026-12-10');
 assert.equal(result.totalTx,1);assert.equal(writes[1][0].amount,12);
});

test('worker can verify one complete page when export is unavailable', {skip:process.env.EPOS_TEST_CHROMIUM !== '1'}, async t => {
 const {chromium}=require('../epos-sync-worker/node_modules/playwright');
 const browser=await chromium.launch();t.after(()=>browser.close());const page=await browser.newPage();
 const {readAsOnePage}=require('../epos-sync-worker/report-export');
 await page.setContent('<div class="MuiTablePagination-root"><span>1–10 of 13</span><select><option>10</option><option>25</option></select></div>');
 await page.locator('select').evaluate(el=>el.onchange=()=>{document.querySelector('span').textContent='1–13 of 13';});
 const rows=Array.from({length:13},(_,i)=>({eposId:String(100+i),amount:i,date:'2026-12-10'}));
 assert.deepEqual(await readAsOnePage(page,13,rows.slice(0,10),async()=>rows),rows);
});

test('worker completes an export dialog without clicking the report underneath it', {skip:process.env.EPOS_TEST_CHROMIUM !== '1'}, async t => {
 const {chromium}=require('../epos-sync-worker/node_modules/playwright');
 const {downloadTransactionExport}=require('../epos-sync-worker/report-export');
 const browser=await chromium.launch();t.after(()=>browser.close());const page=await browser.newPage();
 await page.setContent('<button id="launch">Export</button><button id="next">Next page</button><dialog><h2>Export transactions</h2><button id="cancel">Cancel</button><button id="save">Download report</button></dialog>');
 await page.evaluate(()=>{
  const dialog=document.querySelector('dialog');
  document.querySelector('#launch').onclick=()=>dialog.showModal();
  document.querySelector('#cancel').onclick=()=>dialog.close();
  document.querySelector('#next').onclick=()=>{window.wrong=true};
  document.querySelector('#save').onclick=()=>{
    const a=document.createElement('a');a.download='Transaction_Report.csv';a.href=URL.createObjectURL(new Blob(['exported rows']));a.click();dialog.close();
  };
 });
 assert.equal(await downloadTransactionExport(page),'exported rows');assert.equal(await page.evaluate(()=>!!window.wrong),false);
});

test('generated bookmarklet includes only the scoped upload token and parses as JavaScript',async()=>{
 const c={auth:{currentUser:{email:'manager',getIdToken:async()=> 'manager-secret'}},isAuthorizedEmail:()=>true,EPOS_WORKER_URL:'https://example.invalid',fetch:async()=>({ok:true,json:async()=>({token:'upload-token'})})};
 vm.createContext(c);vm.runInContext(sourceBetween(html,'        async function getBookmarkletCodeString(', '        async function openEposModal('),c);
 const code=await c.getBookmarkletCodeString();
 assert.ok(code.includes('upload-token'));assert.ok(!code.includes('manager-secret'));assert.ok(code.includes('Authorization'));
 new vm.Script(decodeURIComponent(code.slice('javascript:'.length)));
});
test('bookmarklet uploads 42 historical sales across five delayed pages, grouped by report date', {skip:process.env.EPOS_TEST_CHROMIUM !== '1'}, async t => {
 const c={auth:{currentUser:{email:'manager',getIdToken:async()=>'manager-token'}},isAuthorizedEmail:()=>true,EPOS_WORKER_URL:'https://upload.invalid',fetch:async()=>({ok:true,json:async()=>({token:'upload-token'})})};
 vm.createContext(c);vm.runInContext(sourceBetween(html,'        async function getBookmarkletCodeString(', '        async function openEposModal('),c);
 const code=await c.getBookmarkletCodeString();
 const {chromium}=require('../epos-sync-worker/node_modules/playwright');
 const browser=await chromium.launch();t.after(()=>browser.close());
 const page=await browser.newPage();
 await page.route('https://reporting.eposnowhq.com/transactions',route=>route.fulfill({contentType:'text/html',body:'<table><tbody></tbody></table><div class="MuiTablePagination-root"><span></span><button aria-label="Next page">Next</button></div>'}));
 await page.goto('https://reporting.eposnowhq.com/transactions');
 await page.evaluate(()=>{
   let start=1;
   const label=()=>document.querySelector('span').textContent=start+'–'+Math.min(start+9,42)+' of 42';
   const rows=()=>document.querySelector('tbody').innerHTML=Array.from({length:Math.min(10,43-start)},(_,i)=>'<tr data-id="tx'+(start+i)+'"><td>'+(start+i<=20?'08 Dec 2025':'09 Dec 2025')+' 18:30 $2.00 Cash</td></tr>').join('');
   label();rows();
   document.querySelector('button').onclick=()=>{start+=10;label();setTimeout(rows,100);};
   window.fetch=async(url,opts)=>{window.upload=JSON.parse(opts.body);return {ok:true,json:async()=>({})};};
 });
 await page.evaluate(decodeURIComponent(code.slice('javascript:'.length)));
 const upload=await page.evaluate(()=>window.upload);
 assert.equal(upload.transactions.length,42);
 assert.deepEqual(upload.days.map(d=>[d.date,d.count,d.totalSales]),[['2025-12-09',22,44],['2025-12-08',20,40]]);
});
test('BAS worksheet excludes cash, includes delivery sales and uses actual payroll',()=>{
 const fields={basActualW1:{value:''},basActualW2:{value:''},basBoxG1:{},basBox1A:{},basBoxW1:{},basBoxW2:{},basTotalPayable:{}};
 const c={document:{getElementById:id=>fields[id]||null},currentStore:'all',currentBasFY:'2026',currentBasQuarter:'Q1',
 updateBasQuarterButtonsUI(){},getBasQuarterDates:()=>({start:'2026-07-01',end:'2026-09-30',title:'Q1',days:92,months:[]}),
 hourlySalesStore:[{date:'2026-09-01',store_id:'anatolya',totalSales:165,cardSales:110,cashSales:33,uberSales:22}],
 expensesStore:[],dataStore:[],EXPENSE_CATEGORIES:[],BAS_GST_RULES:{},cleanDateStr:s=>s,isStoreMatch:()=>true,isExpenseMatch:()=>true,
 formatDisplayDateStr:s=>s};
 vm.createContext(c);vm.runInContext(sourceBetween(html,'        function getBasSalesBreakdown(', '        function computePeriodFinancials('),c);
 vm.runInContext(sourceBetween(html,'        function numberOrDefault(', '        let isShareModeActive'),c);
 c.renderBasReportView();assert.equal(fields.basBoxG1.innerText,'$132.00');assert.equal(fields.basBox1A.innerText,'$12.00');
 assert.equal(fields.basBoxW2.innerText,'Payroll required');assert.equal(fields.basTotalPayable.innerText,'Payroll required');
 fields.basActualW1.value='1000';fields.basActualW2.value='120';c.renderBasReportView();
 assert.equal(fields.basBoxW1.innerText,'$1000.00');assert.equal(fields.basBoxW2.innerText,'$120.00');assert.equal(fields.basTotalPayable.innerText,'$132.00');
});

test('Epos aborts without writing when pagination stalls',async()=>{
 const w=worker();let writes=0;
 w.context.fetch=async()=>{writes++;return dbResponse();};
 const emptyLocator={first(){return this;},count:async()=>0,click:async()=>{}};
 const row={eposId:'one',date:'2026-10-25',time:'12:00',hour:'12:00',amount:10,isCash:false,raw:'row'};
 let evaluations=0;
 const page={locator:()=>emptyLocator,waitForTimeout:async()=>{},evaluate:async()=>{
  evaluations++;if(evaluations===2)return {rangeText:'unknown range'};return [row];
 }};
 await assert.rejects(w.context.scrapeAndSaveCurrentPage(page,'test',false),/pagination did not advance/);
 assert.equal(writes,0);
});
test('Epos rejects out-of-range transactions before database writes',async()=>{
 const w=worker();let writes=0,evaluations=0;
 w.context.fetch=async()=>{writes++;return dbResponse();};
 const emptyLocator={first(){return this;},count:async()=>0,click:async()=>{}};
 const row={eposId:'one',date:'2026-10-25',time:'12:00',hour:'12:00',amount:10,isCash:false,raw:'row'};
 const page={locator:()=>emptyLocator,waitForTimeout:async()=>{},evaluate:async()=>++evaluations===1?[row]:false};
 await assert.rejects(w.context.scrapeAndSaveCurrentPage(page,'test',false,'2026-09-01','2026-09-30'),/outside the selected range/);
 assert.equal(writes,0);
});
test('Epos database write failures cannot be reported as success',async()=>{
 const w=worker();let evaluations=0;
 w.context.fetch=async()=>dbResponse([],false);
 const emptyLocator={first(){return this;},count:async()=>0,click:async()=>{}};
 const row={eposId:'one',date:'2026-10-25',time:'12:00',hour:'12:00',amount:10,isCash:false,raw:'row'};
 const page={locator:()=>emptyLocator,waitForTimeout:async()=>{},evaluate:async()=>++evaluations===1?[row]:false};
 await assert.rejects(w.context.scrapeAndSaveCurrentPage(page,'test',false),/Sales database write failed/);
});

test('cash exclusion preserves refunds, explicit zero cash and legacy payment splits',()=>{
 const c={};vm.createContext(c);
 vm.runInContext(sourceBetween(html,'        function numberOrDefault(', '        let isShareModeActive'),c);
 vm.runInContext(sourceBetween(html,'        function getBasSalesBreakdown(', '        let basPayrollPeriodKey'),c);
 const cases=[
  [{totalSales:110,cardSales:0,cashSales:110},0],
  [{totalSales:110,cardSales:110,cashSales:0},110],
  [{totalSales:165,cardSales:110,cashSales:33,uberSales:22},132],
  [{totalSales:-55,cardSales:-33,cashSales:-22},-33],
  [{totalSales:165,hourly:{_cardSales:110,_cashSales:33,_uberSales:22}},132],
  [{totalSales:165,cardSales:110,uberSales:22},132],
  [{totalSales:110},110]
 ];
 for(const [record,expected] of cases)assert.equal(c.getBasSalesBreakdown(record).included,expected);
});
test('venue and monthly GST subtotals use the same cash-excluded sales scope',()=>{
 const fields={basActualW1:{value:''},basActualW2:{value:''},basBoxG1:{},basBox1A:{},basStoreBreakdownTableBody:{},basMonthlyTableBody:{}};
 const c={document:{getElementById:id=>fields[id]||null},currentStore:'all',currentBasFY:'2026',currentBasQuarter:'Q1',
 updateBasQuarterButtonsUI(){},getBasQuarterDates:()=>({start:'2026-07-01',end:'2026-09-30',title:'Q1',days:92,months:[{key:'2026-09',name:'September',start:'2026-09-01',end:'2026-09-30'}]}),
 hourlySalesStore:[{date:'2026-09-01',store_id:'anatolya',totalSales:165,cardSales:110,cashSales:33,uberSales:22}],
 expensesStore:[],dataStore:[],EXPENSE_CATEGORIES:[],BAS_GST_RULES:{},cleanDateStr:s=>s,isStoreMatch:()=>true,isExpenseMatch:()=>true,formatDisplayDateStr:s=>s};
 vm.createContext(c);
 vm.runInContext(sourceBetween(html,'        function numberOrDefault(', '        let isShareModeActive'),c);
 vm.runInContext(sourceBetween(html,'        function getBasSalesBreakdown(', '        function computePeriodFinancials('),c);
 c.renderBasReportView();
 assert.equal(fields.basBoxG1.innerText,'$132.00');
 for(const id of ['basStoreBreakdownTableBody','basMonthlyTableBody']){
  assert.ok(fields[id].innerHTML.includes('$132.00'),id+' included sales');
  assert.ok(fields[id].innerHTML.includes('$12.00'),id+' GST');
  assert.ok(!fields[id].innerHTML.includes('$15.00'),id+' must exclude cash GST');
 }
});

test('Anatolya Sync opens the date-range dialog instead of immediately scraping today',()=>{
 const calls=[];
 const c={currentStore:'anatolya',openEposSyncModal:()=>calls.push('epos-range'),openLoyverseSyncModal:()=>calls.push('loyverse'),openActiveStoreSyncModal:()=>calls.push('active'),syncDirectFromEpos:()=>assert.fail('must choose a date range first')};
 vm.createContext(c);vm.runInContext(sourceBetween(html,'                function handlePanelSyncClick()', '                function updateSyncButtonUI()'),c);
 c.handlePanelSyncClick();assert.equal(calls.pop(),'epos-range');
 c.currentStore='green_juice';c.handlePanelSyncClick();assert.equal(calls.pop(),'loyverse');
});

test('scheduled today sync never uses the Epos period selector and enforces today-only dates',async()=>{
 const w=worker(),calls=[];
 w.context.ensureLoggedIn=async()=>({goto:async()=>{},waitForLoadState:async()=>{},waitForTimeout:async()=>{}});
 w.context.applyEposDateFilter=async()=>assert.fail('today sync must not touch period selector');
 w.context.scrapeAndSaveCurrentPage=async(page,label,notify,from,to)=>{
  calls.push({from,to});return {daysBatch:[{date:from,totalSales:10}],totalTx:1,pagesLoaded:1};
 };
 const result=await w.context.runSync(false,false);
 const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Australia/Perth'}).format(new Date());
 assert.equal(calls.length,1);assert.equal(calls[0].from,today);assert.equal(calls[0].to,today);assert.equal(result.txCount,1);
});
test('explicit today range bypasses the dropdown without weakening historical filtering',async()=>{
 const w=worker(),today=new Intl.DateTimeFormat('en-CA',{timeZone:'Australia/Perth'}).format(new Date());
 w.context.ensureLoggedIn=async()=>({goto:async()=>{},waitForLoadState:async()=>{},waitForTimeout:async()=>{}});
 w.context.applyEposDateFilter=async()=>assert.fail('explicit today range must bypass selector');
 w.context.scrapeAndSaveCurrentPage=async()=>({daysBatch:[],totalTx:0,pagesLoaded:1});
 const result=await w.context.runSync(true,false,today,today);
 assert.equal(result.txCount,0);
});

test('today sync recovers and applies date filter when page was left on an old date',async()=>{
 const w=worker(),today=new Intl.DateTimeFormat('en-CA',{timeZone:'Australia/Perth'}).format(new Date());
 let filterApplied=false,scrapeAttempts=0;
 w.context.ensureLoggedIn=async()=>({goto:async()=>{},waitForLoadState:async()=>{},waitForTimeout:async()=>{}});
 w.context.applyEposDateFilter=async(page,from,to)=>{filterApplied=true;assert.equal(from,today);assert.equal(to,today);};
 w.context.scrapeAndSaveCurrentPage=async(page,label,notify,from,to)=>{
  scrapeAttempts++;
  if(scrapeAttempts===1)throw new Error('Epos returned transactions outside the selected range. Sales were not saved.');
  return {daysBatch:[{date:today,totalSales:100}],totalTx:5,pagesLoaded:1};
 };
 const result=await w.context.runSync(false,false);
 assert.equal(scrapeAttempts,2);
 assert.equal(filterApplied,true);
 assert.equal(result.txCount,5);
});

test('Epos preserves in-range transactions and prunes trailing out-of-range rows',async()=>{
 const w=worker();let writes=0,evaluations=0;
 w.context.fetch=async()=>{writes++;return dbResponse();};
 const emptyLocator={first(){return this;},count:async()=>0,click:async()=>{}};
 const rowToday={eposId:'one',date:'2026-11-14',time:'22:30',hour:'22:00',amount:50,isCash:false,raw:'row1'};
 const rowYesterday={eposId:'two',date:'2026-11-13',time:'23:55',hour:'23:00',amount:20,isCash:false,raw:'row2'};
 const page={locator:()=>emptyLocator,waitForTimeout:async()=>{},evaluate:async()=>++evaluations===1?[rowToday,rowYesterday]:false};
 const result=await w.context.scrapeAndSaveCurrentPage(page,'test',false,'2026-11-14','2026-11-14');
 assert.equal(writes,2); // 1 for hourly_sales, 1 for raw_transactions chunk
 assert.equal(result.daysBatch.length,1);
 assert.equal(result.daysBatch[0].date,'2026-11-14');
 assert.equal(result.daysBatch[0].totalSales,50);
});

test('Epos date parser correctly parses word-month dates with hours and slash dates without year',()=>{
 const fnStr = sourceBetween(server, '      function parseAnyDate(str) {', '      function parseTimeStr(');
 const parseCode = 'function toIso(y, m, d) { return String(y) + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0"); }\n' +
   'var defDate = defaultDateIso, defYr = defaultYear, yDef = yesterdayIso;\n' +
   'var months = ["january","february","march","april","may","june","july","august","september","october","november","december"];\n' +
   'var sMonths = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];\n' +
   fnStr + '\nreturn parseAnyDate;';
 const parseAnyDate = new Function('{ defaultYear, defaultDateIso, yesterdayIso } = {}', parseCode)({ defaultYear: 2026, defaultDateIso: '2026-11-14', yesterdayIso: '2026-11-13' });
 assert.equal(parseAnyDate('14 Nov 22:30'), '2026-11-14');
 assert.equal(parseAnyDate('14 Nov 15:45'), '2026-11-14');
 assert.equal(parseAnyDate('14 Nov 11:20'), '2026-11-14');
 assert.equal(parseAnyDate('Nov 14 22:30'), '2026-11-14');
 assert.equal(parseAnyDate('14/11 22:30'), '2026-11-14');
 assert.equal(parseAnyDate('Today 10:30 PM'), '2026-11-14');
 assert.equal(parseAnyDate('Yesterday 11:45 AM'), '2026-11-13');
});

test('Epos multi-page pagination advances and collects all transactions across pages',async()=>{
 const w=worker();let writes=0,evaluations=0;
 w.context.fetch=async()=>{writes++;return dbResponse();};
 const emptyLocator={first(){return this;},count:async()=>0,click:async()=>{}};
 const row1={eposId:'tx1',date:'2026-11-15',time:'10:00',hour:'10:00',amount:45,isCash:false,raw:'row1'};
 const row2={eposId:'tx2',date:'2026-11-15',time:'11:30',hour:'11:00',amount:55,isCash:true,raw:'row2'};
 const page={
  locator:()=>emptyLocator,
  waitForTimeout:async()=>{},
  evaluate:async()=>{
   evaluations++;
   if(evaluations===1)return [row1]; // Page 1 rows
   if(evaluations===2)return {rangeText:'unknown range'};
   if(evaluations===4)return [row2];
   return false;                     // Next button disabled (final page)
  }
 };
 const result=await w.context.scrapeAndSaveCurrentPage(page,'test',false);
 assert.equal(writes,2); // 1 for hourly_sales, 1 for raw_transactions chunk
 assert.equal(result.totalTx,2);
 assert.equal(result.pagesLoaded,2);
 assert.equal(result.daysBatch.length,1);
 assert.equal(result.daysBatch[0].totalSales,100);
 assert.equal(result.daysBatch[0].cardSales,45);
 assert.equal(result.daysBatch[0].cashSales,55);
});

test('Epos rejects repeated transaction pages without saving partial sales',async()=>{
 const w=worker();let writes=0,evaluations=0;
 w.context.fetch=async()=>{writes++;return dbResponse();};
 const emptyLocator={first(){return this;},count:async()=>0,click:async()=>{}};
 const row1={eposId:'tx1',date:'2026-11-16',time:'10:00',hour:'10:00',amount:60,isCash:false,raw:'row1'};
 const page={
  locator:()=>emptyLocator,
  waitForTimeout:async()=>{},
  evaluate:async()=>{
   evaluations++;
   if(evaluations===1)return [row1]; // Page 1 rows
   if(evaluations===2)return {rangeText:'unknown range'};
   if(evaluations>=4)return [row1];
   return false;
  }
 };
 await assert.rejects(w.context.scrapeAndSaveCurrentPage(page,'test',false),/readable new transactions/);
 assert.equal(writes,0);
});

test('pagination ignores unrelated arrows and detects appended transaction rows', {skip:process.env.EPOS_TEST_CHROMIUM !== '1'}, async t => {
 const {chromium} = require('../epos-sync-worker/node_modules/playwright');
 const browser = await chromium.launch();
 t.after(() => browser.close());
 const page = await browser.newPage();
 await page.setContent(`<button aria-label="Next month" onclick="window.wrong=true">Next</button>
  <table><tbody><tr data-id="first"><td>2026-12-06 10:10 $10.00 Card</td></tr></tbody></table>
  <span>2 transactions</span><button id="more">Load more transactions</button>`);
 await page.evaluate(() => document.querySelector('#more').onclick = () => {
   document.querySelector('tbody').insertAdjacentHTML('beforeend','<tr data-id="second"><td>2026-12-06 12:30 $15.00 Cash</td></tr>');
   document.querySelector('#more').remove();
 });
 const w=worker(); w.context.fetch=async()=>dbResponse();
 const result=await w.context.scrapeAndSaveCurrentPage(page,'test',false);
 assert.equal(result.totalTx,2);
 assert.equal(result.daysBatch[0].totalSales,25);
 assert.equal(await page.evaluate(()=>Boolean(window.wrong)),false);
});

test('website sync rechecks an offline session and recovers a closed browser without requesting login', async () => {
 const w=worker();
 vm.runInContext('appState.offlineNotified=true',w.context);
 let attempts=0;
 w.context.ensureLoggedIn=async(force,manual)=>{
  assert.equal(force,false);assert.equal(manual,false);
  if (++attempts===1) throw Error('page.title: Target page, context or browser has been closed');
  return {};
 };
 w.context.scrapeAndSaveCurrentPage=async()=>({daysBatch:[],totalTx:0,pagesLoaded:1});
 assert.equal((await w.context.runSync(true)).txCount,0);
 assert.equal(attempts,2);
});
test('a report timeout does not send an offline alert or block the next scheduled run', async () => {
 const w=worker();let probes=0;
 w.context.getActivePage=async()=>({});
 w.context.openReport=async()=>{probes++;throw Error('Report navigation timed out');};
 w.context.sendTelegramMessage=()=>assert.fail();
 for(let i=0;i<2;i++) await assert.rejects(w.context.runSync(),/navigation timed out/);
 assert.equal(probes,2);
 assert.ok(!vm.runInContext('appState.offlineNotified',w.context));
});
