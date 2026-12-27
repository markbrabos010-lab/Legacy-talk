// Legacy Talk realtime backend — Cloudflare Worker + Durable Object rooms + Realtime SFU/TURN proxy.
// Secrets (Worker secret bindings, never in this repo): SFU_APP_ID, SFU_APP_SECRET, TURN_KEY_ID, TURN_KEY_SECRET.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...CORS } });

async function sfu(env, method, path, body) {
  const r = await fetch(`https://rtc.live.cloudflare.com/v1/apps/${env.SFU_APP_ID}${path}`, {
    method,
    headers: body === undefined ? { Authorization: `Bearer ${env.SFU_APP_SECRET}` } : { Authorization: `Bearer ${env.SFU_APP_SECRET}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return new Response(text, { status: r.status, headers: { "Content-Type": "application/json", ...CORS } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    if (url.pathname === "/health") return json({ ok: true, service: "legacy-talk-rtc", sfu: !!env.SFU_APP_ID, turn: !!env.TURN_KEY_ID });

    // Room WebSocket (chat / presence / signaling relay)
    const roomMatch = url.pathname.match(/^\/room\/([A-Za-z0-9-]{4,16})$/);
    if (roomMatch) {
      if (request.headers.get("Upgrade") !== "websocket") return json({ error: "websocket required" }, 426);
      const id = env.ROOMS.idFromName(roomMatch[1].toUpperCase());
      return env.ROOMS.get(id).fetch(request);
    }

    // TURN short-lived credentials
    if (url.pathname === "/ice" && request.method === "POST") {
      if (!env.TURN_KEY_ID) return json({ iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }] });
      const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.TURN_KEY_SECRET}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: 3600 }),
      });
      return new Response(await r.text(), { status: r.status, headers: { "Content-Type": "application/json", ...CORS } });
    }

    // SFU session/track proxy (secret stays server-side)
    if (!env.SFU_APP_ID) return json({ error: "sfu not configured" }, 503);
    let body = {};
    if (request.method !== "GET") { try { body = await request.json(); } catch {} }
    if (url.pathname === "/sfu/session" && request.method === "POST") return sfu(env, "POST", "/sessions/new");
    const tracks = url.pathname.match(/^\/sfu\/session\/([\w-]+)\/tracks$/);
    if (tracks && request.method === "POST") return sfu(env, "POST", `/sessions/${tracks[1]}/tracks/new`, body);
    const reneg = url.pathname.match(/^\/sfu\/session\/([\w-]+)\/renegotiate$/);
    if (reneg && request.method === "PUT") return sfu(env, "PUT", `/sessions/${reneg[1]}/renegotiate`, body);
    const close = url.pathname.match(/^\/sfu\/session\/([\w-]+)\/close$/);
    if (close && request.method === "PUT") return sfu(env, "PUT", `/sessions/${close[1]}/tracks/close`, body);

    return json({ error: "not found" }, 404);
  },
};

export class Room {
  constructor(state) {
    this.state = state;
    this.sessions = new Map(); // ws -> member
    this.server = null;
  }
  async load() {
    if (!this.server) this.server = (await this.state.storage.get("server")) || null;
    return this.server;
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
  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    server.addEventListener("message", async (ev) => {
      let data; try { data = JSON.parse(ev.data); } catch { return; }
      await this.handle(server, data);
    });
    const drop = async () => {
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
        if (!data.server) { ws.send(JSON.stringify({ t: "error", text: "no-server" })); return; }
        this.server = data.server;
        await this.save();
      } else if (data.server && data.me.id === this.server.ownerId) {
        // Owner reconnecting may refresh channels/roles; keep stored messages.
        const msgs = this.server.messages;
        this.server = { ...data.server, messages: msgs };
        await this.save();
      }
      const member = { ...data.me, role: this.server.roles?.[data.me.id] || (data.me.id === this.server.ownerId ? "owner" : "member"), voiceChan: null };
      this.sessions.set(ws, member);
      ws.send(JSON.stringify({ t: "welcome", server: this.server, members: this.members() }));
      this.broadcast({ t: "presence", members: this.members() }, ws);
      this.broadcast({ t: "chat", m: { id: "sys" + Date.now(), chan: "c1", sys: true, text: `انضم ${member.name} إلى السيرفر 👋`, ts: Date.now() } }, ws);
      return;
    }
    if (!me) return;
    const srv = this.server;
    switch (data.t) {
      case "chat": {
        if (srv.muted?.[me.id] && !data.m.chan.startsWith("dm:")) { ws.send(JSON.stringify({ t: "toast", text: "أنت مكتوم من المشرفين" })); return; }
        if (data.m.chan.startsWith("dm:")) {
          const other = data.m.chan.slice(3).split("|").find((x) => x !== me.id);
          if (other) this.sendTo(other, data);
          return;
        }
        srv.messages[data.m.chan] = srv.messages[data.m.chan] || [];
        if (!srv.messages[data.m.chan].some((x) => x.id === data.m.id)) {
          srv.messages[data.m.chan].push(data.m);
          srv.messages[data.m.chan] = srv.messages[data.m.chan].slice(-300);
          await this.save();
        }
        this.broadcast(data, ws);
        return;
      }
      case "relay-to": this.sendTo(data.to, data.inner); return;
      case "presence": {
        const mine = (data.members || []).find((m) => m.id === me.id);
        if (mine) Object.assign(me, { name: mine.name, status: mine.status, presence: mine.presence, color: mine.color });
        this.broadcast({ t: "presence", members: this.members() }, ws);
        return;
      }
      case "voice-state": me.voiceChan = data.chan; me.micOn = data.micOn; me.camOn = data.camOn; me.sfuSession = data.sfuSession || null;
        this.broadcast(data, ws); this.broadcast({ t: "presence", members: this.members() }, ws); return;
      case "channel-add":
        if (["owner", "mod"].includes(me.role) && !srv.channels.some((c) => c.id === data.chan.id)) {
          srv.channels.push(data.chan); srv.messages[data.chan.id] = srv.messages[data.chan.id] || []; await this.save();
        }
        this.broadcast(data, ws); return;
      case "note":
        if (!srv.notes.some((n) => n.id === data.note.id)) { srv.notes.unshift(data.note); srv.notes = srv.notes.slice(0, 100); await this.save(); }
        this.broadcast(data, ws); return;
      case "note-del": srv.notes = srv.notes.filter((n) => n.id !== data.id); await this.save(); this.broadcast(data, ws); return;
      case "role": case "mute": case "kick": {
        if (!["owner", "mod"].includes(me.role)) return;
        if (data.t === "role") { srv.roles[data.id] = data.role; for (const m of this.sessions.values()) if (m.id === data.id) m.role = data.role; }
        if (data.t === "mute") { srv.muted = srv.muted || {}; srv.muted[data.id] = data.muted; }
        await this.save();
        if (data.t === "kick") { this.sendTo(data.id, data); for (const [w, m] of this.sessions) if (m.id === data.id) { try { w.close(4001, "kicked"); } catch {} this.sessions.delete(w); } this.broadcast({ t: "presence", members: this.members() }); }
        else this.broadcast(data, ws);
        return;
      }
      default: this.broadcast(data, ws); // typing, reaction, pin, poll-vote, focus, toast…
    }
  }
}
