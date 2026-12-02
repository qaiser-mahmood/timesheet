const fs = require('fs');
const vm = require('vm');
const assert = require('assert/strict');
const path = require('path');
const test = require('node:test');
const html = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');
const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
new vm.Script(script.replace(/^\s*import .*;\s*$/gm, ''));
const start = html.indexOf("document.getElementById('payForm').addEventListener('submit', async function(e) {");
const end = html.indexOf('\n                });', start);
const handlerSource = html.slice(start, end + '\n                });'.length);
function extractFunction(name) {
 const start = html.indexOf('function ' + name + '(');
 const end = html.indexOf('\n        async function getBookmarkletCodeString', start);
 return html.slice(start, end);
}
function sourceBetween(start, end) {
 const from = html.indexOf(start), to = html.indexOf(end, from + start.length);
 assert.ok(from >= 0 && to > from, start);
 return html.slice(from, to);
}
const payHelpers = sourceBetween('        function numberOrDefault(', '        let isShareModeActive');
async function check(label, previous, total, expectedTax, expectedCash, store='anatolya', name='Staff') {
 let submit, saved, rendered;
 const fields = {totalHours:{value:String(total)},staffName:{value:name},date:{value:'2026-10-19'},startTime:{value:'09:00'},endTime:{value:'19:00'},payRate:{value:'20'},taxPayRate:{value:'25'},filterWeek:{value:'2026-10-19'},weekRangeDisplay:{},weeklyTableHead:{},weeklyTableBody:{},weeklyTableFoot:{},grandTotalHoursHeader:{},grandTotalPayoutHeader:{}};
 const context = { document:{getElementById:id=>id==='payForm'?{addEventListener:(_,fn)=>submit=fn}:fields[id]},dataStore:previous?[{date:'2026-10-19',weekCommencing:'2026-10-19',store_id:store,name,from:'09:00',to:'17:00',cashRate:20,taxRate:25,...previous}]:[],currentStore:store,staffRegistry:[{name,stores:[store]}],isShareModeActive:false, cleanDateStr:s=>s,getMondayString:()=> '2026-10-19',addDaysString:(d,i)=>'2026-10-'+String(19+i),formatDisplayDateStr:s=>s,convertTimeStr:s=>s,renderCurrentAnalyticsView:()=>{},mutationSequence:0,activeMutations:0,lastCloudFetchTime:0,callSheetApi:async p=>{saved=p.entry;return{}},loadCloudData:async()=>{},alert:m=>{throw Error(m)},console,escapeHtml:s=>String(s),getLocalTodayIso:()=> '2026-10-25'};
 vm.createContext(context);
 vm.runInContext(payHelpers, context);
 vm.runInContext(extractFunction('renderWeeklyTable'),context);
 vm.runInContext(handlerSource, context);
 await submit({preventDefault(){}});
 assert.equal(saved.totalHours,total,label+' total');
 assert.equal(saved.taxHours,expectedTax,label+' tax');
 assert.equal(saved.cashHours,expectedCash,label+' cash');
 if(name!=='qaiser') {
 assert.equal(saved.taxHours+saved.cashHours,total,label+' allocation');
 assert.equal(fields.grandTotalHoursHeader.innerText,total.toFixed(1),label+' pool');
 for(const hours of store==='green_juice'?[expectedCash]:[expectedTax,expectedCash]) {
 if(hours>0) assert.ok(fields.weeklyTableBody.innerHTML.includes('>'+hours.toFixed(1)+'</td>'),label+' employee column');
 }
 }
 console.log('PASS '+label);
}
test('roster duration edits reconcile paid hours and update employee columns (10 cases)', async()=>{
await check('extend mixed shift',{totalHours:8,taxHours:5,cashHours:3},10,5,5);
await check('shorten mixed shift',{totalHours:8,taxHours:5,cashHours:3},6,5,1);
await check('shorten below tax hours',{totalHours:8,taxHours:5,cashHours:3},4,4,0);
await check('cash-only shift',{totalHours:8,taxHours:0,cashHours:8},10,0,10);
await check('new shift',null,8,8,0);
await check('legacy shift',{totalHours:8},10,10,0);
await check('fractional shift',{totalHours:8,taxHours:5.5,cashHours:2.5},9.5,5.5,4);
await check('zero shift',{totalHours:8,taxHours:5,cashHours:3},0,0,0);
await check('Green Juice shift',{totalHours:8,taxHours:0,cashHours:8},10,0,10,'green_juice');
await check('owner shift',{totalHours:8,taxHours:0,cashHours:0},10,0,0,'anatolya','qaiser');
});


test('default and saved shift times, overnight duration, and rates by shop and day', () => {
 const fields = Object.fromEntries(['date','startTime','endTime','totalHours','staffName','payRate','taxPayRate'].map(id => [id, {}]));
 fields.staffName.value = 'Staff';
 const context = vm.createContext({
  document: {getElementById: id => fields[id]}, currentStore: 'anatolya', dataStore: [],
  staffRegistry: [{name: 'Staff', cashRate: 23, taxRate: 30, gjCashRate: 25, gjSundayRate: 31}],
  cleanDateStr: s => s, getMondayString: () => '2026-11-30', getLocalTodayIso: () => '2026-12-02'
 });
 vm.runInContext(payHelpers + sourceBetween('function applyStaffRateDefaults()', 'function generateDaySelectors()')
  + sourceBetween('function applyDefaultShiftTimes()', "document.getElementById('payForm').addEventListener"), context);
 const dates = ['2026-11-30','2026-12-01','2026-12-02','2026-12-03','2026-12-04','2026-12-05','2026-12-06'];
 for (const store of ['anatolya','green_juice']) {
  context.currentStore = store;
  for (const [i, date] of dates.entries()) {
   fields.date.value = date;
   context.applyStaffRateDefaults();
   assert.equal(fields.startTime.value, store === 'green_juice' || i === 5 ? '09:00' : '09:30');
   assert.equal(fields.endTime.value, store === 'green_juice' ? (i === 3 ? '21:00' : '18:00') : (i === 3 ? '20:00' : '17:00'));
   assert.equal(fields.payRate.value, store === 'anatolya' ? '23.00' : (i === 6 ? '31.00' : '25.00'));
  }
 }
 context.staffRegistry[0].rateHistory = [
  {effectiveFrom:'2026-12-04',cashRate:24,taxRate:32,gjCashRate:26,gjSundayRate:31},
  {effectiveFrom:'2026-11-30',cashRate:23,taxRate:30,gjCashRate:25,gjSundayRate:28}
 ];
 for (const [store,date,expected] of [['anatolya',dates[3],'23.00'],['anatolya',dates[4],'24.00'],
                                      ['green_juice',dates[4],'26.00'],['green_juice',dates[6],'31.00']]) {
  context.currentStore = store;
  fields.date.value = date;
  context.applyStaffRateDefaults();
  assert.equal(fields.payRate.value, expected);
 }
 context.currentStore = 'anatolya';
 fields.date.value = '2026-11-29';
 context.dataStore.push({name:'Staff', store_id:'anatolya', date:fields.date.value, from:'19:30', to:'02:45', cashRate:0, taxRate:28});
 context.applyStaffRateDefaults();
 assert.deepEqual([fields.startTime.value,fields.endTime.value,fields.totalHours.value,fields.payRate.value,fields.taxPayRate.value],
  ['19:30','02:45','7.25','0.00','28.00']);
});

test('weekly cash pay uses each recorded rate and retains cents in staff, footer and header totals', () => {
 const fields = {};
 const dates = ['2026-11-30','2026-12-01','2026-12-02','2026-12-03','2026-12-04','2026-12-05','2026-12-06'];
 const shifts = [7.5,7.5,5.5,8,7.5].map((hours,i) => ({
  name:'Staff', date:dates[[1,2,4,5,6][i]], store_id:'anatolya', from:'09:00', to:'17:00',
  totalHours:hours, cashHours:hours, taxHours:0, cashRate:i === 3 ? 22 : 23
 }));
 const context = vm.createContext({
  document:{getElementById: id => fields[id] ||= {}}, currentStore:'anatolya', dataStore:shifts,
  staffRegistry:[{name:'STAFF',stores:['anatolya','green_juice']}], isShareModeActive:false,
  cleanDateStr:s=>s, formatDisplayDateStr:s=>s, getMondayString:()=>dates[0], addDaysString:(_,i)=>dates[i],
  renderCurrentAnalyticsView:()=>{}, getLocalTodayIso:()=>dates[2], convertTimeStr:s=>s, escapeHtml:s=>s
 });
 fields.filterWeek = {value:dates[0]};
 vm.runInContext(payHelpers + extractFunction('renderWeeklyTable'), context);
 function verify(amount) {
  context.renderWeeklyTable();
  assert.equal(fields.grandTotalPayoutHeader.innerText, amount);
  for (const id of ['weeklyTableBody','weeklyTableFoot']) assert.ok(fields[id].innerHTML.includes('>'+amount+'</td>'), id);
 }
 verify('820.00');
 shifts[3].cashRate = 23;
 verify('828.00');
 shifts.push({name:'Staff', date:dates[0], store_id:'green_juice', totalHours:7.25, cashRate:23.50});
 context.currentStore = 'green_juice';
 verify('170.38');
 assert.ok(fields.weeklyTableBody.innerHTML.includes('>7.25</td>'));
});
