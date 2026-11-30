import { AfterViewInit, ChangeDetectionStrategy, Component, ElementRef, Input, NgZone, OnDestroy } from '@angular/core';
import { StateService } from '@app/services/state.service';

/*
 * Twenty One Capital · ASCII hash field.
 * Ported from twentyonecapital.com's js/ascii-field.js (keep the two in step;
 * the drawing is theirs). Decorative background only (aria-hidden, no
 * content): a slow terrain of monospaced glyphs, sparse dust at the surface,
 * hexadecimal below.
 *
 * The genesis variant draws the Bitcoin genesis block: its 285 raw bytes
 * (header and coinbase transaction, 3 January 2009) crawl through the terrain
 * as a hex stream, and the 69 bytes of the coinbase message appear as text,
 * letter-spaced over the cells their hex would take, in the accent. Now and
 * then one deep row types block 0's own hash and fades, a nod to a block being
 * found. The other variants show pseudo-random hex, the shimmer of hashing.
 *
 * The backdrop variant is the explorer's own: one fixed layer behind the
 * whole app, like a horizon. The terrain is strongest in the side margins and
 * thin down the middle, where the (opaque) cards sit over it. Scrolling moves
 * the byte stream up through the terrain at a third of the page's speed, so
 * paging through the explorer reads as moving through the chain. And the
 * block-found moment is real: when the explorer receives a new block, its
 * height and hash are typed into the right margin as a 16 x 4 hex block, in
 * the accent, then fade (block 0's hash stands in, less often, between blocks).
 *
 * Runs at a low frame rate, only while visible, outside Angular's change
 * detection; reduced motion draws a single static frame. Colours and the mono
 * family are read from the host's custom properties (--fg, --primary, --mono).
 */

type Variant = {
  font: number; base: number; amp: number; freq: number; alpha: number;
  blocks: number | false; genesis?: boolean; hash?: string; fps?: number; speed?: number;
  weight: (u: number) => number;
  /* backdrop only: share of the page's scroll the stream follows; ms between stand-in blocks */
  parallax?: number; idleBlockMs?: [number, number];
};

const HEX = '0123456789abcdef';
const DUST = ['.', '·', ':', '+'];
const FRAME_MS = 1000 / 12;

/* Block 0, raw: 80-byte header, then the one coinbase transaction. */
const GENESIS_HEX =
  '0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f61' +
  '7fc81bc3888a51323a9fb8aa4b1e5e4a29ab5f49ffff001d1dac2b7c01010000000100000000000000000000000000000000000000' +
  '00000000000000000000000000ffffffff4d04ffff001d0104455468652054696d65732030332f4a616e2f32303039204368616e63' +
  '656c6c6f72206f6e206272696e6b206f66207365636f6e64206261696c6f757420666f722062616e6b73ffffffff0100f2052a0100' +
  '0000434104678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962e0ea1f61deb649f6bc3f4cef38c4f35504e51ec112de' +
  '5c384df7ba0b8d578a4c702b6bf11d5fac00000000';
const GENESIS_HASH = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
const GENESIS_MESSAGE = 'The Times 03/Jan/2009 Chancellor on brink of second bailout for banks';

/* One entry per cell: two cells per byte. A message byte shows its character in
   the first cell and a space in the second; every other byte shows its two
   nibbles. `accent` marks the message cells. */
const GENESIS = (() => {
  let msgHex = '';
  for (let i = 0; i < GENESIS_MESSAGE.length; i++) {
    msgHex += ('0' + GENESIS_MESSAGE.charCodeAt(i).toString(16)).slice(-2);
  }
  const m0 = GENESIS_HEX.indexOf(msgHex), m1 = m0 + msgHex.length;
  const cells: string[] = [], accent: boolean[] = [];
  for (let k = 0; k < GENESIS_HEX.length; k++) {
    if (k >= m0 && k < m1) {
      const j = (k - m0) >> 1;
      cells.push((k - m0) % 2 === 0 ? GENESIS_MESSAGE.charAt(j) : ' ');
      accent.push(true);
    } else {
      cells.push(GENESIS_HEX.charAt(k));
      accent.push(false);
    }
  }
  return { cells, accent, length: cells.length };
})();

function smooth(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}
function hash1(n: number): number { const s = Math.sin(n * 127.1) * 43758.5453; return s - Math.floor(s); }
function noise1(x: number): number {
  const i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f);
  return hash1(i) * (1 - u) + hash1(i + 1) * u;
}
function fbm(x: number): number { return 0.55 * noise1(x) + 0.3 * noise1(x * 2.13 + 7.1) + 0.15 * noise1(x * 4.37 + 3.3); }
function randHex(): string { return HEX.charAt((Math.random() * 16) | 0); }
function parseColour(value: string, fallback: number[]): number[] {
  const v = (value || '').trim();
  let m = /^#([0-9a-f]{6})$/i.exec(v);
  if (m) { const n = parseInt(m[1], 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
  m = /rgba?\((\d+)[ ,]+(\d+)[ ,]+(\d+)/.exec(v);
  return m ? [+m[1], +m[2], +m[3]] : fallback;
}

/* Variant shapes. base/amp: terrain height as a share of the field;
   weight(u): horizontal emphasis so copy stays clear; alpha: peak opacity;
   blocks: opacity of the occasional found-block row (false: none). */
const VARIANTS: Record<string, Variant> = {
  backdrop: { font: 10, base: 0.1, amp: 0.62, freq: 1.7, alpha: 0.26, blocks: 0.8, genesis: true, hash: GENESIS_HASH, fps: 24, speed: 0.45,
    parallax: 0.33, idleBlockMs: [24000, 36000],
    /* Margins carry the terrain; the reading column keeps a thin trace of it. */
    weight: (u) => 0.22 + 0.78 * smooth(0.42, 0.96, Math.abs(2 * u - 1)) },
  genesis: { font: 10, base: 0.35, amp: 1.0, freq: 2.4, alpha: 0.28, blocks: 0.6, genesis: true, hash: GENESIS_HASH, fps: 30, speed: 0.45,
    weight: () => 1 },
  hero: { font: 11, base: 0.12, amp: 0.95, freq: 1.6, alpha: 0.3, blocks: 0.6, genesis: true, hash: GENESIS_HASH, fps: 30, speed: 0.45,
    weight: (u) => 0.3 + 0.7 * smooth(0.2, 0.75, u) },
  page: { font: 10, base: 0.2, amp: 1.0, freq: 1.5, alpha: 0.26, blocks: false,
    weight: (u) => smooth(0.4, 0.9, u) },
  footer: { font: 10, base: 0.35, amp: 1.0, freq: 2.4, alpha: 0.28, blocks: 0.6,
    weight: () => 1 },
};

@Component({
  selector: 'app-ascii-field',
  template: '',
  styles: [`
    :host { display: block; pointer-events: none; }
    :host ::ng-deep canvas { display: block; width: 100%; height: 100%; }
  `],
  standalone: false,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { 'aria-hidden': 'true', class: 'ascii-field' },
})
export class AsciiFieldComponent implements AfterViewInit, OnDestroy {
  @Input() variant: 'backdrop' | 'genesis' | 'hero' | 'page' | 'footer' = 'genesis';

  private cleanup: (() => void)[] = [];
  private announce: (hash: string, height: number) => void = () => {};

  constructor(private el: ElementRef<HTMLElement>, private zone: NgZone, private stateService: StateService) {}

  ngAfterViewInit(): void {
    if (typeof window === 'undefined' || !('IntersectionObserver' in window)) {
      return;
    }
    this.zone.runOutsideAngular(() => {
      this.init();
      if (this.variant === 'backdrop') {
        /* The first emission is the chain as loaded; every later, higher tip is a block found while watching. */
        let seen = -1;
        const sub = this.stateService.blocks$.subscribe((blocks) => {
          const tip = blocks.reduce((a, b) => (b.height > a.height ? b : a), blocks[0]);
          if (seen >= 0 && tip.height > seen) { this.announce(tip.id, tip.height); }
          seen = Math.max(seen, tip.height);
        });
        this.cleanup.push(() => sub.unsubscribe());
      }
    });
  }

  ngOnDestroy(): void {
    this.cleanup.forEach((fn) => fn());
    this.cleanup = [];
  }

  private init(): void {
    const host = this.el.nativeElement;
    const v = VARIANTS[this.variant] || VARIANTS.page;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)');
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext && canvas.getContext('2d');
    if (!ctx) {
      return;
    }
    host.appendChild(canvas);
    this.cleanup.push(() => canvas.remove());

    const seed = Math.random() * 100;
    let cols = 0, rows = 0, cw = 0, ch = 0, dpr = 1;
    let glyphs: string[] = [], ink = [245, 242, 236], accent = [224, 90, 30];
    let family = 'ui-monospace, Menlo, monospace', tone = 1;
    let visible = false, frame = 0, last = 0;
    const t0 = performance.now();
    let pointerU = -1, swell = 0, swellTarget = 0;
    /* A block event. `grid` events are typed as a label line over rows of 16
       hex cells in the right margin; others type along one deep row. */
    let block: { start: number; text: string; row: number; col: number; life: number; label?: string; grid?: boolean; real?: boolean } | null = null;
    const idle = v.idleBlockMs || [9000, 15000];
    let nextBlock = v.parallax ? idle[0] / 3 : 3000 + Math.random() * 4000;
    let scrollShift = 0, gutterCol = -1, gutterCols = 0;
    /* The genesis stream starts a little way in so the first screen already
       carries part of the message; it then glides left at `speed` cells per
       second, continuously (sub-cell offsets), never in steps. */
    const streamStart = v.genesis ? (Math.random() * GENESIS.length) | 0 : 0;

    const readColours = () => {
      const cs = getComputedStyle(host);
      ink = parseColour(cs.getPropertyValue('--fg'), ink);
      accent = parseColour(cs.getPropertyValue('--primary'), accent);
      family = cs.getPropertyValue('--mono').trim() || family;
      /* Dark glyphs on a light page read heavier than light on dark: soften them. */
      tone = (0.299 * ink[0] + 0.587 * ink[1] + 0.114 * ink[2]) < 128 ? 0.7 : 1;
    };
    const layout = (): boolean => {
      const rect = host.getBoundingClientRect();
      if (!rect.width || !rect.height) {
        return false;
      }
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(rect.width * dpr);
      canvas.height = Math.round(rect.height * dpr);
      cw = v.font * 1.05; ch = v.font * 1.5;
      cols = Math.ceil(rect.width / cw); rows = Math.ceil(rect.height / ch);
      measureGutter();
      glyphs = [];
      if (!v.genesis) {
        for (let i = 0; i < cols * rows; i++) { glyphs.push(randHex()); }
      }
      return true;
    };
    /* The right margin: the columns between the page's content column and the
       window edge. A grid block needs 16 cells and a cell of air either side. */
    const measureGutter = () => {
      gutterCol = -1; gutterCols = 0;
      if (!v.parallax) { return; }
      const content = document.querySelector('main .container-xl, main .container') as HTMLElement | null;
      const rect = host.getBoundingClientRect();
      if (!content || !rect.width) { return; }
      const right = content.getBoundingClientRect().right - rect.left;
      gutterCols = Math.floor((rect.width - right) / cw);
      if (gutterCols >= 19) { gutterCol = Math.ceil(right / cw) + Math.floor((gutterCols - 16) / 2); }
    };
    /* A hash typed out, then faded: block 0's own hash on the genesis fields,
       a leading-zero hash elsewhere, a real new block's on the backdrop. */
    const drawBlock = (now: number, inkRGB: string, accRGB: string) => {
      const age = now - block.start;
      const life = block.life;
      if (age > life) { block = null; return; }
      const shown = Math.min(block.text.length, Math.floor(age / (block.real ? 30 : 22)));
      const fadeMs = block.real ? 1600 : 900;
      const fade = age < life - fadeMs ? 1 : (life - age) / fadeMs;
      const peak = block.real ? 0.95 : (v.blocks as number);
      if (block.grid) {
        const x0 = block.col * cw, top = rows - block.row;
        const lines = Math.ceil(block.text.length / 16);
        /* Clear a calm plate under the block so it reads as one object. */
        ctx.clearRect(x0 - cw, (top - 2) * ch, 18 * cw, (lines + 3) * ch);
        if (block.label) {
          ctx.fillStyle = 'rgba(' + inkRGB + ',' + (0.55 * fade).toFixed(3) + ')';
          ctx.fillText(block.label.slice(0, Math.max(0, Math.floor(age / 40))), x0, (top - 1) * ch);
        }
        ctx.fillStyle = 'rgba(' + accRGB + ',' + (peak * fade).toFixed(3) + ')';
        for (let i = 0; i < shown; i++) {
          ctx.fillText(block.text.charAt(i), x0 + (i % 16) * cw, (top + Math.floor(i / 16)) * ch);
        }
        return;
      }
      const y = (rows - 1 - block.row) * ch;
      ctx.clearRect(block.col * cw, y, shown * cw, ch);
      ctx.fillStyle = 'rgba(' + accRGB + ',' + (peak * fade).toFixed(3) + ')';
      for (let i = 0; i < shown; i++) { ctx.fillText(block.text.charAt(i), (block.col + i) * cw, y); }
    };
    const startBlock = (now: number, text: string, label: string | undefined, real: boolean) => {
      if (gutterCol >= 0) {
        block = { start: now, text, row: 8, col: gutterCol, life: real ? 9000 : 4200, label, grid: true, real };
        return;
      }
      const len = Math.min(text.length, cols - 4);
      if (len < 24) { return; }
      const shownText = (label && real ? label + '  ' : '') + text;
      const n = Math.min(shownText.length, cols - 4);
      block = { start: now, text: shownText.slice(0, n), row: 1 + ((Math.random() * 2) | 0), life: real ? 7000 : 2600, real,
        col: Math.floor(Math.max(2, cols * 0.35) + Math.random() * Math.max(1, cols * 0.6 - n)) };
      if (block.col + n > cols) { block.col = Math.max(0, cols - n - 1); }
    };
    this.announce = (hash: string, height: number) => {
      if (!hash) { return; }
      startBlock(performance.now(), hash, 'block ' + height.toLocaleString('en-US'), true);
      nextBlock = performance.now() - t0 + idle[0] + Math.random() * (idle[1] - idle[0]);
      if (!frame) { start(); }
    };
    const draw = (now: number, animate: boolean) => {
      const t = (now - t0) / 1000;
      if (animate) {
        /* Random fields: a small share of hex glyphs re-roll each frame, the
           shimmer of hashing. The genesis bytes are never altered. */
        if (!v.genesis) {
          for (let k = 0, n = (glyphs.length * 0.025) | 0; k < n; k++) { glyphs[(Math.random() * glyphs.length) | 0] = randHex(); }
        }
        swell += (swellTarget - swell) * 0.12;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.font = v.font + 'px ' + family;
      ctx.textBaseline = 'top';
      /* Parallax: the stream rises with the page's scroll, a third as fast,
         in whole rows for the bytes and sub-row offsets for the glide. */
      const lift = v.parallax && animate ? window.scrollY * v.parallax : 0;
      scrollShift = Math.floor(lift / ch);
      const yOff = lift - scrollShift * ch;
      const drift = animate ? t * 0.035 + (v.parallax ? window.scrollY * 0.00025 : 0) : 0;
      const pos = (animate && v.genesis) ? t * (v.speed || 0.5) : 0;
      const crawl = Math.floor(pos), frac = pos - crawl;
      const inkRGB = ink.join(','), accRGB = accent.join(',');
      /* One extra column on the genesis field fills the gap the glide opens at the right edge. */
      for (let c = 0, cEnd = v.genesis ? cols + 1 : cols; c < cEnd; c++) {
        const u = cols > 1 ? Math.min(1, c / (cols - 1)) : 0;
        const w = v.weight(u);
        if (w <= 0.01) { continue; }
        let height = rows * (v.base + v.amp * Math.pow(fbm(u * v.freq + seed + drift), 1.6));
        if (pointerU >= 0) { height += rows * 0.22 * swell * Math.exp(-Math.pow(u - pointerU, 2) / 0.006); }
        height *= 0.55 + 0.45 * w;
        for (let r = 0; r < rows; r++) {
          const depth = height - r; /* r counts up from the bottom row */
          if (depth <= 0) { continue; }
          const density = 1 - Math.exp(-depth / 3.2);
          const texture = noise1(c * 0.61 + r * 3.7 + seed + (animate ? t * 0.4 : 0));
          const level = density * (0.55 + 0.45 * texture);
          const screenRow = rows - 1 - r;
          let glyph: string, isAccent = false;
          if (v.genesis) {
            /* The stream reads left to right, top to bottom, wrapping on the
               block's length, and glides one cell per 1/speed seconds. */
            const idx = (((screenRow + scrollShift) * cols + c + streamStart + crawl) % GENESIS.length + GENESIS.length) % GENESIS.length;
            isAccent = GENESIS.accent[idx];
            if (isAccent) { glyph = GENESIS.cells[idx]; }
            else if (level < 0.22) { glyph = DUST[0]; }
            else if (level < 0.34) { glyph = DUST[1]; }
            else if (level < 0.46) { glyph = DUST[2]; }
            else if (level < 0.56) { glyph = DUST[3]; }
            else { glyph = GENESIS.cells[idx]; }
          } else if (level < 0.22) { glyph = DUST[0]; }
          else if (level < 0.34) { glyph = DUST[1]; }
          else if (level < 0.46) { glyph = DUST[2]; }
          else if (level < 0.56) { glyph = DUST[3]; }
          else { glyph = glyphs[r * cols + c]; }
          if (glyph === ' ') { continue; }
          let a: number;
          if (isAccent) {
            /* The message reads through the dust, never broken by it, and fades in
               and out with the surface: its weight follows depth (two rows to full),
               not the per-frame texture, so letters never flicker. */
            a = Math.min(1, v.alpha * 2.4 * w * (0.3 + 0.7 * density) * smooth(0, 2.2, depth));
            ctx.fillStyle = 'rgba(' + accRGB + ',' + a.toFixed(3) + ')';
          } else {
            a = v.alpha * tone * w * (0.25 + 0.75 * level);
            ctx.fillStyle = 'rgba(' + inkRGB + ',' + a.toFixed(3) + ')';
          }
          ctx.fillText(glyph, (c - (v.genesis ? frac : 0)) * cw, screenRow * ch - yOff);
        }
      }
      if (block) { drawBlock(now, inkRGB, accRGB); }
    };
    const maybeBlock = (now: number) => {
      if (!v.blocks || block || now - t0 < nextBlock) { return; }
      let text = '';
      if (v.hash) { text = v.hash; }
      else { for (let i = 0, zeros = 19; i < 64; i++) { text += i < zeros ? '0' : randHex(); } }
      startBlock(now, text, v.hash === GENESIS_HASH ? 'block 0' : undefined, false);
      nextBlock = now - t0 + idle[0] + Math.random() * (idle[1] - idle[0]);
    };
    const tick = (now: number) => {
      frame = 0;
      if (!visible || document.hidden || reduced.matches) { return; }
      if (now - last >= (v.fps ? 1000 / v.fps : FRAME_MS)) { last = now; maybeBlock(now); draw(now, true); }
      frame = window.requestAnimationFrame(tick);
    };
    const start = () => {
      if (frame || !visible || document.hidden) { return; }
      if (reduced.matches) { draw(t0, false); return; }
      frame = window.requestAnimationFrame(tick);
    };
    const stop = () => { if (frame) { window.cancelAnimationFrame(frame); } frame = 0; };
    const refresh = () => { readColours(); if (layout()) { draw(performance.now(), !reduced.matches); } };

    readColours();
    if (layout()) { draw(t0, false); }
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => { if (!frame) { refresh(); } });
    }
    const io = new IntersectionObserver((entries) => {
      visible = entries[0].isIntersecting;
      if (visible) { start(); } else { stop(); }
    });
    io.observe(host);
    this.cleanup.push(() => { io.disconnect(); stop(); });
    if ('ResizeObserver' in window) {
      const ro = new ResizeObserver(() => { stop(); refresh(); start(); });
      ro.observe(host);
      /* On a slow beat: re-read the colours (the theme stylesheet loads after the
         app starts, so the first read can catch Bootstrap's blue --primary) and,
         on the backdrop, re-measure the margin, which changes with the route. */
      const beat = window.setInterval(() => { readColours(); measureGutter(); }, 1500);
      this.cleanup.push(() => window.clearInterval(beat));
      this.cleanup.push(() => ro.disconnect());
    }
    const onVisibility = () => { if (document.hidden) { stop(); } else { start(); } };
    document.addEventListener('visibilitychange', onVisibility);
    this.cleanup.push(() => document.removeEventListener('visibilitychange', onVisibility));
    const onMotion = () => { stop(); block = null; refresh(); start(); };
    reduced.addEventListener('change', onMotion);
    this.cleanup.push(() => reduced.removeEventListener('change', onMotion));

    /* Fine pointers raise a gentle swell under the cursor. The canvas ignores
       pointer events, so listen on the element that contains it. */
    const area: HTMLElement | Window = v.parallax ? window : host.parentElement;
    if (area) {
      const onMove = (event: PointerEvent) => {
        if (!finePointer.matches || reduced.matches || event.pointerType === 'touch') { return; }
        const rect = host.getBoundingClientRect();
        pointerU = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
        swellTarget = 1;
      };
      const onLeave = () => { swellTarget = 0; };
      const leaveTarget: HTMLElement | Document = v.parallax ? document.documentElement : (area as HTMLElement);
      area.addEventListener('pointermove', onMove as EventListener, { passive: true });
      leaveTarget.addEventListener('pointerleave', onLeave, { passive: true });
      this.cleanup.push(() => {
        area.removeEventListener('pointermove', onMove as EventListener);
        leaveTarget.removeEventListener('pointerleave', onLeave);
      });
    }
  }
}
