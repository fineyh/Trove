// The viewer under the fingers: swipe to the next one, pinch and double tap
// to zoom, drag down to put it back. Works on the elements directly, because
// every move would otherwise re-render the page.
import { clamp, rubber, spring } from "./motion";

/** Between two pictures while swiping. */
export const SLIDE_GAP = 20;
const TAP_PX = 8;
const TAP_MS = 350;
const DOUBLE_TAP_MS = 260;
/** px/s from which letting go counts as a flick. */
const FLICK = 350;

/** Where a picture sits on the page underneath. */
export interface Origin {
  rect: DOMRect;
  radius: number;
}

interface Look {
  /** The strip of pictures, sideways. */
  strip: number;
  /** The picture on screen, from the middle. */
  x: number;
  y: number;
  scale: number;
  /** Cut off at left and right, top and bottom, in its own pixels. */
  cutX: number;
  cutY: number;
  radius: number;
  /** How black it is behind. */
  shade: number;
}
const REST: Look = { strip: 0, x: 0, y: 0, scale: 1, cutX: 0, cutY: 0, radius: 0, shade: 1 };
const KEYS = Object.keys(REST) as (keyof Look)[];

interface Hooks {
  strip: () => HTMLElement | null;
  content: () => HTMLElement | null;
  shade: () => HTMLElement | null;
  chrome: () => HTMLElement | null;
  canPage: (dir: 1 | -1) => boolean;
  page: (dir: 1 | -1) => void;
  tap: () => void;
  /** The page underneath is about to show. */
  lifted: () => void;
  origin: () => Origin | null;
  closed: () => void;
}

type Mode = "wait" | "page" | "pan" | "pinch" | "dismiss" | "none";
interface Point {
  x: number;
  y: number;
}

export class Stage {
  private look: Look = { ...REST };
  private stop = () => {};
  private pointers = new Map<number, Point>();
  private mode: Mode = "none";
  /** The look and the fingers when the current movement began. */
  private from: Look = { ...REST };
  private start: Point = { x: 0, y: 0 };
  private spread = 1;
  private downAt = 0;
  private moved = false;
  private trail: { t: number; x: number; y: number }[] = [];
  private lastTap: (Point & { t: number }) | null = null;
  private tapTimer = 0;
  private pageSpeed = 0;
  private closing = false;

  constructor(private readonly hooks: Hooks) {}

  private set(next: Partial<Look>): void {
    Object.assign(this.look, next);
    const l = this.look;
    const strip = this.hooks.strip();
    if (strip) strip.style.transform = l.strip ? `translate3d(${l.strip}px,0,0)` : "";
    const content = this.hooks.content();
    if (content) {
      content.style.transform =
        l.x || l.y || l.scale !== 1 ? `translate3d(${l.x}px,${l.y}px,0) scale(${l.scale})` : "";
      const cut = [l.cutY, l.cutX, l.radius].map((v) => Math.max(0, v));
      content.style.clipPath = cut.some((v) => v > 0.1) ? `inset(${cut[0]}px ${cut[1]}px round ${cut[2]}px)` : "";
    }
    const shade = this.hooks.shade();
    if (shade) shade.style.opacity = String(l.shade);
    const chrome = this.hooks.chrome();
    if (chrome) chrome.style.opacity = String(clamp(l.shade * 2 - 1, 0, 1));
  }

  private go(to: Partial<Look>, speed: Partial<Look> = {}, done?: () => void): void {
    this.stop();
    const end = { ...this.look, ...to };
    this.stop = spring(
      KEYS.map((k) => this.look[k]),
      KEYS.map((k) => end[k]),
      KEYS.map((k) => speed[k] ?? 0),
      (v) => this.set(Object.fromEntries(KEYS.map((k, i) => [k, v[i]]))),
      done,
    );
  }

  private size() {
    const c = this.hooks.content();
    const w = window.innerWidth;
    const h = window.innerHeight;
    return { w, h, cw: c?.offsetWidth || w, ch: c?.offsetHeight || h };
  }

  /** How far the picture can move at this size before its edge shows. */
  private room(scale: number): Point {
    const { w, h, cw, ch } = this.size();
    return { x: Math.max(0, (cw * scale - w) / 2), y: Math.max(0, (ch * scale - h) / 2) };
  }

  /** Double tap: a long picture fills the width, others come a good bit closer. */
  private closeUp(): number {
    const { w, cw } = this.size();
    return w / cw > 1.3 ? w / cw : 2.2;
  }

  private furthest(): number {
    return Math.max(2.2, this.closeUp()) * 2.5;
  }

  private at(o: Origin): Partial<Look> {
    const { w, h, cw, ch } = this.size();
    const { rect } = o;
    const scale = Math.max(rect.width / cw, rect.height / ch);
    return {
      x: rect.left + rect.width / 2 - w / 2,
      y: rect.top + rect.height / 2 - h / 2,
      scale,
      cutX: (cw - rect.width / scale) / 2,
      cutY: (ch - rect.height / scale) / 2,
      radius: o.radius / scale,
      shade: 0,
    };
  }

  /** Grow out of the picture on the page. */
  openFrom(o: Origin | null): void {
    this.set(o ? this.at(o) : { scale: 0.94, shade: 0 });
    this.go(REST);
  }

  close(speed: Partial<Look> = {}): void {
    if (this.closing) return;
    this.closing = true;
    window.clearTimeout(this.tapTimer);
    const o = this.hooks.origin();
    const away = { y: this.look.y + window.innerHeight * 0.6, scale: 0.7, shade: 0 };
    this.go(o ? { ...this.at(o), strip: 0 } : away, speed, () => this.hooks.closed());
  }

  /** Another picture is on screen. `dir`: the way it was swiped to. */
  changed(dir: 1 | -1 | 0, old: HTMLElement | null): void {
    if (old) {
      old.style.transform = "";
      old.style.clipPath = "";
    }
    const speed = this.pageSpeed;
    this.pageSpeed = 0;
    // The strip now counts from the new picture; it must not jump.
    this.set({ ...REST, strip: dir === 0 ? 0 : this.look.strip + dir * (window.innerWidth + SLIDE_GAP) });
    if (dir !== 0) this.go(REST, { strip: speed });
  }

  page(dir: 1 | -1, speed = 0): void {
    if (this.closing) return;
    this.stop();
    this.pageSpeed = speed;
    this.hooks.page(dir);
  }

  reset(): void {
    if (this.closing) return;
    this.stop();
    this.pointers.clear();
    this.set(REST);
  }

  dispose(): void {
    this.stop();
    window.clearTimeout(this.tapTimer);
    this.closing = false;
  }

  // ─── fingers ──────────────────────────────────────────────────────────────

  private middle(): Point {
    let x = 0;
    let y = 0;
    for (const p of this.pointers.values()) {
      x += p.x;
      y += p.y;
    }
    const n = this.pointers.size || 1;
    return { x: x / n, y: y / n };
  }

  private distance(): number {
    const [a, b] = [...this.pointers.values()];
    return b ? Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) : 1;
  }

  private begin(mode: Mode): void {
    this.mode = mode;
    this.from = { ...this.look };
    this.start = this.middle();
    this.spread = this.distance();
    this.trail = [];
  }

  down(e: PointerEvent): void {
    if (this.closing || this.pointers.size >= 2 || (e.pointerType === "mouse" && e.button !== 0)) return;
    this.stop();
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.pointers.size === 2) {
      this.moved = true;
      this.set({ strip: 0, shade: 1, cutX: 0, cutY: 0, radius: 0 });
      this.begin("pinch");
      return;
    }
    this.moved = false;
    this.downAt = e.timeStamp;
    this.begin(this.look.scale > 1.01 ? "pan" : "wait");
  }

  move(e: PointerEvent): void {
    const p = this.pointers.get(e.pointerId);
    if (!p || this.closing) return;
    p.x = e.clientX;
    p.y = e.clientY;
    const at = this.middle();
    this.trail.push({ t: e.timeStamp, ...at });
    if (this.trail.length > 12) this.trail.shift();
    const dx = at.x - this.start.x;
    const dy = at.y - this.start.y;
    if (!this.moved) {
      if (Math.hypot(dx, dy) < TAP_PX) return;
      this.moved = true;
      // Counted from here, so the picture doesn't jump by those few pixels.
      if (this.mode !== "wait") return this.begin(this.mode);
      const sideways = Math.abs(dx) > Math.abs(dy) || this.look.strip !== 0;
      const down = !sideways && dy > 0;
      this.begin(sideways ? "page" : down ? "dismiss" : "none");
      if (down) this.hooks.lifted();
      return;
    }

    const { w, h } = this.size();
    if (this.mode === "page") {
      this.set({ strip: this.sideways(this.from.strip + dx, w) });
    } else if (this.mode === "dismiss") {
      const t = clamp(dy / h, 0, 1);
      this.set({
        x: dx,
        y: dy > 0 ? dy : rubber(dy, h / 4),
        scale: 1 - t * 0.5,
        shade: 1 - Math.min(1, t * 1.6),
      });
    } else if (this.mode === "pan") {
      // What the picture itself can't give moves the strip.
      const room = this.room(this.look.scale);
      const wantX = this.from.x + this.from.strip + dx;
      const x = clamp(wantX, -room.x, room.x);
      const wantY = this.from.y + dy;
      const y = clamp(wantY, -room.y, room.y);
      this.set({ x, y: y + rubber(wantY - y, h / 4), strip: this.sideways(wantX - x, w) });
    } else if (this.mode === "pinch") {
      const raw = (this.from.scale * this.distance()) / this.spread;
      const max = this.furthest();
      const scale = raw > max ? max * (1 + rubber(raw / max - 1, 0.6)) : raw < 1 ? 1 - rubber(1 - raw, 0.8) : raw;
      const k = scale / this.from.scale;
      this.set({
        scale,
        x: at.x - w / 2 - k * (this.start.x - w / 2 - this.from.x),
        y: at.y - h / 2 - k * (this.start.y - h / 2 - this.from.y),
        shade: scale < 1 ? clamp(1 - (1 - scale) * 1.5, 0, 1) : 1,
      });
    }
  }

  private sideways(want: number, w: number): number {
    const blocked = want !== 0 && !this.hooks.canPage(want < 0 ? 1 : -1);
    return blocked ? rubber(want, w / 3) : want;
  }

  private speed(now: number): Point {
    const recent = this.trail.filter((p) => now - p.t < 90);
    const a = recent[0];
    const b = recent[recent.length - 1];
    if (!a || b.t - a.t < 8) return { x: 0, y: 0 };
    const s = (b.t - a.t) / 1000;
    return { x: (b.x - a.x) / s, y: (b.y - a.y) / s };
  }

  up(e: PointerEvent, cancelled = false): void {
    if (!this.pointers.delete(e.pointerId) || this.closing) return;
    if (this.pointers.size > 0) {
      // One finger left after a pinch: it goes on moving the picture.
      if (this.look.scale > 1.01) return this.begin("pan");
      this.pointers.clear();
    }
    const mode = this.mode;
    this.mode = "none";
    if (!this.moved) {
      // Caught in the middle of a swipe and let go again.
      if (this.look.strip !== 0) this.go({ strip: 0 });
      if (!cancelled && e.timeStamp - this.downAt < TAP_MS) this.tapped({ x: e.clientX, y: e.clientY });
      return;
    }
    const v = cancelled ? { x: 0, y: 0 } : this.speed(e.timeStamp);

    if (mode === "dismiss") {
      if (!cancelled && v.y > -200 && (this.look.y > 120 || v.y > 700)) {
        this.close({ x: v.x, y: v.y });
      } else {
        this.go(REST, { x: v.x, y: v.y });
      }
      return;
    }
    const { strip, scale } = this.look;
    if (mode === "pinch" && scale < 0.8 && !cancelled) return this.close();

    if (strip !== 0 && !cancelled) {
      const dir = strip < 0 ? 1 : -1;
      const onward = -dir * v.x;
      const far = Math.abs(strip) > window.innerWidth * 0.45 || (onward > FLICK && Math.abs(strip) > 12);
      if (far && onward > -FLICK && this.hooks.canPage(dir)) return this.page(dir, v.x);
    }
    if (scale <= 1.01) return this.go(REST, mode === "page" ? { strip: v.x } : {});

    const end = Math.min(scale, this.furthest());
    const room = this.room(end);
    const k = end / scale;
    const glide = mode === "pan" && strip === 0 ? 0.14 : 0;
    this.go(
      {
        ...REST,
        scale: end,
        x: clamp(this.look.x * k + v.x * glide, -room.x, room.x),
        y: clamp(this.look.y * k + v.y * glide, -room.y, room.y),
      },
      glide ? { x: v.x, y: v.y } : {},
    );
  }

  private tapped(p: Point): void {
    const now = performance.now();
    const last = this.lastTap;
    if (last && now - last.t < DOUBLE_TAP_MS && Math.hypot(p.x - last.x, p.y - last.y) < 40) {
      window.clearTimeout(this.tapTimer);
      this.lastTap = null;
      this.zoomAt(p);
      return;
    }
    this.lastTap = { ...p, t: now };
    this.tapTimer = window.setTimeout(() => this.hooks.tap(), DOUBLE_TAP_MS);
  }

  private zoomAt(p: Point): void {
    if (this.look.scale > 1.01) return this.go(REST);
    const { w, h } = this.size();
    const scale = this.closeUp();
    const room = this.room(scale);
    this.go({
      ...REST,
      scale,
      x: clamp((1 - scale) * (p.x - w / 2), -room.x, room.x),
      y: clamp((1 - scale) * (p.y - h / 2), -room.y, room.y),
    });
  }
}
