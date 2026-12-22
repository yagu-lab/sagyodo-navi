/*
 * 作業道NAVI 地図ビュー
 *  平面直角座標系（メートル）のまま描画する Canvas ビューア。
 *  背景地図（地理院タイル）は各タイルの四隅を平面直角座標へ投影し、アフィン変換で貼り付ける。
 */
(function (G) {
  'use strict';

  class MapView {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.cx = 0; this.cy = 0;   // 画面中心の world 座標
      this.scale = 1;             // 1m あたりの CSS ピクセル
      this.w = 1; this.h = 1; this.dpr = 1;
      this.layers = [];           // (ctx, view) => void
      this.onClick = null;        // (x, y, ev)
      this.onHover = null;        // (x, y, sx, sy) | null
      this.onContext = null;      // (x, y, sx, sy, ev)
      this.onViewChange = null;
      this.hitTest = null;        // (sx, sy) => handle | null   ドラッグ可能な対象
      this.onDragHandle = null;   // (handle, x, y, phase)       phase: 'move' | 'end'
      this.onPaint = null;        // (x, y, phase) 設定中は左ドラッグが「塗り」になる  phase: 'start' | 'move' | 'end'
      this.cursorAt = null;       // (sx, sy) => 'move' | 'pointer' | null   マウス位置のカーソル形状
      this._raf = 0;
      this._bindEvents();
      new ResizeObserver(() => this._resize()).observe(canvas);
      this._resize();
    }

    toScreen(x, y) { return [(x - this.cx) * this.scale + this.w / 2, (this.cy - y) * this.scale + this.h / 2]; }
    toWorld(sx, sy) { return [(sx - this.w / 2) / this.scale + this.cx, this.cy - (sy - this.h / 2) / this.scale]; }

    /** 範囲全体を表示。right は右側に重なるパネル等の幅（その分を避けて収める） */
    /** 範囲全体を表示。right：右にかぶるパネルの幅、bottom：下端にかぶる部品（縮尺・出典）の高さ */
    fit(x0, y0, x1, y1, pad = 30, right = 0, bottom = 0) {
      const bw = Math.abs(x1 - x0) || 1, bh = Math.abs(y1 - y0) || 1;
      if (this.w - right < this.w * 0.5) right = 0; // 画面が狭いときはパネルを無視
      if (this.h - bottom < this.h * 0.7) bottom = 0;
      this.scale = Math.min((this.w - right - 2 * pad) / bw, (this.h - bottom - 2 * pad) / bh);
      this.cx = (x0 + x1) / 2 + right / 2 / this.scale; this.cy = (y0 + y1) / 2 - bottom / 2 / this.scale;
      this._changed();
    }
    zoomAt(sx, sy, factor) {
      const [wx, wy] = this.toWorld(sx, sy);
      this.scale = Math.min(200, Math.max(0.005, this.scale * factor));
      this.cx = wx - (sx - this.w / 2) / this.scale;
      this.cy = wy + (sy - this.h / 2) / this.scale;
      this._changed();
    }
    /** 画面に world→device の変換を設定（パス描画用）。ox,oy はパス座標の原点 */
    setWorldTransform(ctx, ox = 0, oy = 0) {
      const s = this.scale * this.dpr;
      ctx.setTransform(s, 0, 0, -s, ((ox - this.cx) * this.scale + this.w / 2) * this.dpr, ((this.cy - oy) * this.scale + this.h / 2) * this.dpr);
    }
    requestRender() {
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => { this._raf = 0; this.render(); });
    }
    render() {
      const { ctx } = this;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      for (const layer of this.layers) {
        ctx.save();
        ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        layer(ctx, this);
        ctx.restore();
      }
    }

    _changed() { this.requestRender(); if (this.onViewChange) this.onViewChange(); }
    _resize() {
      const r = this.canvas.getBoundingClientRect();
      this.dpr = window.devicePixelRatio || 1;
      this.w = Math.max(1, r.width); this.h = Math.max(1, r.height);
      this.canvas.width = Math.round(this.w * this.dpr);
      this.canvas.height = Math.round(this.h * this.dpr);
      this._changed();
    }
    _setCursor(kind) { const k = kind || ''; if (this.canvas.dataset.cursor !== k) this.canvas.dataset.cursor = k; }
    _pos(ev) { const r = this.canvas.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; }

    _bindEvents() {
      const c = this.canvas;
      let down = null; // {sx, sy, cx, cy, moved, handle}
      c.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0) return;
        const [sx, sy] = this._pos(ev);
        const handle = this.hitTest ? this.hitTest(sx, sy) : null;
        const paint = !handle && !!this.onPaint;
        down = { sx, sy, cx: this.cx, cy: this.cy, moved: paint, handle, paint };
        c.setPointerCapture(ev.pointerId);
        if (paint) { const [x, y] = this.toWorld(sx, sy); this.onPaint(x, y, 'start'); }
      });
      c.addEventListener('pointermove', (ev) => {
        const [sx, sy] = this._pos(ev);
        if (down) {
          if (!down.moved && Math.hypot(sx - down.sx, sy - down.sy) > 4) {
            down.moved = true;
            if (!down.handle) c.classList.add('dragging');
          }
          if (down.paint) {
            const [x, y] = this.toWorld(sx, sy);
            this.onPaint && this.onPaint(x, y, 'move');
          } else if (down.moved) {
            if (down.handle) {
              const [x, y] = this.toWorld(sx, sy);
              this.onDragHandle && this.onDragHandle(down.handle, x, y, 'move');
            } else {
              this.cx = down.cx - (sx - down.sx) / this.scale;
              this.cy = down.cy + (sy - down.sy) / this.scale;
              this._changed();
            }
          }
        } else {
          this._setCursor(this.cursorAt ? this.cursorAt(sx, sy) : null);
        }
        if (this.onHover) { const [x, y] = this.toWorld(sx, sy); this.onHover(x, y, sx, sy); }
      });
      const up = (ev) => {
        if (!down) return;
        const d = down; down = null;
        c.classList.remove('dragging');
        const [sx, sy] = this._pos(ev);
        const [x, y] = this.toWorld(sx, sy);
        if (d.paint) this.onPaint && this.onPaint(x, y, 'end');
        else if (d.moved && d.handle) this.onDragHandle && this.onDragHandle(d.handle, x, y, 'end');
        else if (!d.moved && this.onClick) this.onClick(x, y, ev);
      };
      c.addEventListener('pointerup', up);
      c.addEventListener('pointercancel', () => {
        if (down && down.paint && this.onPaint) this.onPaint(NaN, NaN, 'end');
        down = null; c.classList.remove('dragging');
      });
      c.addEventListener('pointerleave', () => { if (!down) { this._setCursor(null); if (this.onHover) this.onHover(null); } });
      c.addEventListener('wheel', (ev) => {
        ev.preventDefault();
        const [sx, sy] = this._pos(ev);
        const f = Math.exp(-ev.deltaY * (ev.deltaMode === 1 ? 0.05 : 0.0015));
        this.zoomAt(sx, sy, f);
      }, { passive: false });
      c.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        if (!this.onContext) return;
        const [sx, sy] = this._pos(ev);
        const [x, y] = this.toWorld(sx, sy);
        this.onContext(x, y, sx, sy, ev);
      });
    }
  }

  /* ------------------------------------------------------------------ *
   * 地理院タイル背景
   * ------------------------------------------------------------------ */
  const TILE_SOURCES = {
    std: { url: 'https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png', min: 5, max: 18 },
    pale: { url: 'https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png', min: 5, max: 18 },
    photo: { url: 'https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{z}/{x}/{y}.jpg', min: 2, max: 18 },
  };
  const MAX_TILES = 120, CACHE_SIZE = 400;
  const lon2t = (lon, z) => (lon + 180) / 360 * (1 << z);
  const lat2t = (lat, z) => { const r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * (1 << z); };
  const t2lon = (x, z) => x / (1 << z) * 360 - 180;
  const t2lat = (y, z) => { const n = Math.PI - 2 * Math.PI * y / (1 << z); return 180 / Math.PI * Math.atan(Math.sinh(n)); };

  class TileLayer {
    constructor(view) {
      this.view = view;
      this.source = null;  // TILE_SOURCES のキー
      this.epsg = null;
      this.opacity = 1;
      this.cache = new Map();
      this.onLoad = null;  // タイルが届いたときに呼ぶ（3D表示の地形の模様を描き直すため）
    }
    _img(key, url) {
      let e = this.cache.get(key);
      if (e) { this.cache.delete(key); this.cache.set(key, e); return e; } // LRU 更新
      const img = new Image();
      e = { img, ok: false };
      img.onload = () => { e.ok = true; this.view.requestRender(); if (this.onLoad) this.onLoad(); };
      img.onerror = () => { e.ok = false; };
      img.referrerPolicy = 'no-referrer';
      img.crossOrigin = 'anonymous';   // 3D表示の地形の模様・画像の保存に使えるように（地理院タイルは CORS を許可している）
      img.src = url;
      this.cache.set(key, e);
      if (this.cache.size > CACHE_SIZE) this.cache.delete(this.cache.keys().next().value);
      return e;
    }
    draw(ctx, view) {
      const src = TILE_SOURCES[this.source];
      if (!src || !this.epsg || !G.CRS) return;
      const toLL = (sx, sy) => { const [x, y] = view.toWorld(sx, sy); return G.CRS.toLonLat(this.epsg, x, y); };
      const corners = [toLL(0, 0), toLL(view.w, 0), toLL(0, view.h), toLL(view.w, view.h)];
      const lons = corners.map((c) => c[0]), lats = corners.map((c) => c[1]);
      const lat = (Math.min(...lats) + Math.max(...lats)) / 2;
      const mpp = 1 / (view.scale * (view.tileK || 1));   // tileK：3D の模様では細かい段階のタイルを使う
      let z = Math.round(Math.log2(156543.034 * Math.cos(lat * Math.PI / 180) / mpp));
      z = Math.max(src.min, Math.min(src.max, z));
      let x0, x1, y0, y1;
      for (;;) {
        x0 = Math.floor(lon2t(Math.min(...lons), z)); x1 = Math.floor(lon2t(Math.max(...lons), z));
        y0 = Math.floor(lat2t(Math.max(...lats), z)); y1 = Math.floor(lat2t(Math.min(...lats), z));
        if ((x1 - x0 + 1) * (y1 - y0 + 1) <= MAX_TILES || z <= src.min) break;
        z--;
      }
      ctx.globalAlpha = this.opacity;
      const d = view.dpr;
      const P = (tx, ty) => { const [x, y] = G.CRS.fromLonLat(this.epsg, t2lon(tx, z), t2lat(ty, z)); return view.toScreen(x, y); };
      for (let ty = y0; ty <= y1; ty++) {
        for (let tx = x0; tx <= x1; tx++) {
          const e = this._img(`${this.source}/${z}/${tx}/${ty}`, src.url.replace('{z}', z).replace('{x}', tx).replace('{y}', ty));
          if (!e.ok) continue;
          const p0 = P(tx, ty), p1 = P(tx + 1, ty), p2 = P(tx, ty + 1);
          const k = 1 / 255.5; // わずかに重ねて継ぎ目を消す
          ctx.setTransform((p1[0] - p0[0]) * k * d, (p1[1] - p0[1]) * k * d, (p2[0] - p0[0]) * k * d, (p2[1] - p0[1]) * k * d, p0[0] * d, p0[1] * d);
          ctx.drawImage(e.img, 0, 0);
        }
      }
    }
  }

  G.MapView = MapView;
  G.TileLayer = TileLayer;
})(window);
