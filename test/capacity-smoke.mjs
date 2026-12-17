// 容量冒烟：用真实 WebSocket 连接填满若干房间，并让每位观众在同一轮抢答。
// 默认在本地起一个临时服务，2 个房间 × 60 位观众（另加 2 个主持台）。
// 也可以在部署后检查公网实例：
//   PowerShell: $env:BASE_URL='https://你的域名'; node test/capacity-smoke.mjs
// 可调环境变量：BASE_URL、CAPACITY_ROOMS（默认 2）、CAPACITY_PLAYERS（默认 60，不能超过服务端上限）。
import { createApp } from '../server.js';

const baseInput = (process.env.BASE_URL || '').trim().replace(/\/+$/, '');
const roomCount = readInt('CAPACITY_ROOMS', 2, 1, 20);
const playersPerRoom = readInt('CAPACITY_PLAYERS', 60, 2, 200);
const isLocal = !baseInput;
let base = baseInput;
let localApp = null;
const clients = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readInt(name, fallback, min, max) {
  if (process.env[name] === undefined || process.env[name] === '') return fallback;
  const value = Number(process.env[name]);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} 必须是 ${min}～${max} 的整数。`);
  }
  return value;
}

class Client {
  constructor(label, timeoutMs) {
    this.label = label;
    this.timeoutMs = timeoutMs;
    this.ws = null;
    this.messages = [];
    this.waiters = new Set();
    this.errors = [];
    this.rejections = [];
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws`);
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`${this.label}: WebSocket 连接超时`));
        try { ws.close(); } catch { /* ignore */ }
      }, this.timeoutMs);
      const fail = (reason) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`${this.label}: ${reason}`));
      };
      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      }, { once: true });
      ws.addEventListener('error', () => fail('WebSocket 无法连接'), { once: true });
      ws.addEventListener('close', (event) => {
        if (!settled) fail(`WebSocket 在连接阶段关闭（${event.code}）`);
        for (const notify of [...this.waiters]) notify();
      });
      ws.addEventListener('message', (event) => {
        let message;
        try {
          message = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (message.type === 'probe.ping') {
          this.send({ type: 'probe.pong', seq: message.seq });
          return;
        }
        if (message.type === 'error') this.errors.push(message);
        if (message.type === 'buzz.rejected') this.rejections.push(message);
        this.messages.push(message);
        // 主持台会连续收到大量快照；只保留近期消息，避免负载脚本自己变成内存瓶颈。
        if (this.messages.length > 220) this.messages.splice(0, this.messages.length - 180);
        for (const notify of [...this.waiters]) notify();
      });
    });
  }

  send(message) {
    this.ws.send(JSON.stringify(message));
  }

  waitFor(predicate, label, timeout = this.timeoutMs) {
    const existing = this.messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const notify = () => {
        const hit = this.messages.find(predicate);
        if (!hit) return;
        cleanup();
        resolve(hit);
      };
      const onClose = () => {
        if (this.ws.readyState === WebSocket.OPEN) return;
        cleanup();
        reject(new Error(`${this.label}: 连接在等待「${label}」时关闭`));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`${this.label}: 等待「${label}」超过 ${timeout} ms`));
      }, timeout);
      const cleanup = () => {
        clearTimeout(timer);
        this.waiters.delete(notify);
        this.ws.removeEventListener('close', onClose);
      };
      this.waiters.add(notify);
      this.ws.addEventListener('close', onClose);
    });
  }

  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

async function connectAndSayHello(label, hello) {
  const client = new Client(label, 45_000);
  clients.push(client);
  await client.connect();
  client.send({ type: 'hello', ...hello });
  const first = await client.waitFor(
    (message) => message.type === 'welcome' || message.type === 'error',
    'welcome',
  );
  if (first.type === 'error') {
    throw new Error(`${label}: 入场失败 ${first.code} ${first.message || ''}`);
  }
  return { client, welcome: first };
}

function elapsed(start) {
  return `${Math.round(performance.now() - start)} ms`;
}

async function runRound(host, players, roomIndex) {
  host.send({ type: 'host.arm' });
  const open = await host.waitFor((message) => message.type === 'round.open', 'round.open', 20_000);
  const seq = open.round.seq;
  const buzzStart = performance.now();
  for (const player of players) player.send({ type: 'buzz', roundSeq: seq });
  const resultMessage = await host.waitFor(
    (message) => message.type === 'round.result' && message.roundSeq === seq,
    'round.result',
    20_000,
  );
  const result = resultMessage.result;
  if (result.totalValid !== playersPerRoom || result.ranking.length !== playersPerRoom) {
    throw new Error(
      `房间 ${roomIndex + 1}: 预期 ${playersPerRoom} 个有效抢答，实际 totalValid=${result.totalValid}、ranking=${result.ranking.length}`,
    );
  }
  if (result.totalFouls !== 0) {
    throw new Error(`房间 ${roomIndex + 1}: 出现了 ${result.totalFouls} 次抢跑`);
  }
  if (!result.winner) throw new Error(`房间 ${roomIndex + 1}: 没有产生抢答王`);
  return { result, finishMs: Math.round(performance.now() - buzzStart) };
}

async function main() {
  if (isLocal) {
    localApp = createApp();
    await new Promise((resolve, reject) => {
      localApp.server.once('error', reject);
      localApp.server.listen(0, '127.0.0.1', resolve);
    });
    base = `http://127.0.0.1:${localApp.server.address().port}`;
  }

  const health = await fetch(`${base}/api/health`).then((response) => response.json());
  if (!health.ok) throw new Error('健康检查失败');
  if (playersPerRoom > health.maxPlayersPerRoom) {
    throw new Error(
      `目标实例每房上限 ${health.maxPlayersPerRoom}，小于本次 CAPACITY_PLAYERS=${playersPerRoom}；请先部署容量配置。`,
    );
  }
  console.log(
    `容量冒烟：${isLocal ? '本地临时服务' : base}，${roomCount} 个房间 × ${playersPerRoom} 位观众（每房上限 ${health.maxPlayersPerRoom}）`,
  );

  const rooms = [];
  for (let index = 0; index < roomCount; index += 1) {
    const response = await fetch(`${base}/api/rooms`, { method: 'POST' });
    if (!response.ok) throw new Error(`创建房间失败：HTTP ${response.status}`);
    rooms.push(await response.json());
  }

  const setupStart = performance.now();
  const hosts = await Promise.all(
    rooms.map(async (room, index) => {
      const { client: host, welcome } = await connectAndSayHello(`房间 ${index + 1} · 主持`, {
        role: 'host',
        room: room.code,
        hostKey: room.hostKey,
      });
      if (welcome.snapshot.maxPlayers !== health.maxPlayersPerRoom) {
        throw new Error(`房间 ${index + 1}: 主持快照上限与健康检查不一致`);
      }
      host.send({ type: 'host.config', countdownMs: 1000, tieWindowMs: 0, openTimeoutMs: 5000, collectMs: 450 });
      await host.waitFor(
        (message) => message.type === 'snapshot' && message.snapshot.config.countdownMs === 1000
          && message.snapshot.config.tieWindowMs === 0 && message.snapshot.config.openTimeoutMs === 5000
          && message.snapshot.config.collectMs === 450,
        'host.config 生效',
      );
      return host;
    }),
  );

  const joinedStart = performance.now();
  const playersByRoom = await Promise.all(
    rooms.map((room, roomIndex) => Promise.all(
      Array.from({ length: playersPerRoom }, async (_, playerIndex) => {
        const label = `房间 ${roomIndex + 1} · 观众 ${String(playerIndex + 1).padStart(2, '0')}`;
        const { client, welcome } = await connectAndSayHello(label, {
          role: 'player',
          room: room.code,
          name: `容量${roomIndex + 1}-${String(playerIndex + 1).padStart(2, '0')}`,
        });
        if (welcome.snapshot.maxPlayers !== health.maxPlayersPerRoom) {
          throw new Error(`${label}: 入场快照上限不符`);
        }
        return client;
      }),
    )),
  );
  const joinedMs = Math.round(performance.now() - joinedStart);
  console.log(`  ${roomCount * playersPerRoom} 位观众入场完毕：${joinedMs} ms（不含主持台）`);

  const readyStart = performance.now();
  await Promise.all(
    hosts.map((host, index) => host.waitFor(
      (message) => message.type === 'snapshot'
        && message.snapshot.players.length === playersPerRoom
        && message.snapshot.players.every((player) => player.online && player.calibrated),
      `房间 ${index + 1} 全员完成网络校准`,
      45_000,
    )),
  );
  console.log(`  全员完成首轮网络校准：${Math.round(performance.now() - readyStart)} ms（含在入场总耗时 ${elapsed(setupStart)} 内）`);

  const roundSummaries = await Promise.all(
    hosts.map((host, index) => runRound(host, playersByRoom[index], index)),
  );
  roundSummaries.forEach(({ result, finishMs }, index) => {
    console.log(
      `  房间 ${index + 1}: 有效 ${result.totalValid}/${playersPerRoom}，抢跑 ${result.totalFouls}，`
      + `抢答王 ${result.winner.name}，校正 ${result.winner ? result.ranking[0].reactionMs : '—'} ms，发令到判定 ${finishMs} ms`,
    );
  });

  const errors = clients.flatMap((client) => client.errors.map((error) => `${client.label}: ${error.code || ''} ${error.message || ''}`));
  const rejections = clients.flatMap((client) => client.rejections.map((error) => `${client.label}: ${error.code || ''} ${error.message || ''}`));
  if (errors.length || rejections.length) {
    throw new Error(`出现错误：${[...errors, ...rejections].slice(0, 5).join('；')}`);
  }
  console.log(
    `容量冒烟通过：${roomCount} 房 × ${playersPerRoom} 人，共 ${clients.length} 个 WebSocket；测试进程 RSS ${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB`,
  );
}

try {
  await main();
} catch (error) {
  console.error('容量冒烟失败：', error.message);
  process.exitCode = 1;
} finally {
  for (const client of clients) client.close();
  await sleep(isLocal ? 250 : 500);
  if (localApp) await localApp.close();
  // 内置 WebSocket 的关闭握手在极端失败场景下可能仍留一个短暂定时器；不拖住命令行。
  await sleep(50);
  process.exit(process.exitCode || 0);
}
