import { EventEmitter } from "node:events";

import type {
  CpuInfo,
  HistoryEntry,
  KosError,
  KosMcpConfig,
  ScreenFrame,
  SessionState,
  SpecialKey
} from "../types.js";

import { TelnetClient } from "./client.js";
import { XtermSink } from "./xterm.js";
import { encodeKey } from "./keys.js";
import { KMCP_SENTINEL_PATTERN, sentinelStatement } from "./sentinel.js";

/**
 * Lines from the kOS welcome menu look like
 *   `[1]   yes    0   Randy Viewer (CX-4181())`
 * Capture order: index, gui open, telnets, vessel name, cpu tag.
 *
 * The inner part of the trailing parens itself can contain `()` - kOS prints
 * `<part>(<tag>)` even when the tag is empty - so we anchor on the LAST `)`
 * of the line and use a greedy capture in between.
 */
const CPU_LINE_RE = /\[(\d+)\]\s+(yes|no)\s+(\d+)\s+(.+?)\s+\((.+)\)\s*$/;

/**
 * Markers that mean "attach succeeded and the CPU is ready for input".
 *
 *   - kOS 1.5+ telnet attach: `kOS.Safe\Execution\CPU.cs:152` writes the boot
 *     banner ending in `Proceed.\n` exactly once when the interpreter
 *     context is created. There is no `kOS>` prompt in modern attach
 *     mode (`kOS\src\kOS\Screen\Interpreter.cs` never emits one).
 *   - Pre-1.5 / in-game GUI / non-default skins may still show `kOS>`;
 *     we keep matching it for back-compat with old saves.
 *
 * Anchored at end-of-line (multiline) because right after attach the banner
 * is at the bottom of the buffer. After a few commands `Proceed.` may
 * scroll off; `syncStateFromScreen` uses a looser check for that case.
 */
const PROMPT_RE = /Proceed\.\s*$|kOS>\s*$/m;

/**
 * Strings the kOS welcome menu prints when it refuses to attach.
 * Source-of-truth: `KOS\src\kOS\UserIO\TelnetWelcomeMenu.cs` (+ telnet
 * server's WONT path in `TelnetSingletonServer.cs:832/837`).
 *
 *   - `Garbled selection. Try again.`            (input not an int)
 *   - `No such number (N) on the menu.`          (int out of range)
 *   - `{YOUR TELNET CLIENT WONT IMPLEMENT ...}`  (RFC1073/1091 missing)
 *   - `kOS CANNOT WORK WITH IT`                  (same path, different line)
 */
const ATTACH_REJECT_RE =
  /Garbled selection|No such number\s*\(\d+\)\s*on the menu|YOUR TELNET CLIENT WONT IMPLEMENT|kOS CANNOT WORK WITH IT/i;

/**
 * Banner the telnet server writes on `StartListening()` (`TelnetSingletonServer.cs:408`).
 * Earliest deterministic "server is alive and protocol negotiation is done"
 * signal. We use it in `ensureConnected` before falling back to the more
 * permissive first-frame-arrived heuristic.
 */
const CONNECT_BANNER_RE = /Connected to the kOS Terminal Server\./;

/**
 * `TelnetSingletonServer.DisconnectFromProcessor` (line 213) writes
 * `\r\n{Detaching from <title>}\r\n` whenever the CPU detach completes -
 * triggered by either Ctrl-D from the client or DIE from the server.
 * Best deterministic detach-acknowledged marker we can scrape.
 */
const DETACH_ACK_RE = /\{Detaching from /;

/**
 * Two error formats we routinely scrape off the screen:
 *   `Error: <message> at line <N>`
 *   `At <file> line <N>`
 */
const ERROR_RES: ReadonlyArray<RegExp> = [
  /Error:\s*(.+?)\s+(?:at\s+(?:line\s+\d+|.+))/i,
  /^At\s+\S+\s+line\s+\d+.*$/im
];

/**
 * Error class that carries a stable machine-readable `code`. The MCP
 * registrar inspects `code` and forwards it to the JSON envelope so agents
 * can branch on the failure type without parsing English.
 */
export class KosSessionError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "KosSessionError";
    this.code = code;
    if (details) this.details = details;
  }
}

const HISTORY_FLUSH_MS = 50;

export interface KosSessionEvents {
  state: (state: SessionState) => void;
  error_detected: (err: KosError) => void;
  closed: (hadError: boolean) => void;
}

export interface KosSession {
  on<K extends keyof KosSessionEvents>(event: K, listener: KosSessionEvents[K]): this;
  off<K extends keyof KosSessionEvents>(event: K, listener: KosSessionEvents[K]): this;
  once<K extends keyof KosSessionEvents>(event: K, listener: KosSessionEvents[K]): this;
  emit<K extends keyof KosSessionEvents>(event: K, ...args: Parameters<KosSessionEvents[K]>): boolean;
}

export interface WaitForOptions {
  /** Wall-clock timeout in ms. Defaults to the configured `default_wait_timeout_ms`. */
  timeoutMs?: number;
  /** When true, returns the regex match groups instead of just `{matched: true}`. */
  captureGroups?: boolean;
  /**
   * Optional AbortSignal. When triggered, the wait resolves with
   * `{matched:false, aborted:true}` (no throw). Used by `connect()` to cancel
   * the losing branch of an OK-vs-reject race so we don't leak listeners /
   * timers.
   */
  signal?: AbortSignal;
}

export interface WaitForResult {
  matched: boolean;
  match?: string;
  groups?: string[];
  /** Snapshot of the screen text used to evaluate the pattern. */
  screen?: string;
  timed_out?: boolean;
  /** True when the wait was cancelled via `opts.signal.abort()`. */
  aborted?: boolean;
}

export interface ReadHistoryOptions {
  sinceTs?: number;
  limit?: number;
  grep?: string;
}

export interface RunStatementOptions {
  /** Wall-clock timeout in ms. Defaults to `default_wait_timeout_ms`. */
  timeoutMs?: number;
  /** Optional AbortSignal forwarded to the underlying `waitFor`. */
  signal?: AbortSignal;
}

export interface RunStatementResult {
  /** True when the sentinel was observed before the timeout. */
  ok: boolean;
  /** Screen text captured between the send and the sentinel match. */
  output: string;
  timed_out: boolean;
}

/**
 * A KosSession owns a single telnet socket + xterm screen + history ring.
 * Only one is created per MCP process; tools serialize through it.
 */
export class KosSession extends EventEmitter {
  private readonly client: TelnetClient;
  private readonly xterm: XtermSink;
  private readonly cfg: KosMcpConfig;
  private readonly historyMaxBytes: number;
  private readonly defaultWaitMs: number;

  private state: SessionState;
  private history: HistoryEntry[] = [];
  private historyBytes = 0;
  private historyPending = "";
  private historyFlushTimer: NodeJS.Timeout | null = null;
  private errors: KosError[] = [];
  private lastErrorSnapshot = "";
  private unsubscribeXterm: (() => void) | null = null;
  private shuttingDown = false;

  constructor(cfg: KosMcpConfig) {
    super();
    this.cfg = cfg;
    this.historyMaxBytes = Math.max(1024, cfg.session.history_kb * 1024);
    this.defaultWaitMs = Math.max(100, cfg.session.default_wait_timeout_ms);
    this.client = new TelnetClient({
      host: cfg.telnet.host,
      port: cfg.telnet.port,
      terminal: cfg.telnet.terminal,
      rows: cfg.telnet.rows,
      cols: cfg.telnet.cols
    });
    this.xterm = new XtermSink({
      rows: cfg.telnet.rows,
      cols: cfg.telnet.cols
    });
    this.state = {
      mode: "disconnected",
      attached_index: null,
      attached_cpu: null,
      cpus: [],
      last_update_ms: Date.now()
    };

    this.wireEvents();
  }

  // ---------- lifecycle ----------

  async ensureConnected(): Promise<void> {
    if (this.state.mode !== "disconnected") return;
    await this.client.connect();
    this.state.mode = "menu";
    this.emitState();
    // Prefer the deterministic "Connected to the kOS Terminal Server."
    // banner (kOS writes it once on StartListening). Falls back to "any
    // bytes arrived" so callers can still proceed against weird/forked
    // servers that don't print the banner verbatim.
    const banner = await this.waitFor(CONNECT_BANNER_RE.source, { timeoutMs: 2_500 }).catch(
      () => ({ matched: false }) as WaitForResult
    );
    if (!banner.matched) {
      await this.waitForFirstFrame(2_500).catch(() => {
        /* swallow - tool callers can still inspect state */
      });
    }
  }

  /**
   * Politely close the connection. Idempotent.
   *
   * If we are currently attached, send Ctrl-D first so kOS leaves the CPU
   * cleanly back to the welcome menu before we close the socket. This stops
   * the `SocketException: aborted by software in your host machine` stack
   * that otherwise lands in KSP's Player.log every time MCP gets reloaded.
   *
   * We wait (up to 800ms) for `{Detaching from ...}` rather than sleeping
   * a fixed interval - kOS writes that string the moment the CPU detach
   * completes (`TelnetSingletonServer.DisconnectFromProcessor`).
   */
  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    if (this.client.isConnected()) {
      try {
        if (this.state.mode === "attached") {
          this.client.write(encodeKey("CTRL_D"));
          await this.waitFor(DETACH_ACK_RE.source, { timeoutMs: 800 }).catch(() => undefined);
        }
      } catch {
        // Best-effort; the socket may already be torn down.
      }
    }
    this.client.disconnect();
    this.xterm.dispose();
    if (this.unsubscribeXterm) {
      this.unsubscribeXterm();
      this.unsubscribeXterm = null;
    }
    if (this.historyFlushTimer) {
      clearTimeout(this.historyFlushTimer);
      this.historyFlushTimer = null;
    }
  }

  getState(): SessionState {
    return { ...this.state, cpus: [...this.state.cpus] };
  }

  /**
   * Reconcile our cached `mode` / `attached_*` fields with whatever the
   * server is actually showing on screen. Useful when an attach race ends in
   * `attach_timeout` but the underlying telnet stream has actually moved on
   * to the attached state - the agent can call this (or we call it
   * internally) to recover without forcing a reconnect.
   *
   * Source-of-truth strings (verified against `KOS\src\kOS\UserIO`):
   *   - Welcome menu always contains
   *     `Choose a CPU to attach to by typing a selection number ...`
   *     (`TelnetWelcomeMenu.cs:222`) AND a trailing `> ` prompt
   *     (`TelnetWelcomeMenu.cs:233`).
   *   - Attached mode prints the boot banner `kOS Operating System / ... /
   *     Proceed.` once on context creation (`CPU.cs:152`). After many
   *     commands `Proceed.` may scroll off the visible buffer, so we
   *     ALSO accept "screen has commands echoed but no menu signature".
   *   - Detached cleanup writes `{Detaching from <title>}` (line 213).
   *
   * Priority: menu indicators win over attached indicators - the welcome
   * menu reprint after a Ctrl-D detach can briefly contain leftover
   * `Proceed.` text from before the scroll cleared.
   */
  syncStateFromScreen(): SessionState {
    const text = this.xterm.getBuffer({ lines: 200 });
    const tail = this.xterm.getBuffer({ lines: 6 });
    const isMenu =
      /Choose a CPU to attach to/i.test(text) ||
      /^>\s*$/m.test(tail) ||
      /\{Detaching from /.test(text);
    const isAttached =
      !isMenu && (/Proceed\.\s*$/m.test(text) || /kOS>\s*$/m.test(text));
    if (isMenu && this.state.mode !== "menu") {
      this.state.mode = "menu";
      this.state.attached_index = null;
      this.state.attached_cpu = null;
      this.emitState();
    } else if (isAttached && this.state.mode !== "attached") {
      this.state.mode = "attached";
      this.emitState();
    }
    return this.getState();
  }

  // ---------- menu / cpu list ----------

  /**
   * Refresh the CPU list shown by the welcome menu and return it. If we are
   * currently attached to a CPU this is a no-op that returns the cached list.
   */
  async listCpus(opts: { refresh?: boolean } = {}): Promise<CpuInfo[]> {
    await this.ensureConnected();
    if (this.state.mode === "attached") {
      // Caller can detach explicitly; we do not auto-detach.
      return this.state.cpus;
    }
    if (!opts.refresh && this.state.cpus.length > 0) {
      return this.state.cpus;
    }
    // Tickle the menu by submitting an empty selection. kOS still treats it
    // as invalid input and re-draws, but the resulting noise is just a
    // bare `> Garbled selection. Try again.` rather than `> ?Garbled...`,
    // which keeps the rolling history a touch cleaner. (We tried `\r` only
    // and `Q` - the former sometimes blocks waiting for a follow-up byte
    // and the latter quits the telnet server entirely.)
    this.client.write(encodeKey("ENTER"));
    await this.waitForBufferUpdate(800);
    const cpus = this.parseCpuMenu(this.xterm.getBuffer({ lines: 200 }));
    this.state.cpus = cpus;
    this.emitState();
    return cpus;
  }

  /**
   * Pure parser for the welcome menu screen. Exported so tests can call it
   * without spinning up a socket.
   */
  parseCpuMenu(text: string): CpuInfo[] {
    const lines = text.split(/\r?\n/);
    const out: CpuInfo[] = [];
    for (const raw of lines) {
      const line = raw.replace(/\s+$/, "");
      const m = CPU_LINE_RE.exec(line);
      if (!m) continue;
      const idx = Number.parseInt(m[1] ?? "", 10);
      if (!Number.isFinite(idx)) continue;
      out.push({
        index: idx,
        gui_open: (m[2] ?? "no").toLowerCase() === "yes",
        other_telnets: Number.parseInt(m[3] ?? "0", 10),
        vessel: (m[4] ?? "").trim(),
        cpu_tag: (m[5] ?? "").trim()
      });
    }
    return out;
  }

  /** Pick a CPU by 1-based index and wait for the prompt. */
  async connect(index: number): Promise<void> {
    await this.ensureConnected();
    if (this.state.mode === "attached") {
      throw new KosSessionError(
        "already_attached",
        `already attached to CPU [${this.state.attached_index}]`,
        { attached_index: this.state.attached_index }
      );
    }
    if (this.state.cpus.length === 0) {
      await this.listCpus({ refresh: true });
    }
    const target = this.state.cpus.find((c) => c.index === index);
    if (!target) {
      throw new KosSessionError(
        "unknown_cpu_index",
        `no CPU with index ${index} (have: ${this.state.cpus.map((c) => c.index).join(",")})`,
        { available: this.state.cpus.map((c) => c.index) }
      );
    }
    this.client.write(Buffer.from(`${index}\r\n`, "ascii"));
    // Race the success marker against the known rejection strings using two
    // independent waitFor() calls + a shared AbortController. Whoever
    // resolves first wins and the loser is cancelled cleanly (the cancel
    // path tears down the listener / timer the same way a normal resolution
    // would, so we don't leak anything).
    const timeoutMs = Math.max(this.defaultWaitMs, 8_000);
    const ctrl = new AbortController();
    const okPromise = this.waitFor(PROMPT_RE.source, {
      timeoutMs,
      signal: ctrl.signal
    }).then((r) => ({ kind: "ok" as const, r }));
    const rejectPromise = this.waitFor(ATTACH_REJECT_RE.source, {
      timeoutMs,
      signal: ctrl.signal
    }).then((r) => ({ kind: "reject" as const, r }));
    const winner = await Promise.race([okPromise, rejectPromise]);
    ctrl.abort();
    // Drain the loser so we don't leave a floating then-chain rejection.
    await Promise.allSettled([okPromise, rejectPromise]);

    if (winner.kind === "reject" && winner.r.matched) {
      throw new KosSessionError(
        "attach_rejected",
        `kOS rejected attach to CPU [${index}] (saw ${JSON.stringify(winner.r.match)} on the menu). ` +
          "Common causes: " +
          "(1) `kOSConnectivityParameters.connectivityHandler` in persistent.sfs is the bogus " +
          "default `StockConnectivityManager` (kOS source default - never valid). It MUST be " +
          "`PermitAllConnectivityManager` or `CommNetConnectivityManager`; the in-game settings " +
          "dialog should have prompted at first launch. " +
          "(2) the CPU is powered off (right-click the part -> Toggle Power). " +
          "(3) the vessel is unloaded - kOS only serves vessels inside the 2.5 km physics bubble. " +
          "(4) the index you sent is out of range (re-run kos_session_list_cpus { refresh: true }).",
        {
          rejected_with: winner.r.match,
          screen_excerpt: winner.r.screen?.split(/\r?\n/).slice(-12).join("\n")
        }
      );
    }
    if (winner.kind === "ok" && winner.r.matched) {
      this.state.mode = "attached";
      this.state.attached_index = index;
      this.state.attached_cpu = target;
      this.emitState();
      return;
    }
    // OK branch timed out (or the loser race ate its own resolution before
    // we could observe it). Two fallback recovery paths:
    //
    //   a) syncStateFromScreen - cheap heuristic on what's already on screen.
    //
    //   b) Sentinel probe - if the CPU was already booted before we
    //      attached (e.g. MCP reload while telnet stayed open on the kOS
    //      side), there is NO `Proceed.` banner anymore - the boot banner
    //      scrolled off long ago, and the interpreter has been silently
    //      idle. Sending a cheap `runStatement` and seeing the sentinel
    //      come back proves the CPU is live and accepting input, which is
    //      the only thing "attached" really means.
    const synced = this.syncStateFromScreen();
    if (synced.mode === "attached") {
      this.state.attached_index = index;
      this.state.attached_cpu = target;
      this.emitState();
      return;
    }

    // Sentinel probe. Temporarily pretend we're attached so runStatement's
    // `sendInput` doesn't gate on mode. If the probe succeeds we keep the
    // state; if it fails we revert and throw the original timeout.
    const previousMode = this.state.mode;
    this.state.mode = "attached";
    try {
      const probe = await this.runStatement('PRINT "x"', { timeoutMs: 1_500 });
      if (probe.ok) {
        this.state.attached_index = index;
        this.state.attached_cpu = target;
        this.emitState();
        return;
      }
    } catch {
      // fall through to throw below
    }
    this.state.mode = previousMode;

    throw new KosSessionError(
      "attach_timeout",
      `Timed out waiting for kOS attach marker after selecting CPU [${index}], and a follow-up sentinel probe also got no response. ` +
        "Likely causes: KSP is paused, the vessel is unloaded (>2.5 km away), or " +
        "the kOS Connectivity Manager is misconfigured. " +
        "Run kos_session_read_screen for the raw welcome menu, or kos_session_list_cpus { refresh: true } to retry.",
      {
        screen_excerpt: this.xterm.getBuffer({ lines: 24 })
      }
    );
  }

  /**
   * Send Ctrl-D (kOS detach key per `TelnetWelcomeMenu.cs`'s help text).
   * Waits up to 1.5s for the `{Detaching from ...}` confirmation that
   * `DisconnectFromProcessor` always writes - this is more deterministic
   * than the previous "sleep 800ms and hope".
   */
  async detach(): Promise<void> {
    if (this.state.mode !== "attached") return;
    this.client.write(encodeKey("CTRL_D"));
    await this.waitFor(DETACH_ACK_RE.source, { timeoutMs: 1_500 }).catch(() => undefined);
    this.state.mode = "menu";
    this.state.attached_index = null;
    this.state.attached_cpu = null;
    this.emitState();
  }

  // ---------- input ----------

  /** Send literal text. If `withEnter` is true, append ENTER (CR+LF). */
  sendInput(text: string, withEnter: boolean = false): void {
    this.client.write(Buffer.from(text, "utf-8"));
    if (withEnter) this.client.write(encodeKey("ENTER"));
  }

  sendKeys(keys: SpecialKey[]): void {
    for (const key of keys) {
      if (key === "CTRL_C") {
        // Telnet IP byte sequence is the proper way to send Ctrl-C across telnet.
        this.client.sendInterrupt();
        continue;
      }
      this.client.write(encodeKey(key));
    }
  }

  interrupt(): void {
    this.sendKeys(["CTRL_C"]);
  }

  // ---------- statement runner ----------

  /**
   * Send a single kerboscript statement and block until kOS finishes
   * processing it.
   *
   * Why this is the canonical way to run anything in attached mode:
   *   kOS's interpreter never prints a prompt after a command completes
   *   (see `kOS\src\kOS\Screen\Interpreter.cs` - the only "ready" signal is
   *   the C#-side `IsWaitingForCommand()`, which is unreachable from telnet).
   *   The boot banner ends with "Proceed." exactly once when an interpreter
   *   context is created; subsequent commands silently complete.
   *
   *   To get a deterministic completion marker we splice a tiny
   *   `PRINT "<sentinel>".` after the user's statement. As soon as kOS
   *   finishes the user statement and runs our PRINT, the literal echoes
   *   back and we know the command sequence is done.
   *
   * The `output` field of the result is the screen text captured between
   * the moment we hit send and the moment the sentinel appeared, which
   * still contains all the user statement's PRINTed output - so callers
   * that scrape `::TAG::` lines work unchanged.
   *
   * Both lines are sent in the same `sendInput` so kOS sees them as a
   * single back-to-back batch (one CR/LF terminator each). This avoids
   * any chance of an interleaved control byte landing in between.
   */
  async runStatement(
    statement: string,
    opts: RunStatementOptions = {}
  ): Promise<RunStatementResult> {
    const trimmed = statement.trim();
    if (!trimmed) {
      return { ok: true, output: "", timed_out: false };
    }
    const period = trimmed.endsWith(".") ? trimmed : `${trimmed}.`;
    const sentinel = sentinelStatement();
    this.sendInput(period, true);
    this.sendInput(sentinel, true);
    const wait = await this.waitFor(KMCP_SENTINEL_PATTERN, {
      timeoutMs: opts.timeoutMs,
      signal: opts.signal
    });
    return {
      ok: wait.matched,
      timed_out: !!wait.timed_out,
      output: wait.screen ?? ""
    };
  }

  // ---------- output ----------

  readScreen(): ScreenFrame {
    return this.xterm.getScreen();
  }

  readHistory(opts: ReadHistoryOptions = {}): HistoryEntry[] {
    this.flushHistoryNow();
    const filtered: HistoryEntry[] = [];
    let regex: RegExp | null = null;
    if (opts.grep) {
      try {
        regex = new RegExp(opts.grep, "i");
      } catch {
        regex = null;
      }
    }
    for (const entry of this.history) {
      if (opts.sinceTs && entry.ts_ms < opts.sinceTs) continue;
      if (regex && !regex.test(entry.text)) continue;
      filtered.push(entry);
    }
    if (opts.limit && filtered.length > opts.limit) {
      return filtered.slice(filtered.length - opts.limit);
    }
    return filtered;
  }

  clearHistory(): void {
    this.history = [];
    this.historyBytes = 0;
    this.historyPending = "";
    if (this.historyFlushTimer) {
      clearTimeout(this.historyFlushTimer);
      this.historyFlushTimer = null;
    }
  }

  errorTail(n: number = 10): KosError[] {
    if (n >= this.errors.length) return [...this.errors];
    return this.errors.slice(this.errors.length - n);
  }

  // ---------- waiting ----------

  /**
   * Block until `pattern` (regex string) matches anywhere in the current
   * screen text, or `timeoutMs` elapses. Returns `{matched:false, timed_out:true}`
   * on timeout instead of throwing - tool callers care about the boolean.
   */
  waitFor(pattern: string, opts: WaitForOptions = {}): Promise<WaitForResult> {
    const flagsMatch = /^\(\?([imsux]+)\)/.exec(pattern);
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, flagsMatch ? undefined : "m");
    } catch (err) {
      return Promise.resolve({
        matched: false,
        timed_out: false,
        screen: (err as Error).message
      });
    }
    const timeoutMs = Math.max(50, opts.timeoutMs ?? this.defaultWaitMs);
    const want = !!opts.captureGroups;
    const text = this.xterm.getBuffer({ lines: 200 });
    const initial = regex.exec(text);
    if (initial) {
      return Promise.resolve(this.buildWaitResult(initial, text, want));
    }
    // If the caller passes an already-aborted signal, short-circuit before
    // we register listeners or arm a timer.
    if (opts.signal?.aborted) {
      return Promise.resolve({
        matched: false,
        aborted: true,
        screen: this.xterm.getBuffer({ lines: 50 })
      });
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (result: WaitForResult): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsubscribe();
        if (opts.signal && abortHandler) {
          opts.signal.removeEventListener("abort", abortHandler);
        }
        resolve(result);
      };
      const unsubscribe = this.xterm.onUpdate((next) => {
        const m = regex.exec(next);
        if (m) finish(this.buildWaitResult(m, next, want));
      });
      const timer = setTimeout(() => {
        finish({
          matched: false,
          timed_out: true,
          screen: this.xterm.getBuffer({ lines: 50 })
        });
      }, timeoutMs);
      const abortHandler = opts.signal
        ? () => {
            finish({
              matched: false,
              aborted: true,
              screen: this.xterm.getBuffer({ lines: 50 })
            });
          }
        : null;
      if (opts.signal && abortHandler) {
        opts.signal.addEventListener("abort", abortHandler, { once: true });
      }
    });
  }

  // ---------- internals ----------

  private wireEvents(): void {
    this.client.on("data", (chunk) => {
      void this.xterm.write(chunk);
      this.appendHistory(chunk.toString("utf-8"));
    });
    this.client.on("resize", ({ rows, cols }) => {
      this.xterm.resize(cols, rows);
    });
    this.client.on("close", (hadError) => {
      this.state.mode = "disconnected";
      this.state.attached_index = null;
      this.state.attached_cpu = null;
      this.emitState();
      this.emit("closed", hadError);
    });
    this.unsubscribeXterm = this.xterm.onUpdate((screen) => {
      this.scanForErrors(screen);
      this.state.last_update_ms = Date.now();
    });
  }

  private appendHistory(text: string): void {
    if (!text) return;
    this.historyPending += text;
    if (this.historyPending.length >= 4_096) {
      this.flushHistoryNow();
      return;
    }
    if (this.historyFlushTimer) return;
    this.historyFlushTimer = setTimeout(() => {
      this.historyFlushTimer = null;
      this.flushHistoryNow();
    }, HISTORY_FLUSH_MS);
  }

  private flushHistoryNow(): void {
    if (this.historyPending.length === 0) return;
    const entry: HistoryEntry = {
      ts_ms: Date.now(),
      text: this.historyPending
    };
    this.historyPending = "";
    this.history.push(entry);
    this.historyBytes += Buffer.byteLength(entry.text, "utf-8");
    while (this.historyBytes > this.historyMaxBytes && this.history.length > 1) {
      const dropped = this.history.shift();
      if (!dropped) break;
      this.historyBytes -= Buffer.byteLength(dropped.text, "utf-8");
    }
  }

  private scanForErrors(screen: string): void {
    if (screen === this.lastErrorSnapshot) return;
    this.lastErrorSnapshot = screen;
    for (const re of ERROR_RES) {
      const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
      const r = new RegExp(re.source, flags);
      let match: RegExpExecArray | null;
      while ((match = r.exec(screen)) !== null) {
        const text = match[0];
        if (this.errors.some((e) => e.message === text)) continue;
        const err: KosError = {
          ts_ms: Date.now(),
          message: text,
          location: extractLocation(text)
        };
        this.errors.push(err);
        if (this.errors.length > 256) this.errors.splice(0, this.errors.length - 256);
        this.emit("error_detected", err);
      }
    }
  }

  private buildWaitResult(match: RegExpExecArray, screen: string, captureGroups: boolean): WaitForResult {
    const out: WaitForResult = {
      matched: true,
      match: match[0],
      screen
    };
    if (captureGroups) {
      out.groups = match.slice(1).map((g) => g ?? "");
    }
    return out;
  }

  private waitForFirstFrame(timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const stop = this.xterm.onUpdate(() => {
        clearTimeout(timer);
        stop();
        resolve();
      });
      const timer = setTimeout(() => {
        stop();
        reject(new Error("no telnet output received yet"));
      }, timeoutMs);
    });
  }

  private waitForBufferUpdate(timeoutMs: number): Promise<void> {
    return this.waitForFirstFrame(timeoutMs).catch(() => undefined);
  }

  private emitState(): void {
    this.emit("state", this.getState());
  }
}

function extractLocation(text: string): string | null {
  const atLine = /at\s+line\s+(\d+)/i.exec(text);
  if (atLine) return `line ${atLine[1]}`;
  const inFile = /At\s+(\S+)\s+line\s+(\d+)/i.exec(text);
  if (inFile) return `${inFile[1]} line ${inFile[2]}`;
  return null;
}
