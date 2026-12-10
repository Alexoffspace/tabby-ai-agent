// Structural adapter: no dependency on Tabby's xterm package name.
interface Sub { dispose(): void }
interface Marker extends Sub { readonly line: number; readonly isDisposed: boolean }
interface Xterm {
    readonly cols: number; readonly rows: number;
    readonly buffer: { readonly active: {
        readonly type: string; readonly baseY: number; readonly cursorY: number; readonly cursorX: number;
        getLine(y: number): { readonly isWrapped: boolean;
            translateToString(trim: boolean, start?: number, end?: number): string } | undefined;
    } };
    registerMarker?(offset?: number): Marker | undefined;
    onResize(fn: () => void): Sub;
    onWriteParsed(fn: () => void): Sub;
    readonly parser: {
        registerOscHandler(id: number, fn: (s: string) => boolean): Sub;
        registerCsiHandler(id: { prefix: string; final: string }, fn: (p: (number | number[])[]) => boolean): Sub;
    };
}
interface Frame {
    cols: number; rows: number; y: number; x: number; left: string; right: string;
    normal: boolean; wrapped: boolean; usable: boolean;
}
export type Notice = { run: number; state: 'unknown' | 'completed';
    completion_source: 'prompt_geometry' | 'osc133'; exit_code: number | null };
export interface Hooks {
    // Synchronous, side-effect-free. Context changes must also call invalidate().
    blocked(): boolean;
    publish(event: Notice): void;
    // Only enable when the caller accepts the provenance and correlation assumptions.
    trustOsc?: boolean;
    trace?(line: string): void;
    // Explicit opt-in. Even short previews can contain secrets.
    traceText?: boolean;
}
interface Run {
    id: number; base: Frame | null; anchor?: Marker; sent: number; epoch: number;
    leftHome: boolean; probeAt: number | null; probeY: number; notified: boolean;
    osc: 'armed' | 'executing' | 'invalid'; pending?: { code: number | null };
    gate: string;
}
export class PromptDetector {
    private readonly subs: Sub[] = [];
    private timer?: ReturnType<typeof setInterval>;
    private run?: Run;
    private serial = 0;
    private epoch = 0;
    private parsed = -Infinity;
    private hidden: boolean | null = null;
    private dead = false;
    constructor(private readonly t: Xterm, private readonly h: Hooks,
                private readonly now: () => number = () => performance.now()) {
        try {
            this.subs.push(t.onResize(() => this.invalidateGeometry('resize')));
            this.subs.push(t.onWriteParsed(() => {
                this.parsed = this.now(); ++this.epoch;
                this.sample('parsed');
            }));
            for (const final of ['l', 'h']) {
                this.subs.push(t.parser.registerCsiHandler({ prefix: '?', final }, p => {
                    if (p.indexOf(25) >= 0) {
                        this.hidden = final === 'l';
                        if (this.run && this.hidden) this.run.probeAt = null;
                    }
                    if (final === 'h' && p.some(v => v === 47 || v === 1047 || v === 1049)) {
                        this.invalidateGeometry('alternate-entry');
                    }
                    return false;
                }));
            }
            this.subs.push(t.parser.registerOscHandler(133, data => {
                const r = this.run;
                if (!r || !this.h.trustOsc) return false;
                const [op, value] = data.split(';');
                if (op === 'C') {
                    r.osc = r.osc === 'armed' ? 'executing' : 'invalid';
                    if (r.osc === 'invalid') delete r.pending;
                } else if (op === 'D' && r.osc === 'executing') {
                    r.pending = { code: value !== undefined && /^\d{1,3}$/.test(value) && +value <= 255 ? +value : null };
                    r.osc = 'invalid';
                } else if (op === 'A' && r.osc === 'executing') r.osc = 'invalid';
                return false;
            }));
        } catch (e) { this.dispose(); throw e; }
    }
    private frame(): Frame {
        const b = this.t.buffer.active, y = b.baseY + b.cursorY, x = b.cursorX;
        const l = b.getLine(y), cols = this.t.cols;
        return { cols, rows: this.t.rows, y, x, normal: b.type === 'normal', wrapped: !!l?.isWrapped,
            usable: !!l && x > 0 && x < cols,
            left: l?.translateToString(false, 0, x) ?? '', right: l?.translateToString(true, x, cols) ?? '' };
    }
    // Caller must have an independently selected, empty, ready command line.
    capturePromptBaseline(): Frame | null {
        const f = this.frame();
        return f.normal && f.usable && !f.wrapped && /\S/.test(f.left) && this.hidden !== true ? f : null;
    }
    // Call immediately before sendInput, in the same JS turn. On send failure call stop(id).
    prepareBeforeSend(): number {
        if (this.dead || this.run) throw new Error('Detector unavailable or busy');
        const base = this.capturePromptBaseline();
        let anchor: Marker | undefined;
        if (base) { try { anchor = this.t.registerMarker?.(0); } catch { /* Proposed API unavailable. */ } }
        const r: Run = { id: ++this.serial, base, anchor, sent: this.now(), epoch: this.epoch,
            leftHome: false, probeAt: null, probeY: -1, notified: false, osc: 'armed', gate: '' };
        this.run = r;
        this.timer = setInterval(() => this.tick(), 100);
        this.log(r, 'send', base ? 'armed' : 'no-baseline', this.frame());
        return r.id;
    }
    private invalidateGeometry(reason: string): void {
        const r = this.run;
        if (!r) return;
        r.base = null; r.probeAt = null;
        r.anchor?.dispose(); r.anchor = undefined;
        this.log(r, 'invalidate', reason, this.frame());
    }
    // Call on ownership loss, user input, terminal reset, transport or context switch.
    invalidate(reason: string): void {
        this.hidden = null;
        if (this.run) { this.run.osc = 'invalid'; delete this.run.pending; }
        this.invalidateGeometry(reason);
    }
    private evaluatePromptReturn(r: Run, f: Frame, now: number): string {
        const b = r.base;
        if (!f.normal) { if (b) this.invalidateGeometry('alternate-buffer'); return 'alternate'; }
        if (!b) return 'no-baseline';
        if (b.cols !== f.cols || b.rows !== f.rows) { this.invalidateGeometry('size-change'); return 'size-change'; }
        if (this.h.blocked()) return 'action-or-context';
        if (this.epoch === r.epoch) return 'no-parsed-write';
        const moved = r.anchor && !r.anchor.isDisposed && r.anchor.line >= 0
            ? r.anchor.line !== f.y : f.y !== b.y;
        if (moved || f.x !== b.x || f.left !== b.left) r.leftHome = true;
        if (!r.leftHome) return 'no-observed-departure';
        if (!f.usable || f.wrapped || this.hidden === true) return 'unstable-cursor';
        if (f.x !== b.x || f.left !== b.left) return 'left-mismatch';
        // Right cells are diagnostic only. Styling is not part of the signature.
        if (r.probeAt === null || r.probeY !== f.y) { r.probeAt = now; r.probeY = f.y; }
        return now - r.probeAt >= 450 ? 'candidate' : 'settling';
    }
    private sample(event: string): void {
        const r = this.run;
        if (!r) return;
        const f = this.frame(), gate = this.evaluatePromptReturn(r, f, this.now());
        if (gate !== 'candidate' && gate !== 'settling') r.probeAt = null;
        if (r.gate !== gate) { r.gate = gate; this.log(r, event, gate, f); }
        if (gate === 'candidate' && !r.notified && event === 'tick') {
            r.notified = true;
            this.h.publish({ run: r.id, state: 'unknown', completion_source: 'prompt_geometry', exit_code: null });
        }
    }
    tick(): void {
        const r = this.run;
        if (!r) return;
        if (r.pending) {
            const code = r.pending.code;
            this.log(r, 'tick', 'osc-done', this.frame());
            this.stop(r.id);
            this.h.publish({ run: r.id, state: 'completed', completion_source: 'osc133', exit_code: code });
        } else this.sample('tick');
    }
    private log(r: Run, event: string, gate: string, f: Frame): void {
        if (!this.h.trace) return;
        const fmt = (s: string) => this.h.traceText ? s.slice(0, 64) : { length: s.length };
        const n = this.now();
        this.h.trace(JSON.stringify({ run: r.id, ms: Math.round(n-r.sent), event, gate, epoch: this.epoch,
            absY: f.y, x: f.x, cols: f.cols, rows: f.rows, normal: f.normal, wrapped: f.wrapped,
            left: fmt(f.left), right: fmt(f.right), cursorHidden: this.hidden,
            markerY: r.anchor?.line ?? null, departed: r.leftHome,
            stableMs: r.probeAt === null ? null : Math.round(n-r.probeAt),
            parsedAgoMs: Number.isFinite(this.parsed) ? Math.round(n-this.parsed) : null }));
    }
    stop(id: number): void {
        if (this.run?.id !== id) return;
        const r = this.run; this.run = undefined;
        clearInterval(this.timer); this.timer = undefined; r.anchor?.dispose();
    }
    dispose(): void {
        this.dead = true;
        if (this.run) this.stop(this.run.id);
        for (const s of this.subs.splice(0)) s.dispose();
    }
}
