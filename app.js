"use strict";
/* Legacy Talk — peer-to-peer community app. Host relays chat/presence via PeerJS DataChannels;
   voice/video is a WebRTC mesh between participants. No server of our own. */
const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
const uid=()=>Math.random().toString(36).slice(2,10)+Date.now().toString(36).slice(-4);
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const COLORS=["#3ec6a7","#5b8cff","#b78cff","#ff8a5c","#ff5d8f","#ffc24d","#4dd0e1","#9ccc65"];
const EMOJIS=["😀","😂","🥰","😎","🤔","😴","🔥","❤️","👍","👏","🎮","⚽","🍕","☕","🌙","⭐","💯","🙏","😅","🥳","😱","🤝","✅","❌"];
const store={get(k,d){try{const v=localStorage.getItem(k);return v?JSON.parse(v):d}catch{return d}},set(k,v){try{localStorage.setItem(k,JSON.stringify(v))}catch{}}};

let me=store.get("lt_me",null)||{id:uid(),name:"",color:COLORS[0],status:"متصل",presence:"on"};
let settings=Object.assign({theme:"dark",sounds:true,lightMode:false,micId:"",camId:"",font:16,deafen:false},store.get("lt_settings",{}));
let servers=store.get("lt_servers",[]);           // local copies
let cur=null;                                      // current server object
let curChan=null;                                  // current text channel id (or dm:<memberId>)
const RTC_WORKER="https://legacy-talk-rtc.aliyaser2000aa.workers.dev"; // Cloudflare Worker: rooms + SFU/TURN proxy (no secrets in frontend)
let peer=null, isHost=false, hostConn=null, roomWS=null, usingWorker=false;        // PeerJS
let guestConns=new Map();                          // host: memberId -> DataConnection
let members=new Map();                             // id -> {id,name,color,status,presence,role,peerId,voiceChan,muted}
let typingUsers=new Map();
let replyTo=null, searchQ="";
let localStream=null, screenStream=null, micOn=true, camOn=false, inVoice=null;
let mediaCalls=new Map(); let sfuMode=false, sfuPub=null, sfuSubs=new Map(); // memberId -> {pc,sessionId}                          // memberId -> MediaConnection
let analysers=new Map();                           // key -> {analyser,data}
let audioCtx=null, focusTimer=null, focusEnds=0;
const isDemo=()=>cur&&cur.demo;

function saveServers(){store.set("lt_servers",servers.slice(-12))}
function saveMe(){store.set("lt_me",me)}
function saveSettings(){store.set("lt_settings",settings);applySettings()}
function applySettings(){document.body.dataset.theme=settings.theme;document.documentElement.style.setProperty("--fs",settings.font+"px")}
function toast(t){const d=document.createElement("div");d.className="toast";d.textContent=t;$("#toasts").appendChild(d);setTimeout(()=>d.remove(),3600)}
function beep(f=880,d=.09,type="sine",g=.05){if(!settings.sounds)return;try{audioCtx=audioCtx||new (window.AudioContext||window.webkitAudioContext)();const o=audioCtx.createOscillator(),gn=audioCtx.createGain();o.type=type;o.frequency.value=f;gn.gain.setValueAtTime(g,audioCtx.currentTime);gn.gain.exponentialRampToValueAtTime(.0001,audioCtx.currentTime+d);o.connect(gn).connect(audioCtx.destination);o.start();o.stop(audioCtx.currentTime+d)}catch{}}
const sndMsg=()=>beep(920,.08), sndJoin=()=>{beep(660,.1);setTimeout(()=>beep(990,.12),110)}, sndLeave=()=>beep(440,.14);
function fmtTime(ts){const d=new Date(ts);return d.toLocaleTimeString("ar",{hour:"numeric",minute:"2-digit"})}
function fmtDay(ts){return new Date(ts).toLocaleDateString("ar",{weekday:"long",day:"numeric",month:"long"})}
function linkify(t){return esc(t).replace(/(https?:\/\/[^\s<]+)/g,'<a href="$1" target="_blank" rel="noopener">$1</a>')}
function avatarHTML(m,extra=""){return `<span class="avatar" style="background:${esc(m.color||COLORS[0])}">${esc((m.name||"؟").trim()[0]||"؟")}${extra}</span>`}
function roleName(r){return r==="owner"?"مالك":r==="mod"?"مشرف":"عضو"}
function myRole(){return members.get(me.id)?.role||(isHost?"owner":"member")}
function canMod(){return ["owner","mod"].includes(myRole())}

/* ---------- Server model ---------- */
function newServer(name,demo=false){
  const code=Array.from({length:6},()=>"ABCDEFGHJKMNPQRSTUVWXYZ23456789"[Math.floor(Math.random()*31)]).join("");
  return {code,name:name||"سيرفر Legacy",color:COLORS[Math.floor(Math.random()*COLORS.length)],ownerId:me.id,demo,
    channels:[{id:"c1",name:"عام",type:"text",topic:"أهلاً بالجميع 👋"},{id:"c2",name:"ألعاب",type:"text",topic:"أخبار اللعب والسيرفرات 🎮"},{id:"c3",name:"إعلانات",type:"text",topic:"آخر المستجدات"},
      {id:"v1",name:"صوتي عام",type:"voice"},{id:"v2",name:"لعب جماعي",type:"voice"},{id:"v3",name:"تركيز ودراسة",type:"voice"}],
    messages:{c1:[],c2:[],c3:[]},notes:[],roles:{[me.id]:"owner"},muted:{},created:Date.now()};
}
function sysMsg(chan,text){pushMessage({id:uid(),chan,sys:true,text,ts:Date.now()},false)}
function pushMessage(m,broadcast=true){
  if(!cur)return; cur.messages[m.chan]=cur.messages[m.chan]||[];
  if(cur.messages[m.chan].some(x=>x.id===m.id))return;
  cur.messages[m.chan].push(m); cur.messages[m.chan]=cur.messages[m.chan].slice(-300);
  saveServers(); if(m.chan===curChan)renderMessages(true);
  if(broadcast)send({t:"chat",m});
}
function snapshot(){return {code:cur.code,name:cur.name,color:cur.color,ownerId:cur.ownerId,channels:cur.channels,messages:cur.messages,notes:cur.notes,roles:cur.roles,muted:cur.muted}}
function memberList(){return [...members.values()]}

/* ---------- Networking (host relay) ---------- */
function send(obj){
  if(isDemo())return demoReceive(obj);
  if(roomWS&&roomWS.readyState===1){try{roomWS.send(JSON.stringify(obj))}catch{}return}
  if(isHost){for(const c of guestConns.values()){try{c.send(obj)}catch{}}}
  else if(hostConn&&hostConn.open){try{hostConn.send(obj)}catch{}}
}
function sendTo(memberId,obj){
  if(memberId===me.id)return handle(obj,me.id);
  if(roomWS&&roomWS.readyState===1){try{roomWS.send(JSON.stringify({t:"relay-to",to:memberId,inner:obj}))}catch{}return}
  if(isHost){const c=guestConns.get(memberId);if(c)try{c.send(obj)}catch{}}
  else send({t:"relay-to",to:memberId,inner:obj});
}
function setConn(state,text){
  const dot=$("#conn-dot");dot.className="dot "+state;
  const b=$("#conn-banner");
  if(text){b.textContent=text;b.classList.remove("hidden")}else b.classList.add("hidden");
}
function hostPeerId(code){return "legacy-talk-"+code.toLowerCase()}
function startPeer(id){
  destroyPeer();
  peer=new Peer(id,{debug:0});
  peer.on("error",e=>{
    console.warn("Peer error",e.type);
    if(e.type==="unavailable-id")setConn("off","الكود مستخدم الآن من مضيف آخر. جرّب إنشاء سيرفر جديد.");
    else if(e.type==="peer-unavailable")setConn("off","المضيف غير متصل الآن. تأكد من الكود وأن صاحب السيرفر فاتح التطبيق.");
    else setConn("off","تعذّر الاتصال بخدمة الربط. تحقق من الإنترنت وحاول مجدداً.");
  });
  peer.on("call",call=>{
    const meta=call.metadata||{};
    if(!inVoice||meta.chan!==inVoice||!localStream){call.close();return}
    call.answer(localStream); wireCall(meta.fromId,call);
  });
  return peer;
}
function destroyPeer(){leaveVoice(true);if(roomWS){try{roomWS.close()}catch{}roomWS=null}usingWorker=false;if(peer){try{peer.destroy()}catch{}peer=null}guestConns.clear();hostConn=null}
function connectRoom(code,asOwner){
  return new Promise(resolve=>{
    let done=false; const finish=v=>{if(!done){done=true;resolve(v)}};
    try{
      const ws=new WebSocket(RTC_WORKER.replace("https://","wss://")+"/room/"+code);
      const timer=setTimeout(()=>{try{ws.close()}catch{}finish(false)},5000);
      ws.onopen=()=>{ws.send(JSON.stringify({t:"hello",me:{...me},server:asOwner?snapshot():undefined}))};
      ws.onmessage=ev=>{
        let data; try{data=JSON.parse(ev.data)}catch{return}
        if(data.t==="error"&&data.text==="no-server"){clearTimeout(timer);setConn("off","ما لقينا سيرفر بهذا الكود. تأكد من الكود أو أنشئ سيرفرك.");finish(true);return}
        if(data.t==="welcome"){clearTimeout(timer);roomWS=ws;usingWorker=true;handle(data,cur?.ownerId);finish(true);return}
        handle(data,null);
      };
      ws.onerror=()=>{clearTimeout(timer);finish(false)};
      ws.onclose=()=>{if(roomWS===ws){roomWS=null;setConn("off","انقطع الاتصال بالخادم. أعد فتح السيرفر للاتصال مجدداً.")}};
    }catch{finish(false)}
  });
}
async function hostServer(){
  isHost=true; setConn("wait","جارٍ فتح السيرفر…");
  if(RTC_WORKER&&await connectRoom(cur.code,true)){setConn("on","");toast("السيرفر مفتوح على Cloudflare — شارك الكود "+cur.code);return}
  const p=startPeer(hostPeerId(cur.code));
  p.on("open",()=>{setConn("on","");members.get(me.id).peerId=p.id;broadcastPresence();toast("السيرفر مفتوح — شارك الكود "+cur.code)});
  p.on("connection",conn=>{
    conn.on("data",data=>handle(data,conn.metadata?.memberId,conn));
    conn.on("close",()=>{
      const id=conn.metadata?.memberId; if(!id)return;
      guestConns.delete(id); const m=members.get(id);
      if(m){members.delete(id);sysMsg(curChan,`غادر ${m.name} السيرفر`);sndLeave();send({t:"presence",members:memberList()});renderMembers();renderVoiceChannels()}
    });
  });
}
async function joinServer(code){
  isHost=false; setConn("wait","جارٍ الاتصال بالسيرفر…");
  if(RTC_WORKER&&await connectRoom(code,false))return;
  setConn("wait","جارٍ الاتصال بالمضيف مباشرة…");
  const p=startPeer(undefined);
  p.on("open",()=>{
    members.get(me.id).peerId=p.id;
    hostConn=p.connect(hostPeerId(code),{metadata:{memberId:me.id},reliable:true});
    hostConn.on("open",()=>{hostConn.send({t:"hello",me:{...me,peerId:p.id}})});
    hostConn.on("data",data=>handle(data,cur?.ownerId));
    hostConn.on("close",()=>{setConn("off","انقطع الاتصال: غادر المضيف أو أغلق التطبيق. رسائلك محفوظة هنا، وسيعود الاتصال عند رجوعه وإعادة فتح السيرفر.");toast("انقطع اتصال المضيف")});
    hostConn.on("error",()=>setConn("off","تعذّر الوصول للمضيف."));
  });
}
function broadcastPresence(){send({t:"presence",members:memberList()});renderMembers();renderVoiceChannels()}

function handle(data,fromId,conn){
  if(!data||!data.t)return;
  // Host relay: guests' packets are rebroadcast (except targeted ones)
  if(isHost&&fromId&&fromId!==me.id&&!["hello","relay-to"].includes(data.t)){
    if(data.t==="chat"&&cur.muted?.[fromId]){sendTo(fromId,{t:"toast",text:"أنت مكتوم من المشرفين"});return}
    for(const [id,c] of guestConns)if(id!==fromId)try{c.send(data)}catch{}
  }
  switch(data.t){
    case "hello":{
      if(!isHost)return;
      const g=data.me; guestConns.set(g.id,conn);
      members.set(g.id,{...g,role:cur.roles[g.id]||"member",voiceChan:null});
      conn.send({t:"welcome",server:snapshot(),members:memberList()});
      sysMsg("c1",`انضم ${g.name} إلى السيرفر 👋`); sndJoin();
      send({t:"presence",members:memberList()}); renderMembers(); renderVoiceChannels();
      break}
    case "welcome":{
      const keep=cur; Object.assign(cur,data.server); cur.demo=false;
      if(!servers.some(s=>s.code===cur.code))servers.push(cur);
      members=new Map(data.members.map(m=>[m.id,m]));
      if(!members.has(me.id))members.set(me.id,{...me,role:cur.roles[me.id]||"member",voiceChan:null});
      setConn("on",usingWorker?"متصل عبر Cloudflare ☁️ الشات يعمل حتى لو غادر المضيف.":""); saveServers(); renderAll(); toast("أهلاً بك في "+cur.name); sndJoin();
      break}
    case "relay-to":{ if(isHost)sendTo(data.to,data.inner); break }
    case "presence":{
      const oldVoice=new Map([...members.values()].map(m=>[m.id,m.voiceChan]));
      members=new Map(data.members.map(m=>[m.id,m]));
      if(!members.has(me.id))members.set(me.id,{...me,role:myRole(),voiceChan:inVoice,peerId:peer?.id});
      renderMembers(); renderVoiceChannels(); renderVoiceStage();
      break}
    case "chat":{
      const m=data.m;
      if(m.chan.startsWith("dm:")){
        const other=m.chan.slice(3).split("|").find(x=>x!==me.id);
        pushMessage({...m,chan:"dm:"+other},false);
        if(m.authorId!==me.id&&curChan!=="dm:"+other)toast("رسالة خاصة من "+m.authorName);
      }else{
        pushMessage(m,false);
        if(m.authorId!==me.id){sndMsg();if(m.chan!==curChan)markUnread(m.chan)}
      }
      break}
    case "typing":{ if(data.from!==me.id){typingUsers.set(data.from,{name:data.name,chan:data.chan,until:Date.now()+2600});renderTyping()} break }
    case "reaction":{ const list=cur.messages[data.chan]||[];const m=list.find(x=>x.id===data.msgId);if(m){m.reactions=m.reactions||{};const a=m.reactions[data.emoji]=m.reactions[data.emoji]||[];const i=a.indexOf(data.from);i>=0?a.splice(i,1):a.push(data.from);saveServers();if(data.chan===curChan)renderMessages()} break }
    case "pin":{ const m=(cur.messages[data.chan]||[]).find(x=>x.id===data.msgId);if(m){m.pinned=data.pinned;saveServers();if(data.chan===curChan)renderMessages()} break }
    case "poll-vote":{ const m=(cur.messages[data.chan]||[]).find(x=>x.id===data.msgId);if(m&&m.poll){m.poll.votes=m.poll.votes||{};m.poll.votes[data.from]=data.opt;saveServers();if(data.chan===curChan)renderMessages()} break }
    case "note":{ if(!cur.notes.some(n=>n.id===data.note.id)){cur.notes.unshift(data.note);saveServers();if(!$("#modal").classList.contains("hidden"))showNotes()} break }
    case "note-del":{ cur.notes=cur.notes.filter(n=>n.id!==data.id);saveServers();if(!$("#modal").classList.contains("hidden"))showNotes(); break }
    case "focus":{ startFocus(data.minutes,data.by,false); break }
    case "channel-add":{ if(!cur.channels.some(c=>c.id===data.chan.id)){cur.channels.push(data.chan);cur.messages[data.chan.id]=cur.messages[data.chan.id]||[];saveServers();renderChannels()} break }
    case "role":{ cur.roles[data.id]=data.role;const m=members.get(data.id);if(m)m.role=data.role;saveServers();renderMembers();break }
    case "mute":{ cur.muted=cur.muted||{};cur.muted[data.id]=data.muted;saveServers();toast(data.id===me.id?(data.muted?"تم كتمك من المشرفين":"تم فك كتمك"):"");break }
    case "kick":{ if(data.id===me.id){toast("تم طردك من السيرفر");setConn("off","تم طردك من هذا السيرفر.");destroyPeer()} break }
    case "toast":{ toast(data.text); break }
    case "error":{ if(data.text==="no-server")setConn("off","ما لقينا سيرفر بهذا الكود."); break }
    case "voice-state":{ const m=members.get(data.from);if(m){m.voiceChan=data.chan;m.micOn=data.micOn;m.camOn=data.camOn;renderVoiceChannels();renderVoiceStage();if(data.sfuSession)m.sfuSession=data.sfuSession;if(sfuMode&&data.chan===inVoice&&data.sfuSession)subscribeSFU(data.from,data.sfuSession);else maybeCall(data.from)} break }
  }
}
const unread=new Set();
function markUnread(chan){unread.add(chan);renderChannels()}

/* ---------- Demo mode (local exploration, simulated members) ---------- */
const DEMO_BOTS=[{id:"bot1",name:"سارة",color:COLORS[4],status:"تلعب 🎮",presence:"on",role:"mod"},{id:"bot2",name:"يوسف",color:COLORS[1],status:"متصل",presence:"on",role:"member"},{id:"bot3",name:"نور",color:COLORS[2],status:"بعيد",presence:"away",role:"member"}];
function startDemo(){
  cur=newServer("Legacy — تجربة",true); cur.code="DEMO01";
  members=new Map([[me.id,{...me,role:"owner",voiceChan:null}],...DEMO_BOTS.map(b=>[b.id,{...b,voiceChan:b.id==="bot1"?"v1":null}])]);
  const seed=(chan,bot,text,mins)=>cur.messages[chan].push({id:uid(),chan,authorId:bot.id,authorName:bot.name,authorColor:bot.color,text,ts:Date.now()-mins*60000,reactions:{}});
  seed("c1",DEMO_BOTS[0],"أهلاً في Legacy Talk! هذي تجربة محلية، جرّب الشات والقنوات والمكالمات براحتك 👋",30);
  seed("c1",DEMO_BOTS[1],"جرّب الاستطلاع 📊 والسبورة 🗒️ وغرفة التركيز ⏱️ من فوق",25);
  seed("c1",DEMO_BOTS[0],"ولما تنشئ سيرفر حقيقي يطلع لك كود دعوة ترسله لأصدقائك",20);
  seed("c2",DEMO_BOTS[1],"مين جاهز نلعب الليلة؟ 🎮",60);
  cur.notes=[{id:uid(),text:"أفكار السيرفر: بطولة أسبوعية + قناة للدراسة",by:"سارة",ts:Date.now()-3600000}];
  if(!servers.some(s=>s.code===cur.code))servers.push(cur);
  isHost=true; setConn("on","وضع التجربة المحلية: الأعضاء هنا محاكاة للاستكشاف. أنشئ سيرفراً حقيقياً لدعوة أصدقائك.");
  saveServers(); enterServer();
}
const BOT_REPLIES=["تمام! 🔥","ههههه 😂","موافقك الرأي","يلا نبدأ؟ 🎮","حلووو","أنا موجود بالصوتي، تعال 🎙️"];
function demoReceive(obj){
  if(obj.t==="chat"&&!obj.m.chan.startsWith("dm:")){
    setTimeout(()=>{const b=DEMO_BOTS[Math.floor(Math.random()*2)];typingUsers.set(b.id,{name:b.name,chan:obj.m.chan,until:Date.now()+1600});renderTyping();
      setTimeout(()=>pushMessage({id:uid(),chan:obj.m.chan,authorId:b.id,authorName:b.name,authorColor:b.color,text:BOT_REPLIES[Math.floor(Math.random()*BOT_REPLIES.length)],ts:Date.now(),reactions:{}},false),1500)},700);
  }
  if(obj.t==="chat"&&obj.m.chan.startsWith("dm:")){
    const other=obj.m.chan.slice(3);const b=DEMO_BOTS.find(x=>x.id===other);
    if(b)setTimeout(()=>pushMessage({id:uid(),chan:obj.m.chan,authorId:b.id,authorName:b.name,authorColor:b.color,text:"وصلتني رسالتك! (محاكاة)",ts:Date.now(),reactions:{}},false),1200);
  }
}

/* ---------- Rendering ---------- */
function renderRail(){
  $("#rail-servers").innerHTML=servers.map(s=>`<button class="rail-btn server ${cur&&s.code===cur.code?"active":""}" data-code="${s.code}" style="background:${esc(s.color)}" title="${esc(s.name)}">${esc(s.name.trim()[0]||"L")}</button>`).join("");
  $$("#rail-servers .server").forEach(b=>b.onclick=()=>openSavedServer(b.dataset.code));
}
function renderChannels(){
  if(!cur)return;
  $("#server-name").textContent=cur.name; $("#invite-code").textContent=cur.code;
  const tc=cur.channels.filter(c=>c.type==="text"), vc=cur.channels.filter(c=>c.type==="voice");
  $("#text-channels").innerHTML=tc.map(c=>`<button class="chan ${curChan===c.id?"active":""}" data-id="${c.id}"><span>#</span>${esc(c.name)}${unread.has(c.id)?'<span class="badge">!</span>':""}</button>`).join("");
  $$("#text-channels .chan").forEach(b=>b.onclick=()=>selectChannel(b.dataset.id));
  $("#voice-channels").innerHTML=vc.map(c=>{
    const inC=memberList().filter(m=>m.voiceChan===c.id);
    return `<button class="chan ${inVoice===c.id?"active":""}" data-id="${c.id}"><span>🔊</span>${esc(c.name)}${inC.length?`<span class="badge" style="background:var(--accent);color:#06251d">${inC.length}</span>`:""}</button>
    ${inC.length?`<div class="voice-members">${inC.map(m=>`<span>${m.micOn===false?"🔇":"🎙️"} ${esc(m.name)}${m.camOn?" 📷":""}</span>`).join("")}</div>`:""}`;
  }).join("");
  $$("#voice-channels .chan").forEach(b=>b.onclick=()=>inVoice===b.dataset.id?leaveVoice():joinVoice(b.dataset.id));
}
function renderMembers(){
  const list=memberList().sort((a,b)=>({owner:0,mod:1,member:2}[a.role]-{owner:0,mod:1,member:2}[b.role]));
  $("#member-count").textContent=list.length?`(${list.length})`:"";
  $("#members").innerHTML=list.map(m=>`<button class="member" data-id="${m.id}">${avatarHTML(m,`<span class="presence ${m.presence==="away"?"away":m.presence==="off"?"off":""}"></span>`)}
    <span class="member-meta"><b>${esc(m.name)}${m.id===me.id?" (أنت)":""}</b><small>${esc(m.status||"متصل")}${m.voiceChan?" • في الصوتي 🔊":""}</small></span>
    <span class="role-tag ${m.role==="mod"?"mod":m.role==="member"?"member-r":""}">${roleName(m.role)}</span></button>`).join("");
  $$("#members .member").forEach(b=>b.onclick=()=>memberMenu(b.dataset.id));
}
function chanName(id){
  if(id?.startsWith("dm:")){const m=members.get(id.slice(3));return m?"💬 "+m.name:"رسالة خاصة"}
  return cur?.channels.find(c=>c.id===id)?.name||"عام";
}
function selectChannel(id){
  curChan=id; unread.delete(id);
  const ch=cur.channels.find(c=>c.id===id);
  $("#chan-icon").textContent=id.startsWith("dm:")?"💬":"#";
  $("#chan-name").textContent=chanName(id).replace(/^💬 /,"");
  $("#chan-topic").textContent=ch?.topic||(id.startsWith("dm:")?"رسالة خاصة داخل السيرفر":"");
  $("#input").placeholder=`اكتب في ${chanName(id)}…`;
  renderChannels(); renderMessages(true); $("#sidebar").classList.remove("open");
}
function renderMessages(scroll=false){
  const box=$("#messages"); if(!cur||!curChan)return;
  let list=(cur.messages[curChan]||[]).slice();
  if(searchQ)list=list.filter(m=>(m.text||"").includes(searchQ)||(m.authorName||"").includes(searchQ));
  if(!list.length){box.innerHTML=`<div class="empty"><div class="big">🌱</div><h3>بداية ${esc(chanName(curChan))}</h3><p>${searchQ?"لا نتائج لبحثك.":"لا رسائل بعد — اكتب أول رسالة وافتح السالفة!"}</p></div>`;return}
  let html="",lastDay="";
  for(const m of list){
    const day=fmtDay(m.ts);
    if(day!==lastDay){html+=`<div class="day-sep">— ${day} —</div>`;lastDay=day}
    if(m.sys){html+=`<div class="sys-msg">${esc(m.text)}</div>`;continue}
    const reactions=Object.entries(m.reactions||{}).filter(([,a])=>a.length).map(([e,a])=>`<button class="reaction ${a.includes(me.id)?"mine":""}" data-react="${e}" data-id="${m.id}">${e} ${a.length}</button>`).join("");
    let pollHtml="";
    if(m.poll){
      const votes=m.poll.votes||{},total=Object.keys(votes).length;
      pollHtml=`<div class="poll"><h4>📊 ${esc(m.poll.q)}</h4>${m.poll.options.map((o,i)=>{
        const n=Object.values(votes).filter(v=>v===i).length,pct=total?Math.round(n/total*100):0;
        return `<button class="poll-opt" data-poll="${m.id}" data-opt="${i}"><span class="fill" style="width:${pct}%"></span><span><span>${votes[me.id]===i?"✅ ":""}${esc(o)}</span><b>${pct}% (${n})</b></span></button>`}).join("")}<small class="muted">${total} صوت</small></div>`;
    }
    html+=`<article class="msg" data-id="${m.id}">
      ${avatarHTML({name:m.authorName,color:m.authorColor})}
      <div class="msg-body">
        <div class="msg-head"><b>${esc(m.authorName)}</b><time>${fmtTime(m.ts)}</time>${m.pinned?'<span title="مثبتة">📌</span>':""}</div>
        ${m.replyTo?`<div class="reply-ref">↩ ${esc(m.replyTo.authorName)}: ${esc(m.replyTo.text.slice(0,80))}</div>`:""}
        ${m.text?`<div class="msg-text">${linkify(m.text)}</div>`:""}
        ${m.image?`<img class="attachment" src="${m.image}" alt="صورة مرفقة">`:""}
        ${pollHtml}
        ${reactions?`<div class="reactions">${reactions}</div>`:""}
      </div>
      <div class="msg-actions">
        <button data-act="react" data-id="${m.id}" title="تفاعل">❤️</button>
        <button data-act="reply" data-id="${m.id}" title="رد">↩️</button>
        <button data-act="pin" data-id="${m.id}" title="تثبيت">📌</button>
      </div></article>`;
  }
  box.innerHTML=html;
  box.querySelectorAll("[data-act]").forEach(b=>b.onclick=()=>msgAction(b.dataset.act,b.dataset.id));
  box.querySelectorAll("[data-react]").forEach(b=>b.onclick=()=>toggleReaction(b.dataset.id,b.dataset.react));
  box.querySelectorAll("[data-poll]").forEach(b=>b.onclick=()=>votePoll(b.dataset.poll,+b.dataset.opt));
  box.querySelectorAll("img.attachment").forEach(img=>img.onclick=()=>showModal(`<img src="${img.src}" style="width:100%;border-radius:16px" alt="صورة"><div class="row" style="margin-top:14px"><button class="ghost" onclick="closeModal()">إغلاق</button></div>`));
  if(scroll)box.scrollTop=box.scrollHeight;
}
function findMsg(id){return (cur.messages[curChan]||[]).find(m=>m.id===id)}
function msgAction(act,id){
  const m=findMsg(id); if(!m)return;
  if(act==="react")toggleReaction(id,"❤️");
  if(act==="reply"){replyTo={id:m.id,authorName:m.authorName,text:m.text||"صورة"};renderReplyBar();$("#input").focus()}
  if(act==="pin"){if(!canMod()&&m.authorId!==me.id)return toast("التثبيت للمالك والمشرفين");m.pinned=!m.pinned;saveServers();renderMessages();send({t:"pin",chan:curChan,msgId:id,pinned:m.pinned});toast(m.pinned?"تم التثبيت 📌":"أُلغي التثبيت")}
}
function toggleReaction(id,emoji){
  const m=findMsg(id); if(!m)return;
  m.reactions=m.reactions||{}; const a=m.reactions[emoji]=m.reactions[emoji]||[];
  const i=a.indexOf(me.id); i>=0?a.splice(i,1):a.push(me.id);
  saveServers(); renderMessages(); send({t:"reaction",chan:curChan,msgId:id,emoji,from:me.id});
}
function votePoll(id,opt){
  const m=findMsg(id); if(!m?.poll)return;
  m.poll.votes=m.poll.votes||{}; m.poll.votes[me.id]=opt;
  saveServers(); renderMessages(); send({t:"poll-vote",chan:curChan,msgId:id,opt,from:me.id});
}
function renderReplyBar(){
  const b=$("#reply-bar");
  if(!replyTo){b.classList.add("hidden");return}
  b.innerHTML=`<span>↩ الرد على <b>${esc(replyTo.authorName)}</b>: ${esc(replyTo.text.slice(0,70))}</span><button id="reply-x" aria-label="إلغاء الرد">✕</button>`;
  b.classList.remove("hidden"); $("#reply-x").onclick=()=>{replyTo=null;renderReplyBar()};
}
function renderTyping(){
  const now=Date.now();
  const names=[...typingUsers.entries()].filter(([,v])=>v.until>now&&v.chan===curChan).map(([,v])=>v.name);
  const el=$("#typing");
  el.textContent=names.length?`${names.join("، ")} يكتب الآن…`:"";
  el.classList.toggle("hidden",!names.length);
}
setInterval(renderTyping,900);
function renderMe(){
  $("#me-name").textContent=me.name||"ضيف"; $("#me-status").textContent=me.status||"متصل";
  const a=$("#me-avatar"); a.textContent=(me.name||"؟")[0]; a.style.background=me.color;
  $("#btn-mic").classList.toggle("off",!micOn); $("#btn-mic").textContent=micOn?"🎙️":"🔇";
  $("#btn-cam").classList.toggle("off",!camOn);
  $("#vc-mic").classList.toggle("off",!micOn); $("#vc-mic").textContent=micOn?"🎙️":"🔇";
  $("#vc-cam").classList.toggle("off",!camOn);
  $("#vc-deafen").classList.toggle("off",settings.deafen);
}
function renderAll(){renderRail();renderChannels();renderMembers();renderMe();if(curChan)selectChannel(curChan);renderVoiceStage()}
function enterServer(){
  $("#welcome").classList.add("hidden");
  curChan=cur.channels.find(c=>c.type==="text")?.id||"c1";
  renderAll();
}

/* ---------- Voice / video mesh ---------- */
async function getMedia(withVideo){
  const constraints={audio:settings.micId?{deviceId:{exact:settings.micId}}:true,
    video:withVideo?(settings.camId?{deviceId:{exact:settings.camId},width:{ideal:640}}:{width:{ideal:640}}):false};
  return navigator.mediaDevices.getUserMedia(constraints);
}
async function joinVoice(chanId){
  if(inVoice===chanId)return;
  if(inVoice)leaveVoice(true);
  try{
    localStream=await getMedia(camOn&&!settings.lightMode);
  }catch(e){
    toast("ما قدرنا نوصل للميكروفون — اسمح للمتصفح وحاول مجدداً"); return;
  }
  inVoice=chanId; micOn=true;
  sfuMode=false;
  if(usingWorker&&RTC_WORKER){try{await publishSFU();sfuMode=true}catch(e){console.warn("SFU publish failed, mesh fallback",e);sfuMode=false}}
  const m=members.get(me.id); if(m){m.voiceChan=chanId;m.micOn=true;m.camOn=camOn}
  send({t:"voice-state",from:me.id,chan:chanId,micOn,camOn,sfuSession:sfuPub?.sessionId||null});
  const mm=members.get(me.id); if(mm)mm.sfuSession=sfuPub?.sessionId||null;
  sndJoin(); renderChannels(); renderVoiceStage(); renderMe();
  for(const other of memberList()){if(sfuMode&&other.voiceChan===chanId&&other.sfuSession)subscribeSFU(other.id,other.sfuSession);else maybeCall(other.id)}
  toast("دخلت "+chanName(chanId)+" 🔊");
}
function maybeCall(otherId){
  if(!inVoice||otherId===me.id||mediaCalls.has(otherId)||isDemo())return;
  const other=members.get(otherId);
  if(!other||other.voiceChan!==inVoice||!other.peerId||!peer||!localStream)return;
  // Deterministic caller to avoid double calls: smaller id calls
  if(me.id>otherId)return;
  const call=peer.call(other.peerId,localStream,{metadata:{fromId:me.id,chan:inVoice}});
  if(call)wireCall(otherId,call);
}
function wireCall(otherId,call){
  if(mediaCalls.has(otherId)){try{call.close()}catch{}return}
  mediaCalls.set(otherId,call);
  call.on("stream",stream=>{
    const tile=document.querySelector(`.tile[data-id="${otherId}"]`);
    if(tile){let v=tile.querySelector("video");if(!v){v=document.createElement("video");v.autoplay=true;v.playsInline=true;tile.prepend(v)}v.srcObject=stream;v.muted=settings.deafen;tile.querySelector(".tile-avatar")?.classList.toggle("hidden",stream.getVideoTracks().some(t=>t.enabled))}
    watchLevel("r:"+otherId,stream,otherId);
    updateQuality();
  });
  call.on("close",()=>{mediaCalls.delete(otherId);renderVoiceStage()});
  call.on("error",()=>{mediaCalls.delete(otherId)});
}
function leaveVoice(silent=false){
  if(!inVoice&&!localStream)return;
  for(const c of mediaCalls.values())try{c.close()}catch{}
  mediaCalls.clear();
  sfuPub?.pc?.close(); sfuPub=null;
  for(const sub of sfuSubs.values())sub.pc?.close(); sfuSubs.clear(); sfuMode=false;
  localStream?.getTracks().forEach(t=>t.stop()); localStream=null;
  screenStream?.getTracks().forEach(t=>t.stop()); screenStream=null;
  const was=inVoice; inVoice=null; camOn=false;
  const m=members.get(me.id); if(m){m.voiceChan=null;m.camOn=false}
  if(was&&!silent){send({t:"voice-state",from:me.id,chan:null,micOn,camOn:false});sndLeave()}
  renderChannels(); renderVoiceStage(); renderMe();
}
function renderVoiceStage(){
  const stage=$("#voice-stage");
  const inC=inVoice?memberList().filter(m=>m.voiceChan===inVoice):[];
  if(!inVoice||!inC.length){stage.classList.add("hidden");return}
  stage.classList.remove("hidden");
  $("#voice-label").textContent="🔊 "+chanName(inVoice);
  const grid=$("#voice-grid");
  const existing=new Map([...grid.children].map(el=>[el.dataset.id,el]));
  grid.innerHTML="";
  for(const m of inC){
    let tile=existing.get(m.id);
    if(!tile){
      tile=document.createElement("div");tile.className="tile";tile.dataset.id=m.id;
      tile.innerHTML=`<div class="tile-avatar" style="background:${esc(m.color)}">${esc((m.name||"؟")[0])}</div><span class="tile-name">${esc(m.name)}${m.id===me.id?" (أنت)":""}</span>`;
      if(m.id===me.id&&localStream){const v=document.createElement("video");v.autoplay=true;v.playsInline=true;v.muted=true;v.srcObject=localStream;tile.prepend(v);tile.querySelector(".tile-avatar").classList.toggle("hidden",camOn)}
    }
    tile.querySelector(".tile-name").textContent=`${m.micOn===false?"🔇 ":""}${m.name}${m.id===me.id?" (أنت)":""}`;
    grid.appendChild(tile);
  }
  updateQuality();
}
function updateQuality(){
  const n=mediaCalls.size;
  $("#voice-quality").textContent=inVoice?(isDemo()?"تجربة محلية":sfuMode?"متصل عبر Cloudflare SFU ☁️":n?`متصل بـ ${n} • Mesh`:"بانتظار انضمام الآخرين…"):"";
}
function watchLevel(key,stream,memberId){
  try{
    audioCtx=audioCtx||new (window.AudioContext||window.webkitAudioContext)();
    const src=audioCtx.createMediaStreamSource(stream),an=audioCtx.createAnalyser();
    an.fftSize=256; src.connect(an);
    analysers.set(key,{an,data:new Uint8Array(an.frequencyBinCount),memberId});
  }catch{}
}
setInterval(()=>{
  for(const {an,data,memberId} of analysers.values()){
    an.getByteFrequencyData(data);
    const avg=data.reduce((a,b)=>a+b,0)/data.length;
    document.querySelector(`.tile[data-id="${memberId}"]`)?.classList.toggle("speaking",avg>14);
  }
},180);
async function toggleMic(){
  micOn=!micOn;
  localStream?.getAudioTracks().forEach(t=>t.enabled=micOn);
  const m=members.get(me.id); if(m)m.micOn=micOn;
  if(inVoice)send({t:"voice-state",from:me.id,chan:inVoice,micOn,camOn});
  renderMe(); renderVoiceChannels(); toast(micOn?"الميكروفون شغال 🎙️":"تم الكتم 🔇");
}
async function toggleCam(){
  if(settings.lightMode&&!camOn)return toast("الوضع الخفيف شغال: صوت فقط. أطفئه من الإعدادات للكاميرا.");
  camOn=!camOn;
  if(inVoice&&localStream){
    if(camOn&&!localStream.getVideoTracks().length){
      try{const vs=await getMedia(true);vs.getVideoTracks().forEach(t=>localStream.addTrack(t));
        for(const c of mediaCalls.values()){const sender=c.peerConnection?.getSenders().find(s=>s.track?.kind==="video");if(sender)sender.replaceTrack(localStream.getVideoTracks()[0]);else c.peerConnection?.addTrack(localStream.getVideoTracks()[0],localStream)}
      }catch{camOn=false;toast("تعذّر تشغيل الكاميرا")}
    }
    localStream.getVideoTracks().forEach(t=>t.enabled=camOn);
    const m=members.get(me.id); if(m)m.camOn=camOn;
    send({t:"voice-state",from:me.id,chan:inVoice,micOn,camOn});
    const tile=document.querySelector(`.tile[data-id="${me.id}"]`);
    if(tile){let v=tile.querySelector("video");if(!v){v=document.createElement("video");v.autoplay=true;v.playsInline=true;v.muted=true;tile.prepend(v)}v.srcObject=localStream;tile.querySelector(".tile-avatar")?.classList.toggle("hidden",camOn)}
  }
  renderMe(); renderVoiceChannels();
}
async function shareScreen(){
  if(!inVoice)return toast("ادخل قناة صوتية أولاً");
  if(!navigator.mediaDevices.getDisplayMedia)return toast("مشاركة الشاشة غير مدعومة على هذا الجهاز/المتصفح");
  try{
    screenStream=await navigator.mediaDevices.getDisplayMedia({video:true});
    const track=screenStream.getVideoTracks()[0];
    for(const c of mediaCalls.values()){const s=c.peerConnection?.getSenders().find(x=>x.track?.kind==="video");if(s)s.replaceTrack(track);else c.peerConnection?.addTrack(track,localStream)}
    const tile=document.querySelector(`.tile[data-id="${me.id}"] video`); if(tile)tile.srcObject=screenStream;
    track.onended=()=>{const t=document.querySelector(`.tile[data-id="${me.id}"] video`);if(t)t.srcObject=localStream};
    toast("تشارك شاشتك 🖥️");
  }catch{toast("أُلغيت مشاركة الشاشة")}
}
function toggleDeafen(){
  settings.deafen=!settings.deafen; saveSettings();
  $$("#voice-grid video").forEach(v=>{if(!v.muted||v.srcObject!==localStream)v.muted=settings.deafen});
  renderMe(); toast(settings.deafen?"إصمات: ما تسمع أحد 🎧":"رجع الصوت 🔊");
}


/* ---------- Cloudflare Realtime SFU voice ---------- */
async function iceServers(){
  try{const r=await fetch(RTC_WORKER+"/ice",{method:"POST"});const d=await r.json();if(d.iceServers)return d.iceServers}catch{}
  return [{urls:["stun:stun.cloudflare.com:3478"]}];
}
async function sfuApi(path,method,body){
  const r=await fetch(RTC_WORKER+path,{method,headers:{"Content-Type":"application/json"},body:body?JSON.stringify(body):undefined});
  const d=await r.json().catch(()=>({}));
  if(!r.ok)throw new Error("SFU "+r.status+" "+JSON.stringify(d).slice(0,160));
  return d;
}
async function waitIce(pc){if(pc.iceGatheringState==="complete")return;await new Promise(res=>{const t=setTimeout(res,2500);pc.addEventListener("icecandidate",e=>{if(!e.candidate){clearTimeout(t);res()}})})}
async function publishSFU(){
  const pc=new RTCPeerConnection({iceServers:await iceServers(),bundlePolicy:"max-bundle"});
  const tracks=[];
  for(const track of localStream.getTracks()){
    const tr=pc.addTransceiver(track,{direction:"sendonly"});
    tracks.push({tr,name:track.kind==="audio"?"mic":"camera"});
  }
  const offer=await pc.createOffer(); await pc.setLocalDescription(offer); await waitIce(pc);
  const sess=await sfuApi("/sfu/session","POST",{});
  const sessionId=sess.sessionId; if(!sessionId)throw new Error("no sessionId");
  const res=await sfuApi(`/sfu/session/${sessionId}/tracks`,"POST",{
    sessionDescription:{type:"offer",sdp:pc.localDescription.sdp},
    tracks:tracks.map(t=>({location:"local",mid:t.tr.mid,trackName:t.name}))});
  if(res.sessionDescription)await pc.setRemoteDescription(res.sessionDescription);
  sfuPub={pc,sessionId};
  return sessionId;
}
async function subscribeSFU(memberId,pubSession){
  if(!inVoice||memberId===me.id||sfuSubs.has(memberId))return;
  const pc=new RTCPeerConnection({iceServers:await iceServers(),bundlePolicy:"max-bundle"});
  const sub={pc,sessionId:null}; sfuSubs.set(memberId,sub);
  const remoteStream=new MediaStream();
  pc.ontrack=e=>{
    remoteStream.addTrack(e.track);
    const tile=document.querySelector(`.tile[data-id="${memberId}"]`);
    if(tile){let v=tile.querySelector("video");if(!v){v=document.createElement("video");v.autoplay=true;v.playsInline=true;tile.prepend(v)}v.srcObject=remoteStream;v.muted=settings.deafen;
      tile.querySelector(".tile-avatar")?.classList.toggle("hidden",remoteStream.getVideoTracks().length>0)}
    watchLevel("sfu:"+memberId,remoteStream,memberId); updateQuality();
  };
  try{
    const sess=await sfuApi("/sfu/session","POST",{}); sub.sessionId=sess.sessionId;
    const res=await sfuApi(`/sfu/session/${sub.sessionId}/tracks`,"POST",{tracks:[
      {location:"remote",sessionId:pubSession,trackName:"mic"},
      {location:"remote",sessionId:pubSession,trackName:"camera"}]});
    if(res.sessionDescription){
      await pc.setRemoteDescription(res.sessionDescription);
      const ans=await pc.createAnswer(); await pc.setLocalDescription(ans); await waitIce(pc);
      await sfuApi(`/sfu/session/${sub.sessionId}/renegotiate`,"PUT",{sessionDescription:{type:"answer",sdp:pc.localDescription.sdp}});
    }
  }catch(e){console.warn("SFU subscribe failed",memberId,e);sfuSubs.delete(memberId);pc.close()}
}

/* ---------- Modals & features ---------- */
function showModal(html){$("#modal-card").innerHTML=html;$("#modal").classList.remove("hidden")}
function closeModal(){$("#modal").classList.add("hidden")}
window.closeModal=closeModal;
$("#modal").addEventListener("click",e=>{if(e.target.id==="modal")closeModal()});

function createServerFlow(){
  showModal(`<h2>إنشاء سيرفر</h2><p class="muted">يطلع لك كود دعوة ترسله لأصدقائك. السيرفر يعيش على Cloudflare، فيشتغل الشات حتى لو سكّرت التطبيق.</p>
  <label>اسم السيرفر<input id="ns-name" maxlength="40" placeholder="مثال: Legacy 🎮"></label>
  <div class="row" style="margin-top:18px"><button class="ghost" onclick="closeModal()">إلغاء</button><button class="primary" id="ns-go">إنشاء</button></div>`);
  $("#ns-go").onclick=()=>{
    destroyPeer();
    cur=newServer($("#ns-name").value.trim()||"سيرفر Legacy");
    members=new Map([[me.id,{...me,role:"owner",voiceChan:null}]]);
    servers.push(cur); saveServers(); closeModal(); enterServer(); hostServer();
    sysMsg("c1",`أُنشئ السيرفر 🎉 كود الدعوة: ${cur.code}`);
  };
}
function joinFlow(prefill=""){
  showModal(`<h2>الانضمام بكود</h2><p class="muted">الصق كود الدعوة من صاحب السيرفر وادخل فوراً.</p>
  <label>الكود<input id="jn-code" maxlength="12" placeholder="ABC123" value="${esc(prefill)}" style="text-transform:uppercase;letter-spacing:3px;text-align:center;font-size:22px"></label>
  <div class="row" style="margin-top:18px"><button class="ghost" onclick="closeModal()">إلغاء</button><button class="primary" id="jn-go">انضمام</button></div>`);
  $("#jn-go").onclick=()=>{
    const code=$("#jn-code").value.trim().toUpperCase(); if(code.length<4)return toast("الكود قصير");
    destroyPeer();
    cur=servers.find(s=>s.code===code)||{code,name:"جارٍ الاتصال…",color:COLORS[1],channels:[{id:"c1",name:"عام",type:"text"}],messages:{c1:[]},notes:[],roles:{},muted:{}};
    members=new Map([[me.id,{...me,role:"member",voiceChan:null}]]);
    closeModal(); enterServer(); joinServer(code);
  };
}
function openSavedServer(code){
  const s=servers.find(x=>x.code===code); if(!s)return;
  destroyPeer(); cur=s;
  members=new Map([[me.id,{...me,role:cur.roles[me.id]||(cur.ownerId===me.id?"owner":"member"),voiceChan:null}]]);
  if(cur.demo){DEMO_BOTS.forEach(b=>members.set(b.id,{...b,voiceChan:b.id==="bot1"?"v1":null}));isHost=true;setConn("on","وضع التجربة المحلية.");enterServer();return}
  enterServer();
  if(cur.ownerId===me.id)hostServer(); else joinServer(code);
}
function memberMenu(id){
  const m=members.get(id); if(!m)return;
  const mine=id===me.id;
  showModal(`<div style="text-align:center">${avatarHTML(m)}<h2 style="margin-top:10px">${esc(m.name)}</h2>
  <p class="muted">${roleName(m.role)} • ${esc(m.status||"متصل")}</p></div>
  <div class="welcome-actions">
  ${mine?`<button class="primary" id="mm-profile">تعديل ملفي</button>`:`<button class="primary" id="mm-dm">💬 رسالة خاصة</button>`}
  ${!mine&&canMod()&&m.role!=="owner"?`<button class="ghost" id="mm-role">${m.role==="mod"?"إزالة المشرف":"ترقية لمشرف"}</button>
  <button class="ghost" id="mm-mute">${cur.muted?.[id]?"فك الكتم":"كتم من الشات"}</button>
  <button class="danger-btn" id="mm-kick">طرد من السيرفر</button>`:""}
  <button class="ghost" onclick="closeModal()">إغلاق</button></div>`);
  if(mine)$("#mm-profile").onclick=profileFlow;
  else $("#mm-dm").onclick=()=>{closeModal();cur.messages["dm:"+id]=cur.messages["dm:"+id]||[];selectChannel("dm:"+id);$("#sidebar").classList.remove("open")};
  if($("#mm-role"))$("#mm-role").onclick=()=>{const r=m.role==="mod"?"member":"mod";cur.roles[id]=r;m.role=r;saveServers();renderMembers();send({t:"role",id,role:r});closeModal();toast("تم تحديث الدور")};
  if($("#mm-mute"))$("#mm-mute").onclick=()=>{cur.muted=cur.muted||{};cur.muted[id]=!cur.muted[id];saveServers();send({t:"mute",id,muted:cur.muted[id]});closeModal()};
  if($("#mm-kick"))$("#mm-kick").onclick=()=>{sendTo(id,{t:"kick",id});members.delete(id);guestConns.get(id)?.close();guestConns.delete(id);send({t:"presence",members:memberList()});renderMembers();closeModal();toast("تم الطرد")};
}
function profileFlow(){
  showModal(`<h2>ملفي</h2>
  <label>الاسم<input id="pf-name" maxlength="24" value="${esc(me.name)}"></label>
  <label>الحالة<input id="pf-status" maxlength="40" value="${esc(me.status)}" placeholder="مثال: ألعب 🎮"></label>
  <label>الحضور<select id="pf-presence"><option value="on">🟢 متصل</option><option value="away">🟡 بعيد</option><option value="off">⚪ مخفي</option></select></label>
  <div class="color-row">${COLORS.map(c=>`<button class="swatch ${me.color===c?"sel":""}" data-c="${c}" style="background:${c}" aria-label="لون"></button>`).join("")}</div>
  <div class="row"><button class="ghost" onclick="closeModal()">إلغاء</button><button class="primary" id="pf-save">حفظ</button></div>`);
  $("#pf-presence").value=me.presence||"on";
  let color=me.color;
  $$("#modal .swatch").forEach(b=>b.onclick=()=>{color=b.dataset.c;$$("#modal .swatch").forEach(x=>x.classList.toggle("sel",x===b))});
  $("#pf-save").onclick=()=>{
    me.name=$("#pf-name").value.trim()||me.name; me.status=$("#pf-status").value.trim(); me.presence=$("#pf-presence").value; me.color=color;
    saveMe(); const m=members.get(me.id); if(m)Object.assign(m,{name:me.name,status:me.status,presence:me.presence,color:me.color});
    renderMe(); renderMembers(); send({t:"presence",members:memberList()}); closeModal(); toast("تم الحفظ ✅");
  };
}
async function settingsFlow(){
  let devices=[]; try{devices=await navigator.mediaDevices.enumerateDevices()}catch{}
  const mics=devices.filter(d=>d.kind==="audioinput"),cams=devices.filter(d=>d.kind==="videoinput");
  const opt=(list,sel)=>`<option value="">الافتراضي</option>`+list.map((d,i)=>`<option value="${d.deviceId}" ${sel===d.deviceId?"selected":""}>${esc(d.label||("جهاز "+(i+1)))}</option>`).join("");
  showModal(`<h2>الإعدادات</h2>
  <h3>المظهر</h3><div class="theme-row">
    ${[["dark","داكن"],["midnight","ليلي"],["light","فاتح"]].map(([v,n])=>`<button class="theme-opt ${settings.theme===v?"sel":""}" data-theme="${v}">${n}</button>`).join("")}
  </div>
  <div class="switch-row"><div><b>أصوات التنبيه</b><small>رنين الرسائل والدخول والخروج</small></div><button class="switch ${settings.sounds?"on":""}" id="st-sounds" aria-label="أصوات التنبيه"></button></div>
  <div class="switch-row"><div><b>الوضع الخفيف</b><small>صوت فقط بدون كاميرا — أفضل للاتصال الضعيف وتوفير البيانات</small></div><button class="switch ${settings.lightMode?"on":""}" id="st-light" aria-label="الوضع الخفيف"></button></div>
  <label>الميكروفون<select id="st-mic">${opt(mics,settings.micId)}</select></label>
  <label>الكاميرا<select id="st-cam">${opt(cams,settings.camId)}</select></label>
  <label>حجم الخط<select id="st-font">${[15,16,18,20].map(n=>`<option ${settings.font===n?"selected":""}>${n}</option>`).join("")}</select></label>
  <h3>اختصارات</h3><p class="muted" style="line-height:2"><span class="kbd">M</span> كتم &nbsp;<span class="kbd">V</span> كاميرا &nbsp;<span class="kbd">D</span> إصمات &nbsp;<span class="kbd">Enter</span> إرسال</p>
  <div class="row" style="margin-top:16px"><button class="primary" onclick="closeModal()">تم</button></div>`);
  $$("#modal .theme-opt").forEach(b=>b.onclick=()=>{settings.theme=b.dataset.theme;saveSettings();settingsFlow()});
  $("#st-sounds").onclick=e=>{settings.sounds=!settings.sounds;saveSettings();e.target.classList.toggle("on",settings.sounds);sndMsg()};
  $("#st-light").onclick=e=>{settings.lightMode=!settings.lightMode;saveSettings();e.target.classList.toggle("on",settings.lightMode);if(settings.lightMode&&camOn)toggleCam()};
  $("#st-mic").onchange=e=>{settings.micId=e.target.value;saveSettings()};
  $("#st-cam").onchange=e=>{settings.camId=e.target.value;saveSettings()};
  $("#st-font").onchange=e=>{settings.font=+e.target.value;saveSettings()};
}
function pollFlow(){
  showModal(`<h2>استطلاع جديد 📊</h2>
  <label>السؤال<input id="pl-q" maxlength="120" placeholder="وش نلعب الليلة؟"></label>
  <label>الخيارات (كل خيار بسطر)<textarea id="pl-opts" rows="4" placeholder="ماين كرافت&#10;روبلوكس&#10;فيلم"></textarea></label>
  <div class="row" style="margin-top:16px"><button class="ghost" onclick="closeModal()">إلغاء</button><button class="primary" id="pl-go">نشر الاستطلاع</button></div>`);
  $("#pl-go").onclick=()=>{
    const q=$("#pl-q").value.trim(),options=$("#pl-opts").value.split("\n").map(s=>s.trim()).filter(Boolean).slice(0,6);
    if(!q||options.length<2)return toast("اكتب سؤالاً وخيارين على الأقل");
    pushMessage({id:uid(),chan:curChan,authorId:me.id,authorName:me.name,authorColor:me.color,text:"",ts:Date.now(),reactions:{},poll:{q,options,votes:{}}});
    closeModal();
  };
}
function showPinned(){
  const pinned=Object.values(cur.messages).flat().filter(m=>m.pinned);
  showModal(`<h2>الرسائل المثبتة 📌</h2>${pinned.length?pinned.map(m=>`<div class="note-item"><b>${esc(m.authorName)}</b> <small>${fmtTime(m.ts)} • ${esc(chanName(m.chan))}</small><div>${esc(m.text||"صورة")}</div></div>`).join(""):'<p class="muted">لا رسائل مثبتة بعد. مرّر على أي رسالة واضغط 📌</p>'}
  <div class="row"><button class="primary" onclick="closeModal()">إغلاق</button></div>`);
}
function showNotes(){
  showModal(`<h2>سبورة الملاحظات 🗒️</h2><p class="muted">ملاحظات مشتركة لكل أعضاء السيرفر.</p>
  <label>ملاحظة جديدة<textarea id="nt-text" rows="2" placeholder="اكتب فكرة أو تذكير…"></textarea></label>
  <div class="row" style="margin:12px 0 18px"><button class="primary" id="nt-add">إضافة للسبورة</button></div>
  <div>${(cur.notes||[]).map(n=>`<div class="note-item">${esc(n.text)}<br><small>${esc(n.by)} • ${fmtTime(n.ts)}</small> <button data-note-del="${n.id}" style="color:var(--danger)">حذف</button></div>`).join("")||'<p class="muted">السبورة فارغة.</p>'}</div>
  <div class="row"><button class="ghost" onclick="closeModal()">إغلاق</button></div>`);
  $("#nt-add").onclick=()=>{const t=$("#nt-text").value.trim();if(!t)return;const note={id:uid(),text:t,by:me.name,ts:Date.now()};cur.notes.unshift(note);saveServers();send({t:"note",note});showNotes()};
  $$("[data-note-del]").forEach(b=>b.onclick=()=>{cur.notes=cur.notes.filter(n=>n.id!==b.dataset.noteDel);saveServers();send({t:"note-del",id:b.dataset.noteDel});showNotes()});
}
function focusFlow(){
  showModal(`<h2>غرفة التركيز ⏱️</h2><p class="muted">مؤقّت جماعي للمذاكرة أو اللعب المركّز — يبدأ عند كل الأعضاء بنفس الوقت.</p>
  <div id="focus-time">25:00</div>
  <div class="row">${[10,25,45].map(n=>`<button class="ghost" data-focus="${n}">${n} دقيقة</button>`).join("")}</div>
  <div class="row" style="margin-top:12px"><button class="ghost" id="focus-stop">إيقاف</button><button class="primary" onclick="closeModal()">إغلاق</button></div>`);
  $$("[data-focus]").forEach(b=>b.onclick=()=>{startFocus(+b.dataset.focus,me.name,true);send({t:"focus",minutes:+b.dataset.focus,by:me.name})});
  $("#focus-stop").onclick=()=>{clearInterval(focusTimer);focusTimer=null;$("#focus-time").textContent="--:--";toast("أُوقف المؤقّت")};
  tickFocus();
}
function startFocus(minutes,by,announce){
  focusEnds=Date.now()+minutes*60000;
  clearInterval(focusTimer); focusTimer=setInterval(tickFocus,500); tickFocus();
  toast(`⏱️ بدأ تركيز ${minutes} دقيقة (${by})`); beep(740,.15);
  if(announce)sysMsg(curChan,`⏱️ بدأ ${by} جلسة تركيز ${minutes} دقيقة`);
}
function tickFocus(){
  const el=$("#focus-time"); if(!el)return;
  const left=Math.max(0,focusEnds-Date.now());
  el.textContent=focusEnds?`${String(Math.floor(left/60000)).padStart(2,"0")}:${String(Math.floor(left%60000/1000)).padStart(2,"0")}`:"25:00";
  if(focusEnds&&left<=0){clearInterval(focusTimer);focusTimer=null;focusEnds=0;beep(990,.3);setTimeout(()=>beep(990,.3),350);toast("⏰ انتهى التركيز! خذ استراحة")}
}
function addChannelFlow(type){
  showModal(`<h2>قناة ${type==="voice"?"صوتية 🔊":"نصية #"}</h2>
  <label>الاسم<input id="ac-name" maxlength="32" placeholder="${type==="voice"?"مثال: سهرة":"مثال: صور"}"></label>
  <div class="row" style="margin-top:16px"><button class="ghost" onclick="closeModal()">إلغاء</button><button class="primary" id="ac-go">إنشاء</button></div>`);
  $("#ac-go").onclick=()=>{
    const name=$("#ac-name").value.trim(); if(!name)return;
    const chan={id:uid(),name,type,topic:""};
    cur.channels.push(chan); cur.messages[chan.id]=[]; saveServers(); renderChannels();
    send({t:"channel-add",chan}); closeModal(); if(type==="text")selectChannel(chan.id);
  };
}

/* ---------- Composer ---------- */
function sendChat(text,image=null){
  if(cur.muted?.[me.id])return toast("أنت مكتوم من المشرفين");
  const isDM=curChan.startsWith("dm:");
  const m={id:uid(),chan:isDM?`dm:${[me.id,curChan.slice(3)].sort().join("|")}`:curChan,authorId:me.id,authorName:me.name,authorColor:me.color,text,ts:Date.now(),reactions:{},replyTo:replyTo?{authorName:replyTo.authorName,text:replyTo.text}:null,image};
  if(isDM){
    pushMessage({...m,chan:curChan},false);
    sendTo(curChan.slice(3),{t:"chat",m});
    if(isDemo())demoReceive({t:"chat",m:{...m,chan:curChan}});
  }else pushMessage(m,true);
  replyTo=null; renderReplyBar();
}
let typingSent=0;
$("#input").addEventListener("input",e=>{
  e.target.style.height="auto"; e.target.style.height=Math.min(140,e.target.scrollHeight)+"px";
  if(Date.now()-typingSent>1800){typingSent=Date.now();send({t:"typing",from:me.id,name:me.name,chan:curChan})}
});
$("#composer").addEventListener("submit",e=>{
  e.preventDefault();
  const t=$("#input").value.trim(); if(!t)return;
  $("#input").value=""; $("#input").style.height="auto"; sendChat(t);
});
$("#input").addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();$("#composer").requestSubmit()}});
$("#image-input").addEventListener("change",e=>{
  const f=e.target.files[0]; if(!f)return;
  if(f.size>900000)return toast("الصورة كبيرة — الحد تقريباً 900KB عشان توصل بسرعة");
  const r=new FileReader(); r.onload=()=>sendChat("",r.result); r.readAsDataURL(f); e.target.value="";
});
$("#emoji-pop").innerHTML=EMOJIS.map(e=>`<button type="button">${e}</button>`).join("");
$$("#emoji-pop button").forEach(b=>b.onclick=()=>{$("#input").value+=b.textContent;$("#input").focus()});
$("#btn-emoji").onclick=()=>$("#emoji-pop").classList.toggle("hidden");
document.addEventListener("click",e=>{if(!e.target.closest("#composer"))$("#emoji-pop").classList.add("hidden")});
$("#search").addEventListener("input",e=>{searchQ=e.target.value.trim();renderMessages()});

/* ---------- Wiring ---------- */
$("#rail-add").onclick=createServerFlow;
$("#rail-join").onclick=()=>joinFlow();
$("#rail-home").onclick=showWelcome;
$("#add-text-ch").onclick=()=>addChannelFlow("text");
$("#add-voice-ch").onclick=()=>addChannelFlow("voice");
$("#btn-settings").onclick=settingsFlow;
$("#me-chip").onclick=profileFlow;
$("#btn-mic").onclick=toggleMic; $("#vc-mic").onclick=toggleMic;
$("#btn-cam").onclick=toggleCam; $("#vc-cam").onclick=toggleCam;
$("#vc-deafen").onclick=toggleDeafen;
$("#vc-screen").onclick=shareScreen;
$("#vc-leave").onclick=()=>leaveVoice();
$("#btn-pinned").onclick=showPinned;
$("#btn-notes").onclick=showNotes;
$("#btn-focus").onclick=focusFlow;
$("#btn-poll").onclick=pollFlow;
$("#btn-menu").onclick=()=>$("#sidebar").classList.toggle("open");
$("#invite-chip").onclick=async()=>{
  const link=location.origin+location.pathname+"?join="+cur.code;
  try{await navigator.clipboard.writeText(link);toast("نُسخ رابط الدعوة 🔗")}catch{toast("الكود: "+cur.code)}
};
document.addEventListener("keydown",e=>{
  if(e.target.matches("input,textarea,select"))return;
  const k=e.key.toLowerCase();
  if(k==="m")toggleMic(); else if(k==="v")toggleCam(); else if(k==="d")toggleDeafen();
});
function showWelcome(){
  $("#welcome").classList.remove("hidden");
  $("#w-name").value=me.name;
  $("#w-colors").innerHTML=COLORS.map(c=>`<button class="swatch ${me.color===c?"sel":""}" data-c="${c}" style="background:${c}" aria-label="لون الأفاتار"></button>`).join("");
  $$("#w-colors .swatch").forEach(b=>b.onclick=()=>{me.color=b.dataset.c;saveMe();showWelcome()});
  $("#w-servers").innerHTML=servers.length?`<h3 style="text-align:start">سيرفراتك</h3>`+servers.map(s=>`<button class="ghost" style="width:100%;margin-bottom:8px;text-align:start" data-open="${s.code}">${esc(s.name)} <span class="muted">• ${s.code}</span></button>`).join(""):"";
  $$("#w-servers [data-open]").forEach(b=>b.onclick=()=>{ensureName();openSavedServer(b.dataset.open)});
}
function ensureName(){me.name=$("#w-name").value.trim()||me.name||"ضيف "+Math.floor(Math.random()*900+100);saveMe();renderMe()}
$("#w-create").onclick=()=>{ensureName();$("#welcome").classList.add("hidden");createServerFlow()};
$("#w-join").onclick=()=>{ensureName();$("#welcome").classList.add("hidden");joinFlow()};
$("#w-demo").onclick=()=>{ensureName();startDemo()};

/* ---------- Init ---------- */
applySettings(); renderMe(); renderRail();
const joinCode=new URLSearchParams(location.search).get("join");
if(joinCode){showWelcome();$("#w-join").textContent="⤵ انضم للسيرفر "+joinCode.toUpperCase();$("#w-join").onclick=()=>{ensureName();$("#welcome").classList.add("hidden");joinFlow(joinCode.toUpperCase())}}
else if(servers.length&&me.name){openSavedServer(servers[servers.length-1].code)}
else showWelcome();
window.__lt={get cur(){return cur},get members(){return members},get inVoice(){return inVoice},sendChat,joinVoice,leaveVoice,startDemo,createServerFlow,joinFlow,selectChannel,handle};
