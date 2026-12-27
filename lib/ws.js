// 极简 WebSocket 服务端（RFC 6455），零依赖，只用于本机 127.0.0.1 的扩展连接。
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 16 * 1024 * 1024;

export function attachWebSocket(httpServer, { path = '/extension', onConnection, verify }) {
  httpServer.on('upgrade', (req, socket, head) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== path) { socket.destroy(); return; }
      const key = req.headers['sec-websocket-key'];
      if (!key) { socket.destroy(); return; }
      if (verify && !verify(req, url)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const accept = createHash('sha1').update(key + GUID).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
      );
      socket.setNoDelay(true);
      const conn = new WsConnection(socket, req, url);
      if (head && head.length) conn._onData(head);
      onConnection(conn);
    } catch {
      try { socket.destroy(); } catch {}
    }
  });
}

export class WsConnection {
  constructor(socket, req, url) {
    this.socket = socket;
    this.req = req;
    this.url = url;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.listeners = { message: [], close: [] };
    this.remote = req.socket.remoteAddress || '';
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._emitClose());
    socket.on('error', () => this._emitClose());
  }

  on(event, fn) { (this.listeners[event] ||= []).push(fn); return this; }

  _emitClose() {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.listeners.close) { try { fn(); } catch {} }
  }

  _onData(chunk) {
    if (this.closed) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME)) { this.close(1009); return; }
        len = Number(big);
        off = 10;
      }
      let maskKey = null;
      if (masked) {
        if (this.buffer.length < off + 4) return;
        maskKey = this.buffer.subarray(off, off + 4);
        off += 4;
      }
      if (this.buffer.length < off + len) return;
      const payload = Buffer.from(this.buffer.subarray(off, off + len));
      if (maskKey) for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
      this.buffer = this.buffer.subarray(off + len);
      this._onFrame(fin, opcode, payload);
    }
  }

  _onFrame(fin, opcode, payload) {
    if (opcode === 0x8) { this.close(); return; }            // close
    if (opcode === 0x9) { this._sendFrame(0xA, payload); return; } // ping -> pong
    if (opcode === 0xA) return;                               // pong
    if (opcode === 0x0) {
      this.fragments.push(payload);
      if (fin) this._finishFragments();
      return;
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) { this._dispatch(opcode, payload); return; }
      this.fragmentOpcode = opcode;
      this.fragments = [payload];
    }
  }

  _finishFragments() {
    const full = Buffer.concat(this.fragments);
    this.fragments = [];
    this._dispatch(this.fragmentOpcode, full);
  }

  _dispatch(opcode, payload) {
    if (opcode !== 0x1) return;
    const text = payload.toString('utf8');
    for (const fn of this.listeners.message) { try { fn(text); } catch {} }
  }

  _sendFrame(opcode, payload) {
    if (this.closed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try { this.socket.write(Buffer.concat([header, payload])); } catch { this._emitClose(); }
  }

  send(obj) {
    const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
    this._sendFrame(0x1, Buffer.from(text, 'utf8'));
  }

  ping() { this._sendFrame(0x9, Buffer.alloc(0)); }

  close() {
    if (this.closed) return;
    try { this._sendFrame(0x8, Buffer.alloc(0)); } catch {}
    try { this.socket.end(); } catch {}
    this._emitClose();
  }
}
