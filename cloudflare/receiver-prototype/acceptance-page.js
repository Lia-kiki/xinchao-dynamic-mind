export function acceptancePage(nonce) {
  return String.raw`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>心潮关机验收</title>
<style>body{font:17px system-ui;max-width:45rem;margin:1rem auto;padding:1rem;color:#262334;background:#faf9ff}input,select,button{font:inherit;padding:.7rem;margin:.4rem 0;max-width:100%;box-sizing:border-box}input[type=password],select,button{width:100%}button{border:0;border-radius:10px;background:#59516c;color:white}section{background:white;border:1px solid #ddd8e7;padding:1rem;border-radius:12px;margin:1rem 0}label{display:block;margin:.5rem 0}pre{white-space:pre-wrap;overflow-wrap:anywhere}small{color:#625b70}</style>
<h1>心潮关机验收</h1><p>仅用于独立测试邮箱。生产心潮、Knock 和原 Host 保持不变。</p>
<section><label>隔离验收口令<input id="key" type="password" autocomplete="off"></label><label><input id="remember" type="checkbox">仅在本标签页记住口令</label><button id="refresh">查看测试进度</button><small>这是网页验收口令，与 MCP 请求头不同。网页不会接收导出的 JSON。</small></section>
<section><label>选择测试<select id="probe"><option value="">先输入口令并查看进度</option></select></label><button id="fire">立即发送选中测试</button><button id="offline">安排断网＋过期测试（60 秒后）</button><p id="notice">断网测试：安排成功后立即开飞行模式，等待两分钟，再恢复网络并打开 Aru。只应补取仍有效的消息。</p></section>
<section><label>Mac 当前状态<select id="mac"><option value="on">仍开机</option><option value="off">本人确认已真正关机</option></select></label><label>手机测试状态<select id="mode"><option value="foreground">前台</option><option value="background">后台未强退</option><option value="force-quit">已经强退，尚未重开</option><option value="offline-recovery">重开或网络恢复后</option></select></label><label><input id="notification" type="checkbox">本人确实看到 iOS 通知</label><label><input id="window" type="checkbox">本人确实在 Aru 窗口看到消息</label><button id="attest">保存本次观察</button><small>可在强退前后分别记录，历史会保留。用户观察与服务器证据分开保存。</small></section>
<section><h2>分层证据</h2><div id="evidence">尚未读取。</div><pre id="out" role="status"></pre></section>
<script nonce="${nonce}">
const el=id=>document.getElementById(id),store='xinchao-staging-acceptance';let probes=[];
try{const saved=sessionStorage.getItem(store);if(saved){el('key').value=saved;el('remember').checked=true}}catch{}
const title=id=>id.includes('foreground')?'前台测试':id.includes('macoff')?'Mac 关机收件测试':id.includes('forcequit')?'Aru 强退与恢复测试':id.includes('offline')?'断网后补取测试':id.includes('expiry')?'短效过期测试（恢复后不应收到）':id;
const time=t=>t?new Date(t).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):'未记录';
async function api(p,b){if(el('remember').checked){try{sessionStorage.setItem(store,el('key').value)}catch{}}else{try{sessionStorage.removeItem(store)}catch{}}
 const r=await fetch('/_acceptance/'+p,{method:b?'POST':'GET',headers:{authorization:'Bearer '+el('key').value,'content-type':'application/json'},body:b?JSON.stringify(b):undefined});const d=await r.json();if(!r.ok)throw Error(d.error||('HTTP '+r.status));return d}
function render(d){probes=d.probes;const selected=el('probe').value;el('probe').replaceChildren();el('evidence').replaceChildren();
 for(const p of probes){const o=document.createElement('option');o.value=p.id;o.textContent=title(p.id);el('probe').append(o);
 const block=document.createElement('p'),e=p.evidence||{};block.textContent=title(p.id)+'\n云端保存：'+time(e.created)+'\n中继接受：'+time(e.hintAccepted)+'\n手机 ACK：'+time(e.ack)+'\nAru 工具回执：'+time(e.processed)+'\n过期：'+time(e.expired);block.style.whiteSpace='pre-wrap';el('evidence').append(block)}
 if(probes.some(p=>p.id===selected))el('probe').value=selected;el('out').textContent='上次云端修复调度：'+time(d.lastRepairAt)+'；计数：'+d.repairCount+'。中继接受不等于手机通知已显示，手机 ACK 不等于模型已处理。'}
async function run(fn){try{await fn()}catch(e){el('out').textContent=e.message}}
el('refresh').onclick=()=>run(async()=>render(await api('status')));
el('fire').onclick=()=>run(async()=>{const id=el('probe').value;if(!id)throw Error('先选择测试');await api('fire',{id});render(await api('status'))});
el('offline').onclick=()=>run(async()=>{const items=probes.filter(p=>p.id.includes('offline')||p.id.includes('expiry'));if(items.length!==2)throw Error('断网测试尚未准备');let at=0;for(const p of items){const r=await api('schedule',{id:p.id});at=Math.max(at,r.fireAt)}el('out').textContent='已安排 '+time(at)+' 自动发送。现在打开飞行模式，等待两分钟后恢复网络并打开 Aru。';});
el('attest').onclick=()=>run(async()=>{await api('attest',{id:el('probe').value,macOff:el('mac').value==='off',mode:el('mode').value,notificationSeen:el('notification').checked,windowSeen:el('window').checked});el('out').textContent='本次观察已保存，之前的记录也已保留。'});
</script></html>`;
}
