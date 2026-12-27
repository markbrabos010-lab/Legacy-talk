// Legacy Talk realtime backend v2 — Cloudflare Worker + Durable Object rooms + Realtime SFU/TURN proxy.
// Secrets (Worker secret bindings, never in this repo): SFU_APP_ID, SFU_APP_SECRET, TURN_KEY_ID, TURN_KEY_SECRET.
//
// Roles & permissions (enforced HERE, not only in the UI):
//   owner   (5) everything, incl. granting admin and server settings
//   admin   (4) مشرف عام: channels, mute/kick below own rank, grant chanmod/member/guest, guest settings
//   chanmod (3) مشرف قناة: create/rename/delete channels, mute/kick member & guest, pin
//   member  (2) عضو: chat, speak, notes, polls — cannot create channels
//   guest   (1) ضيف: read + listen only, unless owner/admin enable guestChat / guestSpeak
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...CORS } });
const RANK = { owner: 5, admin: 4, chanmod: 3, member: 2, guest: 1 };
const normRole = (r) => (r === "mod" ? "admin" : RANK[r] ? r : "member");
const rank = (r) => RANK[normRole(r)] || 2;

async function sfu(env, method, path, body) {
  const r = await fetch(`https://rtc.live.cloudflare.com/v1/apps/${env.SFU_APP_ID}${path}`, {
    method,
    headers: body === undefined ? { Authorization: `Bearer ${env.SFU_APP_SECRET}` } : { Authorization: `Bearer ${env.SFU_APP_SECRET}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return new Response(await r.text(), { status: r.status, headers: { "Content-Type": "application/json", ...CORS } });
}

// --- short-lived HMAC token issued by the Room on welcome; required for /ice and /sfu/* ---
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
async function hmacKey(env) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(env.SFU_APP_SECRET || env.TURN_KEY_SECRET || "legacy-talk"), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function issueToken(env, payload) {
  const body = b64u(new TextEncoder().encode(JSON.stringify({ ...payload, exp: Date.now() + 6 * 3600 * 1000 })));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(env), new TextEncoder().encode(body));
  return body + "." + b64u(sig);
}
async function verifyToken(env, request) {
  const auth = request.headers.get("Authorization") || "";
  return verifyTokenValue(env, auth.startsWith("Bearer ") ? auth.slice(7) : "");
}
async function verifyTokenValue(env, token) {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  try {
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(env), unb64u(sig), new TextEncoder().encode(body));
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(unb64u(body)));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch { return null; }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (url.pathname === "/health") return json({ ok: true, service: "legacy-talk-rtc", version: 4, sfu: !!env.SFU_APP_ID, turn: !!env.TURN_KEY_ID });

    const roomMatch = url.pathname.match(/^\/room\/([A-Za-z0-9-]{4,16})$/);
    if (roomMatch) {
      if (request.headers.get("Upgrade") !== "websocket") return json({ error: "websocket required" }, 426);
      const id = env.ROOMS.idFromName(roomMatch[1].toUpperCase());
      return env.ROOMS.get(id).fetch(request);
    }

    // Everything below needs a room-issued token (role-scoped).
    const auth = await verifyToken(env, request);
    if (!auth) return json({ error: "unauthorized", text: "انتهت جلستك — أعد فتح السيرفر" }, 401);

    if (url.pathname === "/ice" && request.method === "POST") {
      if (!env.TURN_KEY_ID) return json({ iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }] });
      const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.TURN_KEY_SECRET}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: 3600 }),
      });
      return new Response(await r.text(), { status: r.status, headers: { "Content-Type": "application/json", ...CORS } });
    }

    if (!env.SFU_APP_ID) return json({ error: "sfu not configured" }, 503);
    let body = {};
    if (request.method !== "GET") { try { body = await request.json(); } catch {} }
    if (url.pathname === "/sfu/session" && request.method === "POST") return sfu(env, "POST", "/sessions/new");
    const tracks = url.pathname.match(/^\/sfu\/session\/([\w-]+)\/tracks$/);
    if (tracks && request.method === "POST") {
      const publishing = (body.tracks || []).some((t) => t.location === "local");
      if (publishing && !auth.speak) return json({ error: "forbidden", text: "رتبتك استماع فقط — لا يمكنك النشر في المكالمة" }, 403);
      return sfu(env, "POST", `/sessions/${tracks[1]}/tracks/new`, body);
    }
    const reneg = url.pathname.match(/^\/sfu\/session\/([\w-]+)\/renegotiate$/);
    if (reneg && request.method === "PUT") return sfu(env, "PUT", `/sessions/${reneg[1]}/renegotiate`, body);
    const close = url.pathname.match(/^\/sfu\/session\/([\w-]+)\/close$/);
    if (close && request.method === "PUT") return sfu(env, "PUT", `/sessions/${close[1]}/tracks/close`, body);
    return json({ error: "not found" }, 404);
  },
};

export class Room {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Map(); // ws -> member
    this.server = null;
    this.code = null;
  }
  async load() {
    if (!this.server) this.server = (await this.state.storage.get("server")) || null;
    if (this.server) this.migrate();
    return this.server;
  }
  migrate() {
    const s = this.server;
    s.roles = s.roles || {}; s.muted = s.muted || {}; s.messages = s.messages || {}; s.notes = s.notes || [];
    s.channels = s.channels || [];
    s.guestChat = !!s.guestChat; s.guestSpeak = !!s.guestSpeak;
    s.defaultRole = s.defaultRole === "guest" ? "guest" : "member";
    for (const k of Object.keys(s.roles)) s.roles[k] = normRole(s.roles[k]);
    s.roles[s.ownerId] = "owner";
  }
  async save() { if (this.server) await this.state.storage.put("server", this.server); }
  members() { return [...this.sessions.values()]; }
  broadcast(obj, except = null) {
    const s = JSON.stringify(obj);
    for (const ws of this.sessions.keys()) if (ws !== except) { try { ws.send(s); } catch {} }
  }
  sendTo(memberId, obj) {
    for (const [ws, m] of this.sessions) if (m.id === memberId) { try { ws.send(JSON.stringify(obj)); } catch {} }
  }
  deny(ws, text) { try { ws.send(JSON.stringify({ t: "toast", text })); } catch {} }
  async refreshTokens() {
    for (const [ws, m] of this.sessions) {
      try { ws.send(JSON.stringify({ t: "token", token: await issueToken(this.env, { room: this.code, member: m.id, role: m.role, speak: this.canSpeak(m) }) })); } catch {}
    }
  }
  canChat(m) { return !m.companionOf && (rank(m.role) >= 2 || this.server.guestChat); }
  canSpeak(m) { return !!m.companionOf || rank(m.role) >= 2 || this.server.guestSpeak; }
  async fetch(request) {
    this.code = new URL(request.url).pathname.split("/").pop().toUpperCase();
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    server.addEventListener("message", async (ev) => {
      let data; try { data = JSON.parse(ev.data); } catch { return; }
      try { await this.handle(server, data); } catch (e) { this.deny(server, "حدث خطأ في الخادم — حاول مجدداً"); }
    });
    const drop = () => {
      const m = this.sessions.get(server);
      this.sessions.delete(server);
      if (m) this.broadcast({ t: "presence", members: this.members() });
    };
    server.addEventListener("close", drop);
    server.addEventListener("error", drop);
    return new Response(null, { status: 101, webSocket: client });
  }
  async handle(ws, data) {
    const me = this.sessions.get(ws);
    if (data.t === "hello") {
      await this.load();
      if (!this.server) {
        if (!data.server || data.server.ownerId !== data.me.id) { ws.send(JSON.stringify({ t: "error", text: "no-server" })); return; }
        this.server = data.server;
        this.migrate();
        await this.save();
      } else if (data.server && data.me.id === this.server.ownerId) {
        // Owner reconnect: refresh name/color only; roles/channels/messages stay server-authoritative.
        this.server.name = data.server.name || this.server.name;
        this.server.color = data.server.color || this.server.color;
        await this.save();
      }
      // Android screen-share companion: authenticated by the speaking member's
      // short-lived room token (same device). It may publish ONLY a screen
      // track in voice; chat/admin actions are rejected below.
      let companionOf = null;
      if (data.companionToken || data.companionOf) {
        // Detailed rejection reasons so the app can tell the user exactly
        // what to do (root cause 2026-12-27: old APK shim sent no token).
        const fail = (code) => ws.send(JSON.stringify({ t: "error", text: code }));
        if (!data.companionToken) { fail("companion-no-token"); return; }
        const auth = await verifyTokenValue(this.env, String(data.companionToken || ""));
        if (!auth) { fail("companion-bad-token"); return; }
        if (auth.room !== this.code || auth.member !== data.companionOf || data.me.id !== data.companionOf + "-screen") { fail("companion-mismatch"); return; }
        // Re-check speak against CURRENT role/settings, not only the token:
        // a promotion or guestSpeak toggle after welcome must take effect.
        const curRole = data.companionOf === this.server.ownerId ? "owner" : normRole(this.server.roles[data.companionOf] || this.server.defaultRole);
        if (!(rank(curRole) >= 2 || this.server.guestSpeak)) { fail("companion-guest"); return; }
        companionOf = data.companionOf;
      }
      const role = companionOf ? (companionOf === this.server.ownerId ? "owner" : normRole(this.server.roles[companionOf] || this.server.defaultRole)) : data.me.id === this.server.ownerId ? "owner" : normRole(this.server.roles[data.me.id] || this.server.defaultRole);
      const member = { id: data.me.id, name: String(data.me.name || "ضيف").slice(0, 24), color: data.me.color, status: data.me.status, presence: data.me.presence, role, companionOf, voiceChan: null, micOn: false, camOn: false, sfuSession: null, tracks: [], epoch: null };
      this.sessions.set(ws, member);
      const token = await issueToken(this.env, { room: this.code, member: member.id, role, speak: this.canSpeak(member) });
      ws.send(JSON.stringify({ t: "welcome", server: this.server, members: this.members(), token, role }));
      this.broadcast({ t: "presence", members: this.members() }, ws);
      if (!companionOf) this.broadcast({ t: "chat", m: { id: "sys" + Date.now(), chan: "c1", sys: true, text: `انضم ${member.name} إلى السيرفر 👋`, ts: Date.now() } }, ws);
      return;
    }
    if (!me) return;
    if (me.companionOf && data.t !== "voice-state") return this.deny(ws, "مرافق الشاشة لا يرسل إلا حالة المكالمة");
    const srv = this.server;
    const myRank = rank(me.role);
    switch (data.t) {
      case "chat": {
        const m = data.m || {};
        if (!this.canChat(me)) return this.deny(ws, "أنت ضيف: القراءة والاستماع فقط حتى يفعّل المالك كتابة الضيوف");
        if (srv.muted[me.id] && !String(m.chan).startsWith("dm:")) return this.deny(ws, "أنت مكتوم من المشرفين");
        // Server stamps authorship — no spoofing.
        const msg = { ...m, authorId: me.id, authorName: me.name, authorColor: me.color, text: String(m.text || "").slice(0, 2000), ts: m.ts || Date.now() };
        if (String(msg.chan).startsWith("dm:")) {
          const other = msg.chan.slice(3).split("|").find((x) => x !== me.id);
          if (other) this.sendTo(other, { t: "chat", m: msg });
          return;
        }
        if (!srv.channels.some((c) => c.id === msg.chan && c.type === "text")) return this.deny(ws, "القناة غير موجودة");
        srv.messages[msg.chan] = srv.messages[msg.chan] || [];
        if (!srv.messages[msg.chan].some((x) => x.id === msg.id)) {
          srv.messages[msg.chan].push(msg);
          srv.messages[msg.chan] = srv.messages[msg.chan].slice(-300);
          await this.save();
        }
        this.broadcast({ t: "chat", m: msg }, ws);
        return;
      }
      case "presence": {
        const mine = (data.members || []).find((m) => m.id === me.id);
        if (mine) Object.assign(me, { name: String(mine.name || me.name).slice(0, 24), status: mine.status, presence: mine.presence, color: mine.color });
        this.broadcast({ t: "presence", members: this.members() }, ws);
        return;
      }
      case "voice-state": {
        if (data.chan && !srv.channels.some((c) => c.id === data.chan && c.type === "voice")) return this.deny(ws, "القناة الصوتية غير موجودة");
        const speak = this.canSpeak(me);
        me.voiceChan = data.chan || null;
        me.micOn = !me.companionOf && speak && !!data.micOn;
        me.camOn = speak && !!data.camOn;
        me.sfuSession = speak ? data.sfuSession || null : null;
        me.tracks = speak && Array.isArray(data.tracks) ? data.tracks.filter((t) => (me.companionOf ? t === "screen" : ["mic", "camera", "screen"].includes(t))) : [];
        me.epoch = data.epoch || null;
        this.broadcast({ t: "voice-state", from: me.id, chan: me.voiceChan, micOn: me.micOn, camOn: me.camOn, sfuSession: me.sfuSession, tracks: me.tracks, epoch: me.epoch }, ws);
        this.broadcast({ t: "presence", members: this.members() }, ws);
        return;
      }
      case "channel-add": {
        if (myRank < 3) return this.deny(ws, "إنشاء القنوات للمالك والمشرفين فقط");
        const chan = data.chan || {};
        if (!chan.id || !["text", "voice"].includes(chan.type)) return this.deny(ws, "قناة غير صالحة");
        if (srv.channels.some((c) => c.id === chan.id)) return;
        const clean = { id: String(chan.id).slice(0, 40), name: String(chan.name || "قناة").slice(0, 32), type: chan.type, topic: String(chan.topic || "").slice(0, 120) };
        srv.channels.push(clean); srv.messages[clean.id] = srv.messages[clean.id] || [];
        await this.save();
        this.broadcast({ t: "channel-add", chan: clean }); // to everyone incl. sender (confirmation)
        return;
      }
      case "channel-del": {
        if (myRank < 3) return this.deny(ws, "حذف القنوات للمالك والمشرفين فقط");
        if (["c1", "v1"].includes(data.id)) return this.deny(ws, "لا يمكن حذف القناة الأساسية");
        srv.channels = srv.channels.filter((c) => c.id !== data.id);
        delete srv.messages[data.id];
        for (const m of this.sessions.values()) if (m.voiceChan === data.id) { m.voiceChan = null; m.sfuSession = null; m.tracks = []; }
        await this.save();
        this.broadcast({ t: "channel-del", id: data.id });
        this.broadcast({ t: "presence", members: this.members() });
        return;
      }
      case "channel-rename": {
        if (myRank < 3) return this.deny(ws, "تعديل القنوات للمالك والمشرفين فقط");
        const c = srv.channels.find((x) => x.id === data.id);
        if (!c) return;
        c.name = String(data.name || c.name).slice(0, 32);
        await this.save();
        this.broadcast({ t: "channel-rename", id: c.id, name: c.name });
        return;
      }
      case "server-settings": {
        if (myRank < 4) return this.deny(ws, "إعدادات السيرفر للمالك والمشرف العام فقط");
        if (typeof data.guestChat === "boolean") srv.guestChat = data.guestChat;
        if (typeof data.guestSpeak === "boolean") srv.guestSpeak = data.guestSpeak;
        if (["member", "guest"].includes(data.defaultRole)) srv.defaultRole = data.defaultRole;
        await this.save();
        this.broadcast({ t: "server-settings", guestChat: srv.guestChat, guestSpeak: srv.guestSpeak, defaultRole: srv.defaultRole });
        await this.refreshTokens();
        return;
      }
      case "role": {
        const target = [...this.sessions.values()].find((m) => m.id === data.id);
        const targetRole = target ? target.role : normRole(srv.roles[data.id] || srv.defaultRole);
        const newRole = normRole(data.role);
        if (data.id === srv.ownerId) return this.deny(ws, "لا يمكن تغيير رتبة المالك");
        if (myRank < 4) return this.deny(ws, "تغيير الرتب للمالك والمشرف العام فقط");
        if (rank(targetRole) >= myRank) return this.deny(ws, "لا يمكنك تعديل رتبة من هو بمستواك أو أعلى");
        if (rank(newRole) >= myRank) return this.deny(ws, "لا يمكنك منح رتبة بمستواك أو أعلى");
        srv.roles[data.id] = newRole;
        for (const m of this.sessions.values()) if (m.id === data.id) m.role = newRole;
        await this.save();
        this.broadcast({ t: "role", id: data.id, role: newRole });
        this.broadcast({ t: "presence", members: this.members() });
        await this.refreshTokens();
        return;
      }
      case "mute": case "kick": {
        const target = [...this.sessions.values()].find((m) => m.id === data.id);
        const targetRole = target ? target.role : normRole(srv.roles[data.id] || srv.defaultRole);
        if (myRank < 3) return this.deny(ws, "الكتم والطرد للمشرفين فقط");
        if (data.id === srv.ownerId || rank(targetRole) >= myRank) return this.deny(ws, "لا يمكنك كتم أو طرد من هو بمستواك أو أعلى");
        if (data.t === "mute") {
          srv.muted[data.id] = !!data.muted;
          await this.save();
          this.broadcast({ t: "mute", id: data.id, muted: !!data.muted });
        } else {
          this.sendTo(data.id, { t: "kick", id: data.id });
          for (const [w, m] of this.sessions) if (m.id === data.id) { try { w.close(4001, "kicked"); } catch {} this.sessions.delete(w); }
          this.broadcast({ t: "presence", members: this.members() });
        }
        return;
      }
      case "pin": {
        const list = srv.messages[data.chan] || [];
        const msg = list.find((x) => x.id === data.msgId);
        if (!msg) return;
        if (myRank < 3 && msg.authorId !== me.id) return this.deny(ws, "التثبيت للمشرفين أو صاحب الرسالة");
        msg.pinned = !!data.pinned;
        await this.save();
        this.broadcast({ t: "pin", chan: data.chan, msgId: data.msgId, pinned: msg.pinned }, ws);
        return;
      }
      case "note": {
        if (rank(me.role) < 2) return this.deny(ws, "الضيوف لا يضيفون ملاحظات");
        const note = { id: String(data.note?.id || ""), text: String(data.note?.text || "").slice(0, 500), by: me.name, byId: me.id, ts: Date.now() };
        if (!note.id || !note.text) return;
        if (!srv.notes.some((n) => n.id === note.id)) { srv.notes.unshift(note); srv.notes = srv.notes.slice(0, 100); await this.save(); }
        this.broadcast({ t: "note", note }, ws);
        return;
      }
      case "note-del": {
        const note = srv.notes.find((n) => n.id === data.id);
        if (note && myRank < 3 && note.byId !== me.id) return this.deny(ws, "حذف ملاحظات الآخرين للمشرفين فقط");
        srv.notes = srv.notes.filter((n) => n.id !== data.id);
        await this.save();
        this.broadcast({ t: "note-del", id: data.id }, ws);
        return;
      }
      case "typing": case "reaction": case "poll-vote": {
        if (rank(me.role) < 2 && data.t !== "typing") return this.deny(ws, "الضيوف للقراءة والاستماع فقط");
        this.broadcast({ ...data, from: me.id }, ws);
        return;
      }
      case "focus": {
        if (rank(me.role) < 2) return this.deny(ws, "الضيوف لا يبدأون مؤقّت التركيز");
        this.broadcast({ t: "focus", minutes: Math.min(120, Math.max(1, +data.minutes || 25)), by: me.name }, ws);
        return;
      }
      default:
        return; // unknown types are dropped, never blindly relayed
    }
  }
}
