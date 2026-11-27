import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
function runtime(prepare) {
  const nodes=new Map(), timers=[], listeners={};
  const node=()=>({style:{},dataset:{},value:'',textContent:'',innerHTML:'',querySelector:()=>null,addEventListener(){},setAttribute(){},getAttribute(){return 'dark';},classList:{add(){},remove(){},toggle(){},contains:()=>false}});
  const document={hidden:false,documentElement:node(),getElementById:id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id);},querySelectorAll:()=>[]};
  const r=vm.createContext({document,window:{addEventListener(name,fn){listeners[name]=fn;}},setInterval:fn=>{timers.push(fn);return timers.length;},clearInterval(){},clearTimeout, setBusy(){},console});
  if(prepare)prepare(r,listeners); // 模拟「事件早于 app.js 执行」等初始状态
  vm.runInContext(readFileSync(new URL('../plugin/app.js',import.meta.url),'utf8'),r);
  return {r,nodes,timers,listeners};
}
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const response=data=>({content:[{type:'text',text:JSON.stringify({ok:true,data})}]});
test('automatic quota refresh includes details and health and coalesces overlapping cycles',async()=>{
  const {r,timers}=runtime(),gate=deferred(),calls=[];
  for(const name of ['load','loadDetail','loadHealth'])r[name]=()=>{calls.push(name);return gate.promise;};
  const first=r.refreshUsage(),second=r.refreshUsage();assert.equal(first,second);assert.deepEqual(calls,['load','loadDetail','loadHealth']);
  gate.resolve();await first; r.schedule();r.tick=1;timers.at(-1)();await r.usageRefresh;
  assert.equal(calls.length,6);r.document.hidden=true;r.tick=1;timers.at(-1)();assert.equal(calls.length,6);
});
test('late context response cannot overwrite the newer session or fetch its browser',async()=>{
  const {r}=runtime(),requests=[],rendered=[],browsers=[];
  r.callTool=(_name,args)=>{const d=deferred();requests.push({args,...d});return d.promise;};
  r.fillSessionSelect=()=>{};r.renderContext=()=>rendered.push(r.state.ctx.session.id);r.loadBrowser=async()=>browsers.push(r.state.sessionId);
  r.state.sessionId='a';const a=r.loadContext();r.state.sessionId='b';const b=r.loadContext();
  requests[1].resolve({session:{id:'b',title:'B',updated:0}});await b;
  requests[0].resolve({session:{id:'a',title:'A',updated:0}});await a;
  assert.deepEqual(rendered,['b']);assert.deepEqual(browsers,['b']);assert.equal(r.state.sessionTitle,'B');
});
test('late insights and snapshot responses do not change the selected scope',async()=>{
  const {r}=runtime(),pending=[];r.callTool=()=>{const d=deferred();pending.push(d);return d.promise;};
  for(const name of ['renderInsights','fillSessionSelect','renderSessions','animateSwap','renderBrowser','renderCurrent','renderSnapshotScope'])r[name]=()=>{};
  r.state.range='today';const oldRange=r.loadInsights();r.state.range='30d';const nextRange=r.loadInsights();
  pending[1].resolve({sessions:[],label:'month'});await nextRange;pending[0].resolve({sessions:[],label:'today'});await oldRange;
  assert.equal(r.state.insights.label,'month');
  r.state.sessionId='b';r.state.snapshot='prev';const oldSnapshot=r.loadBrowser();r.state.snapshot='live';const nextSnapshot=r.loadBrowser();
  pending[3].resolve({request_id:'live',cats:[]});await nextSnapshot;pending[2].resolve({request_id:'prev',cats:[]});await oldSnapshot;
  assert.equal(r.state.browser.request_id,'live');
});
test('current session remains an option when the insight date filter excludes it',()=>{
  const {r,nodes}=runtime();let html='';r.patchHTML=(_id,value)=>html=value;
  Object.assign(r.state,{sessions:[],sessionId:'current',sessionTitle:'Current session'});r.fillSessionSelect();
  assert(html.includes('value="current" selected'));assert(html.includes('Current session'));assert.equal(nodes.get('ctxSession').value,'current');
});
test('quota sparkline keeps stable gradient identity for repeated samples',()=>{
  const {r}=runtime(),samples=[[1,10],[2,15],[3,18]];
  assert.equal(r.sparkline(samples,'green','five-hour'),r.sparkline(samples,'green','five-hour'));
  assert.notEqual(r.sparkline(samples,'green','five-hour'),r.sparkline(samples,'green','weekly'));
});
test('detail and health ignore outdated ranges and background renders do not request entrance animation',async()=>{
  const {r}=runtime(),pending=[],renders=[];
  r.window.__bridgeCall=()=>{const d=deferred();pending.push(d);return d.promise;};
  r.renderDetail=animate=>renders.push(['detail',animate]);r.renderHealth=animate=>renders.push(['health',animate]);
  const old=r.loadDetail();r.detailState.days=30;const latest=r.loadDetail();
  pending[1].resolve(response({label:'month'}));await latest;pending[0].resolve(response({label:'week'}));await old;
  const health=r.loadHealth();pending[2].resolve(response({label:'health'}));await health;
  assert.equal(r.detailState.data.label,'month');assert.deepEqual(renders,[['detail',false],['health',false]]);
});
test('paused auto refresh (refresh_seconds=0) registers no timer, keeps manual path working', async () => {
  const { r, timers } = runtime(), calls = [];
  r.refreshUsage = () => { calls.push('refresh'); return Promise.resolve(); };
  r.REFRESH = 0; r.tick = 0; r.schedule();
  assert.equal(timers.length, 0); // 不再注册倒计时定时器
  assert.equal(r.document.getElementById('countdown').textContent, '刷新已暂停');
  timers.at(-1)?.(); // 无定时器可触发
  assert.deepEqual(calls, []);
  await r.manualRefresh(); // 手动刷新仍可用（图标旋转包装不阻断）
  assert.deepEqual(calls, ['refresh']);
});
test('renderSubline reflects paused auto pull', async () => {
  const { r } = runtime();
  r.renderSubline(0);
  assert.match(r.document.getElementById('subline').innerHTML, /已暂停/);
  r.renderSubline(45);
  assert.match(r.document.getElementById('subline').innerHTML, /每 45 秒/);
});

test('the health card dates previous official readings and retains local readings during a network failure', () => {
  const {r} = runtime();
  vm.runInContext(readFileSync(new URL('../plugin/health-chart.js',import.meta.url),'utf8'),r);
  const out = new Map();
  r.patchHTML = (id, value) => out.set(id,value);
  r.speedChart = () => 'chart';
  r.requestAnimationFrame = () => {};
  r.healthState.data = {
    days:1, xTime:['2026-11-19'], proMax:[null], lite:[null], actual:[73], actualN:[8],
    official:false, official_status:'empty',
    official_latest:{ proMax:{value:128.4,date:'2026-11-18'}, lite:{value:102.6,date:'2026-11-18'} },
  };
  r.renderHealth();
  assert.match(out.get('healthSummary'), /128\.4 .*?最近官方 · 11-18/);
  assert.match(out.get('healthSummary'), /102\.6/);
  assert.match(out.get('healthSummary'), /73\.0 .*?8 次 · 11-19/);
  const foot = r.document.getElementById('healthFoot');
  assert.match(foot.textContent, /今天暂无官方测速快照/);
  r.healthState.data.official_latest = {};
  r.healthState.data.official_status = 'network';
  r.renderHealth();
  assert.match(foot.textContent, /官方性能接口连接失败/);
  assert.equal((out.get('healthSummary').match(/无官方样本/g) || []).length, 2);
  assert.match(out.get('healthSummary'), /73\.0/);
  assert.doesNotMatch(out.get('healthSummary'), /—.*?tok\/s/);
});

test('从已暂停配置冷启动只加载首屏，三个时钟周期内无自动请求', async()=>{
  const {r,timers,listeners}=runtime();
  const config=deferred();let loads=0;
  r.restorePersistentViews=async()=>{};r.keyStatus=async()=>{await config.promise;r.REFRESH=0;r.tick=0;};
  r.switchTab=()=>{loads++;};r.refreshUsage=async()=>{loads++;};
  const boot=listeners['bridge-ready']();assert.equal(timers.length,0);
  config.resolve();await boot;
  for(let i=0;i<3;i++)timers.forEach(f=>f());
  assert.equal(timers.length,0);assert.equal(loads,1);
  await r.manualRefresh();assert.equal(loads,2);
});

test('bridge-ready 早于 persistence.js 到达时记为待处理，脚本齐备后补发（冷启动不再抛错、轮询与视图恢复正常）', async()=>{
  const {r,timers,listeners}=runtime(),dispatched=[];let replay=null,loads=0;
  r.addEventListener=()=>{};r.document.addEventListener=()=>{};
  r.CustomEvent=class{constructor(type){this.type=type;}};
  r.window.dispatchEvent=ev=>{dispatched.push(ev.type);replay=listeners[ev.type]?.();};
  // 本沙箱只加载了 app.js：等价于机器负载高时握手回复抢在末尾脚本之前到达，restorePersistentViews 尚未定义
  const early=listeners['bridge-ready']();assert.equal(r.bridgeReadyPending,true);assert.equal(timers.length,0);
  r.callTool=async()=>[];r.keyStatus=async()=>{};r.switchTab=()=>{loads++;};
  vm.runInContext(readFileSync(new URL('../plugin/persistence.js',import.meta.url),'utf8'),r);
  await Promise.all([early,replay]);
  assert.deepEqual(dispatched,['bridge-ready']);assert.equal(loads,1);assert.equal(timers.length,1);
  assert.equal(r.panelReady,true);assert.equal(vm.runInContext('persistentReady',r),true);assert.equal(r.bridgeReadyPending,false);
  // 正常时序（persistence.js 已就绪后握手才到）直接处理，不再补发
  const timersBefore=timers.length;await listeners['bridge-ready']();
  assert.equal(dispatched.length,1);assert.equal(loads,2);assert.equal(timers.length,timersBefore+1);
});

test('握手回复早于 app.js 执行（bridge-ready 发出时还没有监听者，事件已丢失）时按 __bridgeReady 状态补启动', async()=>{
  let replay=null,loads=0;
  const {r,timers}=runtime((c,ls)=>{c.window.__bridgeReady=true;c.addEventListener=()=>{};c.document.addEventListener=()=>{};c.CustomEvent=class{constructor(type){this.type=type;}};c.window.dispatchEvent=()=>{replay=ls['bridge-ready']();};});
  assert.equal(r.bridgeReadyPending,true);assert.equal(loads,0); // 状态检查已触发，但末尾脚本尚未加载 → 待处理
  r.callTool=async()=>[];r.keyStatus=async()=>{};r.switchTab=()=>{loads++;};
  vm.runInContext(readFileSync(new URL('../plugin/persistence.js',import.meta.url),'utf8'),r);
  await replay;
  assert.equal(loads,1);assert.equal(timers.length,1);assert.equal(r.panelReady,true);assert.equal(r.bridgeReadyPending,false);
});

test('额度列按剩余口径展示：百分比读数、告警分级、重置文案与紧凑触顶行', () => {
  const {r}=runtime(),FIX=1795542000000,now=FIX/1000;vm.runInContext('Date.now = () => '+FIX,r); // 固定时间：倒计时文案不随真实时钟抖动
  const pct=(total,remaining)=>r.remainTxt(r.remainPct({total,remaining}));
  assert.equal(pct(28000,27720),'99%');assert.equal(pct(1000,996),'99%');assert.equal(pct(1000,96),'9.6%'); // 低于 10% 保留一位小数
  assert.equal(pct(1000,999),'99%');assert.equal(pct(1000,1),'0.1%'); // 向下取整：用掉了就不会显示成 100%，剩一点也不会显示成 0
  assert.equal(pct(0,0),'—');assert.equal(pct(10,25),'100%'); // 没有总量显示 —；剩余超过总量封顶
  assert.equal(r.remainClass(99),'');assert.equal(r.remainClass(25),' low');assert.equal(r.remainClass(8),' crit');assert.equal(r.remainClass(null),'');
  assert.equal(r.quotaResetText({reset_at:now+1800}),'30 分后重置');assert.equal(r.quotaResetText({reset_at:now+3*3600}),'3 时 0 分后重置');
  const far=new Date((now+2*86400)*1000);
  assert.equal(r.quotaResetText({reset_at:now+2*86400}),(far.getMonth()+1)+'月'+far.getDate()+'日重置'); // 20 小时以外给日期（每周 / 每日额度）
  assert.equal(r.quotaResetText({reset_at:now-5}),'即将重置');assert.equal(r.quotaResetText({}), '');assert.equal(r.quotaResetText(null),'');
  const b={total:1000,used:600,reset_at:now+3600};
  assert.match(r.etaParts(b,null),/采样中/);
  const safe=r.etaParts(b,{per_hour:100,span_min:30});assert.match(safe,/4 时 0 分后/);assert.match(safe,/重置前够用/);assert.doesNotMatch(safe,/class="danger"/);
  const danger=r.etaParts(b,{per_hour:1000,span_min:30});assert.match(danger,/class="danger"/);assert.doesNotMatch(danger,/重置前够用/); // 重置前就会触顶：标红且不再写「够用」
  assert.match(r.etaParts({total:1000,used:600,reset_at:now+3600*30},{per_hour:400/15.9936,span_min:30}),/16 时 0 分后/); // 15 时 59.6 分进位，不出现「60 分」
  assert.match(r.etaParts({total:1000,used:600,reset_at:now+3600*80},{per_hour:400/50.5,span_min:30}),/2 天 2 时后/); // 超过一天给出天与时
  assert.match(r.etaParts({total:1000,used:999.9,reset_at:now+3600},{per_hour:1000,span_min:30}),/即将触顶/);
  assert.match(r.etaParts({total:1000,used:1000},{per_hour:100,span_min:30}),/已触顶，等待重置/); // 用尽：不显示负时长
  assert.match(r.etaParts({total:1000,used:1200},undefined),/已触顶，等待重置/); // 超量且无速率样本同样收敛
  assert.doesNotMatch(r.etaParts({total:1000,used:1200},{}),/-\d/);
  assert.equal(r.sparkline([],'red','k'),'');assert.match(r.sparkline([[now,1],[now+60,2]],'red','k'),/^<svg/); // 采样不足不占位
  assert.equal(r.qNum(300000),'300,000');assert.equal(r.qNum(150000000),'1.50 亿');
  assert.equal(r.quotaUnit({id:'cp:mcp'}),' 次');assert.equal(r.quotaUnit({id:'cp:0'}),'');
});
