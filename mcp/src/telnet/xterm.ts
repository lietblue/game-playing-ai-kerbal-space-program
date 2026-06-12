// `@xterm/headless` is CJS - in pure ESM we have to grab the constructor off
// the default export rather than relying on Node's named-import interop.
import xtermPkg from "@xterm/headless";
import type { Terminal as TerminalType } from "@xterm/headless";

import type { ScreenFrame } from "../types.js";

const { Terminal } = xtermPkg as unknown as { Terminal: typeof TerminalType };

const DEFAULT_SCROLLBACK = 5_000;

/**
 * Wraps an `@xterm/headless` terminal so we can:
 *  - feed it the raw bytes that the telnet client decoded for us
 *  - render the current visible frame as plain text + cursor coords
 *  - dump scrollback for grep / read_history
 *  - notify a listener whenever the buffer changed (used for waitFor)
 */
export class XtermSink {
  readonly terminal: TerminalType;
  private readonly listeners = new Set<(text: string) => void>();
  private bufferText = "";

  constructor(opts: { rows: number; cols: number; scrollback?: number }) {
    this.terminal = new Terminal({
      rows: opts.rows,
      cols: opts.cols,
      scrollback: opts.scrollback ?? DEFAULT_SCROLLBACK,
      allowProposedApi: true
    });
    this.terminal.onWriteParsed(() => {
      const next = this.snapshotText();
      if (next === this.bufferText) return;
      this.bufferText = next;
      for (const cb of this.listeners) {
        try {
          cb(next);
        } catch {
          // listener errors are isolated; never tear down the sink because of one
        }
      }
    });
  }

  resize(cols: number, rows: number): void {
    if (cols === this.terminal.cols && rows === this.terminal.rows) return;
    this.terminal.resize(cols, rows);
  }

  /**
   * Push raw bytes from the telnet stream into the emulator. The bytes are
   * already free of telnet IAC escapes by the time they get here.
   */
  write(chunk: Buffer | string): Promise<void> {
    return new Promise((resolve) => {
      const data: string | Uint8Array =
        typeof chunk === "string"
          ? chunk
          : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      this.terminal.write(data, () => resolve());
    });
  }

  /** Returns the current visible viewport, joined by `\n`. */
  getScreen(): ScreenFrame {
    const buffer = this.terminal.buffer.active;
    const lines: string[] = [];
    for (let row = 0; row < this.terminal.rows; row++) {
      const line = buffer.getLine(buffer.viewportY + row);
      lines.push(line ? line.translateToString(true) : "");
    }
    return {
      text: lines.join("\n"),
      rows: this.terminal.rows,
      cols: this.terminal.cols,
      cursor_x: buffer.cursorX,
      cursor_y: buffer.cursorY
    };
  }

  /**
   * Returns up to `lines` lines of scrollback (oldest first), joined with
   * `\n`. If `lines` is omitted, returns everything currently in scrollback.
   */
  getBuffer(opts: { lines?: number } = {}): string {
    const buffer = this.terminal.buffer.active;
    const total = buffer.length;
    const wanted = opts.lines ?? total;
    const start = Math.max(0, total - wanted);
    const out: string[] = [];
    for (let row = start; row < total; row++) {
      const line = buffer.getLine(row);
      out.push(line ? line.translateToString(true) : "");
    }
    return out.join("\n");
  }

  /** Subscribe to buffer-change notifications. Returns an unsubscribe fn. */
  onUpdate(cb: (text: string) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  dispose(): void {
    this.listeners.clear();
    this.terminal.dispose();
  }

  private snapshotText(): string {
    const buffer = this.terminal.buffer.active;
    const total = buffer.length;
    // Cap how much we look at when computing the change-detection digest so
    // very long sessions stay cheap.
    const start = Math.max(0, total - this.terminal.rows * 4);
    const out: string[] = [];
    for (let row = start; row < total; row++) {
      const line = buffer.getLine(row);
      out.push(line ? line.translateToString(true) : "");
    }
    return out.join("\n");
  }
}
