// Shared browser helpers: no build step, no external dependencies.

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

export function normalizeRoom(value) {
  return String(value || '').trim().toUpperCase().replace(/\s+/g, '');
}

export function currentRoomFromUrl() {
  return normalizeRoom(new URLSearchParams(location.search).get('room') || '');
}

export function createPlayerToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function inviteUrl(room) {
  return `${location.origin}/play?room=${encodeURIComponent(room)}`;
}

export function isLocalHost() {
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(location.hostname);
}

export function formatReaction(ms) {
  if (!Number.isFinite(ms)) return '—';
  return `${(ms / 1000).toFixed(3)}\u00a0s`;
}

export function formatRtt(ms) {
  if (!Number.isFinite(ms)) return '测量中';
  return `${Math.round(ms)}\u00a0ms`;
}

export function escapeText(value) {
  return String(value ?? '');
}

export function createEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

// ---------------------------------------------------------------------------
// Time sync
// ---------------------------------------------------------------------------

export class Clock {
  constructor() {
    this.offset = null;
    this.bestRtt = Infinity;
    this.anchorServer = null;
    this.anchorPerf = null;
  }

  anchor(serverNow) {
    if (!Number.isFinite(serverNow)) return;
    this.anchorServer = serverNow;
    this.anchorPerf = performance.now();
  }

  now() {
    const perf = performance.now();
    if (this.offset !== null) return perf + this.offset;
    if (this.anchorServer !== null) return this.anchorServer + (perf - this.anchorPerf);
    return Date.now();
  }

  addSample({ clientSentAt, serverRecvAt, serverSendAt, receivedAt }) {
    const processing = Math.max(0, serverSendAt - serverRecvAt);
    const rtt = receivedAt - clientSentAt - processing;
    if (!Number.isFinite(rtt) || rtt < 0) return;
    const offset = (serverRecvAt + serverSendAt) / 2 - (clientSentAt + receivedAt) / 2;
    if (this.offset === null || rtt < this.bestRtt) {
      this.bestRtt = rtt;
      this.offset = offset;
    }
    this.anchor(serverSendAt + (receivedAt - serverSendAt >= 0 ? 0 : 0));
    // The offset is the precise value; anchor is just a fallback for display.
  }
}

export class TimeSync {
  constructor(socket, clock) {
    this.socket = socket;
    this.clock = clock;
    this.pending = new Map();
    this.seq = 0;
    this.timer = null;
    this.burstTimers = [];
  }

  start() {
    this.stop();
    this.burst();
    this.timer = setInterval(() => this.request(), 15_000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const timer of this.burstTimers) clearTimeout(timer);
    this.burstTimers = [];
    this.pending.clear();
  }

  burst() {
    for (let i = 0; i < 5; i += 1) {
      const timer = setTimeout(() => this.request(), i * 90);
      this.burstTimers.push(timer);
    }
  }

  request() {
    const id = ++this.seq;
    const clientSentAt = performance.now();
    const sent = this.socket.send({ type: 'time.sync', id, clientSentAt });
    if (!sent) return;
    this.pending.set(id, clientSentAt);
    setTimeout(() => this.pending.delete(id), 5000);
  }

  handle(message) {
    if (!message || message.type !== 'time.sync.result') return false;
    const clientSentAt = this.pending.get(message.id);
    if (clientSentAt === undefined) return true;
    this.pending.delete(message.id);
    this.clock.addSample({
      clientSentAt,
      serverRecvAt: message.serverRecvAt,
      serverSendAt: message.serverSendAt,
      receivedAt: performance.now(),
    });
    return true;
  }
}

// ---------------------------------------------------------------------------
// WebSocket with reconnection. Replaced/kicked sessions are terminal.
// ---------------------------------------------------------------------------

export class SocketClient {
  constructor({ path = '/ws', onOpen, onMessage, onClose, onStatus } = {}) {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    this.url = `${proto}//${location.host}${path}`;
    this.onOpen = onOpen;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.onStatus = onStatus;
    this.ws = null;
    this.attempts = 0;
    this.reconnectTimer = null;
    this.stopped = false;
    window.addEventListener('online', () => {
      if (!this.stopped && !this.ws) this.connect();
    });
  }

  connect() {
    if (this.stopped) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    clearTimeout(this.reconnectTimer);
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.attempts = 0;
      this.onStatus?.('open');
      this.onOpen?.();
    });
    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return;
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      this.onMessage?.(data);
    });
    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      const terminal = this.stopped || event.code === 4001 || event.code === 4003;
      this.onClose?.(event, terminal);
      if (!terminal) this.scheduleReconnect();
    });
    ws.addEventListener('error', () => {
      // The close event that follows handles reconnect / status display.
    });
  }

  scheduleReconnect() {
    if (this.stopped) return;
    this.onStatus?.('reconnecting');
    const delay = Math.min(5000, 450 * 2 ** Math.min(this.attempts, 4)) + Math.random() * 200;
    this.attempts += 1;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  send(value) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(value));
    return true;
  }

  stop(code = 1000, reason = '') {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close(code, reason);
    } catch {
      // already closed
    }
  }
}

// ---------------------------------------------------------------------------
// Toasts / clipboard / confetti
// ---------------------------------------------------------------------------

export function showToast(message, { tone = 'info', duration = 3000 } = {}) {
  let region = document.getElementById('toastRegion');
  if (!region) {
    region = createEl('div', 'toast-region');
    region.id = 'toastRegion';
    region.setAttribute('aria-live', 'polite');
    document.body.appendChild(region);
  }
  const toast = createEl('div', `toast toast--${tone}`, message);
  toast.setAttribute('role', 'status');
  region.appendChild(toast);
  while (region.children.length > 3) region.firstElementChild?.remove();
  setTimeout(() => {
    toast.classList.add('toast--out');
    setTimeout(() => toast.remove(), 240);
  }, duration);
}

export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the legacy path
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    area.style.top = '0';
    document.body.appendChild(area);
    area.focus();
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function createConfetti(container, count = 32) {
  if (!container) return;
  container.replaceChildren();
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const colors = ['#FF6B3D', '#D8FF63', '#6BFFCA', '#FFF8ED', '#B79CFF', '#FFD166'];
  for (let i = 0; i < count; i += 1) {
    const piece = document.createElement('i');
    piece.className = 'confetti-piece';
    piece.style.setProperty('--left', `${Math.random() * 100}%`);
    piece.style.setProperty('--delay', `${Math.random() * 0.5}s`);
    piece.style.setProperty('--dur', `${1.7 + Math.random() * 1.9}s`);
    piece.style.setProperty('--drift', `${(Math.random() - 0.5) * 220}px`);
    piece.style.setProperty('--rot', `${Math.random() * 720 - 360}deg`);
    piece.style.setProperty('--color', colors[i % colors.length]);
    piece.style.setProperty('--w', `${5 + Math.random() * 7}px`);
    piece.style.setProperty('--h', `${8 + Math.random() * 10}px`);
    container.appendChild(piece);
  }
}

// ---------------------------------------------------------------------------
// Synthesized sound. No audio files to load, nothing plays until the first
// user gesture has unlocked the AudioContext.
// ---------------------------------------------------------------------------

export class SoundKit {
  constructor() {
    this.ctx = null;
    this.muted = false;
    try {
      this.muted = localStorage.getItem('xiansheng.muted') === '1';
    } catch {
      // storage can be unavailable in strict private modes
    }
  }

  unlock() {
    try {
      if (!this.ctx) {
        const AudioCtor = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtor) return;
        this.ctx = new AudioCtor();
      }
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    } catch {
      this.ctx = null;
    }
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    try {
      localStorage.setItem('xiansheng.muted', this.muted ? '1' : '0');
    } catch {
      // ignore
    }
  }

  #tone(freq, { at = 0, dur = 0.1, type = 'sine', gain = 0.07, to = null } = {}) {
    if (this.muted) return;
    this.unlock();
    if (!this.ctx) return;
    try {
      const ctx = this.ctx;
      const t0 = ctx.currentTime + at;
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t0);
      if (to !== null) osc.frequency.exponentialRampToValueAtTime(Math.max(20, to), t0 + dur);
      amp.gain.setValueAtTime(0.0001, t0);
      amp.gain.exponentialRampToValueAtTime(gain, t0 + 0.012);
      amp.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(amp).connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + dur + 0.03);
    } catch {
      // Audio is a nice-to-have; never break the game over it.
    }
  }

  click() {
    this.#tone(540, { dur: 0.045, type: 'sine', gain: 0.035 });
  }

  tick() {
    this.#tone(760, { dur: 0.075, type: 'triangle', gain: 0.07 });
  }

  go() {
    this.#tone(880, { dur: 0.11, type: 'square', gain: 0.055 });
    this.#tone(1320, { at: 0.075, dur: 0.2, type: 'triangle', gain: 0.11 });
  }

  accepted() {
    this.#tone(560, { dur: 0.09, type: 'triangle', gain: 0.075 });
    this.#tone(840, { at: 0.07, dur: 0.14, type: 'triangle', gain: 0.075 });
  }

  notify() {
    this.#tone(940, { dur: 0.055, type: 'sine', gain: 0.045 });
  }

  foul() {
    this.#tone(240, { dur: 0.18, type: 'sawtooth', gain: 0.055, to: 150 });
    this.#tone(170, { at: 0.17, dur: 0.24, type: 'sawtooth', gain: 0.05, to: 105 });
  }

  win() {
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((freq, i) => {
      this.#tone(freq, { at: i * 0.085, dur: i === notes.length - 1 ? 0.42 : 0.2, type: i === 3 ? 'triangle' : 'sine', gain: 0.095 });
    });
  }

  empty() {
    this.#tone(392, { dur: 0.16, type: 'sine', gain: 0.055 });
    this.#tone(294, { at: 0.18, dur: 0.3, type: 'sine', gain: 0.055 });
  }

  error() {
    this.#tone(190, { dur: 0.13, type: 'triangle', gain: 0.06 });
    this.#tone(150, { at: 0.13, dur: 0.17, type: 'triangle', gain: 0.06 });
  }
}

export function bindSoundToggle(sound, button) {
  if (!button) return;
  const render = () => {
    button.textContent = sound.muted ? '音效关' : '音效开';
    button.setAttribute('aria-pressed', String(!sound.muted));
    button.classList.toggle('is-muted', sound.muted);
  };
  button.addEventListener('click', () => {
    sound.unlock();
    sound.setMuted(!sound.muted);
    render();
    if (!sound.muted) sound.click();
  });
  render();
}
