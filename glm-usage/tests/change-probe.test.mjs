import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
// 与 refresh.test.mjs 同款的最小 DOM 沙箱：只加载 app.js，覆盖变更驱动刷新、新会话提示与时长格式化
function runtime() {
  const nodes=new Map(), timers=[];
  const node=()=>({style:{},dataset:{},value:'',textContent:'',innerHTML:'',querySelector:()=>null,addEventListener(){},setAttribute(){},getAttribute(){return 'dark';},classList:{add(){},remove(){},toggle(){},contains:()=>false}});
  const document={hidden:false,documentElement:node(),getElementById:id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id);},querySelectorAll:()=>[]};
  const r=vm.createContext({document,window:{addEventListener(){}},setInterval:fn=>{timers.push(fn);return timers.length;},clearInterval(){},clearTimeout,setBusy(){},console});
  vm.runInContext(readFileSync(new URL('../plugin/app.js',import.meta.url),'utf8'),r);
  return {r,nodes,timers,document};
}
const settle=()=>new Promise(res=>setTimeout(res,0));

test('durations carry into the next unit instead of reading 1m 60s, 60.0s or 1000ms', () => {
  const {r}=runtime();
  assert.deepEqual([119600,59999,59950,3599000,3599499,3599500,3660000,5400000].map(ms=>r.durMs(ms)),
    ['2m0s','1m0s','1m0s','59m59s','59m59s','1h0m','1h1m','1h30m']); // 沿用既有格式：单位间不加空格
  assert.deepEqual([999,994,995,1234,60,0,-5,null,999.6,999.4].map(ms=>r.durMs(ms)),['999ms','994ms','995ms','1.2s','60ms','0ms','0ms','—','1.0s','999ms']);
});

test('change probe reloads at once for a new session, throttles usage changes and skips the full request when nothing changed', async () => {
  const {r}=runtime(), calls=[]; let change={sessions:'3:10:0',usage:'5:9'};
  Object.assign(r.state,{tab:'insights',insights:{sessions:[],change:{...change}},insightsAt:Date.now()-7000});
  const applied=()=>{ r.state.insights.change={...change}; }; // 重拉成功后基线指纹随之更新
  r.callTool=async name=>{calls.push(name); return name==='get_changes'?change:{};};
  r.loadInsights=()=>calls.push('reload');
  await r.probeChanges(); assert.deepEqual(calls,['get_changes']); // 指纹一致：不拉全量
  change={...change,usage:'6:9'}; await r.probeChanges(); assert.deepEqual(calls,['get_changes','get_changes','reload']); applied(); // 用量变化且已过节拍
  calls.length=0; r.state.insightsAt=Date.now()-1000; change={...change,usage:'7:9'};
  await r.probeChanges(); assert.deepEqual(calls,[]); // 刚拉过 2s 内：连探针都不发
  r.state.insightsAt=Date.now()-3000; await r.probeChanges(); assert.deepEqual(calls,['get_changes']); // 2~6s：只探不拉
  calls.length=0; change={...change,sessions:'4:11:0'}; await r.probeChanges(); assert.deepEqual(calls,['get_changes','reload']); applied(); // 新会话不受 6s 节拍限制
  calls.length=0; r.state.tab='context'; r.state.insightsAt=Date.now()-7000; change={...change,usage:'8:9'};
  await r.probeChanges(); assert.deepEqual(calls,['get_changes']); // 上下文页：用量变化不重拉洞察
  change={...change,sessions:'5:12:0'};
  await r.probeChanges(); assert.deepEqual(calls,['get_changes','get_changes','reload']); // 上下文页：新会话仍重拉（同步会话下拉）
});

test('probe falls back to the previous cadence when the fingerprint is unsupported or the probe fails', async () => {
  const {r}=runtime(), calls=[], idle=Date.now()-37000; // 空闲节拍 = 6s × 6
  Object.assign(r.state,{tab:'insights',insights:{sessions:[],change:{sessions:'1:1:0',usage:'1:1'}},insightsAt:idle});
  r.loadInsights=()=>calls.push('reload');
  r.callTool=async()=>{throw new Error('boom');};
  await r.probeChanges(); assert.deepEqual(calls,['reload']); // 探针出错：按原节拍兜底
  calls.length=0; r.callTool=async()=>({}); await r.probeChanges(); assert.deepEqual(calls,['reload']); // 响应缺字段同样兜底
  calls.length=0; r.state.insightsAt=Date.now()-3000; await r.probeChanges(); assert.deepEqual(calls,[]); // 未到空闲节拍不重复拉
  calls.length=0; Object.assign(r.state,{tab:'context',insightsAt:idle}); await r.probeChanges(); assert.deepEqual(calls,[]); // 上下文页兜底不拉洞察
  calls.length=0; Object.assign(r.state,{tab:'insights',insights:{sessions:[]},insightsAt:idle});
  r.callTool=async()=>({sessions:'1:1:0',usage:'1:1'}); await r.probeChanges(); assert.deepEqual(calls,['reload']); // 旧服务端的洞察响应不带指纹
  calls.length=0; r.inFlight.insights=true; await r.probeChanges(); assert.deepEqual(calls,[]); r.inFlight.insights=false; // 已有重拉在途时不叠发
  calls.length=0; r.state.lastActivity=Date.now(); r.state.insightsAt=Date.now()-7000; // 会话活跃时兜底节拍回到 6s
  await r.probeChanges(); assert.deepEqual(calls,['reload']);
});

test('insights live timer polls the fingerprint instead of refetching on a fixed cadence, and leaves a hidden panel alone', async () => {
  const {r,timers,document}=runtime(), calls=[];
  Object.assign(r.state,{tab:'insights',insights:{sessions:[],change:{sessions:'1:1:0',usage:'1:1'}},insightsAt:Date.now()-7000});
  r.callTool=async name=>{calls.push(name); return {sessions:'1:1:0',usage:'1:1'};};
  r.loadInsights=()=>calls.push('reload');
  r.startLive(); assert.equal(timers.length,1);
  timers.at(-1)(); await settle(); assert.deepEqual(calls,['get_changes']); timers.at(-1)(); await settle(); assert.deepEqual(calls,['get_changes','get_changes']);
  calls.length=0; document.hidden=true; timers.at(-1)(); await settle(); assert.deepEqual(calls,[]);
});

test('new top-level sessions are announced once with the reason when a page or filter hides them', async () => {
  const {r,document}=runtime(), msgs=[], cards=[];
  r.toast=m=>msgs.push(m);
  document.querySelectorAll=sel=>sel==='#insSessions [data-sid]'?cards.map(sid=>({dataset:{sid}})):[];
  const known=new Set(['old']), hide=' · 不在当前页或被筛选隐藏';
  r.announceNewSessions(known,[{id:'old',title:'旧会话'}]); assert.deepEqual(msgs,[]); // 没有新增
  r.announceNewSessions(new Set(),[{id:'new',title:'刚开的会话'}]); assert.deepEqual(msgs,[]); // 首次加载不算
  r.announceNewSessions(known,[{id:'kid',parent_id:'old',title:'子代理'}]); assert.deepEqual(msgs,[]); // 子代理会话不提示
  Object.assign(r.state,{tab:'insights'}); cards.length=0;
  r.announceNewSessions(known,[{id:'new',title:'刚开的会话'}]); assert.deepEqual(msgs,['发现新会话「刚开的会话」'+hide]);
  cards.push('new'); r.announceNewSessions(known,[{id:'new',title:'刚开的会话'}]); assert.equal(msgs[1],'发现新会话「刚开的会话」'); // 卡片已在当前页
  const long='很'.repeat(40); r.announceNewSessions(known,[{id:'a',title:long},{id:'b',title:''},{id:'c',parent_id:null,title:'第三个'}]);
  assert.equal(msgs[2],'发现新会话「'+'很'.repeat(24)+'…」 等 3 个'+hide); // 标题截断、多个合并
  r.toast=undefined; r.announceNewSessions(known,[{id:'again',title:'x'}]); assert.equal(msgs.length,3); // 独立运行（无 interactions.js）时静默
  // 经 loadInsights：同一范围/日期的增量才提示，切换筛选造成的差异不算
  Object.assign(r.state,{tab:'usage',range:'7d',day:null,insights:{range:'7d',day:null,sessions:[{id:'old'}]}});
  const announced=[]; r.announceNewSessions=(k,l)=>announced.push([[...k],l.map(s=>s.id)]);
  for(const name of ['renderInsights','fillSessionSelect','renderSessions','invalidateDaySessions','showErr']) r[name]=()=>{};
  r.callTool=async(_name,a)=>({range:a.range,day:a.day||null,sessions:[{id:'old'},{id:'fresh'}],change:{sessions:'2:1:0',usage:'1:1'}});
  await r.loadInsights(true); assert.deepEqual(announced,[[['old'],['old','fresh']]]);
  r.state.range='30d'; await r.loadInsights(true); assert.deepEqual(announced[1],[[],['old','fresh']]);
  assert.deepEqual(r.state.insights.change,{sessions:'2:1:0',usage:'1:1'}); // 响应里的指纹成为后续探针的基线
});
