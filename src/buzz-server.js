import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { rankBuzzes, roundMs } from './judge.js';

export const MAX_PLAYERS = 60;
export const MAX_PLAYERS_LIMIT = 200;
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0, 1
export const DEFAULT_CONFIG = Object.freeze({
  countdownMs: 3000,
  tieWindowMs: 30,
  openTimeoutMs: 60_000,
  collectMs: 450,
});

const NAME_MAX = 16;
const PING_INTERVAL_MS = 2500;
const IDLE_TTL_MS = 12 * 60 * 60 * 1000;

function cleanName(raw) {
  if (typeof raw !== 'string') return { ok: false, message: '先取一个代号吧。' };
  let name = raw.normalize('NFC').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '');
  if (/[\u0000-\u001f\u007f]/.test(name)) return { ok: false, message: '代号里不能有控制字符。' };
  name = name.trim().replace(/\s+/g, ' ');
  const len = Array.from(name).length;
  if (len === 0) return { ok: false, message: '先取一个代号吧。' };
  if (len > NAME_MAX) return { ok: false, message: `代号最多 ${NAME_MAX} 个字。` };
  return { ok: true, name };
}

function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

function isIntInRange(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Room and round state for the buzzer. Transport is injected via attachSocket,
 * so the same instance is used by the HTTP/WebSocket server and unit tests.
 */
export class BuzzServer extends EventEmitter {
  constructor({
    now = () => Date.now(),
    idleTtlMs = IDLE_TTL_MS,
    cleanupIntervalMs = 60_000,
    maxPlayers = MAX_PLAYERS,
  } = {}) {
    super();
    if (!Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > MAX_PLAYERS_LIMIT) {
      throw new RangeError(`maxPlayers 必须是 2～${MAX_PLAYERS_LIMIT} 的整数。`);
    }
    this.now = now;
    this.idleTtlMs = idleTtlMs;
    this.maxPlayers = maxPlayers;
    this.rooms = new Map();
    this.connections = new Map(); // WsConnection -> client context
    this.probeSeq = 0;
    this.cleanupTimer = setInterval(() => this.cleanup(), cleanupIntervalMs);
    this.cleanupTimer.unref?.();
  }

  stop() {
    clearInterval(this.cleanupTimer);
    for (const room of this.rooms.values()) this.clearRoundTimers(room);
    for (const conn of this.connections.keys()) conn.close(1001, 'Server shutting down');
    this.connections.clear();
    this.rooms.clear();
  }

  createRoom() {
    let code;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      code = Array.from({ length: 4 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
      if (!this.rooms.has(code)) break;
      code = null;
    }
    if (!code) throw new Error('Could not allocate a room code');
    const now = this.now();
    const room = {
      code,
      hostKey: crypto.randomBytes(24).toString('base64url'),
      createdAt: now,
      updatedAt: now,
      locked: false,
      config: { ...DEFAULT_CONFIG },
      players: new Map(),
      playerTokens: new Map(),
      hostConn: null,
      round: { seq: 0, status: 'idle' },
    };
    this.rooms.set(code, room);
    return { code, hostKey: room.hostKey }
  }

  getRoom(code) {
    return this.rooms.get(String(code || '').trim().toUpperCase());
  }

  attachSocket(conn) {
    const client = {
      conn,
      socketConn: conn,
      role: null,
      room: null,
      playerId: null,
      name: null,
      bucket: { tokens: 80, updatedAt: this.now() },
    };
    this.connections.set(conn, client);
    conn.on('message', (raw) => this.onRawMessage(client, raw));
    conn.on('close', () => this.onClose(client));
  }

  // ---------------------------------------------------------------------------
  // Incoming messages
  // ---------------------------------------------------------------------------

  onRawMessage(client, raw) {
    if (!this.takeToken(client)) {
      this.sendError(client, 'RATE_LIMITED', '操作太快了，缓一口气。');
      return;
    }
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      this.sendError(client, 'BAD_MESSAGE', '消息格式不正确。');
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
      this.sendError(client, 'BAD_MESSAGE', '消息格式不正确。');
      return;
    }
    try {
      this.route(client, msg);
    } catch (error) {
      // Never let a malformed client message take down the room.
      this.sendError(client, 'INTERNAL', '服务暂时处理不了这条操作，请重试。');
      this.emit('serverError', error);
    }
  }

  takeToken(client) {
    const now = this.now();
    const elapsed = Math.max(0, now - client.bucket.updatedAt);
    client.bucket.tokens = Math.min(80, client.bucket.tokens + (elapsed / 1000) * 30);
    client.bucket.updatedAt = now;
    if (client.bucket.tokens < 1) return false;
    client.bucket.tokens -= 1;
    return true;
  }

  route(client, msg) {
    switch (msg.type) {
      case 'hello':
        return this.onHello(client, msg);
      case 'time.sync':
        return this.onTimeSync(client, msg);
      case 'probe.pong':
        return this.onProbePong(client, msg);
      case 'resync':
        if (!client.room) return this.sendError(client, 'NOT_IN_ROOM', '还没进入房间。');
        return this.send(client, { type: 'snapshot', snapshot: this.snapshot(client.room) });
      case 'buzz':
        return this.onBuzz(client, msg);
      default:
        if (msg.type.startsWith('host.')) return this.onHostMessage(client, msg);
        return this.sendError(client, 'UNKNOWN_TYPE', '不认识这条操作。');
    }
  }

  onHello(client, msg) {
    if (client.role) return this.sendError(client, 'ALREADY_HELLO', '已经抵达房间了。');
    if (msg.role !== 'host' && msg.role !== 'player') {
      return this.sendError(client, 'BAD_ROLE', '请选择以主持或参赛伙伴身份进入。');
    }
    const room = this.getRoom(msg.room);
    if (!room) return this.sendError(client, 'ROOM_NOT_FOUND', '没有找到这个房间，确认一下房间码。');

    if (msg.role === 'host') {
      if (!sameSecret(msg.hostKey, room.hostKey)) {
        return this.sendError(client, 'HOST_DENIED', '主持口令不正确。请用开启房间时的主持链接进入。');
      }
      const oldConn = room.hostConn;
      client.role = 'host';
      client.room = room;
      client.name = '主持';
      room.hostConn = client.conn;
      room.updatedAt = this.now();
      if (oldConn && oldConn !== client.conn) {
        oldConn.close(4001, '主持台已在另一处打开');
      }
      this.send(client, {
        type: 'welcome',
        you: { role: 'host' },
        snapshot: this.snapshot(room),
      });
      this.broadcastSnapshot(room);
      return;
    }

    // Player: a valid token resumes the same seat after refresh / reconnect.
    const token = typeof msg.token === 'string' ? msg.token : '';
    // A client may generate its own resume token before the first hello. That
    // makes the join idempotent if the socket drops after the server created
    // the seat but before the welcome reached the browser.
    const clientToken = /^[A-Za-z0-9_-]{24,128}$/.test(token) ? token : null;
    const existingId = token ? room.playerTokens.get(token) : null;
    const existing = existingId ? room.players.get(existingId) : null;
    if (existing) {
      const oldConn = existing.conn;
      existing.conn = client.conn;
      existing.disconnectedAt = null;
      existing.lastSeenAt = this.now();
      client.role = 'player';
      client.room = room;
      client.playerId = existing.id;
      client.name = existing.name;
      this.resetLatency(existing);
      existing.probeTimer = this.startProbes(room, existing, client.conn);
      room.updatedAt = this.now();
      if (oldConn && oldConn !== client.conn) {
        oldConn.close(4001, '这个星位已在另一处重新连接');
      }
      this.send(client, {
        type: 'welcome',
        you: { role: 'player', playerId: existing.id, name: existing.name, token: existing.token },
        snapshot: this.snapshot(room),
      });
      this.broadcastSnapshot(room, client.conn);
      return;
    }

    if (room.locked) return this.sendError(client, 'ROOM_LOCKED', '主持已暂停新伙伴入场，已在房间的伙伴仍可重连。');
    if (room.players.size >= this.maxPlayers) {
      return this.sendError(client, 'ROOM_FULL', `这个房间最多 ${this.maxPlayers} 位参赛伙伴，位置已经满了。`);
    }
    const cleaned = cleanName(msg.name);
    if (!cleaned.ok) return this.sendError(client, 'BAD_NAME', cleaned.message);
    const folded = cleaned.name.toLocaleLowerCase();
    for (const p of room.players.values()) {
      if (p.name.toLocaleLowerCase() === folded) {
        return this.sendError(client, 'NAME_TAKEN', '这个代号已经被使用了，换一个吧。');
      }
    }
    let id;
    do {
      id = `p_${crypto.randomBytes(6).toString('hex')}`;
    } while (room.players.has(id));
    const playerToken = clientToken || crypto.randomBytes(24).toString('base64url');
    const now = this.now();
    const player = {
      id,
      name: cleaned.name,
      token: playerToken,
      conn: client.conn,
      joinedAt: now,
      lastSeenAt: now,
      disconnectedAt: null,
      latency: { minRtt: null, lastRtt: null, sampleCount: 0 },
      pendingPings: new Map(),
      probeTimer: null,
    };
    room.players.set(id, player);
    room.playerTokens.set(playerToken, id);
    client.role = 'player';
    client.room = room;
    client.playerId = id;
    client.name = player.name;
    room.updatedAt = now;
    player.probeTimer = this.startProbes(room, player, client.conn);
    this.send(client, {
      type: 'welcome',
      you: { role: 'player', playerId: id, name: player.name, token: playerToken },
      snapshot: this.snapshot(room),
    });
    this.broadcastSnapshot(room, client.conn);
  }

  onTimeSync(client, msg) {
    if (!client.room) return this.sendError(client, 'NOT_IN_ROOM', '还没进入房间。');
    const recv = this.now();
    this.send(client, {
      type: 'time.sync.result',
      id: msg.id,
      clientSentAt: msg.clientSentAt,
      serverRecvAt: recv,
      serverSendAt: this.now(),
    });
  }

  onHostMessage(client, msg) {
    if (client.role !== 'host' || !client.room) {
      return this.sendError(client, 'FORBIDDEN', '只有主持可以操作。');
    }
    const room = client.room;
    if (room.hostConn !== client.conn) return this.sendError(client, 'FORBIDDEN', '这个主持台已被替换。');

    switch (msg.type) {
      case 'host.arm':
        return this.armRound(client, room);
      case 'host.cancel':
        return this.cancelFromHost(room);
      case 'host.close':
        return this.closeFromHost(room);
      case 'host.lock':
        room.locked = Boolean(msg.locked);
        room.updatedAt = this.now();
        return this.broadcastSnapshot(room);
      case 'host.config':
        return this.updateConfig(client, room, msg);
      case 'host.kick':
        return this.kickPlayer(client, room, msg);
      default:
        return this.sendError(client, 'UNKNOWN_TYPE', '不认识这条主持操作。');
    }
  }

  updateConfig(client, room, msg) {
    if (room.round.status !== 'idle' && room.round.status !== 'result') {
      return this.sendError(client, 'INVALID_STATE', '一轮进行中，结束后才能改设置。');
    }
    const next = { ...room.config };
    if (msg.countdownMs !== undefined) {
      if (!isIntInRange(msg.countdownMs, 1000, 10000)) {
        return this.sendError(client, 'BAD_CONFIG', '倒计时需在 1～10 秒之间。');
      }
      next.countdownMs = msg.countdownMs;
    }
    if (msg.tieWindowMs !== undefined) {
      if (!isIntInRange(msg.tieWindowMs, 0, 150)) {
        return this.sendError(client, 'BAD_CONFIG', '同时到达范围需在 0～150 毫秒之间。');
      }
      next.tieWindowMs = msg.tieWindowMs;
    }
    if (msg.openTimeoutMs !== undefined) {
      if (!isIntInRange(msg.openTimeoutMs, 5000, 300000)) {
        return this.sendError(client, 'BAD_CONFIG', '等待回应的超时需在 5～300 秒之间。');
      }
      next.openTimeoutMs = msg.openTimeoutMs;
    }
    if (msg.collectMs !== undefined) {
      if (!isIntInRange(msg.collectMs, 100, 1500)) {
        return this.sendError(client, 'BAD_CONFIG', '收尾等待需在 100～1500 毫秒之间。');
      }
      next.collectMs = msg.collectMs;
    }
    room.config = next;
    room.updatedAt = this.now();
    this.broadcastSnapshot(room);
    this.emit('config', { room: room.code, config: next });
  }

  kickPlayer(client, room, msg) {
    if (room.round.status !== 'idle' && room.round.status !== 'result') {
      return this.sendError(client, 'INVALID_STATE', '一轮进行中，结束后才能请离星位。');
    }
    const player = room.players.get(msg.playerId);
    if (!player) return this.sendError(client, 'PLAYER_NOT_FOUND', '找不到这位参赛伙伴。');
    this.removePlayer(room, player, '主持已将你请出房间。');
    this.broadcastSnapshot(room);
  }

  removePlayer(room, player, reason) {
    this.clearProbes(player);
    room.players.delete(player.id);
    room.playerTokens.delete(player.token);
    const conn = player.conn;
    player.conn = null;
    if (conn) {
      this.sendRaw(conn, { type: 'kicked', reason, message: reason });
      conn.close(4003, 'Removed by host');
    }
    // If a buzz was recorded before removal (should only be possible outside
    // an active round), make sure the round snapshot cannot reference them.
    room.updatedAt = this.now();
  }

  // ---------------------------------------------------------------------------
  // Round lifecycle
  // ---------------------------------------------------------------------------

  armRound(client, room) {
    if (room.round.status === 'armed' || room.round.status === 'open') {
      return this.sendError(client, 'INVALID_STATE', '这一轮还没结束。');
    }
    const now = this.now();
    this.clearRoundTimers(room);
    const seq = (room.round.seq || 0) + 1;
    const config = { ...room.config };
    room.round = {
      seq,
      status: 'armed',
      armedAt: now,
      openAt: now + config.countdownMs,
      countdownMs: config.countdownMs,
      tieWindowMs: config.tieWindowMs,
      openTimeoutMs: config.openTimeoutMs,
      collectMs: config.collectMs,
      openedAt: null,
      deadlineAt: null,
      closeAt: null,
      firstBuzzAt: null,
      fouls: new Set(),
      buzzes: new Map(),
      result: null,
      armTimer: null,
      deadlineTimer: null,
      graceTimer: null,
    };
    room.updatedAt = now;
    this.broadcast(room, { type: 'round.armed', round: this.roundView(room), serverNow: this.now() });
    room.round.armTimer = setTimeout(() => this.onArmTimer(room, seq), Math.max(0, room.round.openAt - this.now()));
    room.round.armTimer.unref?.();
    this.emit('round.armed', { room: room.code, seq, openAt: room.round.openAt });
  }

  onArmTimer(room, seq) {
    const round = room.round;
    if (!round || round.seq !== seq || round.status !== 'armed') return;
    const now = this.now();
    if (now < round.openAt) {
      round.armTimer = setTimeout(() => this.onArmTimer(room, seq), Math.max(1, round.openAt - now));
      round.armTimer.unref?.();
      return;
    }
    this.openRound(room, round.openAt);
  }

  openRound(room, openedAt = this.now()) {
    const round = room.round;
    if (!round || round.status === 'open' || round.status === 'result' || round.status === 'idle') return;
    if (round.armTimer) clearTimeout(round.armTimer);
    round.armTimer = null;
    round.status = 'open';
    round.openedAt = openedAt;
    round.deadlineAt = openedAt + round.openTimeoutMs;
    room.updatedAt = this.now();
    this.broadcast(room, { type: 'round.open', round: this.roundView(room), serverNow: this.now() });
    const seq = round.seq;
    const delay = Math.max(0, round.deadlineAt - this.now());
    round.deadlineTimer = setTimeout(() => {
      const current = room.round;
      if (!current || current.seq !== seq || current.status !== 'open') return;
      this.closeRound(room, seq, 'timeout');
    }, delay);
    round.deadlineTimer.unref?.();
    this.emit('round.open', { room: room.code, seq, openedAt });
  }

  onBuzz(client, msg) {
    if (client.role !== 'player' || !client.room) {
      return this.sendError(client, 'FORBIDDEN', '只有参赛伙伴可以抢答。');
    }
    const room = client.room;
    const player = room.players.get(client.playerId);
    if (!player || player.conn !== client.conn) {
      return this.sendError(client, 'FORBIDDEN', '这个星位已失效。');
    }
    const round = room.round;
    if (!round || round.status === 'idle' || round.status === 'result') {
      return this.sendBuzzRejected(client, round?.seq ?? 0, 'NO_ROUND', '星号还没亮起。');
    }
    const seq = round.seq;
    if (msg.roundSeq !== undefined && msg.roundSeq !== seq) {
      return this.sendBuzzRejected(client, seq, 'ROUND_MISMATCH', '这一轮已经更新，等主持再次发令。');
    }
    if (round.fouls.has(player.id)) {
      return this.sendBuzzRejected(client, seq, 'FOUL', '本题你已经抢跑了，等下一题吧。');
    }

    const now = this.now();
    if (round.status === 'armed') {
      if (now < round.openAt) {
        round.fouls.add(player.id);
        room.updatedAt = now;
        this.broadcast(room, {
          type: 'round.foul',
          roundSeq: seq,
          playerId: player.id,
          name: player.name,
          earlyMs: Math.max(0, round.openAt - now),
          serverNow: now,
        });
        this.sendBuzzRejected(client, seq, 'EARLY', '按早啦！本题失去抢答资格，等下一题。');
        this.emit('round.foul', { room: room.code, seq, playerId: player.id });
        return;
      }
      // The timer may not have run yet, but the scheduled opening has passed.
      this.openRound(room, round.openAt);
    }
    if (round.status !== 'open') {
      return this.sendBuzzRejected(client, seq, 'CLOSED', '本轮回应已经截止。');
    }
    if (now > round.deadlineAt) {
      this.closeRound(room, seq, 'timeout');
      return this.sendBuzzRejected(client, seq, 'LATE', '这一轮已经超时截止。');
    }
    if (round.buzzes.has(player.id)) {
      return this.send(client, {
        type: 'buzz.accepted',
        roundSeq: seq,
        message: '已经收到你的抢答，等结果揭晓。',
      });
    }
    const rtt = player.latency.minRtt;
    if (!Number.isFinite(rtt)) {
      return this.sendBuzzRejected(client, seq, 'NOT_CALIBRATED', '延迟还在测量，稍等一两秒再按。');
    }

    const adjustedAt = now - rtt / 2;
    round.buzzes.set(player.id, {
      playerId: player.id,
      name: player.name,
      receivedAt: now,
      adjustedAt,
      rttMs: rtt,
    });
    room.updatedAt = now;
    this.send(client, {
      type: 'buzz.accepted',
      roundSeq: seq,
      message: '已收到！别急，等结果揭晓。',
    });
    this.broadcast(room, {
      type: 'round.buzz',
      roundSeq: seq,
      count: round.buzzes.size,
      serverNow: now,
    });

    if (round.firstBuzzAt === null) {
      round.firstBuzzAt = now;
      let maxRtt = 0;
      for (const p of room.players.values()) {
        if (Number.isFinite(p.latency.minRtt)) maxRtt = Math.max(maxRtt, p.latency.minRtt);
      }
      // Let slower (higher-RTT) presses issued around the same moment arrive
      // before ranking. The extra RTT half-width is bounded by validation.
      const extra = Math.min(1500, Math.ceil(maxRtt / 2));
      round.closeAt = Math.min(round.deadlineAt, now + round.collectMs + extra);
      if (round.graceTimer) clearTimeout(round.graceTimer);
      const delay = Math.max(0, round.closeAt - this.now());
      round.graceTimer = setTimeout(() => {
        const current = room.round;
        if (!current || current.seq !== seq || current.status !== 'open') return;
        this.closeRound(room, seq, 'buzzed');
      }, delay);
      round.graceTimer.unref?.();
      this.broadcast(room, {
        type: 'round.collect',
        roundSeq: seq,
        closeAt: round.closeAt,
        serverNow: now,
      });
    }
    this.emit('buzz', { room: room.code, seq, playerId: player.id, receivedAt: now, adjustedAt });
  }

  closeFromHost(room) {
    if (room.round.status !== 'open') {
      return this.sendError(room.hostConn ? this.connections.get(room.hostConn) : null, 'INVALID_STATE', '现在没有正在等待结果的一轮。');
    }
    this.closeRound(room, room.round.seq, 'host_stop');
  }

  closeRound(room, seq, reason) {
    const round = room.round;
    if (!round || round.seq !== seq || round.status !== 'open') return;
    this.clearRoundTimers(room);
    const now = this.now();
    round.status = 'result';
    round.closedAt = now;
    const ranked = rankBuzzes({ entries: [...round.buzzes.values()], tieWindowMs: round.tieWindowMs });
    const bestAdjusted = ranked.ranking.length ? Math.min(...ranked.ranking.map((e) => e.adjustedAt)) : null;
    const result = {
      roundSeq: seq,
      reason,
      finishedAt: now,
      openedAt: round.openedAt,
      tieWindowMs: round.tieWindowMs,
      decidedBy: ranked.decidedBy,
      tiedTop: ranked.tiedTop,
      tiedCount: ranked.tiedCount,
      totalValid: ranked.ranking.length,
      totalFouls: round.fouls.size,
      fouls: [...round.fouls].map((id) => room.players.get(id)?.name).filter(Boolean),
      ranking: ranked.ranking.map((entry) => ({
        rank: entry.rank,
        playerId: entry.playerId,
        name: entry.name,
        reactionMs: roundMs(Math.max(0, entry.adjustedAt - round.openedAt), 1),
        deltaToBestMs: roundMs(entry.adjustedAt - bestAdjusted, 1),
        rttMs: roundMs(entry.rttMs, 1),
        tiedTop: entry.tiedTop,
      })),
      winner: ranked.ranking.length
        ? { playerId: ranked.ranking[0].playerId, name: ranked.ranking[0].name }
        : null,
    };
    // Keep full precision only internally if a future feature needs it.
    round.result = result;
    room.updatedAt = now;
    this.broadcast(room, { type: 'round.result', roundSeq: seq, result, serverNow: now });
    this.emit('round.result', { room: room.code, seq, result });
  }

  cancelFromHost(room) {
    if (room.round.status !== 'armed' && room.round.status !== 'open') {
      const client = room.hostConn ? this.connections.get(room.hostConn) : null;
      return client ? this.sendError(client, 'INVALID_STATE', '现在没有可以取消的一轮。') : undefined;
    }
    this.cancelRound(room, 'host');
    return undefined;
  }

  cancelRound(room, reason) {
    const round = room.round;
    if (!round || (round.status !== 'armed' && round.status !== 'open')) return;
    this.clearRoundTimers(room);
    const seq = round.seq;
    room.round = { seq, status: 'idle' };
    room.updatedAt = this.now();
    const message = reason === 'host_disconnected'
      ? '主持连接中断，本轮已取消。等主持重新连上再开始。'
      : '主持取消了本轮，等下一次发令吧。';
    this.broadcast(room, {
      type: 'round.cancelled',
      roundSeq: seq,
      reason,
      message,
      serverNow: this.now(),
    });
    this.emit('round.cancelled', { room: room.code, seq, reason });
  }

  clearRoundTimers(room) {
    const round = room.round;
    if (!round) return;
    for (const key of ['armTimer', 'deadlineTimer', 'graceTimer']) {
      if (round[key]) clearTimeout(round[key]);
      round[key] = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Latency baseline: server-originated application-level probes. They travel
  // as ordinary WebSocket messages so hosting proxies cannot terminate the
  // heartbeat and answer it on the browser's behalf. The page echoes each
  // probe immediately; only probes issued by the server are measured.
  // ---------------------------------------------------------------------------

  resetLatency(player) {
    this.clearProbes(player);
    player.latency = { minRtt: null, lastRtt: null, sampleCount: 0 };
  }

  clearProbes(player) {
    if (player.probeTimer) clearInterval(player.probeTimer);
    player.probeTimer = null;
    for (const pending of player.pendingPings?.values() || []) clearTimeout(pending.timeout);
    player.pendingPings?.clear();
  }

  startProbes(room, player, conn) {
    this.sendProbe(room, player, conn);
    const timer = setInterval(() => this.sendProbe(room, player, conn), PING_INTERVAL_MS);
    timer.unref?.();
    return timer;
  }

  sendProbe(room, player, conn) {
    if (!conn || player.conn !== conn || !conn.open) {
      this.clearProbes(player);
      return;
    }
    const seq = ++this.probeSeq;
    const now = this.now();
    const timeout = setTimeout(() => player.pendingPings.delete(seq), 5000);
    timeout.unref?.();
    player.pendingPings.set(seq, { sentAt: now, timeout });
    if (player.pendingPings.size > 24) {
      const oldest = player.pendingPings.keys().next().value;
      const pending = player.pendingPings.get(oldest);
      if (pending) clearTimeout(pending.timeout);
      player.pendingPings.delete(oldest);
    }
    this.sendRaw(conn, { type: 'probe.ping', seq });
  }

  onProbePong(client, msg) {
    if (!client || client.role !== 'player' || !client.room) return;
    const player = client.room.players.get(client.playerId);
    if (!player || player.conn !== client.conn) return;
    const seq = msg.seq;
    if (!Number.isSafeInteger(seq) || seq <= 0) return;
    const pending = player.pendingPings.get(seq);
    if (!pending) return;
    clearTimeout(pending.timeout);
    player.pendingPings.delete(seq);
    const rtt = Math.max(0, this.now() - pending.sentAt);
    if (!Number.isFinite(rtt) || rtt > 30_000) return;
    player.latency.lastRtt = rtt;
    player.latency.sampleCount += 1;
    const first = player.latency.minRtt === null;
    player.latency.minRtt = first ? rtt : Math.min(player.latency.minRtt, rtt);
    player.lastSeenAt = this.now();
    if (first) {
      // Let the host's roster update from "测延迟中" to a measured value.
      this.broadcastSnapshot(client.room);
    }
  }

  // ---------------------------------------------------------------------------
  // Snapshots / transport helpers
  // ---------------------------------------------------------------------------

  roundView(room) {
    const round = room.round;
    if (!round || round.status === 'idle') return { seq: round?.seq || 0, status: 'idle' };
    const fouls = [...round.fouls].map((id) => ({
      playerId: id,
      name: room.players.get(id)?.name || '已离开的伙伴',
    }));
    if (round.status === 'armed') {
      return {
        seq: round.seq,
        status: 'armed',
        armedAt: round.armedAt,
        openAt: round.openAt,
        countdownMs: round.countdownMs,
        tieWindowMs: round.tieWindowMs,
        fouls,
      };
    }
    if (round.status === 'open') {
      return {
        seq: round.seq,
        status: 'open',
        openedAt: round.openedAt,
        deadlineAt: round.deadlineAt,
        closeAt: round.closeAt,
        tieWindowMs: round.tieWindowMs,
        buzzCount: round.buzzes.size,
        fouls,
      };
    }
    return {
      seq: round.seq,
      status: 'result',
      finishedAt: round.finishedAt,
      result: round.result,
      fouls,
    };
  }

  snapshot(room) {
    return {
      code: room.code,
      locked: room.locked,
      hostOnline: Boolean(room.hostConn && room.hostConn.open),
      maxPlayers: this.maxPlayers,
      config: { ...room.config },
      players: [...room.players.values()].map((p) => ({
        id: p.id,
        name: p.name,
        online: Boolean(p.conn && p.conn.open),
        calibrated: Boolean(p.conn && p.conn.open && p.latency.minRtt !== null),
        rttMs: p.latency.minRtt === null ? null : roundMs(p.latency.minRtt, 1),
        sampleCount: p.latency.sampleCount,
      })),
      round: this.roundView(room),
      serverNow: this.now(),
    };
  }

  send(connOrClient, message) {
    const conn = connOrClient?.sendJson ? connOrClient : connOrClient?.conn;
    if (!conn) return false;
    return conn.sendJson(message);
  }

  sendRaw(conn, message) {
    if (!conn || typeof conn.sendJson !== 'function') return false;
    return conn.sendJson(message);
  }

  sendError(clientOrConn, code, message) {
    if (!clientOrConn) return false;
    return this.send(clientOrConn, { type: 'error', code, message });
  }

  sendBuzzRejected(client, roundSeq, code, message) {
    return this.send(client, { type: 'buzz.rejected', roundSeq, code, message });
  }

  broadcast(room, message) {
    const raw = JSON.stringify(message);
    if (room.hostConn && room.hostConn.open) room.hostConn.sendText(raw);
    for (const player of room.players.values()) {
      if (player.conn && player.conn.open) player.conn.sendText(raw);
    }
  }

  broadcastSnapshot(room, exceptConn = null) {
    const raw = JSON.stringify({ type: 'snapshot', snapshot: this.snapshot(room) });
    if (room.hostConn && room.hostConn.open && room.hostConn !== exceptConn) room.hostConn.sendText(raw);
    for (const player of room.players.values()) {
      if (player.conn && player.conn.open && player.conn !== exceptConn) player.conn.sendText(raw);
    }
  }

  // ---------------------------------------------------------------------------
  // Disconnect handling / cleanup
  // ---------------------------------------------------------------------------

  onClose(client) {
    const socketConn = client.socketConn || client.conn;
    this.connections.delete(socketConn);
    if (!client.room) return;
    const room = client.room;
    const now = this.now();
    if (client.role === 'host') {
      if (room.hostConn === socketConn) {
        room.hostConn = null;
        room.updatedAt = now;
        if (room.round.status === 'armed') {
          this.cancelRound(room, 'host_disconnected');
        } else {
          this.broadcastSnapshot(room);
        }
      }
      return;
    }
    if (client.role === 'player') {
      const player = room.players.get(client.playerId);
      if (player && player.conn === socketConn) {
        player.conn = null;
        player.disconnectedAt = now;
        player.lastSeenAt = now;
        this.clearProbes(player);
        room.updatedAt = now;
        this.broadcastSnapshot(room);
      }
    }
  }

  cleanup() {
    const now = this.now();
    for (const [code, room] of this.rooms) {
      const hasHost = room.hostConn && room.hostConn.open;
      const hasPlayers = [...room.players.values()].some((p) => p.conn && p.conn.open);
      if (!hasHost && !hasPlayers && now - room.updatedAt > this.idleTtlMs) {
        this.clearRoundTimers(room);
        for (const p of room.players.values()) this.clearProbes(p);
        this.rooms.delete(code);
        this.emit('room.cleaned', { room: code });
      }
    }
  }
}
