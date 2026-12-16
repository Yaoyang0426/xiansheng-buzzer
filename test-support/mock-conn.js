import { EventEmitter } from 'node:events';

export class MockConn extends EventEmitter {
  constructor() {
    super();
    this.open = true;
    this.messages = [];
    this.pings = [];
    this.probes = [];
    this.closeInfo = null;
  }

  sendJson(value) {
    if (!this.open) return false;
    this.messages.push(value);
    if (value.type === 'probe.ping') this.probes.push(value);
    return true;
  }

  sendText(raw) {
    if (!this.open) return false;
    const message = JSON.parse(raw);
    this.messages.push(message);
    if (message.type === 'probe.ping') this.probes.push(message);
    return true;
  }

  ping(payload) {
    if (!this.open) return false;
    this.pings.push(Buffer.from(payload));
    return true;
  }

  close(code = 1000, reason = '') {
    if (!this.open) return;
    this.open = false;
    this.closeInfo = { code, reason };
    this.emit('close');
  }

  terminate() {
    this.close(1006, 'terminated');
  }

  send(msg) {
    this.emit('message', JSON.stringify(msg));
  }

  last(type) {
    for (let i = this.messages.length - 1; i >= 0; i -= 1) {
      if (this.messages[i].type === type) return this.messages[i];
    }
    return undefined;
  }

  all(type) {
    return this.messages.filter((m) => m.type === type);
  }

  clear() {
    this.messages = [];
  }

  /** Answer the newest server latency probe after `rttMs` on the fake clock. */
  pong(clock, rttMs = 0) {
    const probe = this.probes.pop();
    if (!probe) throw new Error('No probe to answer');
    clock.t += rttMs;
    this.send({ type: 'probe.pong', seq: probe.seq });
  }
}
