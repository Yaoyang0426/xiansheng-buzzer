// Tiny Chrome DevTools Protocol driver for the real-browser smoke test.
// It deliberately has no third-party dependencies: Node 22+ ships WebSocket.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

class Connection {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = this.#open();
    this.closed = false;
  }

  #open() {
    return new Promise((resolve, reject) => {
      let ws;
      try {
        ws = new WebSocket(this.wsUrl);
      } catch (error) {
        reject(error);
        return;
      }
      this.ws = ws;
      ws.addEventListener('open', () => resolve(this));
      ws.addEventListener('error', () => reject(new Error('DevTools WebSocket error')));
      ws.addEventListener('message', (event) => this.#onMessage(event.data));
      ws.addEventListener('close', () => {
        this.closed = true;
        for (const { reject: fail, method } of this.pending.values()) {
          fail(new Error(`DevTools connection closed while waiting for ${method}`));
        }
        this.pending.clear();
      });
    });
  }

  #onMessage(raw) {
    let message;
    try {
      message = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
    } catch {
      return;
    }
    if (message.id) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message || JSON.stringify(message.error)}`));
      else pending.resolve(message.result || {});
      return;
    }
    if (!message.method) return;
    const list = this.listeners.get(message.method);
    if (list) {
      for (const listener of [...list]) listener(message.params || {}, message.sessionId);
    }
  }

  on(method, listener) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(listener);
    return () => this.listeners.get(method)?.delete(listener);
  }

  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error(`DevTools connection already closed (${method})`));
        return;
      }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject, method });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async close() {
    if (this.closed) return;
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    await delay(50);
  }
}

export class Page {
  constructor(connection, { targetId, sessionId, label, width, height, mobile }) {
    this.connection = connection;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.label = label;
    this.width = width;
    this.height = height;
    this.mobile = mobile;
    this.pageErrors = [];
    this.consoleErrors = [];
    this.consoleWarnings = [];
    this.dialogs = [];
    this.loadWaiters = new Set();
    this.connection.on('Runtime.exceptionThrown', (params, sid) => {
      if (sid !== this.sessionId) return;
      const details = params.exceptionDetails || {};
      const description = details.exception?.description || details.exception?.value || details.text || 'Uncaught exception';
      this.pageErrors.push(String(description));
    });
    this.connection.on('Runtime.consoleAPICalled', (params, sid) => {
      if (sid !== this.sessionId) return;
      const text = (params.args || []).map((arg) => arg.value ?? arg.description ?? '').join(' ');
      if (params.type === 'error') this.consoleErrors.push(text);
      else if (params.type === 'warning') this.consoleWarnings.push(text);
    });
    this.connection.on('Log.entryAdded', (params, sid) => {
      if (sid !== this.sessionId) return;
      const entry = params.entry || {};
      if (entry.level === 'error') this.consoleErrors.push(`[${entry.source || 'log'}] ${entry.text || ''}`);
    });
    this.connection.on('Page.javascriptDialogOpening', async (params, sid) => {
      if (sid !== this.sessionId) return;
      this.dialogs.push(params);
      // The app uses its own <dialog>, so a browser dialog here is unexpected.
      try {
        await this.send('Page.handleJavaScriptDialog', { accept: false });
      } catch {
        // ignore
      }
    });
    this.connection.on('Page.loadEventFired', (_params, sid) => {
      if (sid !== this.sessionId) return;
      for (const waiter of [...this.loadWaiters]) waiter();
    });
  }

  send(method, params = {}) {
    return this.connection.send(method, params, this.sessionId);
  }

  async evaluate(expression) {
    const response = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (response.exceptionDetails) {
      const details = response.exceptionDetails;
      const text = details.exception?.description || details.exception?.value || details.text || 'evaluation failed';
      throw new Error(`[${this.label}] evaluate failed: ${text}`);
    }
    return response.result ? response.result.value : undefined;
  }

  async waitFor(expression, { timeout = 12000, interval = 60, label = expression } = {}) {
    const deadline = Date.now() + timeout;
    let lastError = null;
    for (;;) {
      try {
        const value = await this.evaluate(`Boolean(${expression})`);
        if (value) return value;
      } catch (error) {
        lastError = error;
      }
      if (Date.now() >= deadline) {
        const suffix = lastError ? ` (last error: ${lastError.message})` : '';
        throw new Error(`[${this.label}] timed out after ${timeout}ms waiting for: ${label}${suffix}`);
      }
      await delay(interval);
    }
  }

  async waitForVisible(selector, { timeout = 12000 } = {}) {
    await this.waitFor(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const style = getComputedStyle(el);
      return !el.hidden && style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
    })()`, { timeout, label: `visible ${selector}` });
  }

  async waitForHidden(selector, { timeout = 12000 } = {}) {
    await this.waitFor(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return true;
      const style = getComputedStyle(el);
      return el.hidden || style.display === 'none' || el.getClientRects().length === 0;
    })()`, { timeout, label: `hidden ${selector}` });
  }

  async loadEvent() {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.loadWaiters.delete(done);
        reject(new Error(`[${this.label}] page load event timed out`));
      }, 15000);
      const done = () => {
        clearTimeout(timer);
        this.loadWaiters.delete(done);
        resolve();
      };
      this.loadWaiters.add(done);
    });
  }

  async goto(url) {
    const loaded = this.loadEvent();
    await this.send('Page.navigate', { url });
    await loaded;
    await this.waitFor(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`, {
      label: `navigation to ${url}`,
    });
  }

  async reload() {
    const loaded = this.loadEvent();
    await this.send('Page.reload', { ignoreCache: true });
    await loaded;
    await this.waitFor(`document.readyState === 'complete'`, { label: 'reload complete' });
  }

  async url() {
    return await this.evaluate('location.href');
  }

  async text(selector) {
    return await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      return el ? el.textContent : null;
    })()`);
  }

  async trimmedText(selector) {
    const value = await this.text(selector);
    return value === null ? null : value.replace(/\\s+/g, ' ').trim();
  }

  async bodyText() {
    return await this.evaluate('document.body ? document.body.innerText : ""');
  }

  async isVisible(selector) {
    return await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const style = getComputedStyle(el);
      return !el.hidden && style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
    })()`);
  }

  async waitText(selector, expected, { timeout = 12000 } = {}) {
    const compare = expected instanceof RegExp
      ? `new RegExp(${JSON.stringify(expected.source)}, ${JSON.stringify(expected.flags)}).test(value)`
      : `value === ${JSON.stringify(expected)}`;
    await this.waitFor(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const value = el.textContent.replace(/\\s+/g, ' ').trim();
      return ${compare};
    })()`, { timeout, label: `${selector} text matches ${expected}` });
  }

  async typeInto(selector, text) {
    await this.click(selector);
    await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      el.focus();
      el.setSelectionRange(0, el.value.length);
    })()`);
    await this.send('Input.insertText', { text });
  }

  async pressKey(key, { modifiers = 0 } = {}) {
    const keyInfo = {
      Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
      Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
      Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
    }[key] || { code: key, windowsVirtualKeyCode: 0 };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key, ...keyInfo, modifiers });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key, ...keyInfo, modifiers });
  }

  async elementCenter(selector) {
    const info = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { missing: true };
      // Only scroll when the element is not fully visible. Calling scrollIntoView
      // unconditionally can silently scroll an overflow:hidden ancestor (for example
      // the host deck) and produce misleading screenshots even though a real user
      // would simply click the already-visible button.
      let rect = el.getBoundingClientRect();
      const fullyVisible = rect.top >= 0 && rect.left >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth;
      const initialHit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (!fullyVisible || !(initialHit === el || el.contains(initialHit))) {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        rect = el.getBoundingClientRect();
      }
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      if (rect.width < 1 || rect.height < 1) return { missing: false, hidden: true, width: rect.width, height: rect.height };
      const hit = document.elementFromPoint(x, y);
      return {
        missing: false,
        hidden: false,
        disabled: Boolean(el.disabled),
        x, y, left: rect.left, top: rect.top, width: rect.width, height: rect.height,
        hitTag: hit ? hit.tagName : null,
        hitInside: Boolean(hit && (hit === el || el.contains(hit))),
        inViewport: y >= 0 && y <= innerHeight && x >= 0 && x <= innerWidth,
        label: (el.getAttribute('aria-label') || el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
      };
    })()`);
    return info;
  }

  async click(selector, { holdMs = 25, button = 'left', timeout = 8000, expectEnabled = true, clickCount = 1 } = {}) {
    const deadline = Date.now() + timeout;
    let info;
    for (;;) {
      info = await this.elementCenter(selector);
      if (info.missing) {
        if (Date.now() >= deadline) throw new Error(`[${this.label}] click: missing ${selector}`);
        await delay(50);
        continue;
      }
      if (info.hidden) {
        if (Date.now() >= deadline) throw new Error(`[${this.label}] click: not visible ${selector}`);
        await delay(50);
        continue;
      }
      if (info.disabled && expectEnabled) {
        if (Date.now() >= deadline) throw new Error(`[${this.label}] click: disabled ${selector} (${info.label})`);
        await delay(60);
        continue;
      }
      if (!info.hitInside) {
        if (Date.now() >= deadline) {
          throw new Error(`[${this.label}] click: ${selector} is covered by ${info.hitTag} (${info.label})`);
        }
        await delay(60);
        continue;
      }
      if (!info.inViewport) {
        if (Date.now() >= deadline) throw new Error(`[${this.label}] click: ${selector} is outside viewport`);
        await delay(60);
        continue;
      }
      break;
    }
    const buttons = button === 'right' ? 2 : button === 'middle' ? 4 : 1;
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: info.x, y: info.y, button: 'none', buttons: 0 });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: info.x, y: info.y, button, buttons, clickCount });
    await delay(holdMs);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: info.x, y: info.y, button, buttons: 0, clickCount });
    return info;
  }

  async screenshot(filePath, { fullPage = false } = {}) {
    await mkdir(path.dirname(filePath), { recursive: true });
    const params = { format: 'png', fromSurface: true, captureBeyondViewport: fullPage };
    if (fullPage) {
      const metrics = await this.send('Page.getLayoutMetrics');
      const size = metrics.cssContentSize || metrics.contentSize;
      params.clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 };
    }
    const result = await this.send('Page.captureScreenshot', params);
    await writeFile(filePath, Buffer.from(result.data, 'base64'));
    return filePath;
  }

  async close() {
    try {
      await this.connection.send('Target.closeTarget', { targetId: this.targetId });
    } catch {
      // The browser may already be closing.
    }
  }
}

export class Browser {
  constructor(connection, processHandle, tempDir, executablePath) {
    this.connection = connection;
    this.process = processHandle;
    this.tempDir = tempDir;
    this.executablePath = executablePath;
    this.pages = [];
  }

  static async launch({ width = 1440, height = 1000 } = {}) {
    const executablePath = CHROME_CANDIDATES.find((candidate) => existsSync(candidate));
    if (!executablePath) {
      throw new Error('No Chrome/Edge executable found. Set CHROME_PATH to run the browser E2E test.');
    }
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'xiansheng-e2e-'));
    const port = await freePort();
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions',
      '--mute-audio',
      '--hide-scrollbars',
      '--remote-allow-origins=*',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${tempDir}`,
      `--window-size=${width},${height}`,
      'about:blank',
    ];
    const proc = spawn(executablePath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    proc.stdout.on('data', () => {});
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    const wsUrl = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Chrome did not expose DevTools in time.\n${stderr.slice(-2000)}`)), 20000);
      proc.once('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`Chrome exited before DevTools was ready (code ${code}).\n${stderr.slice(-2000)}`));
      });
      const check = () => {
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) {
          clearTimeout(timeout);
          resolve(match[1]);
        }
      };
      proc.stderr.on('data', check);
      check();
    });
    proc.removeAllListeners('exit');
    const connection = new Connection(wsUrl);
    await connection.ready;
    const browser = new Browser(connection, proc, tempDir, executablePath);
    browser.stderrText = () => stderr;
    return browser;
  }

  async newPage({
    url = 'about:blank',
    width = 1440,
    height = 1000,
    mobile = false,
    label = 'page',
    browserContextId = null,
  } = {}) {
    // Every page gets its own browser context (isolated localStorage/cookies) unless
    // the caller explicitly asks to share one. This mirrors separate audience phones
    // and still lets us open a second tab for the same player when testing takeover.
    if (!browserContextId) {
      const context = await this.connection.send('Target.createBrowserContext', { disposeOnDetach: false });
      browserContextId = context.browserContextId;
    }
    // Viewport dimensions are applied below through Emulation.setDeviceMetricsOverride.
    // Passing width/height here would implicitly request a new window with a target position.
    const created = await this.connection.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const attached = await this.connection.send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
    const page = new Page(this.connection, {
      targetId: created.targetId,
      sessionId: attached.sessionId,
      label,
      width,
      height,
      mobile,
      browserContextId,
    });
    this.pages.push(page);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Log.enable');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: mobile ? 2 : 1,
      mobile,
      screenWidth: width,
      screenHeight: height,
    });
    if (mobile) {
      await page.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      await page.send('Emulation.setUserAgentOverride', {
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36',
      });
    }
    if (url && url !== 'about:blank') await page.goto(url);
    return page;
  }

  async close() {
    try {
      await Promise.race([this.connection.send('Browser.close'), delay(1500)]);
    } catch {
      // ignore
    }
    await this.connection.close();
    if (this.process.exitCode === null) {
      await delay(250);
      if (this.process.exitCode === null) {
        try {
          this.process.kill();
        } catch {
          // ignore
        }
        await delay(250);
      }
    }
    if (this.process.exitCode === null) {
      spawnSync('taskkill', ['/pid', String(this.process.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    }
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await rm(this.tempDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 });
        break;
      } catch {
        await delay(250);
      }
    }
  }
}

export { delay };
