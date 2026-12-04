/* transport.js
 * 브라우저끼리 직접 연결(WebRTC/PeerJS)하던 것을 MQTT 중계 서버 경유로 바꿉니다.
 * LTE·5G, 회사·학교망처럼 서로 다른 네트워크에 있어도 일반 웹(WSS)으로만 통신하므로 연결됩니다.
 * script.js는 기존 PeerJS와 같은 사용법(new Peer, peer.connect, conn.send ...)을 그대로 씁니다.
 */
(function () {
  const BROKERS = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt'
  ];
  const BASE = 'i3lab-coffee-lottery-v2/';
  const PING_MS = 4000;        // 살아있음 신호 주기
  const TIMEOUT_MS = 25000;    // 이 시간 동안 소식이 없으면 연결 끊김으로 처리
  const CHECK_MS = 2500;       // 같은 방 코드가 이미 있는지 확인하는 대기 시간
  const JOIN_WAIT_MS = 6000;   // 방장이 응답하지 않으면 '방 없음'으로 처리

  function rid(n) {
    const c = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let s = '';
    for (let i = 0; i < n; i += 1) s += c[Math.floor(Math.random() * c.length)];
    return s;
  }

  class Emitter {
    constructor() { this._h = {}; }
    on(e, f) { (this._h[e] = this._h[e] || []).push(f); return this; }
    emit(e, ...a) {
      (this._h[e] || []).slice().forEach(f => {
        try { f(...a); } catch (err) { console.error(err); }
      });
    }
  }

  function connectBroker(index, opts, onReady, onFail) {
    if (index >= BROKERS.length) { onFail(); return; }
    let settled = false;
    const client = mqtt.connect(BROKERS[index], { ...opts, connectTimeout: 6000, reconnectPeriod: 2000, clean: true });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      client.end(true);
      connectBroker(index + 1, opts, onReady, onFail);
    }, 7000);
    client.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      onReady(client);
    });
  }

  class DataConnection extends Emitter {
    constructor(owner, remoteId, cid) {
      super();
      this._owner = owner;
      this.peer = remoteId;
      this.cid = cid;
      this.open = false;
      this._closed = false;
      this.lastSeen = Date.now();
    }
    _raw(type, data) {
      this._owner._send(this.peer, { type, cid: this.cid, from: this._owner.id, data });
    }
    send(data) { if (this.open && !this._closed) this._raw('data', data); }
    close() {
      if (this._closed) return;
      this._raw('close');
      this._shut();
    }
    _shut() {
      if (this._closed) return;
      this._closed = true;
      this.open = false;
      this._owner._conns.delete(this.cid);
      this.emit('close');
    }
  }

  class Peer extends Emitter {
    constructor(id) {
      super();
      this._wantId = typeof id === 'string' ? id : null;
      this.id = this._wantId || ('g' + rid(12));
      this.destroyed = false;
      this.open = false;
      this._conns = new Map();
      const opts = { clientId: 'cl_' + rid(14) };
      if (typeof mqtt === 'undefined') {
        setTimeout(() => this.emit('error', { type: 'network' }), 0);
        return;
      }
      connectBroker(0, opts,
        client => this._ready(client),
        () => { if (!this.destroyed) this.emit('error', { type: 'network' }); });
      this._timer = setInterval(() => this._tick(), PING_MS);
    }

    _ready(client) {
      if (this.destroyed) { client.end(true); return; }
      this._client = client;
      client.on('message', (topic, buf) => this._onMessage(topic, buf));
      client.on('offline', () => { if (!this.destroyed) this.emit('disconnected'); });
      client.subscribe(BASE + 'p/' + this.id, { qos: 1 }, () => {
        if (this.destroyed) return;
        if (!this._wantId) { this.open = true; this.emit('open', this.id); return; }
        this._probe(this.id, taken => {
          if (this.destroyed) return;
          if (taken) { this.emit('error', { type: 'unavailable-id' }); return; }
          this.open = true;
          this.emit('open', this.id);
        });
      });
    }

    // 같은 ID(방 코드)를 이미 쓰는 방장이 있는지 직접 물어봄
    _probe(id, cb) {
      const nonce = rid(12);
      this._myNonce = nonce;
      const replyTopic = BASE + 'r/' + nonce;
      let taken = false;
      const handler = t => { if (t === replyTopic) taken = true; };
      this._client.on('message', handler);
      this._client.subscribe(replyTopic, { qos: 1 }, () => {
        this._client.publish(BASE + 'p/' + id, JSON.stringify({ type: 'probe', nonce }), { qos: 1 });
        setTimeout(() => {
          this._client.removeListener('message', handler);
          this._client.unsubscribe(replyTopic);
          cb(taken);
        }, CHECK_MS);
      });
    }

    _send(to, obj) {
      if (!this._client) return;
      this._client.publish(BASE + 'p/' + to, JSON.stringify(obj), { qos: 1 });
    }

    _onMessage(topic, buf) {
      if (topic !== BASE + 'p/' + this.id) return;
      let m;
      try { m = JSON.parse(buf.toString()); } catch (e) { return; }
      if (m && m.type === 'probe') {
        if (this.open && m.nonce && m.nonce !== this._myNonce) {
          this._client.publish(BASE + 'r/' + m.nonce, 'taken', { qos: 1 });
        }
        return;
      }
      if (!m || !m.cid || !m.from) return;
      let conn = this._conns.get(m.cid);

      if (m.type === 'open') {
        if (conn) return;
        conn = new DataConnection(this, m.from, m.cid);
        conn.open = true;
        this._conns.set(m.cid, conn);
        this.emit('connection', conn);
        conn._raw('ack');
        setTimeout(() => conn.emit('open'), 0);
        return;
      }
      if (!conn) {
        // 모르는 연결(예: 방장이 새로고침함) → 끊겼다고 알려줌
        if (m.type !== 'close') this._send(m.from, { type: 'close', cid: m.cid, from: this.id });
        return;
      }
      conn.lastSeen = Date.now();
      if (m.type === 'ack') {
        if (!conn.open) { conn.open = true; conn.emit('open'); }
      } else if (m.type === 'data') {
        conn.emit('data', m.data);
      } else if (m.type === 'close') {
        conn._shut();
      }
    }

    connect(remoteId) {
      const conn = new DataConnection(this, remoteId, rid(12));
      this._conns.set(conn.cid, conn);
      setTimeout(() => {
        if (!this._client || this.destroyed) return;
        conn.lastSeen = Date.now();
        conn._raw('open');
        setTimeout(() => {
          if (this.destroyed || conn._closed || conn.open) return;
          conn._closed = true;
          this._conns.delete(conn.cid);
          this.emit('error', { type: 'peer-unavailable' });
        }, JOIN_WAIT_MS);
      }, 0);
      return conn;
    }

    _tick() {
      if (!this._client || this.destroyed) return;
      const now = Date.now();
      this._conns.forEach(conn => {
        if (conn.open) conn._raw('ping');
        if (now - conn.lastSeen > TIMEOUT_MS) conn._shut();
      });
    }

    reconnect() { /* MQTT가 자동으로 다시 연결함 */ }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      clearInterval(this._timer);
      this._conns.forEach(c => { try { c._raw('close'); } catch (e) { /* 무시 */ } c._closed = true; c.open = false; });
      this._conns.clear();
      if (this._client) {
        const client = this._client;
        setTimeout(() => client.end(false), 400);
      }
    }
  }

  // 창을 닫을 때 상대에게 바로 '나감'을 알림
  const peers = new Set();
  const OrigPeer = Peer;
  window.Peer = function (id) { const p = new OrigPeer(id); peers.add(p); return p; };
  window.addEventListener('pagehide', () => peers.forEach(p => p.destroy()));
})();
