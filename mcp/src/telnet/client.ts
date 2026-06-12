import { EventEmitter } from "node:events";
import net from "node:net";

/*
 * Telnet protocol constants we actually need. References:
 *  - RFC854  - the framing layer (IAC / DO / DONT / WILL / WONT / SB / SE)
 *  - RFC857  - ECHO option (the kOS server does the echoing for us)
 *  - RFC858  - SUPPRESS GO AHEAD (so we get real-time back-and-forth)
 *  - RFC1091 - TERMINAL-TYPE  (we identify as XTERM)
 *  - RFC1073 - NAWS, Negotiate About Window Size
 *  - RFC1143 - the "Q method" that tracks per-option state so we never bounce
 *              forever in a WILL/DO loop with a chatty server (kOS happens to
 *              be one of those servers - it occasionally re-announces ECHO).
 *  - kOS sends `ESC[8;<rows>;<cols>t` when it wants the client to resize.
 */

const IAC = 0xff;
const DONT = 0xfe;
const DO = 0xfd;
const WONT = 0xfc;
const WILL = 0xfb;
const SB = 0xfa;
const SE = 0xf0;
const IP = 0xf4; // interrupt process - sent for Ctrl-C across telnet
const NOP = 0xf1;

// Option codes
const OPT_ECHO = 0x01; // RFC857
const OPT_SGA = 0x03; // RFC858 - suppress go ahead
const OPT_TTYPE = 0x18; // RFC1091 - terminal type
const OPT_NAWS = 0x1f; // RFC1073 - window size
const OPT_BINARY = 0x00; // RFC856 - 8-bit binary transmission
const OPT_LINEMODE = 0x22; // RFC1184 - we explicitly refuse this

const TT_IS = 0x00;
const TT_SEND = 0x01;

/**
 * Per-option state for the RFC1143 Q method. We use the simplified
 * 4-state subset (no opposite-queue) because we never flip our intent
 * mid-negotiation in this client.
 */
type OptionState = "NO" | "YES" | "WANTYES" | "WANTNO";

export interface TelnetClientOptions {
  host: string;
  port: number;
  /** Terminal type string sent in response to TTYPE SEND. Defaults to "XTERM". */
  terminal?: string;
  /** Initial NAWS rows. Defaults to 24. */
  rows?: number;
  /** Initial NAWS cols. Defaults to 80. */
  cols?: number;
  /** Connect timeout in milliseconds. Defaults to 8s. */
  connectTimeoutMs?: number;
}

export interface TelnetClientEvents {
  data: (chunk: Buffer) => void;
  /** Server (or our XTERM-aware code) requests a resize. */
  resize: (size: { rows: number; cols: number }) => void;
  close: (hadError: boolean) => void;
  error: (err: Error) => void;
}

export interface TelnetClient {
  on<K extends keyof TelnetClientEvents>(event: K, listener: TelnetClientEvents[K]): this;
  off<K extends keyof TelnetClientEvents>(event: K, listener: TelnetClientEvents[K]): this;
  once<K extends keyof TelnetClientEvents>(event: K, listener: TelnetClientEvents[K]): this;
  emit<K extends keyof TelnetClientEvents>(event: K, ...args: Parameters<TelnetClientEvents[K]>): boolean;
}

/**
 * A minimal telnet client tailored for kOS. It strips telnet IAC sequences
 * out of the byte stream before forwarding the raw payload via the `data`
 * event, and answers the negotiation handshake automatically.
 */
export class TelnetClient extends EventEmitter {
  private readonly host: string;
  private readonly port: number;
  private readonly terminalType: string;
  private rows: number;
  private cols: number;
  private readonly connectTimeoutMs: number;
  private socket: net.Socket | null = null;
  private buf: Buffer = Buffer.alloc(0);
  private closed = false;

  /** Q-method state for the peer's side of each option (he-WILL / he-WONT). */
  private himOption: Map<number, OptionState> = new Map();
  /** Q-method state for our side of each option (we-WILL / we-WONT). */
  private usOption: Map<number, OptionState> = new Map();

  constructor(opts: TelnetClientOptions) {
    super();
    this.host = opts.host;
    this.port = opts.port;
    this.terminalType = (opts.terminal ?? "XTERM").toUpperCase();
    this.rows = opts.rows ?? 24;
    this.cols = opts.cols ?? 80;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 8_000;
  }

  /** True after `connect()` resolved and before `disconnect()`/socket close. */
  isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  connect(): Promise<void> {
    if (this.socket && !this.socket.destroyed) {
      return Promise.resolve();
    }
    this.closed = false;
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      this.socket = sock;
      sock.setNoDelay(true);

      const timer = setTimeout(() => {
        sock.destroy(new Error(`telnet connect timeout after ${this.connectTimeoutMs}ms`));
      }, this.connectTimeoutMs);

      sock.once("connect", () => {
        clearTimeout(timer);
        // Reset per-connection negotiation state so a reconnect doesn't reuse
        // stale "YES" entries from the previous socket.
        this.himOption.clear();
        this.usOption.clear();
        // Proactively offer / request the options the kOS server expects.
        // The Q-method state machine guarantees we never echo back the same
        // negotiation if the server happens to re-announce one mid-stream.
        this.offerUsEnable(OPT_TTYPE);
        this.offerUsEnable(OPT_NAWS);
        this.offerUsEnable(OPT_SGA);
        this.requestHimEnable(OPT_ECHO);
        this.requestHimEnable(OPT_SGA);
        resolve();
      });

      sock.on("data", (chunk: Buffer) => {
        this.handleIncoming(chunk);
      });
      sock.once("error", (err) => {
        clearTimeout(timer);
        this.emit("error", err);
        reject(err);
      });
      sock.once("close", (hadError: boolean) => {
        this.closed = true;
        this.socket = null;
        this.emit("close", hadError);
      });
    });
  }

  /** Gracefully close the connection. Idempotent. */
  disconnect(): void {
    const sock = this.socket;
    if (!sock || this.closed) return;
    this.closed = true;
    try {
      sock.end();
    } catch {
      sock.destroy();
    }
  }

  /**
   * Send raw payload bytes (already encoded the way the application wants).
   * Any 0xff byte in the payload is automatically escaped as IAC IAC, per
   * RFC854 section "Data byte 255".
   */
  write(data: Buffer | string): void {
    if (!this.socket || this.socket.destroyed) {
      throw new Error("telnet client is not connected");
    }
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf-8");
    if (!buf.includes(IAC)) {
      this.socket.write(buf);
      return;
    }
    const out: number[] = [];
    for (const b of buf) {
      out.push(b);
      if (b === IAC) out.push(IAC);
    }
    this.socket.write(Buffer.from(out));
  }

  /**
   * Programmatically tell the server about a new client window size. Useful
   * if the agent decides to switch between, say, 80x24 and 132x40.
   */
  setWindowSize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    this.sendNAWS();
  }

  /** Send the telnet IP (interrupt process) sequence, matches Ctrl-C semantics. */
  sendInterrupt(): void {
    this.sendIAC([IP]);
  }

  // ---------- internals ----------

  private sendIAC(bytes: number[]): void {
    const sock = this.socket;
    if (!sock || sock.destroyed) return;
    sock.write(Buffer.from([IAC, ...bytes]));
  }

  private sendNAWS(): void {
    const sock = this.socket;
    if (!sock || sock.destroyed) return;
    const cols = this.cols & 0xffff;
    const rows = this.rows & 0xffff;
    // NAWS sub-negotiation: IAC SB NAWS WIDTH-HI WIDTH-LO HEIGHT-HI HEIGHT-LO IAC SE.
    // Width / height bytes can be 0xff which collides with IAC, so escape them.
    const widthHi = (cols >> 8) & 0xff;
    const widthLo = cols & 0xff;
    const heightHi = (rows >> 8) & 0xff;
    const heightLo = rows & 0xff;
    const body: number[] = [];
    for (const b of [widthHi, widthLo, heightHi, heightLo]) {
      body.push(b);
      if (b === IAC) body.push(IAC);
    }
    sock.write(Buffer.from([IAC, SB, OPT_NAWS, ...body, IAC, SE]));
  }

  private sendTerminalType(): void {
    const sock = this.socket;
    if (!sock || sock.destroyed) return;
    const name = Buffer.from(this.terminalType, "ascii");
    sock.write(Buffer.from([IAC, SB, OPT_TTYPE, TT_IS, ...name, IAC, SE]));
  }

  private handleIncoming(chunk: Buffer): void {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const out: number[] = [];
    let i = 0;
    while (i < this.buf.length) {
      const b = this.buf[i]!;
      if (b !== IAC) {
        out.push(b);
        i++;
        continue;
      }
      if (i + 1 >= this.buf.length) break; // incomplete sequence, wait for more
      const cmd = this.buf[i + 1]!;
      if (cmd === IAC) {
        // Escaped 0xff byte -> single 0xff in the data stream.
        out.push(IAC);
        i += 2;
        continue;
      }
      if (cmd === NOP) {
        i += 2;
        continue;
      }
      if (cmd === DO || cmd === DONT || cmd === WILL || cmd === WONT) {
        if (i + 2 >= this.buf.length) break; // need option byte
        const opt = this.buf[i + 2]!;
        this.handleNegotiation(cmd, opt);
        i += 3;
        continue;
      }
      if (cmd === SB) {
        // Subnegotiation: scan for IAC SE
        let j = i + 2;
        let found = -1;
        while (j < this.buf.length - 1) {
          if (this.buf[j] === IAC && this.buf[j + 1] === SE) {
            found = j;
            break;
          }
          j++;
        }
        if (found < 0) break; // incomplete subnegotiation
        const subOpt = this.buf[i + 2]!;
        const payload = this.buf.subarray(i + 3, found);
        this.handleSubnegotiation(subOpt, payload);
        i = found + 2;
        continue;
      }
      // Unknown 2-byte IAC sequence; just skip it.
      i += 2;
    }
    // Save the remaining bytes (may contain the start of an incomplete IAC).
    this.buf = i >= this.buf.length ? Buffer.alloc(0) : this.buf.subarray(i);

    if (out.length === 0) return;
    const payload = Buffer.from(out);
    this.emit("data", payload);
    this.scanForResizeEscape(payload);
  }

  /**
   * Whether we want the *peer* to enable an option (we'd answer DO to his
   * WILL). kOS expects the server to echo and to suppress go-ahead, so those
   * are the only two we agree to.
   */
  private wantHim(opt: number): boolean {
    switch (opt) {
      case OPT_ECHO:
        return true;
      case OPT_SGA:
        return true;
      default:
        return false;
    }
  }

  /**
   * Whether we are willing to enable an option *on our side* (we'd answer
   * WILL to his DO). We commit to TTYPE / NAWS / SGA. Anything else - in
   * particular ECHO and LINEMODE - we refuse.
   */
  private wantUs(opt: number): boolean {
    switch (opt) {
      case OPT_TTYPE:
        return true;
      case OPT_NAWS:
        return true;
      case OPT_SGA:
        return true;
      default:
        return false;
    }
  }

  private himGet(opt: number): OptionState {
    return this.himOption.get(opt) ?? "NO";
  }

  private himSet(opt: number, s: OptionState): void {
    this.himOption.set(opt, s);
  }

  private usGet(opt: number): OptionState {
    return this.usOption.get(opt) ?? "NO";
  }

  private usSet(opt: number, s: OptionState): void {
    this.usOption.set(opt, s);
  }

  /**
   * Proactively ask the peer to turn the option on. No-op if we already asked
   * or if it is already enabled (this is what kills the WILL/DO loop).
   */
  private requestHimEnable(opt: number): void {
    switch (this.himGet(opt)) {
      case "NO":
        this.himSet(opt, "WANTYES");
        this.sendIAC([DO, opt]);
        return;
      case "YES":
      case "WANTYES":
        return;
      case "WANTNO":
        // We just asked him to disable it, but now want it on. Flip back.
        this.himSet(opt, "WANTYES");
        return;
    }
  }

  /**
   * Proactively offer to turn the option on for ourselves. No-op if we have
   * already offered (or already enabled) it.
   */
  private offerUsEnable(opt: number): void {
    switch (this.usGet(opt)) {
      case "NO":
        this.usSet(opt, "WANTYES");
        this.sendIAC([WILL, opt]);
        return;
      case "YES":
      case "WANTYES":
        return;
      case "WANTNO":
        this.usSet(opt, "WANTYES");
        return;
    }
  }

  /**
   * Side-effect hook: when one of our local options just transitioned to YES,
   * fire any payload the server expects to follow that announcement.
   */
  private postLocalEnable(opt: number): void {
    if (opt === OPT_NAWS) this.sendNAWS();
    // TTYPE doesn't push proactively; the server has to ask via SB SEND.
  }

  /**
   * RFC1143 Q-method handler. The four cmds (WILL / WONT / DO / DONT) split
   * into two halves: WILL/WONT update *his* option, DO/DONT update *ours*.
   * Crucially, on each branch we only emit a reply when the local state needs
   * to change. Repeat negotiations land on a YES/NO state and produce no
   * extra bytes - this is what stops kOS's occasional "WILL ECHO" loop.
   */
  private handleNegotiation(cmd: number, opt: number): void {
    if (cmd === WILL) {
      switch (this.himGet(opt)) {
        case "NO":
          if (this.wantHim(opt)) {
            this.himSet(opt, "YES");
            this.sendIAC([DO, opt]);
          } else {
            this.sendIAC([DONT, opt]);
          }
          return;
        case "YES":
          // Already enabled - silently ignore (anti-loop).
          return;
        case "WANTYES":
          this.himSet(opt, "YES");
          return;
        case "WANTNO":
          // We asked him to stop but he insists; accept and reset.
          this.himSet(opt, "YES");
          return;
      }
      return;
    }
    if (cmd === WONT) {
      switch (this.himGet(opt)) {
        case "NO":
          return;
        case "YES":
          this.himSet(opt, "NO");
          this.sendIAC([DONT, opt]);
          return;
        case "WANTYES":
        case "WANTNO":
          this.himSet(opt, "NO");
          return;
      }
      return;
    }
    if (cmd === DO) {
      switch (this.usGet(opt)) {
        case "NO":
          if (this.wantUs(opt)) {
            this.usSet(opt, "YES");
            this.sendIAC([WILL, opt]);
            this.postLocalEnable(opt);
          } else {
            this.sendIAC([WONT, opt]);
          }
          return;
        case "YES":
          return;
        case "WANTYES":
          this.usSet(opt, "YES");
          this.postLocalEnable(opt);
          return;
        case "WANTNO":
          this.usSet(opt, "YES");
          this.postLocalEnable(opt);
          return;
      }
      return;
    }
    if (cmd === DONT) {
      switch (this.usGet(opt)) {
        case "NO":
          return;
        case "YES":
          this.usSet(opt, "NO");
          this.sendIAC([WONT, opt]);
          return;
        case "WANTYES":
        case "WANTNO":
          this.usSet(opt, "NO");
          return;
      }
    }
  }

  private handleSubnegotiation(opt: number, payload: Buffer): void {
    if (opt === OPT_TTYPE && payload.length >= 1 && payload[0] === TT_SEND) {
      this.sendTerminalType();
    }
    // We deliberately ignore the rest. NAWS subnegotiations from the server
    // are technically not in the spec; XTERM uses ESC[8;..t instead, which we
    // pick up in scanForResizeEscape().
  }

  /**
   * kOS sends `ESC [ 8 ; rows ; cols t` to ask the client to resize. We honor
   * it by adopting the new size and replying via NAWS so both ends agree.
   */
  private scanForResizeEscape(payload: Buffer): void {
    if (payload.length < 7) return;
    const text = payload.toString("binary");
    const re = /\x1b\[8;(\d+);(\d+)t/g;
    let match: RegExpExecArray | null;
    let last: { rows: number; cols: number } | null = null;
    while ((match = re.exec(text)) !== null) {
      const rows = Number.parseInt(match[1] ?? "", 10);
      const cols = Number.parseInt(match[2] ?? "", 10);
      if (Number.isFinite(rows) && Number.isFinite(cols) && rows > 0 && cols > 0) {
        last = { rows, cols };
      }
    }
    if (last) {
      this.cols = last.cols;
      this.rows = last.rows;
      this.sendNAWS();
      this.emit("resize", last);
    }
  }
}
