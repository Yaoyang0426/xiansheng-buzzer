import test from 'node:test';
import assert from 'node:assert/strict';
import { BuzzServer, MAX_PLAYERS } from '../src/buzz-server.js';
import { MockConn } from '../test-support/mock-conn.js';

function setup(options = {}) {
  let t = options.start ?? 1_000_000;
  const clock = {
    get t() { return t; },
    set t(value) { t = value; },
    advance(ms) { t += ms; },
  };
  const buzz = new BuzzServer({ now: options.fakeClock === false ? undefined : () => clock.t, cleanupIntervalMs: 60_000 });
  const { code, hostKey } = buzz.createRoom();
  const host = open(buzz);
  host.send({ type: 'hello', role: 'host', room: code, hostKey });
  assert.equal(host.last('welcome').you.role, 'host');
  const room = buzz.getRoom(code);
  return { buzz, clock, code, hostKey, host, room };
}

function open(buzz) {
  const conn = new MockConn();
  buzz.attachSocket(conn);
  return conn;
}

let nextName = 0;
function join(buzz, code, name = `观众${++nextName}`, { calibrate = true, clock } = {}) {
  const conn = open(buzz);
  conn.send({ type: 'hello', role: 'player', room: code, name });
  const welcome = conn.last('welcome');
  if (!welcome) throw new Error(`join failed: ${JSON.stringify(conn.last('error'))}`);
  if (calibrate && clock) conn.pong(clock, 20);
  return { conn, welcome, token: welcome.you.token, id: welcome.you.playerId };
}

function armAndOpen(buzz, clock, room) {
  buzz.armRound({}, room);
  buzz.openRound(room, room.round.openAt);
  clock.t = room.round.openedAt;
  return room.round;
}

function configure(buzz, host, config) {
  host.clear();
  host.send({ type: 'host.config', ...config });
  const error = host.last('error');
  assert.equal(error, undefined, `config rejected: ${error?.message}`);
}

test('room creation, auth and hello validation', () => {
  const { code, hostKey } = new BuzzServer().createRoom();
  assert.match(code, /^[A-Z2-9]{4}$/);
  assert.ok(hostKey.length >= 30);
  const buzz = new BuzzServer();
  const room = buzz.createRoom();
  const bad = open(buzz);
  bad.send({ type: 'hello', role: 'host', room: room.code, hostKey: 'nope' });
  assert.equal(bad.last('error').code, 'HOST_DENIED');
  const missing = open(buzz);
  missing.send({ type: 'hello', role: 'host', room: 'ZZZZ', hostKey: room.hostKey });
  assert.equal(missing.last('error').code, 'ROOM_NOT_FOUND');
  const unknown = open(buzz);
  unknown.send({ type: 'hello', role: 'player', room: room.code, name: '' });
  assert.equal(unknown.last('error').code, 'BAD_NAME');
  buzz.stop();
});

test('player names are trimmed, length-limited, and unique case-insensitively', () => {
  const { buzz, code } = setup();
  const first = join(buzz, code, '  Alice  ');
  assert.equal(first.welcome.you.name, 'Alice');
  const dup = open(buzz);
  dup.send({ type: 'hello', role: 'player', room: code, name: 'alice' });
  assert.equal(dup.last('error').code, 'NAME_TAKEN');
  const long = open(buzz);
  long.send({ type: 'hello', role: 'player', room: code, name: '一'.repeat(17) });
  assert.equal(long.last('error').code, 'BAD_NAME');
  const okay = join(buzz, code, '一'.repeat(16));
  assert.equal(okay.welcome.you.name.length, 16);
  buzz.stop();
});

test(`a room holds at most ${MAX_PLAYERS} players by default`, () => {
  const { buzz, code } = setup();
  for (let i = 0; i < MAX_PLAYERS - 1; i += 1) join(buzz, code);
  const last = join(buzz, code);
  assert.ok(last.id);
  assert.equal(last.welcome.snapshot.maxPlayers, MAX_PLAYERS);
  assert.equal(last.welcome.snapshot.players.length, MAX_PLAYERS);
  const extra = open(buzz);
  extra.send({ type: 'hello', role: 'player', room: code, name: '加座观众' });
  assert.equal(extra.last('error').code, 'ROOM_FULL');
  assert.match(extra.last('error').message, new RegExp(`最多 ${MAX_PLAYERS} 位`));
  buzz.stop();
});

test('room capacity is configurable and still lets existing seats reconnect when full', () => {
  const buzz = new BuzzServer({ maxPlayers: 3, cleanupIntervalMs: 60_000 });
  const { code } = buzz.createRoom();
  const first = join(buzz, code, '一号');
  join(buzz, code, '二号');
  const third = join(buzz, code, '三号');
  assert.equal(third.welcome.snapshot.maxPlayers, 3);
  assert.equal(third.welcome.snapshot.players.length, 3);

  const extra = open(buzz);
  extra.send({ type: 'hello', role: 'player', room: code, name: '四号' });
  assert.equal(extra.last('error').code, 'ROOM_FULL');
  assert.match(extra.last('error').message, /最多 3 位/);

  const returning = open(buzz);
  returning.send({ type: 'hello', role: 'player', room: code, name: '一号', token: first.token });
  assert.equal(returning.last('welcome').you.playerId, first.id);
  assert.equal(returning.last('welcome').snapshot.maxPlayers, 3);

  assert.throws(() => new BuzzServer({ maxPlayers: 1 }), /2～200/);
  assert.throws(() => new BuzzServer({ maxPlayers: 201 }), /2～200/);
  assert.throws(() => new BuzzServer({ maxPlayers: 2.5 }), /2～200/);
  buzz.stop();
});

test('host can configure countdown and tie window, with validation', () => {
  const { buzz, host, room } = setup();
  configure(buzz, host, { countdownMs: 5000, tieWindowMs: 20 });
  assert.equal(room.config.countdownMs, 5000);
  assert.equal(room.config.tieWindowMs, 20);
  host.clear();
  host.send({ type: 'host.config', tieWindowMs: 999 });
  assert.equal(host.last('error').code, 'BAD_CONFIG');
  assert.equal(room.config.tieWindowMs, 20);
  buzz.stop();
});

test('buzz before the opening is a foul; the early presser is locked out for the round', () => {
  const { buzz, clock, host, room, code } = setup();
  configure(buzz, host, { countdownMs: 2000 });
  const a = join(buzz, code, '阿梨', { clock });
  const b = join(buzz, code, '小盐', { clock });
  buzz.armRound({}, room);
  clock.t = room.round.openAt - 150;
  a.conn.send({ type: 'buzz', roundSeq: room.round.seq });
  assert.equal(a.conn.last('buzz.rejected').code, 'EARLY');
  assert.equal(room.round.fouls.has(a.id), true);
  assert.equal(host.last('round.foul').name, '阿梨');
  buzz.openRound(room, room.round.openAt);
  clock.t = room.round.openedAt + 100;
  a.conn.send({ type: 'buzz', roundSeq: room.round.seq });
  assert.equal(a.conn.last('buzz.rejected').code, 'FOUL');
  b.conn.send({ type: 'buzz', roundSeq: room.round.seq });
  assert.equal(b.conn.last('buzz.accepted')?.roundSeq, room.round.seq);
  assert.equal(room.round.buzzes.size, 1);
  buzz.closeRound(room, room.round.seq, 'buzzed');
  const result = host.last('round.result').result;
  assert.equal(result.totalFouls, 1);
  assert.deepEqual(result.fouls, ['阿梨']);
  assert.equal(result.winner.name, '小盐');
  buzz.stop();
});

test('latency baseline compensates arrival order; slower network does not auto-lose', () => {
  const { buzz, clock, host, room, code } = setup();
  configure(buzz, host, { countdownMs: 1000, tieWindowMs: 0, collectMs: 100, openTimeoutMs: 5000 });
  const fast = join(buzz, code, '快网', { clock, calibrate: false });
  fast.conn.pong(clock, 40); // the ping from join took 40ms round trip
  const slow = join(buzz, code, '慢网', { clock, calibrate: false });
  slow.conn.pong(clock, 100); // RTT = 100ms
  const round = armAndOpen(buzz, clock, room);
  // 快网 arrives first (raw +160ms), 慢网 arrives later (raw +170ms), but 慢网
  // actually pressed around +120ms after half-RTT compensation.
  clock.t = round.openedAt + 160;
  fast.conn.send({ type: 'buzz', roundSeq: round.seq });
  clock.t = round.openedAt + 170;
  slow.conn.send({ type: 'buzz', roundSeq: round.seq });
  buzz.closeRound(room, round.seq, 'buzzed');
  const result = host.last('round.result').result;
  assert.equal(result.winner.name, '慢网');
  assert.equal(result.decidedBy, 'time');
  assert.equal(result.ranking[0].reactionMs, 120);
  assert.equal(result.ranking[1].reactionMs, 140);
  assert.equal(result.ranking[0].rttMs, 100);
  assert.equal(result.totalValid, 2);
  buzz.stop();
});

test('latency probes use application messages; forged and duplicate replies are ignored', () => {
  const { buzz, clock, room, code } = setup();
  const p = join(buzz, code, '心跳测试', { clock, calibrate: false });
  const player = room.players.get(p.id);
  assert.equal(p.conn.pings.length, 0, 'must not depend on WebSocket control-frame pings');
  assert.equal(p.conn.probes.length, 1);
  assert.deepEqual(Object.keys(p.conn.probes[0]).sort(), ['seq', 'type']);
  const seq = p.conn.probes[0].seq;

  p.conn.send({ type: 'probe.pong', seq: seq + 1000 });
  p.conn.send({ type: 'probe.pong', seq: String(seq) });
  p.conn.send({ type: 'probe.pong' });
  assert.equal(player.latency.minRtt, null);
  assert.equal(player.latency.sampleCount, 0);

  clock.t += 36;
  p.conn.send({ type: 'probe.pong', seq });
  assert.equal(player.latency.minRtt, 36);
  assert.equal(player.latency.sampleCount, 1);

  clock.t += 500;
  p.conn.send({ type: 'probe.pong', seq });
  assert.equal(player.latency.minRtt, 36);
  assert.equal(player.latency.sampleCount, 1);
  buzz.stop();
});

test('buzzes within the tie window share the leading group and are ordered randomly', () => {
  // Directly test the integration with the tie-window setting.
  const { buzz, clock, host, room, code } = setup();
  configure(buzz, host, { countdownMs: 1000, tieWindowMs: 30, collectMs: 100 });
  const a = join(buzz, code, '甲', { clock });
  const b = join(buzz, code, '乙', { clock });
  const c = join(buzz, code, '丙', { clock });
  const round = armAndOpen(buzz, clock, room);
  for (const [p, offset] of [[a, 100], [b, 118], [c, 200]]) {
    clock.t = round.openedAt + offset;
    p.conn.send({ type: 'buzz', roundSeq: round.seq });
  }
  buzz.closeRound(room, round.seq, 'buzzed');
  const result = host.last('round.result').result;
  assert.equal(result.tiedTop, true);
  assert.equal(result.tiedCount, 2);
  assert.equal(result.decidedBy, 'tie-random');
  assert.deepEqual(result.ranking.slice(0, 2).map((e) => e.name).sort(), ['乙', '甲'].sort());
  assert.ok(result.ranking.slice(0, 2).every((e) => e.tiedTop));
  assert.equal(result.ranking[2].name, '丙');
  assert.equal(result.ranking[2].rank, 3);
  buzz.stop();
});

test('the grace period collects later arrivals before ranking; host can stop early', () => {
  const { buzz, clock, host, room, code } = setup();
  configure(buzz, host, { countdownMs: 1000, tieWindowMs: 0, collectMs: 100 });
  const a = join(buzz, code, '甲', { clock });
  const b = join(buzz, code, '乙', { clock });
  const round = armAndOpen(buzz, clock, room);
  clock.t = round.openedAt + 200;
  a.conn.send({ type: 'buzz', roundSeq: round.seq });
  assert.equal(host.last('round.collect').roundSeq, round.seq);
  assert.ok(round.closeAt > clock.t);
  clock.t += 20;
  b.conn.send({ type: 'buzz', roundSeq: round.seq });
  assert.equal(round.buzzes.size, 2);
  buzz.closeRound(room, round.seq, 'host_stop');
  assert.equal(host.last('round.result').result.reason, 'host_stop');
  assert.equal(host.last('round.result').result.totalValid, 2);
  buzz.stop();
});

test('uncalibrated player is told to wait, and can buzz after a pong arrives', () => {
  const { buzz, clock, room, host, code } = setup();
  const p = join(buzz, code, '新来的', { calibrate: false });
  const round = armAndOpen(buzz, clock, room);
  clock.t += 100;
  p.conn.send({ type: 'buzz', roundSeq: round.seq });
  assert.equal(p.conn.last('buzz.rejected').code, 'NOT_CALIBRATED');
  p.conn.pong(clock, 20);
  clock.t += 5;
  p.conn.send({ type: 'buzz', roundSeq: round.seq });
  assert.equal(p.conn.last('buzz.accepted')?.roundSeq, round.seq);
  buzz.closeRound(room, round.seq, 'host_stop');
  buzz.stop();
});

test('no buzz produces a result with no winner', () => {
  const { buzz, clock, room, host } = setup();
  const round = armAndOpen(buzz, clock, room);
  buzz.closeRound(room, round.seq, 'timeout');
  const result = host.last('round.result').result;
  assert.equal(result.winner, null);
  assert.deepEqual(result.ranking, []);
  assert.equal(result.decidedBy, 'none');
  assert.equal(result.reason, 'timeout');
  buzz.stop();
});

test('host cancellation clears the round; players cannot use host messages', () => {
  const { buzz, clock, room, host, code } = setup();
  const p = join(buzz, code, '观众', { clock });
  buzz.armRound({}, room);
  p.conn.send({ type: 'host.cancel' });
  assert.equal(p.conn.last('error').code, 'FORBIDDEN');
  host.send({ type: 'host.cancel' });
  assert.equal(room.round.status, 'idle');
  assert.equal(p.conn.last('round.cancelled').reason, 'host');
  p.conn.send({ type: 'buzz' });
  assert.equal(p.conn.last('buzz.rejected').code, 'NO_ROUND');
  buzz.stop();
});

test('host disconnect cancels an armed countdown; reconnect restores the console', () => {
  const { buzz, room, host, code, hostKey, clock } = setup();
  const p = join(buzz, code, '观众', { clock });
  buzz.armRound({}, room);
  assert.equal(room.round.status, 'armed');
  host.close();
  assert.equal(room.round.status, 'idle');
  assert.equal(p.conn.last('round.cancelled').reason, 'host_disconnected');
  assert.equal(room.hostConn, null);
  const host2 = open(buzz);
  host2.send({ type: 'hello', role: 'host', room: code, hostKey });
  assert.equal(host2.last('welcome').snapshot.hostOnline, true);
  host2.send({ type: 'host.config', countdownMs: 5000 });
  assert.equal(room.config.countdownMs, 5000);
  buzz.stop();
});

test('returning with a token restores the seat; the old tab cannot keep playing', () => {
  const { buzz, room, code, host, clock } = setup();
  const p1 = join(buzz, code, '小盐', { clock });
  const oldConn = p1.conn;
  const p2 = open(buzz);
  p2.send({ type: 'hello', role: 'player', room: code, token: p1.token });
  assert.equal(p2.last('welcome').you.playerId, p1.id);
  assert.equal(p2.last('welcome').you.name, '小盐');
  assert.equal(oldConn.closeInfo.code, 4001);
  assert.equal(oldConn.open, false);
  assert.equal(room.players.size, 1);
  assert.equal(room.players.get(p1.id).conn, p2);
  assert.equal(host.last('snapshot').snapshot.players[0].online, true);
  // Even a probe reply sent on the replaced socket must not calibrate the seat.
  oldConn.send({ type: 'probe.pong', seq: p2.probes[0].seq });
  assert.equal(room.players.get(p1.id).latency.minRtt, null);
  p2.pong(clock, 30);
  assert.equal(room.players.get(p1.id).latency.minRtt, 30);
  buzz.stop();
});

test('locking blocks new entries but not an existing player reconnecting; kick frees the name', () => {
  const { buzz, room, code, host, clock } = setup();
  const p = join(buzz, code, '糯米', { clock });
  host.send({ type: 'host.lock', locked: true });
  const blocked = open(buzz);
  blocked.send({ type: 'hello', role: 'player', room: code, name: '新朋友' });
  assert.equal(blocked.last('error').code, 'ROOM_LOCKED');
  p.conn.close();
  const again = open(buzz);
  again.send({ type: 'hello', role: 'player', room: code, token: p.token });
  assert.equal(again.last('welcome').you.playerId, p.id);
  host.send({ type: 'host.kick', playerId: p.id });
  assert.equal(again.last('kicked').reason.length > 0, true);
  assert.equal(room.players.size, 0);
  host.send({ type: 'host.lock', locked: false });
  const reuse = join(buzz, code, '糯米');
  assert.ok(reuse.id);
  buzz.stop();
});

test('real timers: countdown opens, first buzz triggers grace collection and result', async () => {
  const buzz = new BuzzServer();
  const { code, hostKey } = buzz.createRoom();
  const host = open(buzz);
  host.send({ type: 'hello', role: 'host', room: code, hostKey });
  const room = buzz.getRoom(code);
  host.send({ type: 'host.config', countdownMs: 1000, tieWindowMs: 0, collectMs: 100 });
  // Confirm the validation error did not fire because countdownMs is exactly 1000ms.
  assert.equal(room.config.countdownMs, 1000);
  host.clear();
  const p = open(buzz);
  p.send({ type: 'hello', role: 'player', room: code, name: '真实计时' });
  assert.ok(p.last('welcome'));
  // Answer the automatic probe so the baseline becomes available.
  await new Promise((resolve) => setTimeout(resolve, 10));
  p.send({ type: 'probe.pong', seq: p.probes[0].seq });
  host.send({ type: 'host.arm' });
  const opened = await waitFor(() => p.last('round.open'), 1800);
  assert.ok(opened);
  assert.equal(host.last('round.armed').round.countdownMs, 1000);
  p.send({ type: 'buzz', roundSeq: opened.round.seq });
  assert.ok(p.last('buzz.accepted'));
  const resultMsg = await waitFor(() => host.last('round.result'), 1200);
  assert.ok(resultMsg);
  assert.equal(resultMsg.result.ranking[0].name, '真实计时');
  await buzz.stop();
});

test('player disconnect keeps the seat; host removal is limited to between rounds', async () => {
  const { buzz, room, code, host, clock } = setup();
  const p = join(buzz, code, '离线观众', { clock });
  p.conn.close();
  assert.equal(room.players.size, 1);
  assert.equal(host.last('snapshot').snapshot.players[0].online, false);
  buzz.armRound({}, room);
  host.clear();
  host.send({ type: 'host.kick', playerId: p.id });
  assert.equal(host.last('error').code, 'INVALID_STATE');
  host.send({ type: 'host.cancel' });
  host.clear();
  host.send({ type: 'host.kick', playerId: p.id });
  assert.equal(room.players.size, 0);
  buzz.stop();
});

function waitFor(fn, timeoutMs = 1000, intervalMs = 10) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const value = fn();
      if (value) return resolve(value);
      if (Date.now() - started > timeoutMs) return reject(new Error('waitFor timed out'));
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}
