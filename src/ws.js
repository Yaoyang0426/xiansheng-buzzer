// A deliberately small RFC 6455 server-side WebSocket implementation.
// It supports only what this app needs: text messages, fragmentation,
// ping/pong, close frames, and payload limits. No extensions.

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD_DEFAULT = 16 * 1024;

function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export class WsConnection extends EventEmitter {
  constructor(socket, { maxPayload = MAX_PAYLOAD_DEFAULT } = {}) {
    super();
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.buffer = Buffer.alloc(0);
    this.fragments = null;
    this.fragmentBytes = 0;
    this.open = true;
    this.closeSent = false;
    this.lastPongAt = 0;

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('close', () => this.#finish());
    socket.on('error', () => this.#finish());
    socket.on('end', () => {
      this.open = false;
      this.#finish();
    });
  }

  sendText(text) {
    if (!this.open || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeFrame(0x1, Buffer.from(text, 'utf8')));
      return true;
    } catch {
      return false;
    }
  }

  sendJson(value) {
    return this.sendText(JSON.stringify(value));
  }

  ping(payload = Buffer.alloc(0)) {
    if (!this.open || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeFrame(0x9, Buffer.from(payload)));
      return true;
    } catch {
      return false;
    }
  }

  close(code = 1000, reason = '') {
    if (!this.open || this.socket.destroyed) return;
    this.open = false;
    if (!this.closeSent) {
      this.closeSent = true;
      let payload = Buffer.alloc(0);
      if (code !== 1005 && code !== 1006) {
        const r = Buffer.from(String(reason), 'utf8').subarray(0, 120);
        payload = Buffer.allocUnsafe(2 + r.length);
        payload.writeUInt16BE(code, 0);
        r.copy(payload, 2);
      }
      try {
        this.socket.write(encodeFrame(0x8, payload));
        this.socket.end();
      } catch {
        this.socket.destroy();
      }
    }
    // Make sure a peer that never completes the closing handshake cannot
    // keep the socket around forever.
    setTimeout(() => {
      if (!this.socket.destroyed) this.socket.destroy();
    }, 1500).unref();
  }

  terminate() {
    this.open = false;
    this.socket.destroy();
  }

  #finish() {
    if (this.finished) return;
    this.finished = true;
    this.open = false;
    this.emit('close');
  }

  #onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.open) {
      const parsed = this.#readFrame();
      if (!parsed) break;
    }
  }

  #fail(code, reason) {
    this.close(code, reason);
  }

  #readFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return false;
    const b0 = buf[0];
    const b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const rsv = b0 & 0x70;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let offset = 2;

    if (rsv !== 0) {
      this.#fail(1002, 'RSV bits are not supported');
      return false;
    }
    if (!masked) {
      this.#fail(1002, 'Client frames must be masked');
      return false;
    }
    if (len === 126) {
      if (buf.length < offset + 2) return false;
      len = buf.readUInt16BE(offset);
      offset += 2;
    } else if (len === 127) {
      if (buf.length < offset + 8) return false;
      const big = buf.readBigUInt64BE(offset);
      offset += 8;
      if (big > BigInt(this.maxPayload)) {
        this.#fail(1009, 'Message too large');
        return false;
      }
      len = Number(big);
    }
    if (len > this.maxPayload) {
      this.#fail(1009, 'Message too large');
      return false;
    }
    if (buf.length < offset + 4 + len) return false;
    const mask = buf.subarray(offset, offset + 4);
    offset += 4;
    const payload = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i += 1) payload[i] = buf[offset + i] ^ mask[i & 3];
    offset += len;
    this.buffer = buf.subarray(offset);
    this.#handleFrame(fin, opcode, payload);
    return this.open && this.buffer.length > 0;
  }

  #handleFrame(fin, opcode, payload) {
    const isControl = opcode >= 0x8;
    if (isControl) {
      if (!fin || payload.length > 125) {
        this.#fail(1002, 'Invalid control frame');
        return;
      }
      if (opcode === 0x8) {
        // The peer closed. Echo the close frame if we have not sent one.
        if (!this.closeSent) {
          this.closeSent = true;
          try {
            this.socket.write(encodeFrame(0x8, payload.subarray(0, 125)));
            this.socket.end();
          } catch {
            this.socket.destroy();
          }
        }
        this.open = false;
        return;
      }
      if (opcode === 0x9) {
        try {
          this.socket.write(encodeFrame(0xa, payload));
        } catch {
          this.socket.destroy();
        }
        return;
      }
      if (opcode === 0xa) {
        this.lastPongAt = Date.now();
        this.emit('pong', payload);
        return;
      }
      this.#fail(1002, 'Unknown control opcode');
      return;
    }

    if (opcode === 0x1 || opcode === 0x2) {
      if (this.fragments) {
        this.#fail(1002, 'Unexpected data frame during fragmentation');
        return;
      }
      if (fin) {
        if (opcode !== 0x1) {
          this.#fail(1003, 'Binary messages are not supported');
          return;
        }
        this.emit('message', payload.toString('utf8'));
        return;
      }
      this.fragments = { opcode, chunks: [payload] };
      this.fragmentBytes = payload.length;
      return;
    }

    if (opcode === 0x0) {
      if (!this.fragments) {
        this.#fail(1002, 'Unexpected continuation frame');
        return;
      }
      this.fragmentBytes += payload.length;
      if (this.fragmentBytes > this.maxPayload) {
        this.#fail(1009, 'Message too large');
        return;
      }
      this.fragments.chunks.push(payload);
      if (fin) {
        const { opcode: firstOpcode, chunks } = this.fragments;
        this.fragments = null;
        this.fragmentBytes = 0;
        if (firstOpcode !== 0x1) {
          this.#fail(1003, 'Binary messages are not supported');
          return;
        }
        this.emit('message', Buffer.concat(chunks).toString('utf8'));
      }
      return;
    }

    this.#fail(1002, 'Unknown opcode');
  }
}

export function attachWebSocketServer(httpServer, { path = '/ws', maxPayload = MAX_PAYLOAD_DEFAULT, onConnection } = {}) {
  const sockets = new Set();

  const onUpgrade = (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    const key = req.headers['sec-websocket-key'];
    const version = String(req.headers['sec-websocket-version'] || '');
    if (pathname !== path || upgrade !== 'websocket' || !key || version !== '13') {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    let accept;
    try {
      accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    } catch {
      socket.destroy();
      return;
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        '\r\n',
    );
    const conn = new WsConnection(socket, { maxPayload });
    sockets.add(conn);
    conn.on('close', () => sockets.delete(conn));
    if (head && head.length) {
      // Data that arrived together with the upgrade request.
      socket.emit('data', head);
    }
    if (typeof onConnection === 'function') onConnection(conn, req);
  };

  httpServer.on('upgrade', onUpgrade);
  return {
    sockets,
    close() {
      httpServer.off('upgrade', onUpgrade);
      for (const conn of [...sockets]) conn.terminate();
      sockets.clear();
    },
  };
}
