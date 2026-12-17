#!/usr/bin/env node
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachWebSocketServer } from './src/ws.js';
import { BuzzServer, MAX_PLAYERS, MAX_PLAYERS_LIMIT } from './src/buzz-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
}

function sendJson(res, status, value, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function forwardedIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (typeof raw === 'string') {
    const first = raw.split(',')[0].trim();
    if (first) return first;
  }
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim();
  return null;
}

export function createApp({
  publicDir = DEFAULT_PUBLIC,
  buzz = new BuzzServer(),
  createLimitPerMinute = 30,
  maxRooms = 200,
  trustProxy = false,
} = {}) {
  const publicRoot = path.resolve(publicDir);
  const createsByIp = new Map();

  function clientIp(req) {
    const direct = req.socket.remoteAddress || 'unknown';
    if (!trustProxy) return direct;
    // Only enable TRUST_PROXY behind a reverse proxy you control. With it off,
    // a caller cannot spoof these headers to reset the per-IP create limit.
    return (forwardedIp(req) || direct).slice(0, 64);
  }

  function allowCreate(ip) {
    const now = Date.now();
    const recent = (createsByIp.get(ip) || []).filter((t) => now - t < 60_000);
    if (recent.length >= createLimitPerMinute) {
      createsByIp.set(ip, recent);
      return false;
    }
    recent.push(now);
    createsByIp.set(ip, recent);
    if (createsByIp.size > 5000) createsByIp.clear();
    return true;
  }

  const server = http.createServer(async (req, res) => {
    securityHeaders(res);
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      sendJson(res, 400, { error: 'BAD_REQUEST' });
      return;
    }

    if (url.pathname === '/api/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        service: 'xiansheng-buzzer',
        rooms: buzz.rooms.size,
        maxPlayersPerRoom: buzz.maxPlayers,
        now: Date.now(),
      });
      return;
    }

    if (url.pathname === '/api/rooms' && req.method === 'POST') {
      const ip = clientIp(req);
      if (!allowCreate(ip)) {
        sendJson(res, 429, { error: 'RATE_LIMITED', message: '开启房间太频繁，请稍后再试。' });
        return;
      }
      if (buzz.rooms.size >= maxRooms) {
        buzz.cleanup?.();
        if (buzz.rooms.size >= maxRooms) {
          sendJson(res, 503, { error: 'ROOMS_BUSY', message: '现在开启房间的人有点多，请稍后再试。' });
          return;
        }
      }
      try {
        const room = buzz.createRoom();
        sendJson(res, 201, room);
      } catch {
          sendJson(res, 500, { error: 'ROOM_CREATE_FAILED', message: '暂时无法开启房间，请重启服务后再试。' });
      }
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, HEAD, POST' });
      return;
    }

    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      sendJson(res, 400, { error: 'BAD_REQUEST' });
      return;
    }
    if (pathname === '/') pathname = '/index.html';
    if (pathname === '/host' || pathname === '/host/') pathname = '/host.html';
    if (pathname === '/play' || pathname === '/play/') pathname = '/play.html';
    // Do not allow static serving of hidden files or directory listings.
    if (pathname.includes('\0') || pathname.includes('\\')) {
      sendJson(res, 400, { error: 'BAD_REQUEST' });
      return;
    }
    const filePath = path.resolve(publicRoot, `.${pathname}`);
    if (filePath !== publicRoot && !filePath.startsWith(publicRoot + path.sep)) {
      sendJson(res, 403, { error: 'FORBIDDEN' });
      return;
    }
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
      const data = await fs.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': data.length,
        'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=60',
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': 15 });
        res.end(req.method === 'HEAD' ? undefined : '这颗星球上暂时没有你要找的页面。');
      } else {
        sendJson(res, 500, { error: 'STATIC_READ_FAILED' });
      }
    }
  });

  const wsHub = attachWebSocketServer(server, {
    path: '/ws',
    maxPayload: 16 * 1024,
    onConnection(conn) {
      buzz.attachSocket(conn);
    },
  });

  const close = () =>
    new Promise((resolve) => {
      wsHub.close();
      buzz.stop();
      server.close(() => resolve());
      server.closeAllConnections?.();
    });

  return { server, buzz, wsHub, close };
}

function lanAddresses() {
  const result = [];
  for (const items of Object.values(os.networkInterfaces())) {
    for (const item of items || []) {
      if (item && item.family === 'IPv4' && !item.internal) result.push(item.address);
    }
  }
  return result;
}

function envInteger(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    console.error(`${name} 必须是 ${min}～${max} 的整数。`);
    process.exit(1);
  }
  return value;
}

function envFlag(name, fallback = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw.toLowerCase())) return true;
  if (['0', 'false', 'no', 'off'].includes(raw.toLowerCase())) return false;
  console.error(`${name} 只能是 1/0、true/false、yes/no 或 on/off。`);
  process.exit(1);
}

async function main() {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('PORT 必须是 0～65535 的整数。');
    process.exit(1);
  }
  // Defaults are sized for a community-hosted public site, not just localhost:
  // abandoned rooms are reclaimed after two idle hours and total rooms are
  // capped so anonymous traffic cannot grow memory without bound.
  const idleTtlMinutes = envInteger('ROOM_IDLE_TTL_MINUTES', 120, 1, 24 * 60);
  const maxRooms = envInteger('MAX_ROOMS', 200, 1, 100_000);
  const maxPlayersPerRoom = envInteger('MAX_PLAYERS_PER_ROOM', MAX_PLAYERS, 2, MAX_PLAYERS_LIMIT);
  const createLimitPerMinute = envInteger('CREATE_LIMIT_PER_MINUTE', 30, 1, 10_000);
  const trustProxy = envFlag('TRUST_PROXY', false);
  const buzz = new BuzzServer({ idleTtlMs: idleTtlMinutes * 60_000, maxPlayers: maxPlayersPerRoom });
  const app = createApp({ buzz, maxRooms, createLimitPerMinute, trustProxy });
  app.buzz.on('serverError', (error) => console.error('[serverError]', error));
  app.server.on('error', (error) => {
    if (error && error.code === 'EADDRINUSE') {
      console.error(`端口 ${port} 已被占用。可以设置环境变量 PORT=3001 换个端口后重启。`);
    } else {
      console.error(error);
    }
    process.exitCode = 1;
  });
  app.server.listen(port, host, () => {
    const address = app.server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    console.log('\n  蓝星问答局 · 十周年知识竞赛 已启动\n');
    console.log(`  本机打开：      http://localhost:${actualPort}`);
    for (const ip of lanAddresses()) {
      console.log(`  同一 Wi-Fi 测试：http://${ip}:${actualPort}`);
    }
    console.log('\n  1. 在本机打开上面的地址，点“开启问答”成为主持。');
    console.log('  2. 把参赛星位邀请链接提前私发给确认参赛的伙伴，请他们取个代号入场。');
    console.log('  3. 开始前先试几轮，确认每位伙伴都连上蓝星；把主持台画面投到合适的分辨率。');
    console.log('  4. 让手机/电脑浏览器保持唤醒，关闭自动锁屏。按 Ctrl+C 可停止服务。\n');
  });

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) main();
