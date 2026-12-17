import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server.js';
import { BuzzServer } from '../src/buzz-server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function start(options = {}) {
  const buzz = options.buzz || new BuzzServer({ cleanupIntervalMs: 60_000 });
  const app = createApp({ buzz, ...options });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { app, buzz, base, close: () => app.close() };
}

function createRoom(base, headers = {}) {
  return fetch(`${base}/api/rooms`, { method: 'POST', headers });
}

test('room creation returns 503 ROOMS_BUSY when the global cap is reached', async () => {
  const env = await start({ maxRooms: 1, createLimitPerMinute: 10 });
  try {
    const first = await createRoom(env.base);
    assert.equal(first.status, 201);
    assert.ok((await first.json()).code);

    const blocked = await createRoom(env.base);
    assert.equal(blocked.status, 503);
    const body = await blocked.json();
    assert.equal(body.error, 'ROOMS_BUSY');
    assert.match(body.message, /稍后再试/);
    assert.equal(env.buzz.rooms.size, 1);
  } finally {
    await env.close();
  }
});

test('trusted proxy rate-limits by X-Forwarded-For / CF-Connecting-IP client address', async () => {
  const env = await start({ trustProxy: true, createLimitPerMinute: 1, maxRooms: 20 });
  try {
    const a1 = await createRoom(env.base, { 'X-Forwarded-For': '203.0.113.7, 10.0.0.5' });
    assert.equal(a1.status, 201);
    const a2 = await createRoom(env.base, { 'X-Forwarded-For': '203.0.113.7, 10.0.0.6' });
    assert.equal(a2.status, 429);
    assert.equal((await a2.json()).error, 'RATE_LIMITED');
    const b1 = await createRoom(env.base, { 'X-Forwarded-For': '203.0.113.8' });
    assert.equal(b1.status, 201);
    const c1 = await createRoom(env.base, { 'CF-Connecting-IP': '198.51.100.40' });
    assert.equal(c1.status, 201);
    assert.equal(env.buzz.rooms.size, 3);
  } finally {
    await env.close();
  }
});

test('without TRUST_PROXY, spoofed forwarding headers do not reset the rate limit', async () => {
  const env = await start({ createLimitPerMinute: 1, maxRooms: 20 });
  try {
    const first = await createRoom(env.base, { 'X-Forwarded-For': '203.0.113.7' });
    assert.equal(first.status, 201);
    const second = await createRoom(env.base, {
      'X-Forwarded-For': '203.0.113.8',
      'CF-Connecting-IP': '198.51.100.99',
    });
    assert.equal(second.status, 429);
    assert.equal((await second.json()).error, 'RATE_LIMITED');
  } finally {
    await env.close();
  }
});

function waitForLine(child, pattern, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    let output = '';
    let errors = '';
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onStdout);
      child.stderr.off('data', onStderr);
      child.off('exit', onExit);
      child.off('error', onError);
    };
    const onStdout = (chunk) => {
      output += chunk.toString();
      if (pattern.test(output)) {
        cleanup();
        resolve(output);
      }
    };
    const onStderr = (chunk) => {
      errors += chunk.toString();
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`server exited early (${code}): ${errors || output}`));
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for server output: ${errors || output}`));
    }, timeoutMs);
    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

test('server entry applies hosting environment variables', async () => {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      MAX_ROOMS: '1',
      MAX_PLAYERS_PER_ROOM: '30',
      CREATE_LIMIT_PER_MINUTE: '1',
      ROOM_IDLE_TTL_MINUTES: '5',
      TRUST_PROXY: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const output = await waitForLine(child, /http:\/\/localhost:(\d+)/);
    const port = output.match(/http:\/\/localhost:(\d+)/)[1];
    const base = `http://127.0.0.1:${port}`;
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.service, 'xiansheng-buzzer');
    assert.equal(health.maxPlayersPerRoom, 30, 'per-room capacity comes from env');

    const a = await createRoom(base, { 'X-Forwarded-For': '203.0.113.10' });
    assert.equal(a.status, 201);
    const aAgain = await createRoom(base, { 'X-Forwarded-For': '203.0.113.10' });
    assert.equal(aAgain.status, 429, 'per-client limit comes from env');
    const b = await createRoom(base, { 'X-Forwarded-For': '203.0.113.11' });
    assert.equal(b.status, 503, 'global room cap comes from env');
    assert.equal((await b.json()).error, 'ROOMS_BUSY');
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    }
  }
});

test('server entry rejects an invalid hosting configuration clearly', async () => {
  for (const [name, value] of [
    ['MAX_ROOMS', 'not-a-number'],
    ['MAX_PLAYERS_PER_ROOM', '1'],
    ['MAX_PLAYERS_PER_ROOM', '201'],
  ]) {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, HOST: '127.0.0.1', PORT: '0', [name]: value },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let errors = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      errors += chunk;
    });
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('invalid configuration should exit quickly'));
      }, 10_000);
      child.once('exit', (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
      child.once('error', reject);
    });
    assert.equal(code, 1, `${name}=${value} should be rejected`);
    assert.match(errors, new RegExp(`${name} 必须是`));
  }
});
