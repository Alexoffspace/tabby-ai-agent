import { BehaviorSubject, Observable } from "rxjs";
import { Frontend } from "tabby-terminal";
import { PromptDetector, Notice } from "./prompt_detector";

export type CommandState =
  | "idle"
  | "running"
  | "still_running"
  | "awaiting_input"
  | "alt_screen"
  | "daemon_ready"
  | "context_changed"
  | "cancelled"
  | "completed";

export type CompletionReason =
  | "osc133"
  | "prompt_return"
  | "alt_screen"
  | "awaiting_input"
  | "daemon_ready"
  | "context_changed"
  | "idle_timeout"
  | "hard_timeout"
  | "force_read"
  | "wait_elapsed";

export type CmdClass = "daemon" | "heavy" | "context_switch" | "default";

interface Disposable {
  dispose(): void;
}

export interface PromptBaseline {
  rawLine: string;
  userHost: string | null;
  title: string;
  absY: number;
}

export interface CommandStatusSnapshot {
  state: CommandState;
  reason?: CompletionReason;
  exitCode: number | null;
  isSecretPrompt: boolean;
  hasShellIntegration: boolean;
  elapsedMs: number;
  idleMs: number;
  cursorHidden: boolean;
}

export interface CommandWaitResult {
  completed: boolean;
  state: CommandState;
  reason: CompletionReason;
  exitCode: number | null;
  isSecretPrompt: boolean;
  outputDelta: string;
  lastReadAbsY: number;
  /**
   * How completion was determined. "prompt_geometry" is the no-OSC fallback:
   * geometry alone cannot prove the process exited, so exitCode stays null.
   */
  completionSource: "osc133" | "prompt_geometry" | "tracking_timeout" | null;
}

const DAEMON_CMD_RE =
  /^(npm|yarn|pnpm)\s+run\s+(dev|start|watch)\b|^(vite|next\s+dev|uvicorn|gunicorn|tail\s+-f|watch\b|docker\s+compose\s+up\b)/;
const CONTEXT_SWITCH_CMD_RE =
  /^(ssh|su|sudo\s+-i|docker\s+exec\s+-it|kubectl\s+exec|python3?$|node$|psql\b|mysql\b|exec\b)/;
const HEAVY_CMD_RE =
  /\b(apt|apt-get|yum|dnf|pacman|brew|pip|uv|npm|yarn|pnpm|cargo|make|cmake|ninja|docker|kubectl|helm|git\s+(clone|fetch|pull|push)|curl|wget|pytest|go\s+test|rsync|scp|tar|gzip)\b/;

const DAEMON_READY_RE =
  /(listening on|local:\s*https?:\/\/|uvicorn running on|compiled successfully|ready in \d+|watching for file changes|server started)/i;
const AWAITING_INPUT_RE =
  /(\[[yY]\/[nN]\]|\[[nN]\/[yY]\]|\(yes\/no(?:\/\[fingerprint\])?\)|continue\?|overwrite\b|are you sure|press any key|enter passphrase|password(?:\s+for\s+\S+)?:|\?\s*$)/i;
const SECRET_PROMPT_RE = /(password|passphrase|pin|token|sudo).*:\s*$/i;
const REPL_PROMPT_RE = /^(>>>|\.\.\.|In \[\d+\]:|mysql>|postgres[=#]|sqlite>|redis.*>)\s*$/;
// Left prompt must end with a shell marker (optionally followed by spaces) —
// the caret appears right after it on an empty input line.
const LEFT_MARKER_RE = /[$#%❯➜λ>][ ]*$/;
const USER_HOST_RE = /([a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+)/;

const POLL_INTERVAL_MS = 200;
const MAX_OBSERVED_GAP_MS = 30_000;
/** Quiet window required before the SM geometry watchdog probes. */
const GEO_QUIET_MS = 150;
/** How long matching prompt geometry must persist (SM watchdog). */
const GEO_STABILITY_MS = 225;

/**
 * Per-tab state machine that observes the xterm buffer/parser and decides when
 * a running shell command has finished, needs input, or is a daemon/TUI.
 * It feeds both the wait loops of run_shell_command / get_terminal_lines and
 * the status badges in the agent panel.
 */
export class TerminalCommandStateMachine {
  private readonly statusSubject = new BehaviorSubject<CommandStatusSnapshot>({
    state: "idle",
    exitCode: null,
    isSecretPrompt: false,
    hasShellIntegration: false,
    elapsedMs: 0,
    idleMs: 0,
    cursorHidden: false,
  });

  public readonly status$: Observable<CommandStatusSnapshot> =
    this.statusSubject.asObservable();

  private disposables: Disposable[] = [];
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private activeResolver: ((result: CommandWaitResult) => void) | null = null;

  private state: CommandState = "idle";
  private hasShellIntegration = false;
  private cursorHidden = false;
  private currentTitle = "";

  private cmdClass: CmdClass = "default";
  private cmdStartedAt = 0;
  private lastMutationAt = 0;
  private maxObservedGapMs = 0;
  private altScreenEnteredAt: number | null = null;
  /** Last read cursor position for the position-based fallback. */
  private lastReportedAbsY = 0;
  /** Viewport fingerprint at the last full read (null = no full read yet). */
  private lastViewportRevision: string | null = null;
  private hardDeadlineAt = 0;
  private waitDeadlineAt = 0;
  private waitMode: "initial" | "update" = "initial";
  /** Prompt-geometry detector (expert module), null when xterm unavailable. */
  private detector: PromptDetector | null = null;
  /** Detector run id of the currently tracked command. */
  private detectorRunId: number | null = null;
  /** Last armed detector run id (for stopping stale runs). */
  private lastDetectorRunId: number | null = null;
  /** Latest prompt-geometry notice from the detector for the current run. */
  private geometryNotice: Notice | null = null;
  /**
   * SM-own prompt-geometry watchdog: snapshot of the idle prompt frame taken
   * at prepareBeforeSend, plus the first-matched timestamp. The expert
   * detector's event pipeline can stall after arming (observed in traces:
   * zero parsed/tick events for the whole run); this watchdog re-reads the
   * buffer every tick and provides the geometry signal independently.
   */
  private geoSnapshot: { cols: number; x: number; left: string; absY: number } | null =
    null;
  private geoProbeSince: number | null = null;
  private geoProbeY: number | null = null;

  constructor(private readonly frontend: Frontend) {
    this.bindXtermHooks();
    this.createDetector();
  }

  /**
   * Instantiates the expert prompt detector against the tab's xterm instance.
   * Its prompt-geometry notices resolve pending waits as UNCONFIRMED (the
   * command may still own the PTY); only OSC 133 marks real completion.
   */
  private createDetector(): void {
    const xterm = this.getXterm();
    if (!xterm?.buffer?.active || !xterm?.parser) {
      return;
    }
    try {
      this.detector = new PromptDetector(xterm as any, {
        blocked: () => this.isActionableBlocked(),
        publish: (notice) => this.handleDetectorNotice(notice),
        trace: (line) => this.traceLines.push(`${Date.now()} ${line}`),
        traceText: false,
      });
    } catch {
      this.detector = null;
    }
  }

  /** Ring buffer of detector trace lines for diagnostics (capped). */
  private traceLines: string[] = [];

  /** Recent detector trace (oldest last), for debugging detection issues. */
  public getDetectorTrace(): string[] {
    return this.traceLines.slice(-256);
  }

  private handleDetectorNotice(notice: Notice): void {
    if (notice.run !== this.detectorRunId) {
      return;
    }
    if (notice.completion_source === "osc133") {
      this.hasShellIntegration = true;
      this.transition("completed", "osc133", notice.exit_code, false);
      this.resolveWait("osc133", notice.exit_code, false);
      return;
    }
    // prompt_geometry: the prompt looks returned. Simplified semantics per
    // user decision: treat it as completion. Departure-latch, stability and
    // quiet gates still guard against fake prompt-like output.
    // Stop the detector run: it publishes at most one notice per run, and the
    // single-slot run must be released or the next prepareBeforeSend throws
    // "busy" and geometry detection is silently lost for later commands.
    this.geometryNotice = notice;
    try {
      this.detector?.stop(notice.run);
    } catch {
      // ignore
    }
    this.transition("completed", "prompt_return", null, false);
    this.resolveWait("prompt_return", null, false);
  }

  /**
   * True when an actionable condition (alt-screen, awaiting input, context
   * switch) currently holds — the detector must not publish prompt-geometry
   * candidates while another interpreter of the screen owns the state.
   */
  private isActionableBlocked(): boolean {
    if (this.getBufferType() !== "normal") {
      return true;
    }
    if (
      this.state === "awaiting_input" ||
      this.state === "context_changed" ||
      this.state === "cancelled" ||
      this.state === "completed" ||
      this.state === "idle"
    ) {
      return true;
    }
    return false;
  }

  private getXterm(): any | null {
    const anyFrontend = this.frontend as any;
    return anyFrontend?.xterm ?? null;
  }

  private bindXtermHooks(): void {
    const xterm = this.getXterm();
    if (!xterm?.parser) {
      return;
    }

    const register = (
      disposable: Disposable | undefined,
      fn: () => void,
    ): void => {
      try {
        fn();
      } catch {
        // Ignore hook registration failures; fall back to polling only.
      }
      if (disposable) {
        this.disposables.push(disposable);
      }
    };

    register(
      xterm.parser.registerOscHandler(133, (data: string) => {
        this.handleOsc133(data);
        return false;
      }),
      () => undefined,
    );

    const registerOsc = (code: number, assign: (value: string) => void) => {
      try {
        const d = xterm.parser.registerOscHandler(code, (data: string) => {
          assign(data);
          return false;
        });
        if (d) {
          this.disposables.push(d);
        }
      } catch {
        // ignore
      }
    };
    registerOsc(0, (value) => (this.currentTitle = value));
    registerOsc(2, (value) => (this.currentTitle = value));

    const registerCsi = (final: "l" | "h", hide: boolean) => {
      try {
        const d = xterm.parser.registerCsiHandler(
          { prefix: "?", final },
          (params: number[]) => {
            if (Array.isArray(params) && params.includes(25)) {
              this.cursorHidden = hide;
              this.markActivity();
            }
            return false;
          },
        );
        if (d) {
          this.disposables.push(d);
        }
      } catch {
        // ignore
      }
    };
    registerCsi("l", true);
    registerCsi("h", false);

    try {
      const d = xterm.onWriteParsed(() => {
        this.markActivity();
      });
      if (d) {
        this.disposables.push(d);
      }
    } catch {
      // ignore
    }
  }

  public destroy(): void {
    this.stopPolling();
    if (this.activeResolver) {
      this.resolveWait("force_read", null, false);
    }
    try {
      this.detector?.dispose();
    } catch {
      // ignore
    }
    this.detector = null;
    for (const d of this.disposables) {
      try {
        d.dispose();
      } catch {
        // ignore
      }
    }
    this.disposables = [];
    this.statusSubject.complete();
  }

  public getSnapshot(): CommandStatusSnapshot {
    return this.statusSubject.value;
  }

  public isBusy(): boolean {
    return (
      this.state !== "idle" &&
      this.state !== "completed" &&
      this.state !== "cancelled"
    );
  }

  /**
   * True when visible buffer content changed since the last read handed out
   * by buildResult(). Compares the mutable tail (viewport + cursor row),
   * catching both line-append progress and in-place \r rewrites (spinners,
   * progress bars) as well as scrollback-trimmed output — cases a raw cursor
   * position comparison misses.
   */
  public hasNewOutputSinceLastRead(): boolean {
    const tail = this.readViewportRevision();
    if (this.lastViewportRevision === null) {
      // No prior full read baseline: treat position movement as progress.
      return this.getAbsCursorY() > this.lastReportedAbsY;
    }
    return tail !== this.lastViewportRevision;
  }

  /** Stable fingerprint of the mutable region: viewport + current row. */
  private readViewportRevision(): string {
    const buf = this.getBuffer();
    const xterm = this.getXterm();
    if (!buf || !xterm) {
      return "";
    }
    const rows: string[] = [];
    for (let i = 0; i < xterm.rows; i++) {
      const line = buf.getLine(buf.baseY + i);
      rows.push(line ? line.translateToString(true) : "");
    }
    return rows.join("\n");
  }

  public prepareBeforeSend(cmd: string): void {
    this.cmdClass = this.classifyCommand(cmd);
    this.lastReportedAbsY = this.getAbsCursorY();
    this.lastViewportRevision = null;
    this.cmdStartedAt = Date.now();
    this.lastMutationAt = this.cmdStartedAt;
    this.maxObservedGapMs = 0;
    this.altScreenEnteredAt = null;
    this.geometryNotice = null;
    // Snapshot the idle prompt frame for the SM-own geometry watchdog (a
    // fallback when the expert detector's event pipeline stalls). Same frame
    // semantics as the detector: cell slice [0, cursorX) via
    // translateToString, not raw JS string indices.
    this.geoSnapshot = this.readPromptFrameSnapshot();
    this.geoProbeSince = null;
    this.geoProbeY = null;
    // Arm the expert detector immediately before sendInput (same JS turn in
    // the tool layer). Stop any stale run first: the detector is single-slot
    // and throws "busy" otherwise, which would silently disable geometry
    // detection for every later command after a run that ended without a
    // notice (timeout, no-baseline, etc.).
    this.detectorRunId = null;
    try {
      if (this.lastDetectorRunId !== null) {
        this.detector?.stop(this.lastDetectorRunId);
      }
    } catch {
      // ignore
    }
    try {
      this.detectorRunId = this.detector?.prepareBeforeSend() ?? null;
      this.lastDetectorRunId = this.detectorRunId;
    } catch {
      this.detectorRunId = null;
    }
    this.transition("running", undefined, null, false);
  }

  public waitForCommand(maxTotalMs = 60_000): Promise<CommandWaitResult> {
    this.waitMode = "initial";
    const now = Date.now();
    this.hardDeadlineAt = now + maxTotalMs;
    this.waitDeadlineAt = this.hardDeadlineAt;

    return new Promise<CommandWaitResult>((resolve) => {
      this.setActiveResolver(resolve, "wait_elapsed");
      this.startPolling();
    });
  }

  /**
   * Blocks until completion, an actionable state (awaiting input / alt-screen /
   * daemon ready), or the full wait window elapses — never on a lone spinner or
   * progress-bar tick.
   */
  public waitForUpdate(waitSeconds: number): Promise<CommandWaitResult> {
    const clampedMs = Math.max(1000, Math.min(waitSeconds * 1000, 30_000));
    this.waitMode = "update";
    this.waitDeadlineAt = Date.now() + clampedMs;
    // Never push the hard total deadline backwards; a new read window must not
    // extend the overall command deadline.
    this.hardDeadlineAt = Math.max(
      this.hardDeadlineAt,
      Date.now() + clampedMs + 1000,
    );

    if (this.state === "idle" || this.state === "completed" || this.state === "cancelled") {
      return Promise.resolve(this.buildResult("prompt_return", null, false));
    }

    return new Promise<CommandWaitResult>((resolve) => {
      this.setActiveResolver(resolve, "wait_elapsed");
      this.startPolling();
    });
  }

  /**
   * Installs a new wait resolver atomically. If another waiter is pending, it
   * is resolved first (superseded) so it never hangs forever; the resolver
   * slot is cleared before the stale promise is resolved so a finally-block
   * in the stale caller can never detach the new waiter.
   */
  private setActiveResolver(
    resolve: (result: CommandWaitResult) => void,
    supersedeReason: CompletionReason,
  ): void {
    const stale = this.activeResolver;
    this.activeResolver = null;
    if (stale) {
      stale(this.buildResult(supersedeReason, null, false));
    }
    this.activeResolver = resolve;
  }
  public forceRead(): void {
    if (!this.activeResolver) {
      return;
    }
    this.transition("still_running", "force_read", null, false);
    this.resolveWait("force_read", null, false);
  }

  /**
   * Marks the tracked command as cancelled. Resolves any pending wait and moves
   * to the terminal "cancelled" state so the UI hides the status badge instead
   * of showing a misleading "still running".
   */
  public cancel(): void {
    try {
      if (this.detectorRunId !== null) {
        this.detector?.stop(this.detectorRunId);
      }
      this.detector?.invalidate("cancelled");
    } catch {
      // ignore
    }
    this.geoSnapshot = null;
    this.geoProbeSince = null;
    this.geoProbeY = null;
    this.transition("cancelled", "force_read", null, false);
    this.resolveWait("force_read", null, false);
  }

  private handleOsc133(payload: string): void {
    const parts = String(payload).split(";");
    const code = parts[0];

    if (code === "A" || code === "B" || code === "C" || code === "D" || code === "P") {
      this.hasShellIntegration = true;
    }

    if (
      code === "D" &&
      this.state !== "idle" &&
      this.state !== "completed" &&
      this.state !== "cancelled"
    ) {
      const parsed =
        parts.length > 1 && parts[1] !== "" ? Number.parseInt(parts[1], 10) : null;
      const exitCode =
        parsed !== null && !Number.isNaN(parsed) ? parsed : null;
      this.transition("completed", "osc133", exitCode, false);
      this.resolveWait("osc133", exitCode, false);
    }
  }

  private markActivity(): void {
    const now = Date.now();
    if (this.lastMutationAt > 0) {
      const gap = now - this.lastMutationAt;
      if (gap > this.maxObservedGapMs && gap < MAX_OBSERVED_GAP_MS) {
        this.maxObservedGapMs = gap;
      }
    }
    this.lastMutationAt = now;

    if (
      this.state === "still_running" ||
      this.state === "awaiting_input" ||
      this.state === "context_changed" ||
      (this.state === "alt_screen" &&
        this.getBufferType() === "normal")
    ) {
      this.transition("running", undefined, null, false);
    }
  }

  private startPolling(): void {
    this.stopPolling();
    this.pollTimer = setInterval(() => this.tick(), POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private tick(): void {
    if (
      !this.activeResolver ||
      this.state === "idle" ||
      this.state === "completed" ||
      this.state === "cancelled"
    ) {
      this.stopPolling();
      return;
    }

    const now = Date.now();
    const elapsedMs = now - this.cmdStartedAt;
    const idleMs = now - this.lastMutationAt;

    // 1. Alternate screen (TUI / pager).
    if (this.getBufferType() === "alternate") {
      if (this.altScreenEnteredAt === null) {
        this.altScreenEnteredAt = now;
      }
      if (now - this.altScreenEnteredAt >= 600) {
        this.transition("alt_screen", "alt_screen", null, false);
        this.resolveWait("alt_screen", null, false);
        return;
      }
      this.emitTimingUpdate(elapsedMs, idleMs);
      return;
    }
    this.altScreenEnteredAt = null;

    // 2. Context switch (ssh / su / REPL).
    if (this.cmdClass === "context_switch" && idleMs >= 750 && elapsedMs >= 250) {
      const curLine = this.getCurrentLineText();
      const isNewPrompt =
        REPL_PROMPT_RE.test(curLine) || this.isDifferentUserHostPrompt(curLine);
      if (isNewPrompt && this.isCursorAtLineEnd()) {
        this.contextBaseline = this.capturePromptBaseline();
        this.transition("context_changed", "context_changed", null, false);
        this.resolveWait("context_changed", null, false);
        return;
      }
    }

    // 3. Prompt geometry: an unconfirmed "prompt looks returned" notice from
    // the detector, or the SM-own watchdog below. Simplified semantics per
    // user decision: prompt return = completion. The notice is latched for
    // the whole run: once the prompt has been observed to return, later wait
    // windows resolve immediately instead of blocking on an idle prompt.
    if (
      this.cmdClass !== "context_switch" &&
      this.geometryNotice &&
      this.geometryNotice.run === this.detectorRunId
    ) {
      this.transition("completed", "prompt_return", null, false);
      this.resolveWait("prompt_return", null, false);
      return;
    }

    // 3.5. SM-own geometry watchdog: independent re-read of the buffer, in
    // case the expert detector's event pipeline stalled. Same verdict as a
    // detector prompt_geometry notice: completion via prompt return.
    if (this.cmdClass !== "context_switch" && this.geoSnapshot) {
      const f = this.readPromptFrameSnapshot();
      const now2 = Date.now();
      const matched =
        f !== null &&
        f.cols === this.geoSnapshot.cols &&
        f.x === this.geoSnapshot.x &&
        f.left === this.geoSnapshot.left &&
        f.absY > this.geoSnapshot.absY; // departure from the baseline line
      if (
        matched &&
        idleMs >= GEO_QUIET_MS &&
        !this.cursorHidden &&
        elapsedMs >= 200
      ) {
        if (this.geoProbeSince === null || this.geoProbeY !== f!.absY) {
          this.geoProbeSince = now2;
          this.geoProbeY = f!.absY;
        } else if (now2 - this.geoProbeSince >= GEO_STABILITY_MS) {
          this.geometryNotice = {
            run: this.detectorRunId ?? -1,
            state: "completed",
            completion_source: "prompt_geometry",
            exit_code: null,
          };
          this.transition("completed", "prompt_return", null, false);
          this.resolveWait("prompt_return", null, false);
          return;
        }
      } else {
        this.geoProbeSince = null;
        this.geoProbeY = null;
      }
    }

    // 4. Interactive input prompt.
    if (idleMs >= 600 && this.getCursorX() > 0 && this.isCursorAtLineEnd()) {
      const curLine = this.getCurrentLineText();
      if (AWAITING_INPUT_RE.test(curLine)) {
        const isSecret = SECRET_PROMPT_RE.test(curLine);
        this.transition("awaiting_input", "awaiting_input", null, isSecret);
        this.resolveWait("awaiting_input", null, isSecret);
        return;
      }
    }

    // 5. Daemon ready detection.
    if (this.cmdClass === "daemon" && idleMs >= 1000) {
      const recentText = this.readDeltaRaw();
      if (DAEMON_READY_RE.test(recentText)) {
        this.transition("daemon_ready", "daemon_ready", null, false);
        this.resolveWait("daemon_ready", null, false);
        return;
      }
    }

    // 6. Wait window for get_terminal_lines(wait_seconds). This is an
    // until_action_or_completion wait: silence must NOT wake the caller —
    // quiet compiles, slow downloads and pauses between log lines are normal.
    // The window only ends on completion, an actionable state above, or the
    // caller's own deadline (bounded by the RPC timeout in the tool layer).
    if (this.waitMode === "update") {
      if (now >= this.waitDeadlineAt) {
        this.transition("still_running", "wait_elapsed", null, false);
        this.resolveWait("wait_elapsed", null, false);
        return;
      }
    }

    // 7. Adaptive idle timeout (initial run_shell_command only).
    if (this.waitMode === "initial") {
      const idleThreshold = this.computeIdleThresholdMs(elapsedMs);
      if (idleMs >= idleThreshold) {
        this.transition("still_running", "idle_timeout", null, false);
        this.resolveWait("idle_timeout", null, false);
        return;
      }
    }

    // 8. Hard total deadline.
    if (now >= this.hardDeadlineAt) {
      this.transition("still_running", "hard_timeout", null, false);
      this.resolveWait("hard_timeout", null, false);
      return;
    }

    this.emitTimingUpdate(elapsedMs, idleMs);
  }

  /** Baseline captured only for context-switch detection (user@host). */
  private contextBaseline: PromptBaseline | null = null;

  /**
   * Reads the current cursor frame in cell coordinates (SM watchdog copy of
   * the detector's frame semantics). Returns null when the geometry is not a
   * usable idle-prompt frame (alt buffer, wrapped line, cursor at margin).
   */
  private readPromptFrameSnapshot(): {
    cols: number;
    x: number;
    left: string;
    absY: number;
  } | null {
    const buf = this.getBuffer();
    const xterm = this.getXterm();
    const cols = xterm?.cols ?? 0;
    if (!buf || cols <= 0 || buf.type !== "normal") {
      return null;
    }
    const absY = buf.baseY + buf.cursorY;
    const x = buf.cursorX;
    const line = buf.getLine(absY);
    if (!line || line.isWrapped || x < 1 || x >= cols) {
      return null;
    }
    return {
      cols,
      x,
      left: line.translateToString(false, 0, x),
      absY,
    };
  }

  private isDifferentUserHostPrompt(line: string): boolean {
    const match = line.match(USER_HOST_RE);
    if (!match || !LEFT_MARKER_RE.test(line.trim())) {
      return false;
    }
    return !this.contextBaseline?.userHost || match[1] !== this.contextBaseline.userHost;
  }

  private computeIdleThresholdMs(elapsedMs: number): number {
    if (this.cmdClass === "daemon") {
      return 1750;
    }
    if (this.cmdClass === "context_switch") {
      return 2250;
    }

    const base = this.cmdClass === "heavy" ? 6000 : 3500;
    const cap = this.cmdClass === "heavy" ? 22_500 : 12_500;
    const lindy = Math.min(elapsedMs * 0.35, 9000);
    const gap = Math.min(this.maxObservedGapMs * 2.2, 10_000);

    let threshold = Math.min(cap, Math.max(base, lindy, gap));
    if (this.cursorHidden) {
      threshold = Math.min(cap + 5000, threshold * 1.5);
    }
    return threshold;
  }

  private classifyCommand(cmd: string): CmdClass {
    const c = cmd.trim();
    if (DAEMON_CMD_RE.test(c)) {
      return "daemon";
    }
    if (CONTEXT_SWITCH_CMD_RE.test(c)) {
      return "context_switch";
    }
    if (HEAVY_CMD_RE.test(c)) {
      return "heavy";
    }
    return "default";
  }

  private capturePromptBaseline(): PromptBaseline {
    const rawLine = this.getCurrentLineText();
    const userHostMatch = rawLine.match(USER_HOST_RE);
    return {
      rawLine,
      userHost: userHostMatch ? userHostMatch[1] : null,
      title: this.currentTitle,
      absY: this.getAbsCursorY(),
    };
  }

  private getBuffer(): any | null {
    const xterm = this.getXterm();
    return xterm?.buffer?.active ?? null;
  }

  private getBufferType(): string {
    return this.getBuffer()?.type ?? "normal";
  }

  private getAbsCursorY(): number {
    const buf = this.getBuffer();
    if (!buf) {
      return 0;
    }
    return buf.baseY + buf.cursorY;
  }

  private getCursorX(): number {
    return this.getBuffer()?.cursorX ?? 0;
  }

  private getCurrentLineText(): string {
    const buf = this.getBuffer();
    if (!buf) {
      return "";
    }
    const line = buf.getLine(this.getAbsCursorY());
    return line ? line.translateToString(true) : "";
  }

  private isCursorAtLineEnd(): boolean {
    const line = this.getCurrentLineText();
    return this.getCursorX() >= line.trimEnd().length;
  }

  private readDeltaRaw(): string {
    const buf = this.getBuffer();
    if (!buf) {
      return "";
    }
    const endAbsY = this.getAbsCursorY();
    const startAbsY = Math.max(0, this.lastReportedAbsY + 1);
    const lines: string[] = [];

    for (let y = startAbsY; y <= endAbsY; y++) {
      const line = buf.getLine(y);
      if (!line) {
        continue;
      }
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length > 0) {
        lines[lines.length - 1] += text;
      } else {
        lines.push(text);
      }
    }

    return this.compressLinesForLlm(lines);
  }

  private compressLinesForLlm(lines: string[]): string {
    const MAX_HEAD = 40;
    const MAX_TAIL = 80;
    if (lines.length <= MAX_HEAD + MAX_TAIL) {
      return lines.join("\n");
    }
    const omitted = lines.length - MAX_HEAD - MAX_TAIL;
    return [
      ...lines.slice(0, MAX_HEAD),
      `\n[... ${omitted} lines omitted ...]\n`,
      ...lines.slice(lines.length - MAX_TAIL),
    ].join("\n");
  }

  private buildResult(
    reason: CompletionReason,
    exitCode: number | null,
    isSecretPrompt: boolean,
  ): CommandWaitResult {
    const outputDelta = this.readDeltaRaw();
    this.lastReportedAbsY = this.getAbsCursorY();
    this.lastViewportRevision = this.readViewportRevision();
    return {
      completed: this.state === "completed",
      state: this.state,
      reason,
      exitCode,
      isSecretPrompt,
      outputDelta,
      lastReadAbsY: this.lastReportedAbsY,
      completionSource: this.completionSourceFor(reason),
    };
  }

  /**
   * Classifies how the tracked run reached its outcome. Geometry-based
   * completion cannot prove process exit, so consumers must treat its exit
   * code as unknown (null), never as success.
   */
  private completionSourceFor(
    reason: CompletionReason,
  ): CommandWaitResult["completionSource"] {
    if (reason === "osc133") {
      return "osc133";
    }
    if (reason === "prompt_return") {
      return "prompt_geometry";
    }
    if (reason === "hard_timeout") {
      return "tracking_timeout";
    }
    return null;
  }

  private resolveWait(
    reason: CompletionReason,
    exitCode: number | null,
    isSecretPrompt: boolean,
  ): void {
    this.stopPolling();
    const resolver = this.activeResolver;
    this.activeResolver = null;
    if (resolver) {
      resolver(this.buildResult(reason, exitCode, isSecretPrompt));
    }
  }

  private transition(
    next: CommandState,
    reason: CompletionReason | undefined,
    exitCode: number | null,
    isSecretPrompt: boolean,
  ): void {
    this.state = next;
    const now = Date.now();
    this.statusSubject.next({
      state: next,
      reason,
      exitCode,
      isSecretPrompt,
      hasShellIntegration: this.hasShellIntegration,
      elapsedMs: this.cmdStartedAt ? now - this.cmdStartedAt : 0,
      idleMs: this.lastMutationAt ? now - this.lastMutationAt : 0,
      cursorHidden: this.cursorHidden,
    });
  }

  private emitTimingUpdate(elapsedMs: number, idleMs: number): void {
    const prev = this.statusSubject.value;
    this.statusSubject.next({
      ...prev,
      elapsedMs,
      idleMs,
      hasShellIntegration: this.hasShellIntegration,
      cursorHidden: this.cursorHidden,
    });
  }
}
