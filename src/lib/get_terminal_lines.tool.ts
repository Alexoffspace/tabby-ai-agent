import { Frontend } from "tabby-terminal";
import { CommandMonitorService } from "../services/command_monitor.service";
import { TerminalContextService } from "../services/terminal_context.service";
import { Tool, ToolArgDefinition } from "./tool_types";

interface GetTerminalLinesArgs {
  lines: number;
  /** Optional time to wait for the command to make progress before reading. */
  wait_seconds?: number;
}

export class GetTerminalLinesTool implements Tool {
  /** Last content returned per frontend, for deduplication. */
  private lastContent = new WeakMap<Frontend, string>();
  /** Wall-clock time of the last full read, for the dedup notice. */
  private lastReadAtMs = 0;

  constructor(
    private frontend: Frontend,
    private terminalContext: TerminalContextService,
    private commandMonitor: CommandMonitorService,
  ) {}

  name(): string {
    return "get_terminal_lines";
  }

  description(): string {
    return [
      "Returns the last N lines from the current terminal buffer.",
      "Pass lines=30-80 for useful context; single-line reads (lines=1) are almost never useful.",
      "When a command is still running, pass wait_seconds to block until it finishes or needs input, instead of calling this repeatedly in a tight loop.",
    ].join(" ");
  }

  arguments(): ToolArgDefinition[] {
    return [
      {
        name: "lines",
        type: "number",
        description: "Number of recent terminal lines to return.",
        required: true,
      },
      {
        name: "wait_seconds",
        type: "number",
        description:
          "Optional delay in seconds (max 60). Blocks until the running command finishes or needs input, then returns the accumulated output.",
        required: false,
      },
    ];
  }

  async exec(args: GetTerminalLinesArgs): Promise<string> {
    const requestedLines = Number.isFinite(args.lines) ? Math.floor(args.lines) : 0;
    const lines = Math.max(1, Math.min(500, requestedLines || 50));

    const monitor = this.commandMonitor.peek(this.frontend);
    const state = monitor?.getSnapshot().state;
    await this.waitForProgress(args.wait_seconds);

    const context = this.terminalContext.getLastNLines(this.frontend, lines);
    if (!context) {
      throw new Error("Terminal frontend is not ready.");
    }

    const content = context.content || "No terminal content available.";
    if (state === "alt_screen") {
      // Tell the model a pager/TUI is active: polling is useless here, it
      // must send input (e.g. "q") via run_shell_command-like input instead.
      return `${content}\n\n[NOTE: A pager or full-screen TUI is active (alternate screen). No new output will appear until you send input. If this is a pager (e.g. from apt/git), send "q" to exit it, then read the terminal again.]`;
    }
    // Deduplicate: while a command is still running, returning the identical
    // buffer content again and again just burns tokens. Use the monitor's
    // viewport revision (content-aware, tracks \r-rewrites and scroll) rather
    // than a raw cursor position, which misses in-place updates.
    if (monitor?.isBusy()) {
      if (!monitor.hasNewOutputSinceLastRead()) {
        const hint =
          lines < 20
            ? " Request more lines (e.g. 30-80) for useful context."
            : "";
        const ago =
          this.lastReadAtMs > 0
            ? ` (~${Math.max(0, Math.round((Date.now() - this.lastReadAtMs) / 1000))}s ago)`
            : "";
        return `[No new terminal output since the previous read${ago}. The command is still running — pass wait_seconds (e.g. 60) to block until it finishes instead of polling.]${hint}`;
      }
    }
    this.lastContent.set(this.frontend, content);
    this.lastReadAtMs = Date.now();
    return content;
  }

  async execSimulated(args: GetTerminalLinesArgs): Promise<string> {
    const lines = Math.max(1, Math.min(500, Math.floor(args.lines || 50)));
    return `Simulated terminal snapshot for last ${lines} lines.`;
  }

  /**
   * When wait_seconds is provided and a command is still running, block until it
   * completes or needs input (via the shared state machine), rather than
   * returning immediately on the first spinner/progress tick.
   */
  private async waitForProgress(waitSeconds?: number): Promise<void> {
    const seconds = Number(waitSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return;
    }

    const monitor = this.commandMonitor.peek(this.frontend);
    if (!monitor) {
      // No tracking available (e.g. user-run command): fall back to a bounded
      // viewport-change wait.
      await this.waitForViewportChange(this.frontend, seconds);
      return;
    }
    const state = monitor.getSnapshot().state;
    if (state === "alt_screen") {
      // Inside a pager/TUI the state machine resolves instantly, which makes
      // the caller poll in a tight loop. Wait for an actual viewport change
      // (up to the full window) instead.
      await this.waitForViewportChange(this.frontend, seconds);
      return;
    }
    if (!monitor.isBusy()) {
      // Command already finished/cancelled: the output is already on screen,
      // return immediately instead of waiting for viewport changes that will
      // never come on a static screen.
      return;
    }

    await monitor.waitForUpdate(seconds);
  }

  private async waitForViewportChange(
    frontend: Frontend,
    seconds: number,
  ): Promise<void> {
    const deadline = Date.now() + Math.min(60, seconds) * 1000;
    let lastSnapshot = this.terminalContext.getViewportSnapshot(frontend);

    while (Date.now() < deadline) {
      await this.sleep(300);
      const snapshot = this.terminalContext.getViewportSnapshot(frontend);
      if (snapshot !== lastSnapshot) {
        return;
      }
      lastSnapshot = snapshot;
    }
  }

  private sleep(delayMs: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}
