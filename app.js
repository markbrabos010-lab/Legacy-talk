"use strict";
/* Legacy Talk — community app on Cloudflare: Durable Object rooms (chat/presence/roles,
   server-enforced) + Realtime SFU/TURN for voice/video. PeerJS mesh is only a fallback. */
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
let mediaCalls=new Map(); let sfuMode=false, sfuPub=null, sfuSubs=new Map(); // memberId -> sub {pc,sessionId,epoch,pubSession,tracks:Set,stream,retry}
let sfuToken=null, screenState="", screenMsg="", voiceEpoch=null, subAttempts=new Map(), voiceJoining=false, voiceError="", remoteStreams=new Map(); // memberId -> MediaStream (persistent across re-renders)
let wsWanted=false, wsRetryMs=1000, wsRetryTimer=null, kicked=false;
let analysers=new Map();                           // key -> {analyser,data}
let audioCtx=null, focusTimer=null, focusEnds=0;
const isDemo=()=>cur&&cur.demo;

function saveServers(){store.set("lt_servers",servers.slice(-12))}
function saveMe(){store.set("lt_me",me)}
function saveSettings(){store.set("lt_settings",settings);applySettings()}
function applySettings(){document.body.dataset.theme=settings.theme;document.documentElement.style.setProperty("--fs",settings.font+"px")}
let lastToast="",lastToastAt=0;
function toast(t){if(!t)return;const now=Date.now();if(t===lastToast&&now-lastToastAt<4000)return;lastToast=t;lastToastAt=now;const d=document.createElement("div");d.className="toast";d.textContent=t;$("#toasts").appendChild(d);setTimeout(()=>d.remove(),3600)}
function beep(f=880,d=.09,type="sine",g=.05){if(!settings.sounds)return;try{audioCtx=audioCtx||new (window.AudioContext||window.webkitAudioContext)();const o=audioCtx.createOscillator(),gn=audioCtx.createGain();o.type=type;o.frequency.value=f;gn.gain.setValueAtTime(g,audioCtx.currentTime);gn.gain.exponentialRampToValueAtTime(.0001,audioCtx.currentTime+d);o.connect(gn).connect(audioCtx.destination);o.start();o.stop(audioCtx.currentTime+d)}catch{}}
const sndMsg=()=>beep(920,.08), sndJoin=()=>{beep(660,.1);setTimeout(()=>beep(990,.12),110)}, sndLeave=()=>beep(440,.14);
function fmtTime(ts){const d=new Date(ts);return d.toLocaleTimeString("ar",{hour:"numeric",minute:"2-digit"})}
function fmtDay(ts){return new Date(ts).toLocaleDateString("ar",{weekday:"long",day:"numeric",month:"long"})}
function linkify(t){return esc(t).replace(/(https?:\/\/[^\s<]+)/g,'<a href="$1" target="_blank" rel="noopener">$1</a>')}
function avatarHTML(m,extra=""){return `<span class="avatar" style="background:${esc(m.color||COLORS[0])}">${esc((m.name||"؟").trim()[0]||"؟")}${extra}</span>`}
const ROLES={owner:{name:"مالك",rank:5},admin:{name:"مشرف عام",rank:4},chanmod:{name:"مشرف قناة",rank:3},member:{name:"عضو",rank:2},guest:{name:"ضيف",rank:1}};
const normRole=r=>r==="mod"?"admin":(ROLES[r]?r:"member");
function roleName(r){return ROLES[normRole(r)].name}
function myRole(){return normRole(members.get(me.id)?.role||(cur?.ownerId===me.id?"owner":"member"))}
function myRank(){return ROLES[myRole()].rank}
function canMod(){return myRank()>=3}              // channels / mute / kick / pin
function canAdmin(){return myRank()>=4}            // roles / server settings
function canChat(){return myRank()>=2||!!cur?.guestChat}
function canSpeak(){return myRank()>=2||!!cur?.guestSpeak}

/* ---------- Server model ---------- */
function newServer(name,demo=false){
  const code=Array.from({length:6},()=>"ABCDEFGHJKMNPQRSTUVWXYZ23456789"[Math.floor(Math.random()*31)]).join("");
  return {code,name:name||"سيرفر Legacy",color:COLORS[Math.floor(Math.random()*COLORS.length)],ownerId:me.id,demo,
    channels:[{id:"c1",name:"عام",type:"text",topic:"أهلاً بالجميع 👋"},{id:"c2",name:"ألعاب",type:"text",topic:"أخبار اللعب والسيرفرات 🎮"},{id:"c3",name:"إعلانات",type:"text",topic:"آخر المستجدات"},
      {id:"v1",name:"صوتي عام",type:"voice"},{id:"v2",name:"لعب جماعي",type:"voice"},{id:"v3",name:"تركيز ودراسة",type:"voice"}],
    messages:{c1:[],c2:[],c3:[]},notes:[],roles:{[me.id]:"owner"},muted:{},guestChat:false,guestSpeak:false,defaultRole:"member",created:Date.now()};
}
function sysMsg(chan,text){pushMessage({id:uid(),chan,sys:true,text,ts:Date.now()},false)}
function pushMessage(m,broadcast=true){
  if(!cur)return; cur.messages[m.chan]=cur.messages[m.chan]||[];
  if(cur.messages[m.chan].some(x=>x.id===m.id))return;
  cur.messages[m.chan].push(m); cur.messages[m.chan]=cur.messages[m.chan].slice(-300);
  saveServers(); if(m.chan===curChan)renderMessages(true);
  if(broadcast)send({t:"chat",m});
}
function snapshot(){return {code:cur.code,name:cur.name,color:cur.color,ownerId:cur.ownerId,channels:cur.channels,messages:cur.messages,notes:cur.notes,roles:cur.roles,muted:cur.muted,guestChat:!!cur.guestChat,guestSpeak:!!cur.guestSpeak,defaultRole:cur.defaultRole||"member"}}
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
function destroyPeer(){leaveVoice(true);wsWanted=false;clearTimeout(wsRetryTimer);if(roomWS){try{roomWS.close()}catch{}roomWS=null}usingWorker=false;sfuToken=null;if(peer){try{peer.destroy()}catch{}peer=null}guestConns.clear();hostConn=null}
function connectRoom(code,asOwner){
  wsWanted=true; kicked=false;
  return new Promise(resolve=>{
    let done=false; const finish=v=>{if(!done){done=true;resolve(v)}};
    const attempt=()=>{
      if(!wsWanted||kicked){finish(false);return}
      let ws;
      try{ws=new WebSocket(RTC_WORKER.replace("https://","wss://")+"/room/"+code)}catch{finish(false);return}
      const timer=setTimeout(()=>{try{ws.close()}catch{}},8000);
      ws.onopen=()=>{ws.send(JSON.stringify({t:"hello",me:{...me},server:asOwner?snapshot():undefined}))};
      ws.onmessage=ev=>{
        let data; try{data=JSON.parse(ev.data)}catch{return}
        if(data.t==="error"&&data.text==="no-server"){clearTimeout(timer);wsWanted=false;setConn("off","ما لقينا سيرفر بهذا الكود. تأكد من الكود أو أنشئ سيرفرك.");finish(true);return}
        if(data.t==="welcome"){
          clearTimeout(timer); roomWS=ws; usingWorker=true; wsRetryMs=1000;
          handle(data,cur?.ownerId); finish(true);
          // After a reconnect, re-announce voice so others re-subscribe to the (possibly new) session.
          if(inVoice)announceVoice();
          return;
        }
        handle(data,null);
      };
      ws.onerror=()=>{try{ws.close()}catch{}};
      ws.onclose=()=>{
        clearTimeout(timer);
        if(roomWS===ws)roomWS=null;
        if(kicked||!wsWanted){finish(false);return}
        if(!done){finish(false);return} // first attempt failed -> caller falls back to PeerJS
        setConn("wait","انقطع الاتصال بالخادم — إعادة اتصال تلقائية…");
        clearTimeout(wsRetryTimer);
        wsRetryTimer=setTimeout(attempt,wsRetryMs);
        wsRetryMs=Math.min(15000,wsRetryMs*2);
      };
    };
    attempt();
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
      Object.assign(cur,data.server); cur.demo=false;
      if(data.token)sfuToken=data.token;
      if(!servers.some(s=>s.code===cur.code))servers.push(cur);
      members=new Map(data.members.map(m=>[m.id,m]));
      if(!members.has(me.id))members.set(me.id,{...me,role:cur.roles[me.id]||"member",voiceChan:null});
      setConn("on",usingWorker?"متصل عبر Cloudflare ☁️ الشات يعمل حتى لو غادر المضيف.":""); saveServers(); renderAll(); toast("أهلاً بك في "+cur.name); sndJoin();
      break}
    case "relay-to":{ if(isHost)sendTo(data.to,data.inner); break }
    case "presence":{
      members=new Map(data.members.map(m=>[m.id,{...m,role:normRole(m.role)}]));
      if(!members.has(me.id))members.set(me.id,{...me,role:myRole(),voiceChan:inVoice,peerId:peer?.id});
      renderMembers(); renderVoiceChannels(); renderVoiceStage(); renderChannels();
      syncVoiceSubscriptions();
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
    case "channel-add":{ if(!cur.channels.some(c=>c.id===data.chan.id)){cur.channels.push(data.chan);cur.messages[data.chan.id]=cur.messages[data.chan.id]||[];saveServers();renderChannels();toast("أُنشئت قناة "+data.chan.name)} break }
    case "channel-del":{ cur.channels=cur.channels.filter(c=>c.id!==data.id); delete cur.messages[data.id];
      if(curChan===data.id)curChan=cur.channels.find(c=>c.type==="text")?.id||"c1";
      if(inVoice===data.id)leaveVoice(true);
      saveServers(); renderChannels(); selectChannel(curChan); break }
    case "channel-rename":{ const c=cur.channels.find(x=>x.id===data.id); if(c){c.name=data.name;saveServers();renderChannels()} break }
    case "server-settings":{ cur.guestChat=data.guestChat; cur.guestSpeak=data.guestSpeak; cur.defaultRole=data.defaultRole; saveServers(); renderAll(); toast("حُدّثت إعدادات السيرفر"); break }
    case "role":{ cur.roles[data.id]=normRole(data.role);const m=members.get(data.id);if(m)m.role=normRole(data.role);saveServers();renderMembers();renderChannels();if(curChan)selectChannel(curChan);if(data.id===me.id)toast("رتبتك الآن: "+roleName(data.role));break }
    case "mute":{ cur.muted=cur.muted||{};cur.muted[data.id]=data.muted;saveServers();toast(data.id===me.id?(data.muted?"تم كتمك من المشرفين":"تم فك كتمك"):"");break }
    case "kick":{ if(data.id===me.id){kicked=true;toast("تم طردك من السيرفر");setConn("off","تم طردك من هذا السيرفر.");destroyPeer()} break }
    case "token":{ if(data.token)sfuToken=data.token; break }
    case "toast":{ toast(data.text); break }
    case "error":{ if(data.text==="no-server")setConn("off","ما لقينا سيرفر بهذا الكود."); break }
    case "voice-state":{ const m=members.get(data.from);if(m){m.voiceChan=data.chan;m.micOn=data.micOn;m.camOn=data.camOn;m.sfuSession=data.sfuSession||null;m.tracks=data.tracks||[];m.epoch=data.epoch||null;
      renderVoiceChannels();renderVoiceStage();syncVoiceSubscriptions()} break }
  }
}
const unread=new Set();
function markUnread(chan){unread.add(chan);renderChannels();syncChatBadge()}
function syncChatBadge(){const b=$("#mnav-chat-badge");if(!b)return;b.textContent=unread.size>9?"9+":String(unread.size);b.classList.toggle("hidden",!unread.size)}

/* ---------- Demo mode (local exploration, simulated members) ---------- */
const DEMO_BOTS=[{id:"bot1",name:"سارة",color:COLORS[4],status:"تلعب 🎮",presence:"on",role:"admin"},{id:"bot2",name:"يوسف",color:COLORS[1],status:"متصل",presence:"on",role:"member"},{id:"bot3",name:"نور",color:COLORS[2],status:"بعيد",presence:"away",role:"member"}];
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
  $("#rail-servers").innerHTML=servers.map(s=>`<button class="rail-btn server ${cur&&s.code===cur.code?"active":""}" data-code="${s.code}" title="${esc(s.name)}" aria-label="${esc(s.name)}"><span class="rail-glyph" style="background:${esc(s.color)}">${esc(s.name.trim()[0]||"L")}</span><span class="rail-label">${esc(s.name)}<small>الكود: ${esc(s.code)}${cur&&s.code===cur.code?" • أنت هنا":""}</small></span></button>`).join("");
  $$("#rail-servers .server").forEach(b=>b.onclick=()=>openSavedServer(b.dataset.code));
}
function renderChannels(){
  if(!cur)return;
  $("#server-name").textContent=cur.name; $("#invite-code").textContent=cur.code;
  $("#add-text-ch").classList.toggle("hidden",!canMod());
  $("#add-voice-ch").classList.toggle("hidden",!canMod());
  const ss=$("#btn-server-settings"); if(ss)ss.classList.toggle("hidden",!canAdmin());
  const tc=cur.channels.filter(c=>c.type==="text"), vc=cur.channels.filter(c=>c.type==="voice");
  const manage=c=>canMod()?`<span class="chan-manage" data-manage="${c.id}" title="إدارة القناة">⚙</span>`:"";
  $("#text-channels").innerHTML=tc.map(c=>`<button class="chan ${curChan===c.id?"active":""}" data-id="${c.id}"><span>#</span>${esc(c.name)}${unread.has(c.id)?'<span class="badge">!</span>':""}${manage(c)}</button>`).join("");
  $$("#text-channels .chan").forEach(b=>b.onclick=e=>{if(e.target.dataset.manage)return channelManageFlow(e.target.dataset.manage);selectChannel(b.dataset.id)});
  $("#voice-channels").innerHTML=vc.map(c=>{
    const inC=memberList().filter(m=>m.voiceChan===c.id);
    return `<button class="chan ${inVoice===c.id?"active":""}" data-id="${c.id}"><span>🔊</span>${esc(c.name)}${inC.length?`<span class="badge" style="background:var(--accent);color:#06251d">${inC.length}</span>`:""}${manage(c)}</button>
    ${inC.length?`<div class="voice-members">${inC.map(m=>`<span>${m.micOn===false?"🔇":"🎙️"} ${esc(m.name)}${m.camOn?" 📷":""}</span>`).join("")}</div>`:""}`;
  }).join("");
  $$("#voice-channels .chan").forEach(b=>b.onclick=e=>{if(e.target.dataset.manage)return channelManageFlow(e.target.dataset.manage);inVoice===b.dataset.id?leaveVoice():joinVoice(b.dataset.id)});
}
function renderVoiceChannels(){renderChannels()}
function renderMembers(){
  const list=memberList().sort((a,b)=>ROLES[normRole(b.role)].rank-ROLES[normRole(a.role)].rank);
  $("#member-count").textContent=list.length?`(${list.length})`:"";
  $("#members").innerHTML=list.map(m=>`<button class="member" data-id="${m.id}">${avatarHTML(m,`<span class="presence ${m.presence==="away"?"away":m.presence==="off"?"off":""}"></span>`)}
    <span class="member-meta"><b>${esc(m.name)}${m.id===me.id?" (أنت)":""}</b><small>${esc(m.status||"متصل")}${m.voiceChan?" • في الصوتي 🔊":""}</small></span>
    <span class="role-tag role-${normRole(m.role)}">${roleName(m.role)}</span></button>`).join("");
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
  const locked=!id.startsWith("dm:")&&!canChat();
  $("#input").disabled=locked; $("#btn-send").disabled=locked;
  $("#input").placeholder=locked?"أنت ضيف: القراءة فقط":isMobile()?"اكتب رسالة…":`اكتب في ${chanName(id)}…`;
  renderChannels(); renderMessages(true); $("#sidebar").classList.remove("open"); syncChatBadge();
  if(isMobile()&&!(document.body.dataset.mview==="call"&&inVoice))setMobileView("chat");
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
  if(act==="pin"){if(!canMod()&&m.authorId!==me.id)return toast("التثبيت للمشرفين أو صاحب الرسالة");m.pinned=!m.pinned;saveServers();renderMessages();send({t:"pin",chan:curChan,msgId:id,pinned:m.pinned});toast(m.pinned?"تم التثبيت 📌":"أُلغي التثبيت")}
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
  $("#vc-mic").classList.toggle("off",!micOn); $("#vc-mic").setAttribute("aria-pressed",String(!micOn));
  const vcMicLabel=$("#vc-mic .vc-label"); if(vcMicLabel)vcMicLabel.textContent=micOn?"الميك":"مكتوم";
  $("#vc-cam").classList.toggle("off",!camOn);
  $("#vc-deafen").classList.toggle("off",settings.deafen);
}
function renderAll(){renderRail();renderChannels();renderMembers();renderMe();if(curChan)selectChannel(curChan);renderVoiceStage()}
function enterServer(){
  $("#welcome").classList.add("hidden");
  curChan=cur.channels.find(c=>c.type==="text")?.id||"c1";
  renderAll();
}

/* ---------- Voice / video (Cloudflare Realtime SFU, PeerJS mesh fallback) ----------
   Root-cause notes (2026-12-27 glitches): subscribing before the publisher's packets
   reach the SFU returns per-track not_found_track_error with HTTP 200 — the old code
   ignored it and never retried, so audio was one-way or absent depending on timing.
   The camera track was also never published in SFU mode. This layer therefore:
   announces exactly which tracks exist (+epoch), checks every track result, retries
   subscriptions with backoff, publishes camera on toggle via renegotiation, keeps
   remote streams persistent across re-renders, and surfaces errors with a retry. */
function mediaErrorText(e,kind){
  const name=e?.name||"";
  if(name==="NotAllowedError")return kind==="cam"?"رفض المتصفح إذن الكاميرا — اسمح من إعدادات الموقع وحاول مجدداً":"رفض المتصفح إذن الميكروفون — اسمح من إعدادات الموقع وحاول مجدداً";
  if(name==="NotFoundError"||name==="OverconstrainedError")return kind==="cam"?"ما لقينا كاميرا متاحة على هذا الجهاز":"ما لقينا ميكروفوناً متاحاً على هذا الجهاز";
  if(name==="NotReadableError")return kind==="cam"?"الكاميرا مستخدمة من تطبيق آخر":"الميكروفون مستخدم من تطبيق آخر";
  return kind==="cam"?"تعذّر تشغيل الكاميرا":"تعذّر الوصول للميكروفون";
}
async function getMic(){
  const base={echoCancellation:true,noiseSuppression:true,autoGainControl:true};
  try{return await navigator.mediaDevices.getUserMedia({audio:settings.micId?{...base,deviceId:{ideal:settings.micId}}:base})}
  catch(e){if(settings.micId){settings.micId="";saveSettings();return navigator.mediaDevices.getUserMedia({audio:base})}throw e}
}
async function getCam(){
  const base={width:{ideal:640},height:{ideal:480},frameRate:{ideal:24}};
  try{return await navigator.mediaDevices.getUserMedia({video:settings.camId?{...base,deviceId:{ideal:settings.camId}}:base})}
  catch(e){if(settings.camId){settings.camId="";saveSettings();return navigator.mediaDevices.getUserMedia({video:base})}throw e}
}
function myTracks(){
  if(!localStream)return [];
  const t=[];
  if(localStream.getAudioTracks().length)t.push("mic");
  if(localStream.getVideoTracks().length)t.push(screenStream?"screen":"camera");
  return t;
}
function announceVoice(){
  const m=members.get(me.id);
  if(m){m.voiceChan=inVoice;m.micOn=micOn;m.camOn=camOn;m.sfuSession=sfuPub?.sessionId||null;m.tracks=myTracks();m.epoch=voiceEpoch}
  send({t:"voice-state",from:me.id,chan:inVoice,micOn,camOn,sfuSession:sfuPub?.sessionId||null,tracks:myTracks(),epoch:voiceEpoch});
}
async function joinVoice(chanId){
  if(voiceJoining||inVoice===chanId)return;
  if(inVoice)leaveVoice(true);
  voiceJoining=true; voiceError=""; voiceEpoch=uid();
  inVoice=chanId; micOn=canSpeak(); camOn=camOn&&canSpeak()&&!settings.lightMode;
  renderChannels(); renderVoiceStage(); renderMe();
  try{
    if(canSpeak()){
      const micStream=await getMic();
      localStream=new MediaStream(micStream.getAudioTracks());
      localStream.getAudioTracks().forEach(t=>t.enabled=micOn);
      if(camOn){
        try{const cs=await getCam();cs.getVideoTracks().forEach(t=>localStream.addTrack(t))}
        catch(e){camOn=false;toast(mediaErrorText(e,"cam")+" — دخلت بالصوت فقط")}
      }
    }else{
      localStream=new MediaStream(); micOn=false; camOn=false;
      toast("دخلت كضيف: استماع فقط 🎧");
    }
    sfuMode=false;
    if(usingWorker&&sfuToken){
      try{await publishSFU();sfuMode=true}
      catch(e){console.warn("SFU publish failed",e);voiceError="تعذّر بدء المكالمة عبر الخادم — اضغط إعادة المحاولة";}
    }
    announceVoice();
    sndJoin(); renderChannels(); renderVoiceStage(); renderMe();
    syncVoiceSubscriptions();
    if(!voiceError)toast("دخلت "+chanName(chanId)+" 🔊");
  }catch(e){
    voiceError=mediaErrorText(e,"mic");
    toast(voiceError);
    inVoice=null; localStream?.getTracks().forEach(t=>t.stop()); localStream=null;
    renderChannels(); renderVoiceStage(); renderMe();
  }finally{voiceJoining=false;renderVoiceStage()}
}
function syncVoiceSubscriptions(){
  if(!inVoice)return;
  for(const other of memberList()){
    if(other.id===me.id)continue;
    if(other.voiceChan===inVoice){
      if(sfuMode&&other.sfuSession)subscribeSFU(other);
      else if(!sfuMode)maybeCall(other.id);
    }else closeSub(other.id);
  }
  // Drop subs for members who vanished entirely.
  for(const id of [...sfuSubs.keys()])if(!members.has(id))closeSub(id);
}
function closeSub(memberId){
  const sub=sfuSubs.get(memberId);
  if(sub){sub.dead=true;clearTimeout(sub.retryTimer);try{sub.pc.close()}catch{}sfuSubs.delete(memberId)}
  remoteStreams.delete(memberId); analysers.delete("sfu:"+memberId);
}
function maybeCall(otherId){
  if(!inVoice||otherId===me.id||mediaCalls.has(otherId)||isDemo())return;
  const other=members.get(otherId);
  if(!other||other.voiceChan!==inVoice||!other.peerId||!peer||!localStream)return;
  if(me.id>otherId)return; // deterministic caller avoids double calls
  const call=peer.call(other.peerId,localStream,{metadata:{fromId:me.id,chan:inVoice}});
  if(call)wireCall(otherId,call);
}
function wireCall(otherId,call){
  if(mediaCalls.has(otherId)){try{call.close()}catch{}return}
  mediaCalls.set(otherId,call);
  call.on("stream",stream=>{remoteStreams.set(otherId,stream);watchLevel("r:"+otherId,stream,otherId);renderVoiceStage();updateQuality()});
  call.on("close",()=>{mediaCalls.delete(otherId);remoteStreams.delete(otherId);renderVoiceStage()});
  call.on("error",()=>{mediaCalls.delete(otherId)});
}
function leaveVoice(silent=false){
  if(!inVoice&&!localStream)return;
  const was=inVoice;
  for(const c of mediaCalls.values())try{c.close()}catch{}
  mediaCalls.clear();
  if(sfuPub){closeSFUSession(sfuPub);sfuPub=null}
  for(const id of [...sfuSubs.keys()])closeSub(id);
  sfuMode=false; voiceError="";
  localStream?.getTracks().forEach(t=>t.stop()); localStream=null;
  screenStream?.getTracks().forEach(t=>t.stop()); screenStream=null;
  try{window.LegacyAndroid?.stopScreenShare?.()}catch{} screenState="";screenMsg="";
  inVoice=null; camOn=false; voiceEpoch=null;
  const m=members.get(me.id); if(m){m.voiceChan=null;m.camOn=false;m.sfuSession=null;m.tracks=[]}
  if(was&&!silent){send({t:"voice-state",from:me.id,chan:null,micOn,camOn:false,sfuSession:null,tracks:[],epoch:null});sndLeave()}
  renderChannels(); renderVoiceStage(); renderMe();
}
async function retryVoice(){
  if(!inVoice)return;
  const chan=inVoice;
  voiceError=""; renderVoiceStage();
  if(canSpeak()&&!sfuPub&&usingWorker&&sfuToken){
    try{await publishSFU();sfuMode=true}catch(e){voiceError="لسه ما قدرنا نبدأ المكالمة — تحقق من الإنترنت وحاول مجدداً";renderVoiceStage();return}
  }
  announceVoice(); syncVoiceSubscriptions(); renderVoiceStage();
  toast("أعدنا محاولة الاتصال بالمكالمة 🔄");
}
function attachRemote(tile,memberId){
  const stream=remoteStreams.get(memberId);
  if(!stream)return;
  let v=tile.querySelector("video");
  if(!v){v=document.createElement("video");v.autoplay=true;v.playsInline=true;tile.prepend(v)}
  if(v.srcObject!==stream)v.srcObject=stream;
  v.muted=settings.deafen;
  tile.querySelector(".tile-avatar")?.classList.toggle("hidden",stream.getVideoTracks().some(t=>t.readyState==="live"));
  playSafe(v);
}
let soundBlocked=false;
function playSafe(v){
  const p=v.play?.();
  if(p&&p.catch)p.catch(()=>{if(!v.muted){soundBlocked=true;renderVoiceStage()}});
}
let wasInVoice=null;
function renderVoiceStage(){
  const stage=$("#voice-stage");
  const callDot=$("#mnav-call-dot"); if(callDot)callDot.classList.toggle("hidden",!inVoice);
  if(inVoice&&wasInVoice!==inVoice&&isMobile())setMobileView("call");
  if(!inVoice&&wasInVoice&&isMobile()&&document.body.dataset.mview==="call")setMobileView("chat");
  wasInVoice=inVoice;
  const inC=inVoice?memberList().filter(m=>m.voiceChan===inVoice):[];
  if(!inVoice){stage.classList.add("hidden");return}
  stage.classList.remove("hidden");
  $("#voice-label").textContent="🔊 "+chanName(inVoice);
  const grid=$("#voice-grid"); grid.dataset.count=String(Math.min(inC.length||1,9));
  const existing=new Map([...grid.children].map(el=>[el.dataset.id,el]));
  grid.innerHTML="";
  const shown=inC.length?inC:[members.get(me.id)||{id:me.id,name:me.name,color:me.color,micOn,camOn}];
  for(const m of shown){
    let tile=existing.get(m.id);
    if(!tile){
      tile=document.createElement("div");tile.className="tile";tile.dataset.id=m.id;
      tile.innerHTML=`<div class="tile-avatar" style="background:${esc(m.color)}">${esc((m.name||"؟")[0])}</div><span class="tile-status hidden"></span><span class="tile-name"></span>`;
    }
    tile.querySelector(".tile-name").textContent=`${m.micOn===false?"🔇 ":""}${m.name}${m.id===me.id?" (أنت)":""}`;
    const st=tile.querySelector(".tile-status");
    if(st){const isScreen=m.companionOf||String(m.id).endsWith("-screen")||(m.tracks||[]).includes("screen");
      const live=remoteStreams.get(m.id)?.getVideoTracks().some(t=>t.readyState==="live");
      const txt=m.id===me.id&&screenState==="starting"?"⏳ جارٍ بدء مشاركة شاشتك…"
        :m.id===me.id&&screenState==="sharing"?"🖥️ تشارك شاشتك الآن"
        :isScreen&&!live?"⏳ جارٍ تحميل الشاشة…":"";
      st.textContent=txt;st.classList.toggle("hidden",!txt)}
    grid.appendChild(tile);
    if(m.id===me.id){
      if(localStream&&(screenStream||localStream.getVideoTracks().length)){
        let v=tile.querySelector("video");
        if(!v){v=document.createElement("video");v.autoplay=true;v.playsInline=true;v.muted=true;tile.prepend(v)}
        const src=screenStream||localStream;
        if(v.srcObject!==src)v.srcObject=src;
        v.muted=true; playSafe(v);
        tile.querySelector(".tile-avatar")?.classList.toggle("hidden",camOn||!!screenStream);
      }else tile.querySelector(".tile-avatar")?.classList.remove("hidden");
    }else attachRemote(tile,m.id);
  }
  let bar=$("#voice-alert");
  if(voiceJoining||voiceError||soundBlocked||screenState==="starting"||screenState==="error"){
    if(!bar){bar=document.createElement("div");bar.id="voice-alert";stage.insertBefore(bar,$("#voice-bar"))}
    bar.innerHTML=screenState==="starting"?`⏳ جارٍ بدء مشاركة الشاشة… اسمح بالالتقاط من نافذة النظام`
      :screenState==="error"?`⚠️ ${esc(screenMsg||"تعذّرت مشاركة الشاشة")} <button id="vc-screen-retry" class="ghost small">إعادة المحاولة</button>`
      :voiceJoining?`⏳ جارٍ الاتصال بالمكالمة…`
      :voiceError?`⚠️ ${esc(voiceError)} <button id="vc-retry" class="ghost small">إعادة المحاولة</button>`
      :`🔇 المتصفح منع تشغيل الصوت تلقائياً <button id="vc-unlock" class="ghost small">تشغيل الصوت</button>`;
    const r=$("#vc-retry"); if(r)r.onclick=retryVoice;
    const sr=$("#vc-screen-retry"); if(sr)sr.onclick=()=>{screenState="";screenMsg="";shareScreen()};
    const u=$("#vc-unlock"); if(u)u.onclick=()=>{soundBlocked=false;$$("#voice-grid video").forEach(v=>{if(v.srcObject!==localStream){v.muted=settings.deafen;playSafe(v)}});renderVoiceStage()};
  }else if(bar)bar.remove();
  updateQuality();
}
function updateQuality(){
  const el=$("#voice-quality"); if(!el)return;
  if(!inVoice){el.textContent="";return}
  if(isDemo()){el.textContent="تجربة محلية";return}
  if(voiceJoining){el.textContent="جارٍ الاتصال…";return}
  const others=memberList().filter(m=>m.id!==me.id&&m.voiceChan===inVoice);
  const connected=[...sfuSubs.values()].filter(s=>s.connected).length+mediaCalls.size;
  el.textContent=sfuMode?`Cloudflare SFU ☁️ • متصل بـ ${connected}/${others.length}`:others.length?`Mesh • متصل بـ ${mediaCalls.size}/${others.length}`:"بانتظار انضمام الآخرين…";
}
function watchLevel(key,stream,memberId){
  try{
    audioCtx=audioCtx||new (window.AudioContext||window.webkitAudioContext)();
    if(audioCtx.state==="suspended")audioCtx.resume().catch(()=>{});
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
  if(inVoice&&!canSpeak())return toast("أنت ضيف: استماع فقط 🎧");
  micOn=!micOn;
  localStream?.getAudioTracks().forEach(t=>t.enabled=micOn);
  if(inVoice)announceVoice();
  renderMe(); renderVoiceChannels(); toast(micOn?"الميكروفون شغال 🎙️":"تم الكتم 🔇");
}
async function toggleCam(){
  if(inVoice&&!canSpeak())return toast("أنت ضيف: استماع فقط 🎧");
  if(settings.lightMode&&!camOn)return toast("الوضع الخفيف شغال: صوت فقط. أطفئه من الإعدادات للكاميرا.");
  if(!inVoice){camOn=!camOn;renderMe();toast(camOn?"الكاميرا ستشتغل عند دخول الصوتي 📷":"الكاميرا مطفأة");return}
  if(!camOn){
    try{
      if(!localStream.getVideoTracks().length){
        const cs=await getCam();
        cs.getVideoTracks().forEach(t=>localStream.addTrack(t));
        await publishCameraTrack();
      }
      camOn=true;
      localStream.getVideoTracks().forEach(t=>t.enabled=true);
    }catch(e){camOn=false;toast(mediaErrorText(e,"cam"));renderMe();return}
  }else{
    camOn=false;
    localStream.getVideoTracks().forEach(t=>t.enabled=false);
  }
  announceVoice(); renderMe(); renderVoiceChannels(); renderVoiceStage();
}
async function publishCameraTrack(){
  const track=localStream.getVideoTracks()[0];
  if(!track)return;
  if(sfuMode&&sfuPub){
    if(sfuPub.senders.camera){await sfuPub.senders.camera.replaceTrack(track);return}
    // Adding a track to a live SFU session is unreliable (425 Too Early); republish
    // mic+camera in a fresh session and bump epoch so peers re-subscribe cleanly.
    const old=sfuPub; sfuPub=null;
    await publishSFU();
    voiceEpoch=uid();
    closeSFUSession(old);
    return;
  }
  for(const c of mediaCalls.values()){
    const sender=c.peerConnection?.getSenders().find(s=>s.track?.kind==="video");
    if(sender)await sender.replaceTrack(track);
    else c.peerConnection?.addTrack(track,localStream);
  }
}
function setScreenState(state,message){
  screenState=state||""; screenMsg=message||"";
  const btn=$("#vc-share"); const label=btn?.querySelector(".vc-label");
  if(label)label.textContent=(state==="sharing"||state==="starting")?"إيقاف":"شاشة";
  if(btn)btn.classList.toggle("on",state==="sharing"||state==="starting");
  if(message&&(state==="sharing"||state==="denied"))toast(message);
  renderVoiceStage();
}
// Native APK reports here. Defined non-writable so the old APK's injected shim
// cannot replace it (that shim also intercepted #vc-screen and sent the share
// context WITHOUT the room token, so the Worker rejected the companion with
// bad-companion — the button is now #vc-share and this handler owns the UI:
// one message, in the voice alert with a retry, never toast+banner duplicates).
try{Object.defineProperty(window,"__legacyAndroidScreenState",{value:(state,message)=>setScreenState(state,message),writable:false,configurable:false})}catch{window.__legacyAndroidScreenState=(s,m)=>setScreenState(s,m)}
async function shareScreen(){
  if(!inVoice)return toast("لسه ما دخلت مكالمة — اختر قناة صوتية أولاً، بعدين شارك شاشتك");
  const bridge=window.LegacyAndroid;
  if(bridge&&(screenState==="sharing"||screenState==="starting"||bridge.isScreenSharing?.())){
    try{bridge.stopScreenShare()}catch{}
    setScreenState("stopped","أوقفت مشاركة الشاشة"); return;
  }
  if(screenStream){screenStream.getTracks().forEach(t=>t.stop());screenStream=null;announceVoice();renderVoiceStage();return}
  if(!canSpeak())return toast("أنت ضيف بهذه الهوية: استماع فقط 🎧 — اطلب من المالك ترقيتك لعضو أو تفعيل «تكلم الضيوف»، أو استعد هويتك من الإعدادات ← نقل الهوية");
  if(bridge&&typeof bridge.startScreenShare==="function"){
    if(!sfuToken)return setScreenState("error","انتهت جلسة السيرفر — اطلع من القناة الصوتية وادخلها من جديد، بعدين شارك الشاشة");
    try{
      const ctx={serverCode:cur?.code||null,channelId:inVoice,memberId:me.id,name:me.name,role:myRole(),workerUrl:RTC_WORKER,sfuToken};
      setScreenState("starting","");
      const r=await bridge.startScreenShare(JSON.stringify(ctx));
      if(r!==false)return;
      setScreenState("","");
    }catch{return setScreenState("error","تعذّر بدء مشاركة الشاشة من التطبيق — حدّث التطبيق وحاول مجدداً")}
  }
  if(!navigator.mediaDevices?.getDisplayMedia)return toast("مشاركة الشاشة غير مدعومة في هذا المتصفح — جرّب Chrome على كمبيوتر، أو تطبيق Legacy Talk");
  try{
    screenStream=await navigator.mediaDevices.getDisplayMedia({video:true});
    const track=screenStream.getVideoTracks()[0];
    if(!localStream.getVideoTracks().length){
      localStream.addTrack(track.clone());
      camOn=true; await publishCameraTrack();
    }else if(sfuPub?.senders.camera)await sfuPub.senders.camera.replaceTrack(track);
    for(const c of mediaCalls.values()){const s=c.peerConnection?.getSenders().find(x=>x.track?.kind==="video");if(s)await s.replaceTrack(track)}
    announceVoice(); renderVoiceStage();
    track.onended=async()=>{
      screenStream=null;
      const cam=localStream.getVideoTracks()[0];
      if(sfuPub?.senders.camera&&cam)await sfuPub.senders.camera.replaceTrack(camOn?cam:null).catch(()=>{});
      announceVoice(); renderVoiceStage();
    };
    toast("تشارك شاشتك 🖥️");
  }catch{screenStream=null;toast("ما بدأت مشاركة الشاشة — يمكن ألغيت الإذن. اضغط زر الشاشة وحاول مرة ثانية")}
}
function toggleDeafen(){
  settings.deafen=!settings.deafen; saveSettings();
  $$("#voice-grid video").forEach(v=>{if(v.srcObject!==localStream&&v.srcObject!==screenStream){v.muted=settings.deafen;if(!settings.deafen)playSafe(v)}});
  renderMe(); toast(settings.deafen?"إصمات: ما تسمع أحد 🎧":"رجع الصوت 🔊");
}

/* ---------- Cloudflare Realtime SFU ---------- */
let iceCache=null,iceCacheAt=0;
async function iceServers(){
  if(iceCache&&Date.now()-iceCacheAt<30*60000)return iceCache;
  try{
    const r=await fetch(RTC_WORKER+"/ice",{method:"POST",headers:{Authorization:"Bearer "+(sfuToken||"")}});
    const d=await r.json();
    if(d.iceServers){iceCache=d.iceServers;iceCacheAt=Date.now();return iceCache}
  }catch{}
  return [{urls:["stun:stun.cloudflare.com:3478"]}];
}
async function sfuApi(path,method,body,timeoutMs=15000){
  const ctl=new AbortController();
  const timer=setTimeout(()=>ctl.abort(),timeoutMs);
  try{
    const r=await fetch(RTC_WORKER+path,{method,signal:ctl.signal,
      headers:{"Content-Type":"application/json",Authorization:"Bearer "+(sfuToken||"")},
      body:body?JSON.stringify(body):undefined});
    const d=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error("SFU "+r.status+" "+(d.text||JSON.stringify(d).slice(0,160)));
    return d;
  }finally{clearTimeout(timer)}
}
function waitIce(pc,ms=3000){
  if(pc.iceGatheringState==="complete")return Promise.resolve();
  return new Promise(res=>{const t=setTimeout(res,ms);
    pc.addEventListener("icecandidate",e=>{if(!e.candidate){clearTimeout(t);res()}})});
}
function waitConnected(pc,ms=8000){
  if(pc.connectionState==="connected")return Promise.resolve(true);
  return new Promise(res=>{
    const t=setTimeout(()=>res(false),ms);
    pc.addEventListener("connectionstatechange",()=>{
      if(pc.connectionState==="connected"){clearTimeout(t);res(true)}
      if(["failed","closed"].includes(pc.connectionState)){clearTimeout(t);res(false)}
    });
  });
}
async function publishSFU(){
  const pc=new RTCPeerConnection({iceServers:await iceServers(),bundlePolicy:"max-bundle"});
  const senders={}; const tracks=[];
  for(const track of localStream.getTracks()){
    const name=track.kind==="audio"?"mic":"camera";
    const tr=pc.addTransceiver(track,{direction:"sendonly"});
    senders[name]=tr.sender;
    tracks.push({tr,trackName:name});
  }
  if(!tracks.length){pc.close();sfuPub=null;return null} // guest listen-only: nothing to publish
  const sess=await sfuApi("/sfu/session","POST",{});
  if(!sess.sessionId){pc.close();throw new Error("no sessionId")}
  const offer=await pc.createOffer(); await pc.setLocalDescription(offer); await waitIce(pc);
  const res=await sfuApi(`/sfu/session/${sess.sessionId}/tracks`,"POST",{
    sessionDescription:{type:"offer",sdp:pc.localDescription.sdp},
    tracks:tracks.map(t=>({location:"local",mid:t.tr.mid,trackName:t.trackName}))});
  if(res.sessionDescription)await pc.setRemoteDescription(res.sessionDescription);
  const bad=(res.tracks||[]).filter(t=>t.errorCode);
  if(bad.length===tracks.length){pc.close();throw new Error("publish rejected: "+bad[0].errorCode)}
  sfuPub={pc,sessionId:sess.sessionId,senders};
  pc.addEventListener("connectionstatechange",()=>{
    if(pc.connectionState==="failed"&&inVoice){voiceError="انقطع اتصال المكالمة — اضغط إعادة المحاولة";renderVoiceStage()}
  });
  await waitConnected(pc,6000); // announce after media flows when possible; subscribers retry regardless
  return sess.sessionId;
}
function closeSFUSession(pub){
  try{sfuApi(`/sfu/session/${pub.sessionId}/close`,"PUT",{tracks:[{mid:"0"},{mid:"1"}],force:true},3000).catch(()=>{})}catch{}
  try{pub.pc.close()}catch{}
}
async function subscribeSFU(other){
  const memberId=other.id, pubSession=other.sfuSession, epoch=other.epoch;
  const wanted=(other.tracks&&other.tracks.length?other.tracks:["mic"]).map(t=>t==="screen"?"camera":t);
  let sub=sfuSubs.get(memberId);
  if(sub&&(sub.pubSession!==pubSession||sub.epoch!==epoch)){closeSub(memberId);sub=null}
  if(!sub){
    const pc=new RTCPeerConnection({iceServers:await iceServers(),bundlePolicy:"max-bundle"});
    sub={pc,sessionId:null,pubSession,epoch,tracks:new Set(),stream:new MediaStream(),connected:false,attempt:0,dead:false,retryTimer:null};
    sfuSubs.set(memberId,sub);
    remoteStreams.set(memberId,sub.stream);
    pc.ontrack=e=>{
      if(!sub.stream.getTracks().some(t=>t.id===e.track.id))sub.stream.addTrack(e.track);
      watchLevel("sfu:"+memberId,sub.stream,memberId);
      renderVoiceStage(); updateQuality();
    };
    pc.addEventListener("connectionstatechange",()=>{
      sub.connected=pc.connectionState==="connected";
      if(pc.connectionState==="failed"&&!sub.dead&&inVoice)scheduleSubRetry(other,sub,1000);
      updateQuality();
    });
    try{
      const sess=await sfuApi("/sfu/session","POST",{});
      if(sub.dead)return;
      sub.sessionId=sess.sessionId;
    }catch(e){scheduleSubRetry(other,sub,1500);return}
  }
  const missing=wanted.filter(t=>!sub.tracks.has(t));
  if(!missing.length)return;
  await requestRemoteTracks(other,sub,missing);
}
async function requestRemoteTracks(other,sub,names){
  if(sub.dead||!sub.sessionId)return;
  try{
    const res=await sfuApi(`/sfu/session/${sub.sessionId}/tracks`,"POST",{
      tracks:names.map(n=>({location:"remote",sessionId:sub.pubSession,trackName:n}))});
    if(sub.dead)return;
    const ok=(res.tracks||[]).filter(t=>!t.errorCode).map(t=>t.trackName);
    const bad=(res.tracks||[]).filter(t=>t.errorCode);
    ok.forEach(n=>sub.tracks.add(n));
    if(res.sessionDescription){
      await sub.pc.setRemoteDescription(res.sessionDescription);
      const ans=await sub.pc.createAnswer(); await sub.pc.setLocalDescription(ans); await waitIce(sub.pc);
      await sfuApi(`/sfu/session/${sub.sessionId}/renegotiate`,"PUT",{sessionDescription:{type:"answer",sdp:sub.pc.localDescription.sdp}});
    }
    if(bad.length){
      // Publisher not sending yet (the one-way-audio root cause): retry until it is.
      scheduleSubRetry(other,sub,Math.min(4000,700*(sub.attempt+1)),bad.map(t=>t.trackName));
    }else{subAttempts.delete(other.id);sub.attempt=0;updateQuality()}
  }catch(e){
    console.warn("SFU subscribe failed",other.id,e);
    scheduleSubRetry(other,sub,Math.min(5000,1000*(sub.attempt+1)),names);
  }
}
function scheduleSubRetry(other,sub,delay,names){
  if(sub.dead||sub.retryTimer)return;
  const attempt=(subAttempts.get(other.id)||0)+1;
  subAttempts.set(other.id,attempt); sub.attempt=attempt;
  if(attempt>25){ // ~1 minute of retries, then surface it instead of hanging silently
    voiceError="ما وصل صوت "+(other.name||"المشارك")+" — اضغط إعادة المحاولة";
    renderVoiceStage(); return;
  }
  sub.retryTimer=setTimeout(()=>{
    sub.retryTimer=null;
    if(sub.dead||!inVoice)return;
    const fresh=members.get(other.id);
    if(!fresh||fresh.voiceChan!==inVoice)return;
    // Fresh subscribe session per attempt: re-requesting tracks on the same SFU
    // session returns 425 Too Early and stalls; a new session answers immediately.
    const keepAttempt=subAttempts.get(other.id)||0;
    closeSub(other.id);
    subAttempts.set(other.id,keepAttempt);
    subscribeSFU(fresh);
  },delay);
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
  const targetRank=ROLES[normRole(m.role)].rank;
  const canManage=!mine&&canAdmin()&&targetRank<myRank()&&m.role!=="owner";
  const canPunish=!mine&&canMod()&&targetRank<myRank()&&m.role!=="owner";
  const grantable=Object.keys(ROLES).filter(r=>ROLES[r].rank<myRank()&&r!=="owner");
  showModal(`<div style="text-align:center">${avatarHTML(m)}<h2 style="margin-top:10px">${esc(m.name)}</h2>
  <p class="muted">${roleName(m.role)} • ${esc(m.status||"متصل")}</p></div>
  <div class="welcome-actions">
  ${mine?`<button class="primary" id="mm-profile">تعديل ملفي</button>`:`<button class="primary" id="mm-dm">💬 رسالة خاصة</button>`}
  ${canManage?`<label>الرتبة<select id="mm-role-sel">${grantable.map(r=>`<option value="${r}" ${normRole(m.role)===r?"selected":""}>${ROLES[r].name}</option>`).join("")}</select></label>
  <button class="ghost" id="mm-role">حفظ الرتبة</button>`:""}
  ${canPunish?`<button class="ghost" id="mm-mute">${cur.muted?.[id]?"فك الكتم":"كتم من الشات"}</button>
  <button class="danger-btn" id="mm-kick">طرد من السيرفر</button>`:""}
  <button class="ghost" onclick="closeModal()">إغلاق</button></div>`);
  if(mine)$("#mm-profile").onclick=profileFlow;
  else $("#mm-dm").onclick=()=>{closeModal();cur.messages["dm:"+id]=cur.messages["dm:"+id]||[];selectChannel("dm:"+id);$("#sidebar").classList.remove("open")};
  if($("#mm-role"))$("#mm-role").onclick=()=>{
    const r=$("#mm-role-sel").value;
    if(isDemo()){cur.roles[id]=r;m.role=r;renderMembers();closeModal();toast("تم تحديث الرتبة");return}
    send({t:"role",id,role:r}); closeModal(); toast("أُرسل تحديث الرتبة — يظهر عند تأكيد الخادم");
  };
  if($("#mm-mute"))$("#mm-mute").onclick=()=>{send({t:"mute",id,muted:!cur.muted?.[id]});closeModal()};
  if($("#mm-kick"))$("#mm-kick").onclick=()=>{
    if(isDemo()){members.delete(id);renderMembers();closeModal();return}
    send({t:"kick",id}); closeModal(); toast("أُرسل الطرد");
  };
}
function channelManageFlow(id){
  const c=cur.channels.find(x=>x.id===id); if(!c||!canMod())return;
  showModal(`<h2>إدارة القناة ${c.type==="voice"?"🔊":"#"}</h2>
  <label>الاسم<input id="cm-name" maxlength="32" value="${esc(c.name)}"></label>
  <div class="row" style="margin-top:16px"><button class="ghost" onclick="closeModal()">إلغاء</button><button class="primary" id="cm-save">حفظ الاسم</button></div>
  ${["c1","v1"].includes(id)?'<p class="muted">القناة الأساسية لا تُحذف.</p>':`<button class="danger-btn" id="cm-del" style="width:100%;margin-top:14px">حذف القناة نهائياً</button>`}`);
  $("#cm-save").onclick=()=>{
    const name=$("#cm-name").value.trim(); if(!name)return;
    if(isDemo()){c.name=name;renderChannels()}else send({t:"channel-rename",id,name});
    closeModal();
  };
  const del=$("#cm-del");
  if(del)del.onclick=()=>{
    if(isDemo()){cur.channels=cur.channels.filter(x=>x.id!==id);renderChannels()}
    else send({t:"channel-del",id});
    closeModal();
  };
}
function serverSettingsFlow(){
  if(!canAdmin())return toast("إعدادات السيرفر للمالك والمشرف العام فقط");
  showModal(`<h2>إعدادات السيرفر ⚙️</h2>
  <h3>الرتب والصلاحيات</h3>
  <p class="muted" style="line-height:1.9">👑 مالك: كل شيء • 🛡️ مشرف عام: قنوات + رتب + كتم/طرد<br>
  🎛️ مشرف قناة: إنشاء/حذف قنوات + كتم/طرد الأعضاء • 👤 عضو: شات وتكلم<br>
  👀 ضيف: قراءة واستماع فقط (إلا ما تفعّله تحت)</p>
  <div class="switch-row"><div><b>كتابة الضيوف</b><small>الضيف يقدر يكتب في الشات</small></div><button class="switch ${cur.guestChat?"on":""}" id="ss-gchat" aria-label="كتابة الضيوف"></button></div>
  <div class="switch-row"><div><b>تكلم الضيوف</b><small>الضيف يقدر يتكلم ويشغّل كاميرا في الصوتي</small></div><button class="switch ${cur.guestSpeak?"on":""}" id="ss-gspeak" aria-label="تكلم الضيوف"></button></div>
  <label>رتبة المنضم الجديد<select id="ss-default">
    <option value="member" ${cur.defaultRole!=="guest"?"selected":""}>عضو — يكتب ويتكلم فوراً</option>
    <option value="guest" ${cur.defaultRole==="guest"?"selected":""}>ضيف — قراءة واستماع حتى ترقّيه</option>
  </select></label>
  <div class="row" style="margin-top:16px"><button class="ghost" onclick="closeModal()">إلغاء</button><button class="primary" id="ss-save">حفظ</button></div>`);
  let gchat=!!cur.guestChat, gspeak=!!cur.guestSpeak;
  $("#ss-gchat").onclick=e=>{gchat=!gchat;e.target.classList.toggle("on",gchat)};
  $("#ss-gspeak").onclick=e=>{gspeak=!gspeak;e.target.classList.toggle("on",gspeak)};
  $("#ss-save").onclick=()=>{
    const payload={t:"server-settings",guestChat:gchat,guestSpeak:gspeak,defaultRole:$("#ss-default").value};
    if(isDemo()){Object.assign(cur,payload);renderAll()}else send(payload);
    closeModal();
  };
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
  <h3>نقل الهوية 🔑</h3><p class="muted">هويتك ورتبتك (مالك/مشرف) محفوظة في هذا الجهاز. انسخ رمز النقل والصقه في التطبيق أو جهازك الثاني عشان ترجع بنفس الهوية والرتبة. لا ترسله لأحد.</p>
  <div class="row"><button class="ghost" id="st-id-copy">نسخ رمز هويتي</button><button class="ghost" id="st-id-paste">استعادة هوية من رمز</button></div>
  <h3>اختصارات</h3><p class="muted" style="line-height:2"><span class="kbd">M</span> كتم &nbsp;<span class="kbd">V</span> كاميرا &nbsp;<span class="kbd">D</span> إصمات &nbsp;<span class="kbd">Enter</span> إرسال</p>
  <div class="row" style="margin-top:16px"><button class="primary" onclick="closeModal()">تم</button></div>`);
  $$("#modal .theme-opt").forEach(b=>b.onclick=()=>{settings.theme=b.dataset.theme;saveSettings();settingsFlow()});
  $("#st-sounds").onclick=e=>{settings.sounds=!settings.sounds;saveSettings();e.target.classList.toggle("on",settings.sounds);sndMsg()};
  $("#st-light").onclick=e=>{settings.lightMode=!settings.lightMode;saveSettings();e.target.classList.toggle("on",settings.lightMode);if(settings.lightMode&&camOn)toggleCam()};
  $("#st-mic").onchange=async e=>{settings.micId=e.target.value;saveSettings();
    if(inVoice&&localStream?.getAudioTracks().length){try{const ns=await getMic();const t=ns.getAudioTracks()[0];t.enabled=micOn;
      const old=localStream.getAudioTracks()[0];localStream.removeTrack(old);old.stop();localStream.addTrack(t);
      if(sfuPub?.senders.mic)await sfuPub.senders.mic.replaceTrack(t);
      for(const c of mediaCalls.values()){const sd=c.peerConnection?.getSenders().find(x=>x.track?.kind==="audio");if(sd)await sd.replaceTrack(t)}
      toast("بُدّل الميكروفون 🎙️")}catch(err){toast(mediaErrorText(err,"mic"))}}};
  $("#st-cam").onchange=async e=>{settings.camId=e.target.value;saveSettings();
    if(inVoice&&camOn&&localStream?.getVideoTracks().length){try{const ns=await getCam();const t=ns.getVideoTracks()[0];
      const old=localStream.getVideoTracks()[0];localStream.removeTrack(old);old.stop();localStream.addTrack(t);
      if(sfuPub?.senders.camera)await sfuPub.senders.camera.replaceTrack(t);
      for(const c of mediaCalls.values()){const sd=c.peerConnection?.getSenders().find(x=>x.track?.kind==="video");if(sd)await sd.replaceTrack(t)}
      renderVoiceStage();toast("بُدّلت الكاميرا 📷")}catch(err){toast(mediaErrorText(err,"cam"))}}};
  $("#st-font").onchange=e=>{settings.font=+e.target.value;saveSettings()};
  $("#st-id-copy").onclick=async()=>{const code=btoa(unescape(encodeURIComponent(JSON.stringify(me))));
    try{await navigator.clipboard.writeText(code);toast("نُسخ رمز هويتك 🔑 الصقه في جهازك الثاني من الإعدادات")}catch{prompt("انسخ رمز هويتك:",code)}};
  $("#st-id-paste").onclick=()=>{const code=prompt("الصق رمز الهوية من جهازك الأول:");if(!code)return;
    try{const o=JSON.parse(decodeURIComponent(escape(atob(code.trim()))));
      if(!o.id||!o.name)throw 0;
      me={...me,...o};saveMe();toast("رجعت هويتك ✅ أعد فتح السيرفر عشان تظهر رتبتك");closeModal();location.reload();
    }catch{toast("الرمز غير صحيح — انسخه كاملاً من الجهاز الأول وحاول مجدداً")}};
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
  <div>${(cur.notes||[]).map(n=>`<div class="note-item">${esc(n.text)}<br><small>${esc(n.by)} • ${fmtTime(n.ts)}</small> ${canMod()||n.byId===me.id?`<button data-note-del="${n.id}" style="color:var(--danger)">حذف</button>`:""}</div>`).join("")||'<p class="muted">السبورة فارغة.</p>'}</div>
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
  if(!canMod())return toast("إنشاء القنوات للمالك والمشرفين فقط");
  showModal(`<h2>قناة ${type==="voice"?"صوتية 🔊":"نصية #"}</h2>
  <label>الاسم<input id="ac-name" maxlength="32" placeholder="${type==="voice"?"مثال: سهرة":"مثال: صور"}"></label>
  <div class="row" style="margin-top:16px"><button class="ghost" onclick="closeModal()">إلغاء</button><button class="primary" id="ac-go">إنشاء</button></div>`);
  $("#ac-go").onclick=()=>{
    const name=$("#ac-name").value.trim(); if(!name)return;
    const chan={id:uid(),name,type,topic:""};
    if(isDemo()){cur.channels.push(chan);cur.messages[chan.id]=[];saveServers();renderChannels();if(type==="text")selectChannel(chan.id)}
    else{send({t:"channel-add",chan});toast("أُرسل إنشاء القناة — تظهر عند تأكيد الخادم")}
    closeModal();
  };
}

/* ---------- Composer ---------- */
function sendChat(text,image=null){
  if(!curChan.startsWith("dm:")&&!canChat())return toast("أنت ضيف: القراءة فقط حتى يفعّل المالك كتابة الضيوف");
  if(cur.muted?.[me.id]&&!curChan.startsWith("dm:"))return toast("أنت مكتوم من المشرفين");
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
{const b=$("#btn-server-settings");if(b)b.onclick=serverSettingsFlow}
$("#me-chip").onclick=profileFlow;
$("#btn-mic").onclick=toggleMic; $("#vc-mic").onclick=toggleMic;
$("#btn-cam").onclick=toggleCam; $("#vc-cam").onclick=toggleCam;
$("#vc-deafen").onclick=toggleDeafen;
$("#vc-share").onclick=shareScreen;
$("#vc-leave").onclick=()=>leaveVoice();
$("#btn-pinned").onclick=showPinned;
$("#btn-notes").onclick=showNotes;
$("#btn-focus").onclick=focusFlow;
$("#btn-poll").onclick=pollFlow;
$("#btn-menu").onclick=()=>setMobileView("channels");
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

/* ---------- Mobile shell: bottom nav, overflow, search, keyboard ---------- */
const MOBILE_MQ=window.matchMedia("(max-width:900px),(max-height:500px) and (max-width:1100px)");
function isMobile(){return MOBILE_MQ.matches}
function setMobileView(view){
  if(view==="call"&&!inVoice){view="channels";toast("لسه ما دخلت مكالمة — اختر قناة صوتية من القائمة وابدأ 📞")}
  document.body.dataset.mview=view;
  $$("#mobile-nav .mnav-btn").forEach(b=>{
    const active=b.dataset.mview===view;
    b.classList.toggle("active",active);
    if(active)b.setAttribute("aria-current","page");else b.removeAttribute("aria-current");
  });
  closeOverflow();
  if(view==="chat")requestAnimationFrame(()=>{const m=$("#messages");m.scrollTop=m.scrollHeight});
}
$$("#mobile-nav .mnav-btn").forEach(b=>b.onclick=()=>setMobileView(b.dataset.mview));
function closeOverflow(){$("#overflow-menu")?.classList.add("hidden")}
$("#btn-overflow").onclick=e=>{
  e.stopPropagation();
  const menu=$("#overflow-menu"),wasHidden=menu.classList.contains("hidden");
  $("#ov-server-settings").style.display=$("#btn-server-settings").classList.contains("hidden")?"none":"";
  menu.classList.toggle("hidden",!wasHidden);
};
document.addEventListener("click",e=>{if(!e.target.closest("#overflow-menu,#btn-overflow"))closeOverflow()});
$$("#overflow-menu [data-overflow]").forEach(b=>b.onclick=()=>{closeOverflow();document.getElementById(b.dataset.overflow)?.click()});
$("#btn-search-toggle").onclick=()=>{
  const row=$("#search-row");row.classList.toggle("hidden");
  if(!row.classList.contains("hidden"))$("#search-mobile").focus();
  else{searchQ="";$("#search-mobile").value="";renderMessages()}
};
$("#search-mobile").addEventListener("input",e=>{searchQ=e.target.value.trim();renderMessages()});
$("#search-close").onclick=()=>{$("#search-row").classList.add("hidden");searchQ="";$("#search-mobile").value="";renderMessages()};
// Touch: tap a message to reveal its actions (hover does not exist on phones)
$("#messages").addEventListener("click",e=>{
  if(!isMobile()||e.target.closest("button,a,img"))return;
  const msg=e.target.closest(".msg");if(!msg)return;
  const was=msg.classList.contains("show-actions");
  $$("#messages .msg.show-actions").forEach(m=>m.classList.remove("show-actions"));
  if(!was)msg.classList.add("show-actions");
});
// Keep the composer above the on-screen keyboard (visualViewport), hide tab bar while typing
if(window.visualViewport){
  const vv=window.visualViewport;
  const syncViewport=()=>{
    document.documentElement.style.setProperty("--vvh",vv.height+"px");
    const kb=Math.max(0,window.innerHeight-vv.height-vv.offsetTop);
    document.documentElement.style.setProperty("--kb-h",kb+"px");
    document.body.classList.toggle("kb-open",isMobile()&&kb>120);
    if(document.body.classList.contains("kb-open")){const m=$("#messages");m.scrollTop=m.scrollHeight}
  };
  vv.addEventListener("resize",syncViewport);vv.addEventListener("scroll",syncViewport);syncViewport();
}
setMobileView(document.body.dataset.mview||"chat");

/* ---------- Init ---------- */
applySettings(); renderMe(); renderRail();
const joinCode=new URLSearchParams(location.search).get("join");
if(joinCode){showWelcome();$("#w-join").textContent="⤵ انضم للسيرفر "+joinCode.toUpperCase();$("#w-join").onclick=()=>{ensureName();$("#welcome").classList.add("hidden");joinFlow(joinCode.toUpperCase())}}
else if(servers.length&&me.name){openSavedServer(servers[servers.length-1].code)}
else showWelcome();
window.__lt={get cur(){return cur},get members(){return members},get inVoice(){return inVoice},get sfuSubs(){return sfuSubs},get sfuPub(){return sfuPub},get remoteStreams(){return remoteStreams},get voiceError(){return voiceError},get sfuToken(){return sfuToken},get screenState(){return screenState},myRole,canMod,canAdmin,canChat,canSpeak,sendChat,joinVoice,leaveVoice,toggleCam,toggleMic,startDemo,createServerFlow,joinFlow,selectChannel,handle,send,setMobileView,shareScreen,isMobile};
