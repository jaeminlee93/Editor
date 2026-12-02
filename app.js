/* 짤공방 — image + free text boxes composer. Plain JS, no dependencies. */
(function () {
  'use strict';

  /* =====================================================================
   * 1. Constants, state model (schema v2) + history (undo/redo)
   * =================================================================== */
  const RATIOS = { '1:1': [1080, 1080], '4:5': [1080, 1350], '9:16': [1080, 1920] };
  const FITS = ['cover', 'contain'];
  const FONTS = ['Pretendard', 'Black Han Sans', 'Do Hyeon', 'Jua'];
  const ALIGNS = ['left', 'center', 'right'];
  const ANCHORS = ['top', 'center', 'bottom'];
  const ROLES = ['top', 'bottom'];                 // v1 only
  const V1_RANGES = { x: [0, 100], y: [0, 100], size: [16, 200], strokeWidth: [0, 30], boxWidth: [30, 100], imageX: [0, 100], imageY: [0, 100] };
  // v2 ranges — kept identical to the reference validator (/tmp/gen/validate_v2.py)
  const TR = { x: [0, 100], y: [0, 100], width: [30, 100], rotation: [-180, 180], size: [16, 200], opacity: [0, 100], letterSpacing: [-10, 40], lineHeight: [0.8, 2] };
  const SR = { stroke: { width: [0, 30] }, shadow: { blur: [0, 40], x: [-50, 50], y: [-50, 50] }, bg: { opacity: [0, 100], padding: [0, 80], radius: [0, 80] } };
  const IR = { x: [0, 100], y: [0, 100], zoom: [50, 300], brightness: [-100, 100], contrast: [-100, 100], saturation: [-100, 100], blur: [0, 20] };
  const ROTATIONS = [0, 90, 180, 270];
  const MAX_TEXTS = 10;
  const MAX_FILE = 10 * 1024 * 1024;
  const MAX_DIM = 8000;
  const MAX_TEXT = 500;
  const HISTORY_LIMIT = 100;
  const DRAFT_KEY = 'jjal-draft-v2', OLD_DRAFT_KEY = 'jjal-draft-v1';
  const TPL_KEY = 'jjal-templates-v2', OLD_TPL_KEY = 'jjal-templates-v1';
  const HEX_RE = /^#[0-9A-Fa-f]{6}$/;
  const V1_NOTE = '예전 형식(v1) 파일이라 새 형식으로 바꿔서 가져왔어요.';

  const clone = (o) => JSON.parse(JSON.stringify(o));
  /** ONE length rule everywhere: Unicode code points (same as Python len() in the reference validator). */
  const cpLen = (str) => Array.from(String(str)).length;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  function textId(taken) {
    let id;
    do { id = 'x_' + Math.random().toString(36).slice(2, 8); } while (taken && taken.has(id));
    return id;
  }
  /** A text box. x = centre of the box; y = its top / centre / bottom edge per anchorY (see layoutText). */
  function newText(over, taken) {
    return Object.assign({
      id: textId(taken), content: '', x: 50, y: 50, anchorY: 'center', width: 80, rotation: 0,
      font: 'Black Han Sans', size: 96, color: '#FFFFFF', opacity: 100, letterSpacing: 0, lineHeight: 1.2, align: 'center',
      stroke: { on: true, color: '#000000', width: 8 },
      shadow: { on: false, color: '#000000', blur: 12, x: 0, y: 6 },
      bg: { on: false, color: '#000000', opacity: 60, padding: 16, radius: 12 },
      hidden: false, locked: false
    }, over || {});
  }
  function defaultImage() { return { x: 50, y: 50, zoom: 100, rotate: 0, flipX: false, flipY: false, brightness: 0, contrast: 0, saturation: 0, blur: 0 }; }
  function defaultSettings() {
    const top = newText({ y: 4, anchorY: 'top', width: 90 });
    const bottom = newText({ y: 96, anchorY: 'bottom', width: 90 }, new Set([top.id]));
    return { ratio: '1:1', fit: 'cover', background: '#FFFFFF', transparent: false, image: defaultImage(), texts: [top, bottom] };
  }

  /** Editable document (history + draft). The image bitmap is part of history (by reference) but not of the draft. */
  let state = defaultSettings();
  /** selected: text id | 'image' | null; textId: the text box the 텍스트/효과/위치 sections edit */
  const ui = { selected: null, textId: null, image: null, imageName: '', layout: [] };
  const textById = (id, s) => (s || state).texts.find((t) => t.id === id) || null;
  const textIndex = (id) => state.texts.findIndex((t) => t.id === id);

  const snap = () => ({ s: JSON.stringify(state), img: ui.image, name: ui.imageName });
  const sameSnap = (a, b) => a.s === b.s && a.img === b.img;
  const history = {
    undo: [], redo: [], committed: null,
    reset() { this.undo = []; this.redo = []; this.committed = snap(); },
    commit() {
      const now = snap();
      if (sameSnap(now, this.committed)) return false;
      this.undo.push(this.committed);
      if (this.undo.length > HISTORY_LIMIT) this.undo.shift();
      this.committed = now; this.redo = [];
      onCommitted();
      return true;
    },
    canUndo() { return this.undo.length > 0 || !sameSnap(snap(), this.committed); },
    canRedo() { return this.redo.length > 0; },
    restore(sn) { state = JSON.parse(sn.s); ui.image = sn.img; ui.imageName = sn.name; },
    doUndo() {
      this.commit();
      if (!this.undo.length) return false;
      this.redo.push(this.committed);
      this.committed = this.undo.pop();
      this.restore(this.committed);
      onCommitted();
      return true;
    },
    doRedo() {
      if (!this.redo.length) return false;
      this.undo.push(this.committed);
      this.committed = this.redo.pop();
      this.restore(this.committed);
      onCommitted();
      return true;
    }
  };

  /* =====================================================================
   * 2. Validation helpers (files, schema v2, schema v1 + migration)
   * =================================================================== */
  function sniffType(bytes) {
    const b = bytes;
    const ascii = (s, off) => s.split('').every((c, i) => b[off + i] === c.charCodeAt(0));
    if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'png';
    if (b.length >= 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'jpeg';
    if (ascii('GIF8', 0)) return 'gif';
    if (ascii('RIFF', 0) && ascii('WEBP', 8)) return 'webp';
    if (ascii('BM', 0)) return 'bmp';
    if (ascii('%PDF', 0)) return 'pdf';
    if (ascii('ftyp', 4)) {
      const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
      if (/hei|hev|mif1|msf1/.test(brand)) return 'heic';
      if (/avi/.test(brand)) return 'avif';
    }
    const head = String.fromCharCode.apply(null, Array.from(b.slice(0, 256))).toLowerCase();
    if (head.indexOf('<svg') !== -1 || (head.trim().startsWith('<?xml') && head.indexOf('svg') !== -1)) return 'svg';
    return 'unknown';
  }
  const TYPE_NAMES = { gif: 'GIF', webp: 'WEBP', bmp: 'BMP', pdf: 'PDF', heic: 'HEIC', avif: 'AVIF', svg: 'SVG' };
  function typeFromNameOrMime(file) {
    const m = (file.type || '').toLowerCase();
    const ext = ((file.name || '').split('.').pop() || '').toLowerCase();
    const map = { gif: 'gif', webp: 'webp', bmp: 'bmp', pdf: 'pdf', heic: 'heic', heif: 'heic', avif: 'avif', svg: 'svg' };
    for (const k in map) if (m.indexOf(k) !== -1 || ext === k) return map[k];
    return null;
  }
  const MSG = {
    big: '파일이 너무 커요(최대 10MB).',
    dim: '이미지가 너무 커요(가로·세로 최대 8000px).',
    corrupt: '이미지를 읽을 수 없어요. 파일이 손상됐을 수 있어요.',
    unsupported: (t) => (t ? t + ' 파일은 지원하지 않아요. PNG나 JPEG를 넣어 주세요.' : '지원하지 않는 파일이에요. PNG나 JPEG를 넣어 주세요.'),
    fake: '확장자는 이미지지만 실제 PNG·JPEG 파일이 아니에요. PNG나 JPEG를 넣어 주세요.'
  };

  /** Resolve {ok, bitmap} or {ok:false, reason}. Never touches app state. */
  async function validateImageFile(file) {
    if (!file) return { ok: false, reason: MSG.unsupported() };
    if (file.size > MAX_FILE) return { ok: false, reason: MSG.big };
    let bytes;
    try { bytes = new Uint8Array(await file.slice(0, 512).arrayBuffer()); }
    catch (e) { return { ok: false, reason: MSG.corrupt }; }
    const sniffed = sniffType(bytes);
    const mime = (file.type || '').toLowerCase();
    const mimeOk = mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/jpg';
    const mimeEmpty = mime === '';
    if (sniffed !== 'png' && sniffed !== 'jpeg') {
      if (TYPE_NAMES[sniffed]) return { ok: false, reason: MSG.unsupported(TYPE_NAMES[sniffed]) };
      const claimed = typeFromNameOrMime(file);
      if (claimed) return { ok: false, reason: MSG.unsupported(TYPE_NAMES[claimed]) };
      if (mimeOk || /\.(png|jpe?g)$/i.test(file.name || '')) return { ok: false, reason: file.size === 0 ? MSG.corrupt : MSG.fake };
      return { ok: false, reason: MSG.unsupported() };
    }
    if (!mimeOk && !mimeEmpty) { // empty MIME (some OS/drag sources) is fine when magic bytes are valid
      // Real PNG/JPEG bytes but a foreign MIME (e.g. renamed to .gif): stay strict per spec.
      const claimed = typeFromNameOrMime(file);
      return { ok: false, reason: MSG.unsupported(claimed ? TYPE_NAMES[claimed] : null) };
    }
    let bitmap;
    try { bitmap = await createImageBitmap(file); }
    catch (e) { return { ok: false, reason: MSG.corrupt }; }
    if (!bitmap.width || !bitmap.height) { bitmap.close && bitmap.close(); return { ok: false, reason: MSG.corrupt }; }
    if (bitmap.width > MAX_DIM || bitmap.height > MAX_DIM) { bitmap.close && bitmap.close(); return { ok: false, reason: MSG.dim }; }
    return { ok: true, bitmap };
  }

  function validateDocV1(doc) {
    const miss = (path) => ({ ok: false, kind: 'missing', path });
    const bad = (path, reason) => ({ ok: false, kind: 'invalid', path, reason });
    const isObj = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
    if (!isObj(doc)) return bad('(최상위)', '객체가 아니에요');
    if (!('app' in doc)) return miss('app');
    if (doc.app !== 'jjal') return bad('app', '"jjal"이어야 해요');
    if (!('version' in doc)) return miss('version');
    if (doc.version !== 1) return bad('version', '1이어야 해요');
    if (!('templates' in doc)) return miss('templates');
    if (!Array.isArray(doc.templates)) return bad('templates', '배열이어야 해요');
    for (let i = 0; i < doc.templates.length; i++) {
      const r = validateTemplateV1(doc.templates[i], 'templates[' + i + ']', true);
      if (!r.ok) return r;
    }
    return { ok: true };
  }
  function validateSettingsShapeV1(t, p) {
    const miss = (k) => ({ ok: false, kind: 'missing', path: p + '.' + k });
    const bad = (k, reason) => ({ ok: false, kind: 'invalid', path: p + '.' + k, reason });
    const has = (o, k) => o[k] !== undefined && o[k] !== null;
    if (!has(t, 'ratio')) return miss('ratio');
    if (!RATIOS[t.ratio]) return bad('ratio', '1:1, 4:5, 9:16 중 하나');
    if (!has(t, 'fit')) return miss('fit');
    if (FITS.indexOf(t.fit) === -1) return bad('fit', 'cover 또는 contain');
    if (!has(t, 'background')) return miss('background');
    if (t.background !== 'transparent' && !(typeof t.background === 'string' && HEX_RE.test(t.background))) return bad('background', '#RRGGBB 또는 transparent');
    for (const k of ['imageX', 'imageY']) {
      if (has(t, k) && !(typeof t[k] === 'number' && isFinite(t[k]) && t[k] >= V1_RANGES[k][0] && t[k] <= V1_RANGES[k][1])) return bad(k, '0–100 숫자');
    }
    if (!has(t, 'texts')) return miss('texts');
    if (!Array.isArray(t.texts)) return bad('texts', '배열이어야 해요');
    if (t.texts.length !== 2) return bad('texts', '문구는 정확히 2개(top, bottom)여야 해요');
    const seen = {};
    for (let j = 0; j < 2; j++) {
      const tx = t.texts[j]; const tp = 'texts[' + j + ']';
      if (tx === null || typeof tx !== 'object' || Array.isArray(tx)) return bad(tp, '객체가 아니에요');
      const m = (k) => ({ ok: false, kind: 'missing', path: p + '.' + tp + '.' + k });
      const b = (k, reason) => ({ ok: false, kind: 'invalid', path: p + '.' + tp + '.' + k, reason });
      if (!has(tx, 'role')) return m('role');
      if (tx.role !== ROLES[j]) return b('role', j === 0 ? '"top"이어야 해요 (첫 번째는 위 문구)' : '"bottom"이어야 해요 (두 번째는 아래 문구)');
      seen[tx.role] = true;
      if (!has(tx, 'content')) return m('content');
      if (typeof tx.content !== 'string') return b('content', '문자열');
      if (cpLen(tx.content) > MAX_TEXT) return b('content', MAX_TEXT + '자 이하');
      for (const k of ['x', 'y', 'size']) {
        if (!has(tx, k)) return m(k);
        if (typeof tx[k] !== 'number' || !isFinite(tx[k]) || tx[k] < V1_RANGES[k][0] || tx[k] > V1_RANGES[k][1]) return b(k, V1_RANGES[k][0] + '–' + V1_RANGES[k][1] + ' 숫자');
      }
      if (!has(tx, 'color')) return m('color');
      if (typeof tx.color !== 'string' || !HEX_RE.test(tx.color)) return b('color', '#RRGGBB');
      if (!has(tx, 'font')) return m('font');
      if (FONTS.indexOf(tx.font) === -1) return b('font', FONTS.join(', ') + ' 중 하나');
      if (!has(tx, 'stroke')) return m('stroke');
      if (typeof tx.stroke !== 'boolean') return b('stroke', 'true 또는 false');
      if (!has(tx, 'strokeColor')) return m('strokeColor');
      if (typeof tx.strokeColor !== 'string' || !HEX_RE.test(tx.strokeColor)) return b('strokeColor', '#RRGGBB');
      for (const k of ['strokeWidth']) {
        if (!has(tx, k)) return m(k);
        if (typeof tx[k] !== 'number' || !isFinite(tx[k]) || tx[k] < V1_RANGES[k][0] || tx[k] > V1_RANGES[k][1]) return b(k, V1_RANGES[k][0] + '–' + V1_RANGES[k][1] + ' 숫자');
      }
      if (!has(tx, 'align')) return m('align');
      if (ALIGNS.indexOf(tx.align) === -1) return b('align', 'left, center, right 중 하나');
      if (!has(tx, 'boxWidth')) return m('boxWidth');
      if (typeof tx.boxWidth !== 'number' || !isFinite(tx.boxWidth) || tx.boxWidth < 30 || tx.boxWidth > 100) return b('boxWidth', '30–100 숫자');
    }
    return { ok: true };
  }
  function validateTemplateV1(t, p, needIdName) {
    if (t === null || typeof t !== 'object' || Array.isArray(t)) return { ok: false, kind: 'invalid', path: p, reason: '객체가 아니에요' };
    if (needIdName) {
      if (t.id === undefined || t.id === null || t.id === '') return { ok: false, kind: 'missing', path: p + '.id' };
      if (typeof t.id !== 'string') return { ok: false, kind: 'invalid', path: p + '.id', reason: '문자열' };
      if (t.name === undefined || t.name === null) return { ok: false, kind: 'missing', path: p + '.name' };
      if (typeof t.name !== 'string') return { ok: false, kind: 'invalid', path: p + '.name', reason: '문자열' };
      const n = cpLen(t.name);
      if (n === 0) return { ok: false, kind: 'missing', path: p + '.name' };
      if (n > 40) return { ok: false, kind: 'invalid', path: p + '.name', reason: '1–40자' };
      for (const k of ['createdAt', 'updatedAt']) {
        if (t[k] !== undefined && typeof t[k] !== 'string') return { ok: false, kind: 'invalid', path: p + '.' + k, reason: '날짜 문자열' };
      }
    }
    return validateSettingsShapeV1(t, p);
  }
  function validationMessageUnused(r) {
    return r.kind === 'missing' ? '필수 항목이 빠졌어요: ' + r.path : '항목 값이 올바르지 않아요: ' + r.path + (r.reason ? ' (' + r.reason + ')' : '');
  }


  /* ---- schema v2: first problem path, Korean message; unknown fields ignored ---- */
  function SchemaError(kind, path, reason) { this.kind = kind; this.path = path; this.reason = reason; }
  const isObj = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
  const isNum = (v) => typeof v === 'number' && isFinite(v);
  const at = (p, k) => (p ? p + '.' + k : k);
  function need(o, k, p) {
    if (!isObj(o)) throw new SchemaError('invalid', p || '(최상위)', '객체여야 해요');
    if (!(k in o) || o[k] === undefined || o[k] === null) throw new SchemaError('missing', at(p, k));
    return o[k];
  }
  function vNum(o, k, p, lo, hi) { const v = need(o, k, p); if (!isNum(v) || v < lo || v > hi) throw new SchemaError('invalid', at(p, k), lo + '–' + hi + ' 숫자'); }
  function vEnum(o, k, p, opts) { const v = need(o, k, p); if (opts.indexOf(v) === -1) throw new SchemaError('invalid', at(p, k), opts.join(', ') + ' 중 하나'); }
  function vBool(o, k, p) { if (typeof need(o, k, p) !== 'boolean') throw new SchemaError('invalid', at(p, k), 'true 또는 false'); }
  function vColor(o, k, p) { const v = need(o, k, p); if (typeof v !== 'string' || !HEX_RE.test(v)) throw new SchemaError('invalid', at(p, k), '#RRGGBB'); }
  function vStr(o, k, p, lo, hi) {
    const v = need(o, k, p);
    if (typeof v !== 'string') throw new SchemaError('invalid', at(p, k), '문자열');
    const n = cpLen(v);
    if (n < lo) throw new SchemaError('missing', at(p, k));
    if (hi && n > hi) throw new SchemaError('invalid', at(p, k), hi + '자 이하');
  }
  function vObj(o, k, p) { const v = need(o, k, p); if (!isObj(v)) throw new SchemaError('invalid', at(p, k), '객체여야 해요'); return v; }
  function vText(x, p) {
    if (!isObj(x)) throw new SchemaError('invalid', p, '객체여야 해요');
    vStr(x, 'id', p, 1); vStr(x, 'content', p, 0, MAX_TEXT);
    vNum(x, 'x', p, 0, 100); vNum(x, 'y', p, 0, 100); vEnum(x, 'anchorY', p, ANCHORS);
    vNum(x, 'width', p, TR.width[0], TR.width[1]); vNum(x, 'rotation', p, -180, 180);
    vEnum(x, 'font', p, FONTS); vNum(x, 'size', p, 16, 200); vColor(x, 'color', p);
    vNum(x, 'opacity', p, 0, 100); vNum(x, 'letterSpacing', p, -10, 40); vNum(x, 'lineHeight', p, 0.8, 2);
    vEnum(x, 'align', p, ALIGNS);
    let o = vObj(x, 'stroke', p), q = at(p, 'stroke'); vBool(o, 'on', q); vColor(o, 'color', q); vNum(o, 'width', q, 0, 30);
    o = vObj(x, 'shadow', p); q = at(p, 'shadow'); vBool(o, 'on', q); vColor(o, 'color', q); vNum(o, 'blur', q, 0, 40); vNum(o, 'x', q, -50, 50); vNum(o, 'y', q, -50, 50);
    o = vObj(x, 'bg', p); q = at(p, 'bg'); vBool(o, 'on', q); vColor(o, 'color', q); vNum(o, 'opacity', q, 0, 100); vNum(o, 'padding', q, 0, 80); vNum(o, 'radius', q, 0, 80);
    vBool(x, 'hidden', p); vBool(x, 'locked', p);
  }
  /** Settings part of a template (also the draft). */
  function vSettings(t, p) {
    vEnum(t, 'ratio', p, Object.keys(RATIOS)); vEnum(t, 'fit', p, FITS);
    const bg = need(t, 'background', p);
    if (bg !== 'transparent' && !(typeof bg === 'string' && HEX_RE.test(bg))) throw new SchemaError('invalid', at(p, 'background'), '#RRGGBB 또는 transparent');
    const im = vObj(t, 'image', p), q = at(p, 'image');
    vNum(im, 'x', q, 0, 100); vNum(im, 'y', q, 0, 100); vNum(im, 'zoom', q, 50, 300); vEnum(im, 'rotate', q, ROTATIONS);
    vBool(im, 'flipX', q); vBool(im, 'flipY', q);
    ['brightness', 'contrast', 'saturation'].forEach((k) => vNum(im, k, q, -100, 100));
    vNum(im, 'blur', q, 0, 20);
    const texts = need(t, 'texts', p), tq = at(p, 'texts');
    if (!Array.isArray(texts) || texts.length > MAX_TEXTS) throw new SchemaError('invalid', tq, '0–10개 배열이어야 해요');
    const seen = new Set();
    texts.forEach((x, i) => {
      vText(x, tq + '[' + i + ']');
      if (seen.has(x.id)) throw new SchemaError('invalid', tq + '[' + i + '].id', '같은 템플릿 안에서 id가 겹쳐요');
      seen.add(x.id);
    });
  }
  function vTemplate(t, p) {
    if (!isObj(t)) throw new SchemaError('invalid', p, '객체여야 해요');
    vStr(t, 'id', p, 1);
    vStr(t, 'name', p, 1, 40);
    vSettings(t, p);
    ['createdAt', 'updatedAt'].forEach((k) => {
      if (k in t && (typeof t[k] !== 'string' || isNaN(Date.parse(t[k])))) throw new SchemaError('invalid', at(p, k), 'ISO 날짜 문자열');
    });
  }
  /**
   * Validate a whole templates file (v2, or v1 which is migrated). Nothing is saved here.
   * Returns { ok:true, templates:[v2…], migrated:bool } or { ok:false, kind, path, reason }.
   */
  function validateDoc(doc) {
    try {
      if (!isObj(doc)) throw new SchemaError('invalid', '(최상위)', '객체여야 해요');
      vEnum(doc, 'app', '', ['jjal']);
      const ver = need(doc, 'version', '');
      if (ver !== 1 && ver !== 2) throw new SchemaError('invalid', 'version', '1 또는 2');
      if (ver === 1) {
        const r = validateDocV1(doc);
        if (!r.ok) return r;
        const ids = new Set();
        for (let i = 0; i < doc.templates.length; i++) {
          if (ids.has(doc.templates[i].id)) return { ok: false, kind: 'invalid', path: 'templates[' + i + '].id', reason: '파일 안에서 id가 겹쳐요' };
          ids.add(doc.templates[i].id);
        }
        return { ok: true, templates: doc.templates.map(migrateV1Template), migrated: true };
      }
      const ts = need(doc, 'templates', '');
      if (!Array.isArray(ts)) throw new SchemaError('invalid', 'templates', '배열이어야 해요');
      const ids = new Set();
      ts.forEach((t, i) => {
        vTemplate(t, 'templates[' + i + ']');
        if (ids.has(t.id)) throw new SchemaError('invalid', 'templates[' + i + '].id', '파일 안에서 id가 겹쳐요');
        ids.add(t.id);
      });
      return { ok: true, templates: ts.map(cleanTemplate), migrated: false };
    } catch (e) {
      if (e instanceof SchemaError) return { ok: false, kind: e.kind, path: e.path, reason: e.reason };
      throw e;
    }
  }
  function validationMessage(r) {
    return r.kind === 'missing' ? '필수 항목이 빠졌어요: ' + r.path : '항목 값이 올바르지 않아요: ' + r.path + (r.reason ? ' (' + r.reason + ')' : '');
  }
  const pick = (o, keys) => keys.reduce((a, k) => { a[k] = o[k]; return a; }, {});
  /** Copy only known fields (unknown ones are dropped). Input must be validated. */
  function cleanText(x) {
    return Object.assign(pick(x, ['id', 'content', 'x', 'y', 'anchorY', 'width', 'rotation', 'font', 'size', 'opacity', 'letterSpacing', 'lineHeight', 'align', 'hidden', 'locked']), {
      color: x.color.toUpperCase(),
      stroke: { on: x.stroke.on, color: x.stroke.color.toUpperCase(), width: x.stroke.width },
      shadow: { on: x.shadow.on, color: x.shadow.color.toUpperCase(), blur: x.shadow.blur, x: x.shadow.x, y: x.shadow.y },
      bg: { on: x.bg.on, color: x.bg.color.toUpperCase(), opacity: x.bg.opacity, padding: x.bg.padding, radius: x.bg.radius }
    });
  }
  function cleanSettings(t) {
    return {
      ratio: t.ratio, fit: t.fit, background: t.background === 'transparent' ? 'transparent' : t.background.toUpperCase(),
      image: pick(t.image, ['x', 'y', 'zoom', 'rotate', 'flipX', 'flipY', 'brightness', 'contrast', 'saturation', 'blur']),
      texts: t.texts.map(cleanText)
    };
  }
  function cleanTemplate(t) {
    return Object.assign({ id: t.id, name: String(t.name).trim() || String(t.name) }, cleanSettings(t), pick(t, ['createdAt', 'updatedAt']));
  }
  /** v1 (two fixed texts) → v2: same x/y with anchorY 'center' (v1 positions were box centres), new fields get defaults. */
  function migrateV1Template(t) {
    const taken = new Set();
    const texts = ROLES.map((role) => {
      const s = t.texts.find((x) => x.role === role);
      const n = newText({
        content: String(s.content), x: s.x, y: s.y, anchorY: 'center', width: s.boxWidth, // v1 y = box centre → keep it exactly
        font: s.font, size: s.size,
        color: s.color.toUpperCase(), align: s.align,
        stroke: { on: s.stroke, color: s.strokeColor.toUpperCase(), width: s.strokeWidth }
      }, taken);
      taken.add(n.id);
      return n;
    });
    const out = {
      ratio: t.ratio, fit: t.fit, background: t.background === 'transparent' ? 'transparent' : t.background.toUpperCase(),
      image: Object.assign(defaultImage(), { x: typeof t.imageX === 'number' ? t.imageX : 50, y: typeof t.imageY === 'number' ? t.imageY : 50 }),
      texts
    };
    if (t.id !== undefined) Object.assign(out, { id: t.id, name: String(t.name).trim() || String(t.name) }, pick(t, ['createdAt', 'updatedAt']));
    return out;
  }
  /** Editor state ⇄ schema settings (background ⇄ background + transparent flag). */
  function stateToSchema(s) {
    return { ratio: s.ratio, fit: s.fit, background: s.transparent ? 'transparent' : s.background.toUpperCase(), image: clone(s.image), texts: clone(s.texts) };
  }
  function schemaToState(t, base) {
    const c = cleanSettings(t);
    const transparent = c.background === 'transparent';
    return { ratio: c.ratio, fit: c.fit, transparent, background: transparent ? ((base && base.background) || '#FFFFFF') : c.background, image: c.image, texts: c.texts };
  }

  /* =====================================================================
   * 3. Storage (draft + templates), with v1 → v2 migration
   * =================================================================== */
  const storage = {
    get(key) { try { return localStorage.getItem(key); } catch (e) { return null; } },
    set(key, val) {
      try { localStorage.setItem(key, val); return true; }
      catch (e) { notify('브라우저 저장 공간에 저장하지 못했어요. 저장 공간이 꽉 찼거나 막혀 있을 수 있어요.', 'error'); return false; }
    }
  };
  let draftTimer = 0;
  function saveDraftSoon() { clearTimeout(draftTimer); draftTimer = setTimeout(saveDraft, 250); }
  function saveDraft() {
    clearTimeout(draftTimer);
    storage.set(DRAFT_KEY, JSON.stringify({ v: 2, settings: stateToSchema(state), bg: state.background, selected: ui.selected, savedAt: new Date().toISOString() }));
  }
  /** {settings, selected} | null | {corrupt:true} */
  function loadDraft() {
    const raw = storage.get(DRAFT_KEY);
    if (raw !== null) {
      try {
        const d = JSON.parse(raw);
        if (!d || d.v !== 2 || !d.settings) throw new Error('shape');
        vSettings(d.settings, 'settings');
        return { settings: schemaToState(d.settings, { background: HEX_RE.test(d.bg) ? d.bg : '#FFFFFF' }), selected: d.selected };
      } catch (e) { return { corrupt: true }; }
    }
    const old = storage.get(OLD_DRAFT_KEY);
    if (old === null) return null;
    try {
      const d = JSON.parse(old);
      if (!d || d.v !== 1 || !d.settings) throw new Error('shape');
      const r = validateTemplateV1(d.settings, 'settings', false);
      if (!r.ok) throw new Error(r.path);
      return { settings: schemaToState(migrateV1Template(d.settings), { background: HEX_RE.test(d.bg) ? d.bg : '#FFFFFF' }), selected: null };
    } catch (e) { return { corrupt: true }; }
  }

  let templates = [];
  /**
   * Load stored templates ONE BY ONE: a single bad entry is skipped (and counted) instead of dropping the list.
   * Whenever something can't be read, the raw value is kept in a backup key before storage is rewritten.
   * Returns {list, corrupt, skipped, migrated}.
   */
  function loadTemplates() {
    let raw = storage.get(TPL_KEY), key = TPL_KEY;
    if (raw === null) { raw = storage.get(OLD_TPL_KEY); key = OLD_TPL_KEY; }
    if (raw === null) return { list: [], corrupt: false, skipped: 0 };
    const backup = () => storage.set(key + '-corrupt-backup', raw);
    let doc = null;
    try { doc = JSON.parse(raw); } catch (e) { doc = null; }
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.templates)) { backup(); return { list: [], corrupt: true, skipped: 0 }; }
    const v1 = key === OLD_TPL_KEY || doc.version === 1;
    const ids = new Set(), list = [], now = new Date().toISOString();
    let skipped = 0;
    doc.templates.forEach((t, i) => {
      try {
        let clean;
        if (v1) {
          const r = validateTemplateV1(t, 'templates[' + i + ']', true);
          if (!r.ok) throw new Error(r.path);
          clean = migrateV1Template(t);
        } else { vTemplate(t, 'templates[' + i + ']'); clean = cleanTemplate(t); }
        if (ids.has(clean.id)) clean.id = newId(ids); else ids.add(clean.id);
        clean.createdAt = clean.createdAt || now;
        clean.updatedAt = clean.updatedAt || clean.createdAt;
        list.push(clean);
      } catch (e) { skipped++; }
    });
    if (skipped) backup();
    if (key === OLD_TPL_KEY || skipped) storage.set(TPL_KEY, JSON.stringify({ app: 'jjal', version: 2, templates: list }));
    return { list, corrupt: false, skipped, migrated: key === OLD_TPL_KEY };
  }
  function saveTemplates() { return storage.set(TPL_KEY, JSON.stringify(templatesDoc())); }
  function templatesDoc() { return { app: 'jjal', version: 2, templates: templates.map(clone) }; }
  function newId(taken) {
    let id;
    do { id = 't_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6).padEnd(4, '0'); } while (taken.has(id));
    taken.add(id);
    return id;
  }
  /** Imported templates: give a new id when it collides with an existing one (never overwrite). */
  function normalizeTemplates(list, existing) {
    const taken = new Set(existing.map((t) => t.id));
    const now = new Date().toISOString();
    let renamed = 0;
    const out = list.map((t) => {
      let id = t.id;
      if (taken.has(id)) { id = newId(taken); renamed++; } else taken.add(id);
      const okDate = (d) => typeof d === 'string' && !isNaN(Date.parse(d));
      return Object.assign({}, t, { id,
        createdAt: okDate(t.createdAt) ? t.createdAt : now,
        updatedAt: okDate(t.updatedAt) ? t.updatedAt : (okDate(t.createdAt) ? t.createdAt : now) });
    });
    out.renamed = renamed;
    return out;
  }

  /* =====================================================================
   * 4. Render — single source of truth for preview AND export
   * =================================================================== */
  function fontStack(family) {
    return '"' + family + '", "Pretendard Variable", "Pretendard", "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", "Noto Sans CJK KR", "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
  }
  /** Same language on every context so font fallback (and therefore measuring) is identical. */
  function prepContext(ctx) {
    if ('lang' in ctx) { try { ctx.lang = 'ko'; } catch (e) { /* older browsers */ } }
    return ctx;
  }
  /** Hidden canvases attached to the document (lang="ko"): text never gets drawn on a detached canvas. */
  function attachedCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h; c.lang = 'ko';
    c.setAttribute('aria-hidden', 'true');
    c.style.cssText = 'position:fixed;left:-10000px;top:0;width:10px;height:10px;visibility:hidden;pointer-events:none';
    document.body.appendChild(c);
    return c;
  }
  /*
   * Fresh contexts per render pass: Chrome keeps a per-context text-shaping cache, so a long-lived context can
   * measure (e.g. a space next to Hangul) differently from a new one. Every pass therefore draws on brand-new
   * attached canvases; the visible preview canvas only receives a bitmap copy. Export uses the very same path.
   */
  let passLayers = null; // name → canvas, only alive during one render pass
  function layerCtx(name, w, h) {
    let cv = passLayers[name];
    if (!cv) cv = passLayers[name] = attachedCanvas(w, h);
    const c = prepContext(cv.getContext('2d'));
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalAlpha = 1;
    c.clearRect(0, 0, w, h);
    return c;
  }
  /** Render onto a new canvas (caller removes it). quality: 'full' | 'draft' (draft only while dragging image sliders). */
  function renderFresh(s, image, W, H, quality) {
    const cv = attachedCanvas(W, H);
    const c = prepContext(cv.getContext('2d'));
    const info = render(c, s, image, W, H, quality);
    return { canvas: cv, info };
  }

  /* ---- image adjustments: own pixel processing (no canvas filter property), cached, identical for preview + export ---- */
  const WORK = { full: 1920, draft: 640 };       // processing size (longest side) — never above the output size
  const imgWork = { src: null, data: {} };        // downscaled source pixels per quality
  const imgAdjusted = new Map();                  // key → processed canvas (LRU), so undo/redo is instant
  const needsAdjust = (im) => !!(im.brightness || im.contrast || im.saturation || im.blur);
  function workData(image, quality) {
    if (imgWork.src !== image) { imgWork.src = image; imgWork.data = {}; imgAdjusted.clear(); }
    if (imgWork.data[quality]) return imgWork.data[quality];
    const sc = Math.min(1, WORK[quality] / Math.max(image.width, image.height));
    const w = Math.max(1, Math.round(image.width * sc)), h = Math.max(1, Math.round(image.height * sc));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
    x.drawImage(image, 0, 0, w, h);
    return (imgWork.data[quality] = x.getImageData(0, 0, w, h));
  }
  function adjustedImage(image, im, quality) {
    if (!image || !needsAdjust(im)) return image;
    quality = quality === 'draft' ? 'draft' : 'full';
    const src = workData(image, quality);
    const key = quality + '|' + [im.brightness, im.contrast, im.saturation, im.blur].join(',');
    if (imgAdjusted.has(key)) { const c = imgAdjusted.get(key); imgAdjusted.delete(key); imgAdjusted.set(key, c); return c; }
    const c = processImage(src, im);
    imgAdjusted.set(key, c);
    while (imgAdjusted.size > 10) imgAdjusted.delete(imgAdjusted.keys().next().value);
    return c;
  }
  function processImage(src, im) {
    const w = src.width, h = src.height;
    const out = new ImageData(new Uint8ClampedArray(src.data), w, h), d = out.data;
    // brightness + contrast as one lookup table per channel value
    const b = im.brightness / 100, cv = im.contrast * 2.55;
    const cf = (259 * (cv + 255)) / (255 * (259 - cv));
    const lut = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) {
      const o = b >= 0 ? v + (255 - v) * b : v * (1 + b);
      lut[v] = cf * (o - 128) + 128;
    }
    const sat = 1 + im.saturation / 100;
    const n = d.length;
    if (sat === 1) {
      for (let i = 0; i < n; i += 4) { d[i] = lut[d[i]]; d[i + 1] = lut[d[i + 1]]; d[i + 2] = lut[d[i + 2]]; }
    } else {
      for (let i = 0; i < n; i += 4) {
        const r = lut[d[i]], g = lut[d[i + 1]], bl = lut[d[i + 2]];
        const gray = 0.2126 * r + 0.7152 * g + 0.0722 * bl;
        d[i] = gray + (r - gray) * sat; d[i + 1] = gray + (g - gray) * sat; d[i + 2] = gray + (bl - gray) * sat;
      }
    }
    if (im.blur > 0) boxBlur(d, w, h, Math.max(1, Math.round(im.blur * Math.max(w, h) / 1080)));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').putImageData(out, 0, 0);
    return c;
  }
  /** Deterministic blur: 3 passes of a separable box blur on premultiplied planar channels (≈ gaussian). */
  function boxBlur(d, w, h, r) {
    const n = w * h;
    r = Math.min(r, Math.max(1, Math.floor(Math.min(w, h) / 2) - 1));
    const planes = [new Float32Array(n), new Float32Array(n), new Float32Array(n), new Float32Array(n)];
    const [P0, P1, P2, PA] = planes;
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const a = d[j + 3], k = a / 255;
      P0[i] = d[j] * k; P1[i] = d[j + 1] * k; P2[i] = d[j + 2] * k; PA[i] = a;
    }
    const tmp = new Float32Array(n);
    const inv = 1 / (2 * r + 1);
    const hpass = (src, dst) => {
      const last = w - 1;
      for (let y = 0, off = 0; y < h; y++, off += w) {
        let sum = src[off] * (r + 1);
        for (let k = 1; k <= r; k++) sum += src[off + (k < last ? k : last)];
        for (let x = 0; x < w; x++) {
          dst[off + x] = sum * inv;
          const add = x + r + 1, rem = x - r;
          sum += src[off + (add < last ? add : last)] - src[off + (rem > 0 ? rem : 0)];
        }
      }
    };
    // vertical pass walks rows (cache-friendly) with one running sum per column
    const col = new Float32Array(w);
    const vpass = (src, dst) => {
      const last = h - 1;
      for (let x = 0; x < w; x++) col[x] = src[x] * (r + 1);
      for (let k = 1; k <= r; k++) { const row = (k < last ? k : last) * w; for (let x = 0; x < w; x++) col[x] += src[row + x]; }
      for (let y = 0, off = 0; y < h; y++, off += w) {
        const add = y + r + 1, rem = y - r;
        const ar = (add < last ? add : last) * w, rr = (rem > 0 ? rem : 0) * w;
        for (let x = 0; x < w; x++) { dst[off + x] = col[x] * inv; col[x] += src[ar + x] - src[rr + x]; }
      }
    };
    for (const P of planes) for (let p = 0; p < 3; p++) { hpass(P, tmp); vpass(tmp, P); }
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const a = PA[i], k = a > 0 ? 255 / a : 0;
      d[j] = P0[i] * k; d[j + 1] = P1[i] * k; d[j + 2] = P2[i] * k; d[j + 3] = a;
    }
  }

  /**
   * Draw settings `s` + `image` onto ctx at outW×outH (output pixels).
   * Returns per-text layout info (array in z-order; `.image` = drawn image rect).
   */
  function render(ctx, s, image, outW, outH, quality) {
    const ownPass = !passLayers;
    if (ownPass) passLayers = {};
    try {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, outW, outH);
    if (!s.transparent) { ctx.fillStyle = s.background; ctx.fillRect(0, 0, outW, outH); }
    let rect = null;
    if (image) {
      const im = s.image;
      const src = adjustedImage(image, im, quality);
      const swap = im.rotate % 180 !== 0;
      const iw = swap ? image.height : image.width, ih = swap ? image.width : image.height;
      const base = s.fit === 'cover' ? Math.max(outW / iw, outH / ih) : Math.min(outW / iw, outH / ih);
      const scale = base * im.zoom / 100;
      const dw = iw * scale, dh = ih * scale;
      const dx = (outW - dw) * (im.x / 100), dy = (outH - dh) * (im.y / 100);
      ctx.save();
      ctx.translate(dx + dw / 2, dy + dh / 2);
      ctx.rotate(im.rotate * Math.PI / 180);
      ctx.scale(im.flipX ? -1 : 1, im.flipY ? -1 : 1);
      const w = swap ? dh : dw, h = swap ? dw : dh;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(src, -w / 2, -h / 2, w, h);
      ctx.restore();
      rect = { x: dx, y: dy, w: dw, h: dh };
    }
    const info = s.texts.map((t) => {
      const lay = layoutText(ctx, t, outW, outH);
      if (!t.hidden && lay.lines.length) {
        if (t.opacity < 100) {
          const sc = layerCtx('alpha', outW, outH);
          drawTextBox(sc, t, lay);
          ctx.globalAlpha = t.opacity / 100;
          ctx.drawImage(sc.canvas, 0, 0);
          ctx.globalAlpha = 1;
        } else drawTextBox(ctx, t, lay);
      }
      return lay;
    });
    info.image = rect;
    ctx.restore();
    return info;
    } finally {
      if (ownPass) { Object.keys(passLayers).forEach((k) => passLayers[k].remove()); passLayers = null; }
    }
  }
  function rgba(hex, a) {
    const n = parseInt(hex.slice(1), 16);
    return 'rgba(' + (n >> 16) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
  }
  function roundRectPath(c, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    c.beginPath();
    c.moveTo(x + r, y); c.lineTo(x + w - r, y); c.arcTo(x + w, y, x + w, y + r, r);
    c.lineTo(x + w, y + h - r); c.arcTo(x + w, y + h, x + w - r, y + h, r);
    c.lineTo(x + r, y + h); c.arcTo(x, y + h, x, y + h - r, r);
    c.lineTo(x, y + r); c.arcTo(x, y, x + r, y, r);
    c.closePath();
  }
  function drawTextBox(c, t, lay) {
    if (!t.shadow.on) { drawBoxContent(c, t, lay); return; }
    // Draw the box on its own layer, then composite it once with the shadow (no double shadows of stroke + fill).
    const L = layerCtx('shadow', lay.W, lay.H);
    drawBoxContent(L, t, lay);
    c.save();
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.shadowColor = t.shadow.color; c.shadowBlur = t.shadow.blur; c.shadowOffsetX = t.shadow.x; c.shadowOffsetY = t.shadow.y;
    c.drawImage(L.canvas, 0, 0);
    c.restore();
  }
  function drawBoxContent(c, t, lay) {
    c.save();
    c.translate(lay.cx, lay.cy);
    c.rotate(lay.rot);
    if (t.bg.on) {
      const b = lay.bgRect;
      c.fillStyle = rgba(t.bg.color, t.bg.opacity / 100);
      roundRectPath(c, b.x, b.y, b.w, b.h, t.bg.radius);
      c.fill();
    }
    c.font = lay.font;
    c.textBaseline = 'middle';
    c.lineJoin = 'round';
    c.miterLimit = 2;
    const ax = t.align === 'left' ? -lay.boxW / 2 : t.align === 'right' ? lay.boxW / 2 : 0;
    const y0 = -lay.blockH / 2;
    if (t.stroke.on && t.stroke.width > 0) {
      c.strokeStyle = t.stroke.color; c.lineWidth = t.stroke.width * 2;
      lay.lines.forEach((line, i) => drawLine(c, line, ax, y0 + lay.lh * (i + 0.5), t.align, lay.ls, 'stroke'));
    }
    c.fillStyle = t.color;
    lay.lines.forEach((line, i) => drawLine(c, line, ax, y0 + lay.lh * (i + 0.5), t.align, lay.ls, 'fill'));
    c.restore();
  }
  /** Letter spacing is drawn manually (per grapheme) so it looks the same in every browser. */
  function drawLine(c, line, ax, y, align, ls, mode) {
    if (!line.text) return;
    if (!ls) {
      c.textAlign = align;
      if (mode === 'stroke') c.strokeText(line.text, ax, y); else c.fillText(line.text, ax, y);
      return;
    }
    c.textAlign = 'left';
    const x0 = align === 'left' ? ax : align === 'right' ? ax - line.w : ax - line.w / 2;
    let prefix = '';
    graphemes(line.text).forEach((g, i) => {
      const x = x0 + (prefix ? c.measureText(prefix).width : 0) + ls * i;
      if (mode === 'stroke') c.strokeText(g, x, y); else c.fillText(g, x, y);
      prefix += g;
    });
  }

  /* =====================================================================
   * 5. Text layout — width-based wrapping, grapheme-safe
   * =================================================================== */
  const segmenter = (typeof Intl !== 'undefined' && Intl.Segmenter) ? new Intl.Segmenter('ko', { granularity: 'grapheme' }) : null;
  function graphemes(str) {
    if (segmenter) return Array.from(segmenter.segment(str), (s) => s.segment);
    // Fallback: code points, keeping ZWJ sequences, variation selectors, skin tones and combining marks attached.
    const cps = Array.from(str); const out = [];
    for (let i = 0; i < cps.length; i++) {
      const c = cps[i]; const code = c.codePointAt(0);
      const attach = out.length && (code === 0x200D || (code >= 0xFE00 && code <= 0xFE0F) || (code >= 0x1F3FB && code <= 0x1F3FF) || (code >= 0x0300 && code <= 0x036F) || out[out.length - 1].endsWith('‍'));
      if (attach) out[out.length - 1] += c; else out.push(c);
    }
    return out;
  }
  /** Break units: one grapheme each, except runs of Latin letters/digits stay together (preferred, not required). */
  function breakUnits(word) {
    const out = [];
    let latinTail = false;
    for (const g of graphemes(word)) {
      const latin = /^[A-Za-z0-9À-ɏ'’-]+$/.test(g);
      if (latin && latinTail) out[out.length - 1] += g; else out.push(g);
      latinTail = latin;
    }
    return out;
  }


  /**
   * Wrap `t.content` into lines that fit the box width:
   * 1) explicit newlines, 2) spaces, 3) a word that still doesn't fit breaks at Hangul/emoji graphemes,
   * keeping English runs together when they fit, 4) an English run wider than the box breaks per character.
   * Nothing is ever dropped. Geometry is returned in "local" coordinates around the pivot (box centre),
   * plus an axis-aligned `bbox` of everything drawn (stroke + background) for overflow checks.
   */
  function layoutText(ctx, t, W, H) {
    const font = t.size + 'px ' + fontStack(t.font);
    const lh = t.size * t.lineHeight;
    const ls = t.letterSpacing || 0;
    const boxW = W * t.width / 100;
    const res = { id: t.id, W, H, font, lh, ls, boxW, lines: [], cx: 0, cy: 0, rot: t.rotation * Math.PI / 180, blockH: lh, empty: true,
      frame: null, bgRect: null, ink: null, bbox: null, overflow: false, tokenOverflow: false, hidden: !!t.hidden, locked: !!t.locked };
    const content = (t.content || '').replace(/\r\n?/g, '\n');
    ctx.save();
    ctx.font = font;
    const mw = (s) => ctx.measureText(s).width;
    // letter spacing adds ls between graphemes; glyph advances come from whole-string measures (keeps kerning, same on every canvas)
    const measure = (s) => (ls ? mw(s) + ls * Math.max(0, graphemes(s).length - 1) : mw(s));
    const lines = [];
    if (content.trim()) {
      content.split('\n').forEach((para) => {
        if (para.trim() === '') { lines.push({ text: '', w: 0 }); return; }
        const words = para.split(/( +)/).filter((w) => w !== '');
        let cur = '';
        const push = () => { const tx = cur.replace(/ +$/, ''); lines.push({ text: tx, w: measure(tx) }); cur = ''; };
        for (const word of words) {
          if (/^ +$/.test(word)) { if (cur) cur += word; continue; }
          if (measure(cur + word) <= boxW) { cur += word; continue; }
          if (cur.trim()) push(); else cur = '';
          if (measure(word) <= boxW) { cur = word; continue; }
          for (const unit of breakUnits(word)) {
            const pieces = measure(unit) > boxW ? graphemes(unit) : [unit];
            for (const g of pieces) {
              if (cur && measure(cur + g) > boxW) push();
              cur += g;
              if (measure(cur) > boxW) res.tokenOverflow = true; // a single glyph wider than the box
            }
          }
        }
        if (cur.trim()) push();
      });
    }
    ctx.restore();
    res.lines = lines;
    res.empty = lines.length === 0;
    const blockH = (lines.length || 1) * lh;
    res.blockH = blockH;
    const cx = W * t.x / 100, ey = H * t.y / 100;
    res.cx = cx;
    res.cy = t.anchorY === 'top' ? ey + blockH / 2 : t.anchorY === 'bottom' ? ey - blockH / 2 : ey;
    const maxW = lines.length ? Math.max.apply(null, lines.map((l) => l.w)) : boxW;
    const left = t.align === 'left' ? -boxW / 2 : t.align === 'right' ? boxW / 2 - maxW : -maxW / 2;
    const textRect = { x: left, y: -blockH / 2, w: maxW, h: blockH };
    const pad = t.bg.padding;
    res.bgRect = { x: textRect.x - pad, y: textRect.y - pad, w: textRect.w + pad * 2, h: textRect.h + pad * 2 };
    const sw = t.stroke.on ? t.stroke.width : 0;
    let ink = { x: textRect.x - sw, y: textRect.y - sw, w: textRect.w + sw * 2, h: textRect.h + sw * 2 };
    if (t.bg.on) ink = union(ink, res.bgRect);
    res.ink = ink;
    // the selection/hit frame: the whole wrapping box (like a design tool), plus the background box
    let frame = { x: -boxW / 2, y: -blockH / 2, w: boxW, h: blockH };
    frame = union(frame, ink);
    res.frame = frame;
    res.bbox = rotatedBounds(ink, cx, res.cy, res.rot);
    res.frameBounds = rotatedBounds(frame, cx, res.cy, res.rot);
    const eps = 0.5, b = res.bbox;
    res.overflow = !res.empty && (res.tokenOverflow || maxW > boxW + eps || b.x < -eps || b.y < -eps || b.x + b.w > W + eps || b.y + b.h > H + eps);
    return res;
  }
  function union(a, b) {
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
  }
  function rotatedBounds(r, cx, cy, rot) {
    const cs = Math.cos(rot), sn = Math.sin(rot);
    const pts = [[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]].map(([x, y]) => [cx + x * cs - y * sn, cy + x * sn + y * cs]);
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const x0 = Math.min.apply(null, xs), y0 = Math.min.apply(null, ys);
    return { x: x0, y: y0, w: Math.max.apply(null, xs) - x0, h: Math.max.apply(null, ys) - y0 };
  }
  /** Is canvas point p inside the (rotated) frame of layout l? */
  function hitFrame(l, p, slop) {
    const cs = Math.cos(-l.rot), sn = Math.sin(-l.rot);
    const dx = p.x - l.cx, dy = p.y - l.cy;
    const lx = dx * cs - dy * sn, ly = dx * sn + dy * cs;
    const f = l.frame;
    return lx >= f.x - slop && lx <= f.x + f.w + slop && ly >= f.y - slop && ly <= f.y + f.h + slop;
  }

  /* Fonts: await the families in use before export / on font change. */
  async function ensureFonts(s, timeoutMs) {
    if (!document.fonts || !document.fonts.load) return;
    const jobs = s.texts.filter((t) => t.content.trim() && !t.hidden).map((t) => {
      const p = document.fonts.load(t.size + 'px "' + t.font + '"', t.content).catch(() => []);
      const timeout = new Promise((r) => setTimeout(r, timeoutMs || 3000));
      return Promise.race([p, timeout]);
    });
    await Promise.all(jobs);
  }


  /* =====================================================================
   * 6. UI bindings
   * =================================================================== */
  const $ = (id) => document.getElementById(id);
  const canvas = $('preview');
  const ctx = prepContext(canvas.getContext('2d'));
  const stage = $('stage');
  const coarse = window.matchMedia ? window.matchMedia('(pointer: coarse)').matches : false;
  const isText = (sel) => typeof sel === 'string' && sel !== 'image';
  const curT = (s) => textById(ui.textId, s);

  /* ---- status (inside the canvas area, bottom) ---- */
  let statusTimer = 0;
  let statusAction = null;
  function notify(text, kind, action) {
    const el = $('status');
    clearTimeout(statusTimer);
    $('status-text').textContent = text;
    el.classList.toggle('is-error', kind === 'error');
    el.setAttribute('aria-live', kind === 'error' ? 'assertive' : 'polite');
    statusAction = action || null;
    const ab = $('status-action');
    ab.hidden = !action;
    if (action) ab.textContent = action.label;
    el.hidden = false;
    if (kind !== 'error') statusTimer = setTimeout(() => { el.hidden = true; }, action ? 7000 : 4000);
  }
  function clearError() { const el = $('status'); if (el.classList.contains('is-error')) el.hidden = true; }
  $('status-close').addEventListener('click', () => { $('status').hidden = true; });
  $('status-action').addEventListener('click', () => { const a = statusAction; $('status').hidden = true; if (a) a.fn(); });

  /* ---- preview ---- */
  function outSize() { return RATIOS[state.ratio]; }
  function renderPreview() {
    cancelAnimationFrame(rafId); rafId = 0;
    const [W, H] = outSize();
    if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; prepContext(ctx); fitCanvas(); }
    const r = renderFresh(state, ui.image, W, H, ui.adjustDraft ? 'draft' : 'full');
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'copy';  // exact bitmap copy incl. transparency
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(r.canvas, 0, 0);
    ctx.restore();
    r.canvas.remove();
    ui.layout = r.info;
    updateOverlay();
  }
  let rafId = 0;
  /** Heavy changes (image adjustments) render on the next frame, coalescing slider events. */
  function scheduleRender() { if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; renderPreview(); }); }
  function fitCanvas() {
    const [W, H] = outSize();
    const narrow = window.matchMedia('(max-width: 900px)').matches;
    const availW = stage.clientWidth;
    const availH = narrow ? Math.min(window.innerHeight * 0.62, availW * 1.6) : stage.clientHeight;
    if (!availW || !availH) return;
    const scale = Math.min(availW / W, availH / H);
    canvas.style.width = Math.floor(W * scale) + 'px';
    canvas.style.height = Math.floor(H * scale) + 'px';
    updateOverlay();
  }
  window.addEventListener('resize', fitCanvas);
  if (window.ResizeObserver) new ResizeObserver(fitCanvas).observe(stage);
  const kScale = () => canvas.clientWidth / outSize()[0];

  /** Position an overlay element on a (rotated) local rect around the layout pivot. */
  function placeRotated(el, lay, rect, pad, k) {
    const x = (lay.cx + rect.x) * k - pad, y = (lay.cy + rect.y) * k - pad;
    el.style.left = x + 'px'; el.style.top = y + 'px';
    el.style.width = (rect.w * k + pad * 2) + 'px'; el.style.height = (rect.h * k + pad * 2) + 'px';
    el.style.transformOrigin = (lay.cx * k - x) + 'px ' + (lay.cy * k - y) + 'px';
    el.style.transform = 'rotate(' + lay.rot + 'rad)';
  }
  function updateOverlay() {
    const [W, H] = outSize();
    const k = kScale();
    const sel = ui.selected;
    // ghost placeholders for empty, visible boxes — DOM only, never drawn on the canvas/export
    const gh = $('ghosts');
    const wanted = state.texts.map((t, i) => ({ t, l: ui.layout[i] })).filter((o) => o.l && o.l.empty && !o.t.hidden);
    while (gh.children.length > wanted.length) gh.lastChild.remove();
    while (gh.children.length < wanted.length) { const g = document.createElement('div'); g.className = 'ghost'; g.innerHTML = '<span>텍스트 입력</span>'; gh.appendChild(g); }
    wanted.forEach((o, i) => {
      const g = gh.children[i];
      g.dataset.id = o.t.id;
      g.classList.toggle('is-selected', sel === o.t.id);
      g.classList.toggle('is-hover', ui.hoverId === o.t.id);
      placeRotated(g, o.l, o.l.frame, 0, k);
    });
    // selection frame with width + rotate handles
    const frame = $('sel-frame');
    const li = isText(sel) ? textIndex(sel) : -1;
    const lay = li >= 0 ? ui.layout[li] : null;
    if (lay && !state.texts[li].hidden) {
      frame.hidden = false;
      placeRotated(frame, lay, lay.frame, 6, k);
      frame.classList.toggle('is-locked', state.texts[li].locked);
      frame.classList.toggle('rot-below', (lay.cy + lay.frame.y) * k < 44 && Math.abs(lay.rot) < 0.5);
    } else frame.hidden = true;
    const si = $('sel-image');
    if (sel === 'image' && ui.layout.image) {
      const r = ui.layout.image;
      const x0 = Math.max(0, r.x), y0 = Math.max(0, r.y), x1 = Math.min(W, r.x + r.w), y1 = Math.min(H, r.y + r.h);
      si.hidden = false;
      Object.assign(si.style, { left: (x0 * k + 2) + 'px', top: (y0 * k + 2) + 'px', width: ((x1 - x0) * k - 4) + 'px', height: ((y1 - y0) * k - 4) + 'px' });
    } else si.hidden = true;
    const t = curT();
    const tl = t ? ui.layout[textIndex(t.id)] : null;
    const over = !!(tl && tl.overflow && !t.hidden);
    $('overflow-warn').hidden = !over;
    $('warn-badge').hidden = !over;
    document.querySelectorAll('.layer-row[data-id]').forEach((row) => {
      const l = ui.layout[textIndex(row.dataset.id)];
      row.classList.toggle('has-warn', !!(l && l.overflow && !l.hidden));
    });
    $('empty-state').hidden = !!ui.image;
    $('out-size').textContent = W + '×' + H;
  }

  /** Full refresh after the document changed wholesale (undo/redo/template/draft). */
  function syncAll() {
    if (isText(ui.selected) && !textById(ui.selected)) ui.selected = state.texts.length ? state.texts[state.texts.length - 1].id : (ui.image ? 'image' : null);
    if (!textById(ui.textId)) ui.textId = isText(ui.selected) ? ui.selected : (state.texts[0] ? state.texts[0].id : null);
    if (ui.selected === 'image' && !ui.image) ui.selected = ui.textId;
    updateImageUi();
    renderLayers();
    syncControls();
    renderPreview();
    refreshFontsThenRender();
    updateHistoryButtons();
  }
  function onCommitted() { updateHistoryButtons(); saveDraftSoon(); }
  function updateHistoryButtons() {
    $('undo-btn').disabled = !history.canUndo();
    $('redo-btn').disabled = !history.canRedo();
    const full = state.texts.length >= MAX_TEXTS;
    [$('add-text-btn'), $('empty-add-text'), $('no-text-add')].forEach((b) => {
      b.setAttribute('aria-disabled', String(full));
      b.classList.toggle('is-disabled', full);
    });
    $('add-text-btn').dataset.tip = full ? '텍스트는 10개까지 넣을 수 있어요' : '텍스트 상자 추가';
  }
  let fontSeq = 0;
  async function refreshFontsThenRender() {
    const seq = ++fontSeq;
    await ensureFonts(state, 3000);
    if (seq === fontSeq) renderPreview();
  }
  if (document.fonts) {
    if (document.fonts.addEventListener) document.fonts.addEventListener('loadingdone', () => renderPreview());
    if (document.fonts.ready) document.fonts.ready.then(() => renderPreview());
  }

  /* ---- accordion (headers are buttons with aria-expanded; headers below the fold stay pinned at the panel bottom) ---- */
  const scroller = $('panel-scroll');
  document.querySelectorAll('.acc-h').forEach((h) => {
    const a = document.createElement('span'); a.className = 'acc-anchor'; a.setAttribute('aria-hidden', 'true');
    h.parentNode.insertBefore(a, h);
  });
  const anchorOf = (btn) => btn.parentElement.previousElementSibling;
  function setSection(id, open, reveal) {
    const btn = $(id + '-btn');
    btn.setAttribute('aria-expanded', String(open));
    $(id).hidden = !open;
    if (reveal) revealSection(btn);
  }
  const sectionOpen = (id) => $(id + '-btn').getAttribute('aria-expanded') === 'true';
  function revealSection(btn) {
    if (scroller.scrollHeight <= scroller.clientHeight + 1) { btn.parentElement.scrollIntoView({ block: 'nearest' }); return; }
    const top = Math.max(0, anchorOf(btn).offsetTop - 4);
    scroller.scrollTo({ top, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }
  function isPinnedBelow(btn) {
    if (scroller.scrollHeight <= scroller.clientHeight + 1) return false;
    const naturalTop = scroller.getBoundingClientRect().top + anchorOf(btn).offsetTop - scroller.scrollTop;
    return btn.parentElement.getBoundingClientRect().top < naturalTop - 1;
  }
  document.querySelectorAll('.acc-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('aria-controls');
      const open = btn.getAttribute('aria-expanded') === 'true';
      if (isPinnedBelow(btn)) setSection(id, true, true);
      else setSection(id, !open, !open);
      if (id === 'acc-image' && !open && ui.image) select('image', { keepSections: true });
    });
  });
  /** Open the sections that match the kind of selection (only when the kind changes). */
  let lastKind = null;
  function sectionsFor(kind) {
    if (kind === lastKind) return;
    lastKind = kind;
    if (kind === 'text') { setSection('acc-text', true); setSection('acc-image', false); }
    else if (kind === 'image') { ['acc-text', 'acc-fx', 'acc-pos'].forEach((id) => setSection(id, false)); setSection('acc-image', true); }
  }

  /* ---- selection ---- */
  function select(sel, opts) {
    opts = opts || {};
    if (ui.selected !== sel) history.commit();
    ui.selected = sel;
    if (isText(sel)) ui.textId = sel;
    if (!opts.keepSections) sectionsFor(isText(sel) ? 'text' : sel === 'image' ? 'image' : lastKind);
    if (opts.revealImage) revealSection($('acc-image-btn'));
    renderLayers();
    syncControls();
    updateOverlay();
    saveDraftSoon();
    if (opts.focusText && isText(sel)) focusEditor(opts.selectAll);
  }
  function focusEditor(selectAll) {
    if (!sectionOpen('acc-text')) setSection('acc-text', true);
    const ta = $('t-content');
    ta.focus({ preventScroll: true });
    if (selectAll) ta.select();
    if (!coarse) revealSection($('acc-text-btn'));
  }

  /* ---- controls ---- */
  function setRadio(name, value) {
    document.querySelectorAll('input[name="' + name + '"]').forEach((r) => { r.checked = r.value === String(value); });
  }
  const layerName = (t, i) => {
    const c = (t.content || '').replace(/\s+/g, ' ').trim();
    if (c) return graphemes(c).length > 18 ? graphemes(c).slice(0, 18).join('') + '…' : c;
    return (t.anchorY === 'top' ? '위 문구' : t.anchorY === 'bottom' ? '아래 문구' : '텍스트 ' + (i + 1)) + ' (비어 있음)';
  };
  function syncControls() {
    setRadio('ratio', state.ratio);
    setRadio('fit', state.fit);
    const t = curT();
    $('no-text').hidden = !!t;
    $('text-fields').hidden = !t;
    ['acc-fx', 'acc-pos'].forEach((id) => $(id).classList.toggle('is-empty', !t));
    if (t) {
      const ta = $('t-content');
      if (ta.value !== t.content) ta.value = t.content;
      autoGrow(ta);
      pairSet('t-size', t.size); colorSet('t-color', 't-color-hex', t.color);
      $('t-font').value = t.font; setRadio('align', t.align);
      pairSet('t-opacity', t.opacity); pairSet('t-lh', t.lineHeight); pairSet('t-ls', t.letterSpacing);
      $('t-stroke').checked = t.stroke.on; colorSet('t-stroke-color', 't-stroke-color-hex', t.stroke.color); pairSet('t-stroke-w', t.stroke.width);
      $('t-shadow').checked = t.shadow.on; colorSet('t-shadow-color', 't-shadow-color-hex', t.shadow.color);
      pairSet('t-shadow-blur', t.shadow.blur); pairSet('t-shadow-x', t.shadow.x); pairSet('t-shadow-y', t.shadow.y);
      $('t-bg').checked = t.bg.on; colorSet('t-bg-color', 't-bg-color-hex', t.bg.color);
      pairSet('t-bg-opacity', t.bg.opacity); pairSet('t-bg-pad', t.bg.padding); pairSet('t-bg-radius', t.bg.radius);
      ['stroke', 'shadow', 'bg'].forEach((k) => $('fx-' + k).classList.toggle('is-off', !t[k].on));
      pairSet('t-x', t.x); pairSet('t-y', t.y); setRadio('anchor', t.anchorY);
      $('t-y-hint').textContent = t.anchorY === 'top' ? '윗변 기준' : t.anchorY === 'bottom' ? '아랫변 기준' : '가운데 기준';
      pairSet('t-w', t.width); pairSet('t-rot', t.rotation);
      const name = layerName(t, textIndex(t.id));
      $('acc-text-meta').textContent = name; $('acc-fx-meta').textContent = name; $('acc-pos-meta').textContent = name;
      document.querySelectorAll('#acc-pos input, #acc-pos button').forEach((el) => { el.disabled = t.locked; });
      $('acc-pos').classList.toggle('is-locked', t.locked);
    } else { $('acc-text-meta').textContent = ''; $('acc-fx-meta').textContent = ''; $('acc-pos-meta').textContent = ''; }
    const im = state.image;
    colorSet('bg-color', 'bg-hex', state.background);
    $('bg-transparent').checked = state.transparent;
    ['bg-color', 'bg-hex'].forEach((id) => { $(id).disabled = state.transparent; });
    pairSet('img-x', im.x); pairSet('img-y', im.y); pairSet('img-zoom', im.zoom);
    pairSet('img-bright', im.brightness); pairSet('img-contrast', im.contrast); pairSet('img-sat', im.saturation); pairSet('img-blur', im.blur);
    $('img-flipx').setAttribute('aria-pressed', String(im.flipX));
    $('img-flipy').setAttribute('aria-pressed', String(im.flipY));
    $('img-rot-btn').querySelector('span').textContent = '90° 회전' + (im.rotate ? ' (' + im.rotate + '°)' : '');
  }
  const decimals = (step) => (String(step).split('.')[1] || '').length;
  function fmtNum(v, step) { const d = decimals(step); return d ? Number(v).toFixed(d) : String(Math.round(v * 10) / 10); }
  function pairSet(id, v) {
    const r = $(id), n = $(id + '-num');
    if (document.activeElement !== n) n.value = fmtNum(v, r.step || 1);
    r.value = String(v);
    fillRange(r);
  }
  function fillRange(r) {
    const lo = Number(r.min), hi = Number(r.max);
    r.style.setProperty('--pct', ((clamp(Number(r.value), lo, hi) - lo) / (hi - lo) * 100) + '%');
  }
  function autoGrow(ta) {
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 148) + 'px';
  }
  function colorSet(pickId, hexId, v) {
    $(pickId).value = v.toLowerCase();
    const h = $(hexId);
    if (document.activeElement !== h) { h.value = v.toUpperCase(); h.classList.remove('is-invalid'); }
  }

  /** Live edit: mutate state and re-render (immediately unless deferred); `commitNow` decides history granularity. */
  function edit(mutator, commitNow, deferRender) {
    mutator(state);
    clearError();
    if (deferRender) scheduleRender(); else renderPreview();
    updateHistoryButtons();
    saveDraftSoon();
    if (commitNow) history.commit();
  }
  /** Mutator for the edited text box (ignored when there is none). */
  const onText = (fn) => (s, v) => { const t = curT(s); if (t) fn(t, v); };

  /* Paired slider + number inputs (step-aware). */
  function bindPair(id, apply, opts) {
    opts = opts || {};
    const r = $(id), n = $(id + '-num');
    const lo = Number(r.min), hi = Number(r.max), step = Number(r.step) || 1;
    const lo2 = opts.min !== undefined ? opts.min : lo, hi2 = opts.max !== undefined ? opts.max : hi;
    const norm = (v) => Number(clamp(Math.round(v / step) * step, lo2, hi2).toFixed(decimals(step)));
    r.addEventListener('input', () => {
      const v = norm(Number(r.value)); n.value = fmtNum(v, step); fillRange(r);
      if (opts.defer) ui.adjustDraft = true;   // cheap downscaled processing while dragging
      edit((s) => apply(s, v), false, opts.defer);
      if (opts.after) opts.after();
    });
    r.addEventListener('change', () => { if (opts.defer) { ui.adjustDraft = false; renderPreview(); } history.commit(); });
    if (opts.defer) {
      // A drag that ends on its starting value fires no 'change': leave draft mode on release anyway.
      const endDraft = () => { if (ui.adjustDraft) { ui.adjustDraft = false; renderPreview(); history.commit(); } };
      ['pointerup', 'pointercancel', 'lostpointercapture', 'blur'].forEach((ev) => r.addEventListener(ev, () => setTimeout(endDraft, 0)));
    }
    n.addEventListener('input', () => {
      if (n.value === '' || isNaN(Number(n.value))) return;
      const v = Number(n.value);
      if (v < lo2 || v > hi2) return;
      r.value = String(v); fillRange(r);
      edit((s) => apply(s, norm(v)), false, opts.defer);
    });
    n.addEventListener('change', () => {
      let v = Number(n.value);
      if (n.value === '' || isNaN(v)) v = Number(r.value);
      v = norm(v);
      n.value = fmtNum(v, step); r.value = String(v); fillRange(r);
      edit((s) => apply(s, v), true);
      if (opts.after) opts.after();
    });
  }
  bindPair('t-size', onText((t, v) => { t.size = v; }));
  bindPair('t-opacity', onText((t, v) => { t.opacity = v; }));
  bindPair('t-lh', onText((t, v) => { t.lineHeight = v; }));
  bindPair('t-ls', onText((t, v) => { t.letterSpacing = v; }));
  bindPair('t-stroke-w', onText((t, v) => { t.stroke.width = v; }));
  bindPair('t-shadow-blur', onText((t, v) => { t.shadow.blur = v; }));
  bindPair('t-shadow-x', onText((t, v) => { t.shadow.x = v; }));
  bindPair('t-shadow-y', onText((t, v) => { t.shadow.y = v; }));
  bindPair('t-bg-opacity', onText((t, v) => { t.bg.opacity = v; }));
  bindPair('t-bg-pad', onText((t, v) => { t.bg.padding = v; }));
  bindPair('t-bg-radius', onText((t, v) => { t.bg.radius = v; }));
  bindPair('t-x', onText((t, v) => { if (!t.locked) t.x = v; }));
  bindPair('t-y', onText((t, v) => { if (!t.locked) t.y = v; }));
  bindPair('t-w', onText((t, v) => { if (!t.locked) t.width = v; }));
  bindPair('t-rot', onText((t, v) => { if (!t.locked) t.rotation = v; }));
  bindPair('img-x', (s, v) => { s.image.x = v; });
  bindPair('img-y', (s, v) => { s.image.y = v; });
  bindPair('img-zoom', (s, v) => { s.image.zoom = v; });
  bindPair('img-bright', (s, v) => { s.image.brightness = v; }, { defer: true });
  bindPair('img-contrast', (s, v) => { s.image.contrast = v; }, { defer: true });
  bindPair('img-sat', (s, v) => { s.image.saturation = v; }, { defer: true });
  bindPair('img-blur', (s, v) => { s.image.blur = v; }, { defer: true });
  ['t-size', 't-font'].forEach((id) => $(id).addEventListener('change', refreshFontsThenRender));

  function normHex(v) {
    v = String(v || '').trim();
    if (!v.startsWith('#')) v = '#' + v;
    if (/^#[0-9a-f]{3}$/i.test(v)) v = '#' + v.slice(1).split('').map((c) => c + c).join('');
    return HEX_RE.test(v) ? v.toUpperCase() : null;
  }
  function bindColor(pickId, hexId, apply) {
    const p = $(pickId), h = $(hexId);
    p.addEventListener('input', () => { h.value = p.value.toUpperCase(); h.classList.remove('is-invalid'); edit((s) => apply(s, p.value.toUpperCase()), false); });
    p.addEventListener('change', () => history.commit());
    h.addEventListener('input', () => {
      const v = normHex(h.value);
      h.classList.toggle('is-invalid', !v && h.value.length >= 4);
      if (v && /^#?[0-9a-f]{6}$/i.test(h.value.trim())) { p.value = v.toLowerCase(); edit((s) => apply(s, v), false); }
    });
    h.addEventListener('change', () => {
      const v = normHex(h.value);
      if (!v) { h.classList.add('is-invalid'); notify('색은 #RRGGBB 형식으로 입력해 주세요. 예: #FF0000', 'error'); return; }
      h.value = v; h.classList.remove('is-invalid'); p.value = v.toLowerCase();
      edit((s) => apply(s, v), true);
    });
    h.addEventListener('blur', () => { if (!normHex(h.value)) { syncControls(); h.classList.remove('is-invalid'); } });
  }
  bindColor('t-color', 't-color-hex', onText((t, v) => { t.color = v; }));
  bindColor('t-stroke-color', 't-stroke-color-hex', onText((t, v) => { t.stroke.color = v; }));
  bindColor('t-shadow-color', 't-shadow-color-hex', onText((t, v) => { t.shadow.color = v; }));
  bindColor('t-bg-color', 't-bg-color-hex', onText((t, v) => { t.bg.color = v; }));
  bindColor('bg-color', 'bg-hex', (s, v) => { s.background = v; });

  /* ---- content editor ---- */
  let typeTimer = 0;
  const ta = $('t-content');
  /** Keep content within MAX_TEXT code points (the same rule the JSON validator uses). */
  function limitContent(v) { const cps = Array.from(v); return cps.length > MAX_TEXT ? cps.slice(0, MAX_TEXT).join('') : v; }
  ta.addEventListener('input', () => {
    let v = ta.value;
    const lim = limitContent(v);
    if (lim !== v) {
      ta.value = v = lim;
      notify('문구는 ' + MAX_TEXT + '자까지 넣을 수 있어요. 넘친 부분은 잘렸어요.', 'error');
    }
    autoGrow(ta);
    edit(onText((t) => { t.content = v; }), false);
    updateLayerLabels();
    clearTimeout(typeTimer);
    typeTimer = setTimeout(() => { history.commit(); refreshFontsThenRender(); }, 600);
  });
  ta.addEventListener('blur', () => { clearTimeout(typeTimer); history.commit(); });
  ta.addEventListener('paste', (e) => {
    const text = e.clipboardData && e.clipboardData.getData('text/plain');
    if (!text) return;
    const before = ta.value.slice(0, ta.selectionStart), after = ta.value.slice(ta.selectionEnd);
    const room = MAX_TEXT - cpLen(before) - cpLen(after);
    const cps = Array.from(text);
    if (cps.length <= room) return;
    e.preventDefault();
    const cut = cps.slice(0, Math.max(0, room)).join('');
    ta.setRangeText(cut, ta.selectionStart, ta.selectionEnd, 'end');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    notify('문구는 ' + MAX_TEXT + '자까지 넣을 수 있어요. 붙여 넣은 글의 뒷부분 ' + (cps.length - Array.from(cut).length) + '자는 잘렸어요.', 'error');
  });

  $('t-font').addEventListener('change', (e) => edit(onText((t) => { t.font = e.target.value; }), true));
  document.querySelectorAll('input[name="align"]').forEach((r) => r.addEventListener('change', () => edit(onText((t) => { t.align = r.value; }), true)));
  /** Changing 세로 기준 keeps the box where it is on the canvas (y is converted). */
  document.querySelectorAll('input[name="anchor"]').forEach((r) => r.addEventListener('change', () => {
    const t = curT(); if (!t) return;
    const l = ui.layout[textIndex(t.id)];
    const H = outSize()[1];
    const edge = r.value === 'top' ? l.cy - l.blockH / 2 : r.value === 'bottom' ? l.cy + l.blockH / 2 : l.cy;
    edit(onText((tt) => { tt.anchorY = r.value; tt.y = clamp(Math.round(edge / H * 1000) / 10, 0, 100); }), true);
    syncControls();
  }));
  ['stroke', 'shadow', 'bg'].forEach((k) => {
    $('t-' + k).addEventListener('change', (e) => {
      edit(onText((t) => { t[k].on = e.target.checked; if (k === 'stroke' && t.stroke.on && !t.stroke.width) t.stroke.width = 8; }), true);
      syncControls();
    });
  });
  $('t-rot-reset').addEventListener('click', () => { edit(onText((t) => { if (!t.locked) t.rotation = 0; }), true); syncControls(); });
  $('bg-transparent').addEventListener('change', (e) => { edit((s) => { s.transparent = e.target.checked; }, true); syncControls(); });
  document.querySelectorAll('input[name="fit"]').forEach((r) => r.addEventListener('change', () => edit((s) => { s.fit = r.value; }, true)));
  document.querySelectorAll('input[name="ratio"]').forEach((r) => r.addEventListener('change', () => { edit((s) => { s.ratio = r.value; }, true); fitCanvas(); }));
  $('img-rot-btn').addEventListener('click', () => { edit((s) => { s.image.rotate = (s.image.rotate + 90) % 360; }, true); syncControls(); });
  $('img-flipx').addEventListener('click', () => { edit((s) => { s.image.flipX = !s.image.flipX; }, true); syncControls(); });
  $('img-flipy').addEventListener('click', () => { edit((s) => { s.image.flipY = !s.image.flipY; }, true); syncControls(); });
  $('img-reset').addEventListener('click', () => {
    edit((s) => { s.image = Object.assign(defaultImage(), { x: s.image.x, y: s.image.y }); }, true);
    syncControls();
    notify('이미지 확대·회전·뒤집기·밝기·대비·채도·흐림을 처음대로 돌렸어요.', 'ok', { label: '되돌리기', fn: doUndo });
  });

  function doUndo() { if (history.doUndo()) syncAll(); }
  function doRedo() { if (history.doRedo()) syncAll(); }
  $('undo-btn').addEventListener('click', doUndo);
  $('redo-btn').addEventListener('click', doRedo);

  /* ---- text box operations (all undoable) ---- */
  function addText() {
    if (state.texts.length >= MAX_TEXTS) { notify('텍스트는 10개까지 넣을 수 있어요.', 'error'); return null; }
    history.commit();
    const base = curT();
    const t = newText({ content: '텍스트', y: 50, anchorY: 'center', width: 60 }, new Set(state.texts.map((x) => x.id)));
    if (base) Object.assign(t, { font: base.font, color: base.color, stroke: clone(base.stroke) });
    state.texts.push(t);
    history.commit();
    renderPreview();
    select(t.id, { focusText: true, selectAll: true });
    refreshFontsThenRender();
    return t;
  }
  function deleteText(id) {
    const i = textIndex(id);
    if (i < 0) return;
    if (state.texts[i].locked) { notify('잠긴 텍스트는 잠금을 풀고 지울 수 있어요.', 'error'); return; }
    history.commit();
    const t = state.texts[i];
    state.texts.splice(i, 1);
    history.commit();
    const next = state.texts[Math.min(i, state.texts.length - 1)];
    ui.textId = next ? next.id : null;
    renderPreview();
    select(next ? next.id : (ui.image ? 'image' : null), { keepSections: !next });
    notify('‘' + layerName(t, i) + '’ 텍스트를 지웠어요.', 'ok', { label: '되돌리기', fn: doUndo });
  }
  function duplicateText(id) {
    const src = textById(id);
    if (!src) return;
    if (state.texts.length >= MAX_TEXTS) { notify('텍스트는 10개까지 넣을 수 있어요.', 'error'); return; }
    history.commit();
    const t = Object.assign(clone(src), { id: textId(new Set(state.texts.map((x) => x.id))), x: clamp(src.x + 3, 0, 100), y: clamp(src.y + 3, 0, 100), locked: false, hidden: false });
    state.texts.splice(textIndex(id) + 1, 0, t);
    history.commit();
    renderPreview();
    select(t.id);
    notify('텍스트를 복제했어요.', 'ok');
  }
  /** dir +1 = toward the front (later in the array), -1 = toward the back. */
  function moveLayer(id, dir) {
    const i = textIndex(id), j = i + dir;
    if (i < 0 || j < 0 || j >= state.texts.length) return false;
    history.commit();
    const a = state.texts;
    [a[i], a[j]] = [a[j], a[i]];
    history.commit();
    renderPreview(); renderLayers();
    return true;
  }
  function toggleFlag(id, flag) {
    const t = textById(id); if (!t) return;
    history.commit();
    t[flag] = !t[flag];
    history.commit();
    renderPreview(); renderLayers(); syncControls();
  }
  [$('add-text-btn'), $('empty-add-text'), $('no-text-add')].forEach((b) => b.addEventListener('click', () => addText()));

  /* ---- layer list (top = front). Buttons are keyboard-operable; rows can also be dragged. ---- */
  const ICONS = {
    up: '<path d="m6 15 6-6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    down: '<path d="m6 9 6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.8"/>',
    eyeOff: '<path d="M3 3l18 18M10.6 5.6A10 10 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-3 3.8M6.2 7.3A16 16 0 0 0 2.5 12S6 18.5 12 18.5a9.6 9.6 0 0 0 4-.9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    lock: '<rect x="5" y="11" width="14" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8 11V8a4 4 0 0 1 8 0v3" fill="none" stroke="currentColor" stroke-width="1.8"/>',
    unlock: '<rect x="5" y="11" width="14" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8 11V8a4 4 0 0 1 7.6-1.7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    del: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
    text: '<path d="M5 6V4.5h14V6M12 4.5V19.5M9 19.5h6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    img: '<rect x="3" y="4" width="18" height="16" rx="3" fill="none" stroke="currentColor" stroke-width="1.9"/><circle cx="9" cy="10" r="1.8" fill="currentColor"/><path d="m4 18 5-5 4 4 3-3 4 4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/>'
  };
  const svg = (name) => '<svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16">' + ICONS[name] + '</svg>';
  function renderLayers() {
    const list = $('layer-list');
    const active = document.activeElement;
    const keep = active && list.contains(active) ? { id: active.closest('[data-id]') && active.closest('[data-id]').dataset.id, act: active.dataset.act } : null;
    list.textContent = '';
    const n = state.texts.length;
    for (let i = n - 1; i >= 0; i--) {
      const t = state.texts[i];
      const name = layerName(t, i);
      const li = document.createElement('li');
      li.className = 'layer-row' + (ui.selected === t.id ? ' is-selected' : '') + (t.hidden ? ' is-hidden' : '') + (t.locked ? ' is-locked' : '');
      li.dataset.id = t.id;
      li.draggable = true;
      li.innerHTML =
        '<button type="button" class="layer-name" data-act="select"' + (ui.selected === t.id ? ' aria-current="true"' : '') + '>' +
          '<span class="layer-icon">' + svg('text') + '</span><span class="layer-label"></span></button>' +
        '<span class="layer-tools">' +
          '<button type="button" class="lt" data-act="up"' + (i === n - 1 ? ' disabled' : '') + '>' + svg('up') + '</button>' +
          '<button type="button" class="lt" data-act="down"' + (i === 0 ? ' disabled' : '') + '>' + svg('down') + '</button>' +
          '<button type="button" class="lt lt-keep" data-act="hide" aria-pressed="' + t.hidden + '">' + svg(t.hidden ? 'eyeOff' : 'eye') + '</button>' +
          '<button type="button" class="lt lt-keep" data-act="lock" aria-pressed="' + t.locked + '">' + svg(t.locked ? 'lock' : 'unlock') + '</button>' +
          '<button type="button" class="lt lt-del" data-act="delete">' + svg('del') + '</button>' +
        '</span>';
      li.querySelector('.layer-label').textContent = name;
      const lab = (a, s) => { const b = li.querySelector('[data-act=' + a + ']'); b.setAttribute('aria-label', name + ' ' + s); b.dataset.tip = s; };
      lab('select', '고르기'); lab('up', '앞으로'); lab('down', '뒤로'); lab('hide', t.hidden ? '보이기' : '숨기기'); lab('lock', t.locked ? '잠금 풀기' : '잠그기'); lab('delete', '지우기');
      list.appendChild(li);
    }
    const ir = document.createElement('li');
    ir.className = 'layer-row layer-row-image' + (ui.selected === 'image' ? ' is-selected' : '');
    ir.innerHTML = '<button type="button" class="layer-name" data-act="select-image"' + (ui.selected === 'image' ? ' aria-current="true"' : '') + '><span class="layer-icon">' + svg('img') + '</span><span class="layer-label"></span></button>';
    ir.querySelector('.layer-label').textContent = ui.image ? '이미지 · ' + ui.imageName : '이미지 (없음)';
    ir.querySelector('button').setAttribute('aria-label', ui.image ? '이미지 고르기: ' + ui.imageName : '이미지 레이어 (아직 없음, 누르면 이미지 넣기)');
    list.appendChild(ir);
    $('acc-layers-meta').textContent = '텍스트 ' + n + '개';
    if (keep && keep.act) {
      const sel = keep.id ? '[data-id="' + CSS.escape(keep.id) + '"] [data-act="' + keep.act + '"]' : '[data-act="' + keep.act + '"]';
      const target = list.querySelector(sel);
      if (target && !target.disabled) target.focus();
      else { const row = keep.id && list.querySelector('[data-id="' + CSS.escape(keep.id) + '"] .layer-name'); if (row) row.focus(); }
    }
    updateOverlay();
  }
  function updateLayerLabels() {
    document.querySelectorAll('#layer-list .layer-row[data-id]').forEach((row) => {
      const i = textIndex(row.dataset.id); if (i < 0) return;
      const name = layerName(state.texts[i], i);
      row.querySelector('.layer-label').textContent = name;
    });
    const t = curT();
    if (t) { const nm = layerName(t, textIndex(t.id)); $('acc-text-meta').textContent = nm; $('acc-fx-meta').textContent = nm; $('acc-pos-meta').textContent = nm; }
  }
  $('layer-list').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]'); if (!b) return;
    const row = b.closest('.layer-row'); const id = row.dataset.id;
    switch (b.dataset.act) {
      case 'select': select(id); break;
      case 'select-image': if (ui.image) select('image', { revealImage: true }); else openPicker(); break;
      case 'up': moveLayer(id, +1); break;
      case 'down': moveLayer(id, -1); break;
      case 'hide': toggleFlag(id, 'hidden'); break;
      case 'lock': toggleFlag(id, 'locked'); break;
      case 'delete': deleteText(id); break;
    }
  });
  $('layer-list').addEventListener('dblclick', (e) => {
    const row = e.target.closest('.layer-row[data-id]');
    if (row && e.target.closest('.layer-name')) select(row.dataset.id, { focusText: true });
  });
  // drag to reorder (pointer); keyboard users use ▲▼
  let dragRowId = null;
  $('layer-list').addEventListener('dragstart', (e) => {
    const row = e.target.closest('.layer-row[data-id]'); if (!row) return;
    dragRowId = row.dataset.id;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/x-jjal-layer', dragRowId);
    row.classList.add('is-dragging');
  });
  $('layer-list').addEventListener('dragover', (e) => {
    if (!dragRowId) return;
    const row = e.target.closest('.layer-row[data-id]'); if (!row) return;
    e.preventDefault();
    const r = row.getBoundingClientRect();
    document.querySelectorAll('.layer-row').forEach((x) => x.classList.remove('drop-above', 'drop-below'));
    row.classList.add(e.clientY < r.top + r.height / 2 ? 'drop-above' : 'drop-below');
  });
  $('layer-list').addEventListener('drop', (e) => {
    if (!dragRowId) return;
    e.preventDefault(); e.stopPropagation();
    const row = e.target.closest('.layer-row[data-id]');
    const id = dragRowId; dragRowId = null;
    document.querySelectorAll('.layer-row').forEach((x) => x.classList.remove('drop-above', 'drop-below', 'is-dragging'));
    if (!row || row.dataset.id === id) return;
    const r = row.getBoundingClientRect();
    reorderTo(id, row.dataset.id, e.clientY < r.top + r.height / 2);
  });
  $('layer-list').addEventListener('dragend', () => { dragRowId = null; document.querySelectorAll('.layer-row').forEach((x) => x.classList.remove('drop-above', 'drop-below', 'is-dragging')); });
  /** Move `id` next to `targetId` in the displayed (front-first) order. */
  function reorderTo(id, targetId, above) {
    const display = state.texts.slice().reverse();
    const item = display.find((t) => t.id === id);
    const rest = display.filter((t) => t.id !== id);
    let at = rest.findIndex((t) => t.id === targetId);
    if (!above) at += 1;
    rest.splice(at, 0, item);
    history.commit();
    state.texts = rest.reverse();
    history.commit();
    renderPreview(); renderLayers();
  }

  /* ---- direct manipulation on the canvas: select, move (with snapping), width + rotate handles ---- */
  function toCanvasXY(e) {
    const rect = canvas.getBoundingClientRect();
    const [W, H] = outSize();
    return { x: (e.clientX - rect.left) * W / rect.width, y: (e.clientY - rect.top) * H / rect.height };
  }
  /** Topmost visible text box whose frame contains p (selected one wins ties). */
  function hitTest(p) {
    const slop = 8 / Math.max(kScale(), 0.1);
    const sel = isText(ui.selected) ? textIndex(ui.selected) : -1;
    if (sel >= 0 && !state.texts[sel].hidden && hitFrame(ui.layout[sel], p, slop)) return state.texts[sel].id;
    for (let i = state.texts.length - 1; i >= 0; i--) {
      if (state.texts[i].hidden || !ui.layout[i]) continue;
      if (hitFrame(ui.layout[i], p, slop)) return state.texts[i].id;
    }
    return null;
  }
  /** y value (anchor-aware) for a box whose pivot centre is cy. */
  function yFromCenter(t, l, cy, H) {
    const edge = t.anchorY === 'top' ? cy - l.blockH / 2 : t.anchorY === 'bottom' ? cy + l.blockH / 2 : cy;
    return clamp(Math.round(edge / H * 1000) / 10, 0, 100);
  }
  /** Snap a moving box to canvas centre lines / edges and other boxes' centres. Returns snapped centre + guides. */
  function snapMove(id, cx, cy, l) {
    const [W, H] = outSize();
    const th = 7 / Math.max(kScale(), 0.1);
    const fb = rotatedBounds(l.frame, 0, 0, l.rot);
    const others = state.texts.map((t, i) => ({ t, l: ui.layout[i] })).filter((o) => o.t.id !== id && !o.t.hidden && o.l);
    const axis = (c, lo, hi, size, centers) => {
      let best = null;
      const consider = (val, target) => { const d = target - val; if (Math.abs(d) <= th && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, at: target }; };
      consider(c, size / 2); centers.forEach((v) => consider(c, v));
      consider(c + lo, 0); consider(c + hi, size);
      return best;
    };
    const bx = axis(cx, fb.x, fb.x + fb.w, W, others.map((o) => o.l.cx));
    const by = axis(cy, fb.y, fb.y + fb.h, H, others.map((o) => o.l.cy));
    const guides = [];
    if (bx) { cx += bx.d; guides.push({ v: true, at: bx.at }); }
    if (by) { cy += by.d; guides.push({ v: false, at: by.at }); }
    return { cx, cy, guides };
  }
  function showGuides(guides) {
    const g = $('guides');
    g.textContent = '';
    const k = kScale();
    (guides || []).forEach((x) => {
      const d = document.createElement('div');
      d.className = 'guide ' + (x.v ? 'guide-v' : 'guide-h');
      if (x.v) d.style.left = (x.at * k) + 'px'; else d.style.top = (x.at * k) + 'px';
      g.appendChild(d);
    });
  }
  let drag = null;
  function startDrag(e, d) {
    drag = Object.assign({ id: e.pointerId, moved: false, type: e.pointerType }, d);
    canvas.setPointerCapture(e.pointerId);
    canvas.classList.add('dragging');
  }
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const p = toCanvasXY(e);
    const hit = hitTest(p);
    if (hit) {
      e.preventDefault();
      canvas.focus({ preventScroll: true });
      if (hit !== ui.selected) select(hit);
      const i = textIndex(hit), t = state.texts[i], l = ui.layout[i];
      if (t.locked) { notify('잠긴 텍스트예요. 레이어에서 잠금을 풀면 옮길 수 있어요.', 'ok'); return; }
      startDrag(e, { kind: 'move', tid: hit, dx: p.x - l.cx, dy: p.y - l.cy });
    } else if (ui.image) {
      if (ui.selected !== 'image') {
        select('image', { revealImage: true });
        if (e.pointerType === 'touch') return; // first tap only selects; keeps page scroll on phones
      }
      e.preventDefault();
      canvas.focus({ preventScroll: true });
      const [W, H] = outSize();
      const r = ui.layout.image || { w: W, h: H };
      startDrag(e, { kind: 'pan', sx: p.x, sy: p.y, ix: state.image.x, iy: state.image.y, slackX: W - r.w, slackY: H - r.h });
    } else {
      canvas.focus({ preventScroll: true });
      if (ui.selected !== null) select(null, { keepSections: true });
    }
  });
  // touch: the canvas scrolls the page (touch-action: pan-y) unless a drag started on a text/image
  canvas.addEventListener('touchstart', (e) => { if (drag) e.preventDefault(); }, { passive: false });
  ['h-width', 'h-rot'].forEach((hid) => {
    $(hid).addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !isText(ui.selected)) return;
      const t = textById(ui.selected);
      if (!t || t.locked) return;
      e.preventDefault(); e.stopPropagation();
      canvas.focus({ preventScroll: true });
      startDrag(e, { kind: hid === 'h-width' ? 'width' : 'rotate', tid: t.id });
    });
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drag) {
      const p = toCanvasXY(e);
      const h = hitTest(p);
      if (ui.hoverId !== h) { ui.hoverId = h; updateOverlay(); }
      canvas.classList.toggle('can-drag', !!h);
      canvas.classList.toggle('can-pan', !h && !!ui.image);
      return;
    }
    if (e.pointerId !== drag.id) return;
    const p = toCanvasXY(e);
    const [W, H] = outSize();
    if (drag.kind === 'move') {
      const i = textIndex(drag.tid), t = state.texts[i], l = ui.layout[i];
      let cx = p.x - drag.dx, cy = p.y - drag.dy;
      if (!drag.moved && Math.hypot(cx - l.cx, cy - l.cy) < 2) return;
      let guides = [];
      if (!e.altKey) { const s = snapMove(t.id, cx, cy, l); cx = s.cx; cy = s.cy; guides = s.guides; }
      drag.moved = true;
      const nx = clamp(Math.round(cx / W * 1000) / 10, 0, 100), ny = yFromCenter(t, l, cy, H);
      edit((s) => { const tt = textById(drag.tid, s); tt.x = nx; tt.y = ny; }, false);
      showGuides(guides);
      pairSet('t-x', nx); pairSet('t-y', ny);
    } else if (drag.kind === 'pan') {
      const dX = p.x - drag.sx, dY = p.y - drag.sy;
      if (!drag.moved && Math.hypot(dX, dY) < 4) return;
      const nx = Math.abs(drag.slackX) < 1 ? drag.ix : clamp(drag.ix + dX / drag.slackX * 100, 0, 100);
      const ny = Math.abs(drag.slackY) < 1 ? drag.iy : clamp(drag.iy + dY / drag.slackY * 100, 0, 100);
      drag.moved = true;
      edit((s) => { s.image.x = Math.round(nx * 10) / 10; s.image.y = Math.round(ny * 10) / 10; }, false);
      pairSet('img-x', Math.round(nx)); pairSet('img-y', Math.round(ny));
    } else {
      const i = textIndex(drag.tid), l = ui.layout[i];
      const dx = p.x - l.cx, dy = p.y - l.cy;
      drag.moved = true;
      if (drag.kind === 'width') {
        const lx = dx * Math.cos(-l.rot) - dy * Math.sin(-l.rot);
        const w = clamp(Math.round(2 * lx / W * 100), TR.width[0], TR.width[1]);
        edit((s) => { textById(drag.tid, s).width = w; }, false);
        pairSet('t-w', w);
      } else {
        let deg = Math.atan2(dy, dx) * 180 / Math.PI + 90;
        deg = ((deg + 540) % 360) - 180;
        if (e.shiftKey) deg = Math.round(deg / 15) * 15;
        else { for (const a of [-180, -90, 0, 90, 180]) if (Math.abs(deg - a) < 4) deg = a; }
        deg = clamp(Math.round(deg), -180, 180);
        edit((s) => { textById(drag.tid, s).rotation = deg; }, false);
        pairSet('t-rot', deg);
      }
    }
  });
  function endDrag(e) {
    if (!drag || (e && e.pointerId !== drag.id)) return;
    const d = drag;
    drag = null;
    canvas.classList.remove('dragging');
    showGuides(null);
    if (d.moved) {
      edit((s) => {
        if (d.kind === 'pan') { s.image.x = Math.round(s.image.x); s.image.y = Math.round(s.image.y); }
      }, true);
    }
    syncControls();
  }
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('lostpointercapture', endDrag);
  canvas.addEventListener('dblclick', (e) => {
    const hit = hitTest(toCanvasXY(e));
    if (hit) select(hit, { focusText: true, selectAll: true });
  });

  /* ---- keyboard: arrows nudge, Delete removes, Ctrl+D duplicates, Ctrl+Z / Ctrl+Shift+Z ---- */
  let nudgeTimer = 0;
  const typingIn = (el) => el && (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || (el.tagName === 'INPUT' && /^(text|number|search|email|url)$/.test(el.type)) || el.isContentEditable);
  canvas.addEventListener('keydown', (e) => {
    const dirs = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    if ((e.key === 'Enter' || e.key === ' ') && !ui.image && !isText(ui.selected)) { e.preventDefault(); openPicker(); return; }
    if (e.key === 'Enter' && isText(ui.selected)) { e.preventDefault(); select(ui.selected, { focusText: true }); return; }
    if (!dirs[e.key]) return;
    e.preventDefault();
    const step = e.shiftKey ? 5 : 1;
    const [dx, dy] = dirs[e.key];
    if (ui.selected === 'image') {
      const [W, H] = outSize();
      const r = ui.layout.image || { w: W, h: H };
      const sgnX = W - r.w >= 0 ? 1 : -1, sgnY = H - r.h >= 0 ? 1 : -1; // move the picture the way the arrow points
      edit((s) => { s.image.x = clamp(Math.round(s.image.x + dx * step * sgnX), 0, 100); s.image.y = clamp(Math.round(s.image.y + dy * step * sgnY), 0, 100); }, false);
    } else if (isText(ui.selected)) {
      const t = curT();
      if (!t || t.locked) return;
      edit(onText((tt) => { tt.x = clamp(Math.round((tt.x + dx * step) * 10) / 10, 0, 100); tt.y = clamp(Math.round((tt.y + dy * step) * 10) / 10, 0, 100); }), false);
    } else return;
    syncControls();
    clearTimeout(nudgeTimer);
    nudgeTimer = setTimeout(() => history.commit(), 500);
  });
  canvas.addEventListener('blur', () => { clearTimeout(nudgeTimer); history.commit(); });
  document.addEventListener('keydown', (e) => {
    const el = document.activeElement;
    const mod = e.ctrlKey || e.metaKey;
    if (typingIn(el)) return; // native editing while typing
    if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); doUndo(); return; }
    if (mod && ((e.key.toLowerCase() === 'z' && e.shiftKey) || e.key.toLowerCase() === 'y')) { e.preventDefault(); doRedo(); return; }
    if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); if (isText(ui.selected)) duplicateText(ui.selected); return; }
    const onCanvasOrList = el === canvas || el === document.body || (el && el.closest && el.closest('#layer-list'));
    if ((e.key === 'Delete' || e.key === 'Backspace') && onCanvasOrList && isText(ui.selected)) { e.preventDefault(); deleteText(ui.selected); }
  });

  /* ---- image input: picker, drop, paste ---- */
  function openPicker() { $('file-input').click(); }
  $('pick-btn').addEventListener('click', openPicker);
  $('empty-pick').addEventListener('click', openPicker);
  $('file-input').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) acceptFile(f);
  });
  function updateImageUi() {
    const has = !!ui.image;
    const name = has ? ui.imageName : '이미지 없음';
    const fn = $('file-name');
    fn.textContent = name; fn.title = has ? name : ''; fn.classList.toggle('has-file', has);
    $('remove-btn').disabled = !has;
    $('pick-btn-text').textContent = has ? '이미지 바꾸기' : '이미지 넣기';
    $('hint-text').textContent = has ? '텍스트나 이미지를 눌러 고르고 끌어서 옮기기' : '텍스트를 눌러 고르고 끌어서 옮기기';
    if (has) $('draft-hint').hidden = true;
  }
  let loadSeq = 0;
  async function acceptFile(file) {
    const seq = ++loadSeq;
    const r = await validateImageFile(file);
    if (seq !== loadSeq) return;
    if (!r.ok) { notify(r.reason, 'error'); return; }
    history.commit();
    ui.image = r.bitmap;               // older bitmaps stay referenced by history so undo can bring them back
    ui.imageName = file.name || '붙여 넣은 이미지.png';
    history.commit();
    updateImageUi();
    clearError();
    renderPreview();
    renderLayers();
    notify('이미지를 넣었어요 (' + r.bitmap.width + '×' + r.bitmap.height + ').', 'ok');
  }
  $('remove-btn').addEventListener('click', () => {
    if (!ui.image) return;
    history.commit();
    ui.image = null; ui.imageName = '';
    history.commit();
    if (ui.selected === 'image') ui.selected = null;
    updateImageUi();
    renderPreview();
    renderLayers();
    notify('이미지를 뺐어요. 텍스트와 설정은 그대로예요.', 'ok', { label: '되돌리기', fn: doUndo });
  });

  let dragDepth = 0;
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).indexOf('Files') !== -1;
  window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; document.body.classList.add('is-dragging'); });
  window.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  window.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove('is-dragging'); });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); // never let the browser navigate to the dropped file
    dragDepth = 0; document.body.classList.remove('is-dragging');
    const files = e.dataTransfer.files;
    if (!files || !files.length) return;
    const f = files[0];
    if (f.name && /\.json$/i.test(f.name) && e.target && e.target.closest && e.target.closest('#tpl-drawer')) { importTemplatesFile(f); return; }
    if (files.length > 1) notify('이미지는 한 장만 넣을 수 있어요. 첫 번째 파일을 사용할게요.', 'ok');
    acceptFile(f);
  });
  document.addEventListener('paste', (e) => {
    const t = e.target;
    const inText = t && (t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && t.type === 'text'));
    const cd = e.clipboardData;
    if (inText && cd && cd.getData('text/plain')) return; // pasting words into a field
    const items = (cd && cd.items) || [];
    for (const it of items) {
      if (it.kind === 'file') {
        const f = it.getAsFile();
        if (f) { e.preventDefault(); acceptFile(f); return; }
      }
    }
  });

  /* ---- export menu ---- */
  const exportBtn = $('export-btn'), exportMenu = $('export-menu');
  const menuItems = () => Array.from(exportMenu.querySelectorAll('[role=menuitem]'));
  function openMenu(focusIdx) {
    exportMenu.hidden = false;
    exportBtn.setAttribute('aria-expanded', 'true');
    const items = menuItems();
    (items[focusIdx || 0] || items[0]).focus();
  }
  function closeMenu(returnFocus) {
    if (exportMenu.hidden) return;
    exportMenu.hidden = true;
    exportBtn.setAttribute('aria-expanded', 'false');
    if (returnFocus) exportBtn.focus();
  }
  exportBtn.addEventListener('click', () => { if (exportMenu.hidden) openMenu(0); else closeMenu(true); });
  exportBtn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); openMenu(0); }
    if (e.key === 'ArrowUp') { e.preventDefault(); openMenu(menuItems().length - 1); }
  });
  exportMenu.addEventListener('keydown', (e) => {
    const items = menuItems();
    const i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
    else if (e.key === 'Home') { e.preventDefault(); items[0].focus(); }
    else if (e.key === 'End') { e.preventDefault(); items[items.length - 1].focus(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(true); }
    else if (e.key === 'Tab') closeMenu(false);
  });
  menuItems().forEach((it) => it.addEventListener('click', () => { closeMenu(true); download(it.dataset.format); }));
  document.addEventListener('pointerdown', (e) => { if (!exportMenu.hidden && !e.target.closest('.menu-wrap')) closeMenu(false); });

  /* =====================================================================
   * 7. Templates drawer + CRUD UI
   * =================================================================== */
  const drawer = $('tpl-drawer'), tplBtn = $('tpl-btn');
  function openDrawer() {
    closeMenu(false);
    drawer.hidden = false;
    $('canvas-area').classList.add('drawer-open');
    tplBtn.setAttribute('aria-expanded', 'true');
    $('tpl-name').placeholder = defaultTemplateName();
    $('tpl-name').focus();
  }
  function closeDrawer() {
    if (drawer.hidden) return;
    tplUi.mode = null; tplUi.id = null;
    renderTemplates();
    drawer.hidden = true;
    $('canvas-area').classList.remove('drawer-open');
    tplBtn.setAttribute('aria-expanded', 'false');
    tplBtn.focus();
  }
  tplBtn.addEventListener('click', () => { if (drawer.hidden) openDrawer(); else closeDrawer(); });
  $('tpl-close').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!exportMenu.hidden) { closeMenu(true); return; }
    if (drawer.hidden) return;
    e.preventDefault();
    if (tplUi.mode) { // Esc closes the open confirm / rename first
      const id = tplUi.id, mode = tplUi.mode;
      tplUi.mode = null; tplUi.id = null;
      renderTemplates();
      focusIn(id, '[data-act=' + (mode === 'rename' ? 'rename' : mode) + ']');
      return;
    }
    closeDrawer();
  });

  const fmtTime = (iso) => {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '.' + p(d.getMonth() + 1) + '.' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  };
  /** mode: null | 'rename' | 'overwrite' | 'delete' (one open at a time) */
  const tplUi = { mode: null, id: null, flash: null };
  function el(tag, attrs, children) {
    const n = document.createElement(tag);
    for (const k in (attrs || {})) {
      if (k === 'text') n.textContent = attrs[k];
      else if (k === 'class') n.className = attrs[k];
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), attrs[k]);
      else n.setAttribute(k, attrs[k]);
    }
    (children || []).forEach((c) => c && n.appendChild(c));
    return n;
  }
  function openMode(mode, id, focusSel) {
    tplUi.mode = mode; tplUi.id = id;
    renderTemplates();
    focusIn(id, focusSel);
  }
  function closeMode(id, focusSel) {
    tplUi.mode = null; tplUi.id = null;
    renderTemplates();
    focusIn(id, focusSel);
  }
  function renderTemplates() {
    const list = $('tpl-list');
    list.textContent = '';
    $('tpl-count').textContent = String(templates.length);
    $('tpl-empty').hidden = templates.length > 0;
    const flash = tplUi.flash || new Set();
    templates.forEach((t) => {
      const isNew = flash.has(t.id);
      const li = el('li', { class: 'tpl-item' + (isNew ? ' is-new' : ''), 'data-id': t.id });
      li.appendChild(el('div', { class: 'tpl-top' }, [
        el('span', { class: 'tpl-name', text: t.name, title: t.name }),
        isNew ? el('span', { class: 'badge badge-new', text: 'NEW' }) : null,
        el('span', { class: 'badge', text: t.ratio, 'aria-label': '비율 ' + t.ratio })
      ]));
      const preview = t.texts.map((x) => x.content.replace(/\n/g, ' ').trim()).filter(Boolean).join(' / ');
      li.appendChild(el('p', { class: 'tpl-meta', text: fmtTime(t.updatedAt) + ' · 텍스트 ' + t.texts.length + '개' + (preview ? ' · ' + preview : ''), title: preview }));
      const open = (mode) => tplUi.mode === mode && tplUi.id === t.id;
      li.appendChild(el('div', { class: 'tpl-actions' }, [
        el('button', { type: 'button', class: 'tpl-act btn-load', 'data-act': 'load', text: '불러오기', 'aria-label': t.name + ' 불러오기', onclick: () => applyTemplate(t.id) }),
        el('button', { type: 'button', class: 'tpl-act', 'data-act': 'rename', text: '이름 바꾸기', 'aria-label': t.name + ' 이름 바꾸기', 'aria-expanded': String(open('rename')),
          onclick: () => (open('rename') ? closeMode(t.id, '[data-act=rename]') : openMode('rename', t.id, 'input[type=text]')) }),
        el('button', { type: 'button', class: 'tpl-act', 'data-act': 'overwrite', text: '덮어쓰기', title: '현재 설정으로 덮어쓰기', 'aria-label': t.name + '을(를) 현재 설정으로 덮어쓰기', 'aria-expanded': String(open('overwrite')),
          onclick: () => (open('overwrite') ? closeMode(t.id, '[data-act=overwrite]') : openMode('overwrite', t.id, '[data-act=confirm-cancel]')) }),
        el('button', { type: 'button', class: 'tpl-act btn-del', 'data-act': 'delete', text: '삭제', 'aria-label': t.name + ' 삭제', 'aria-expanded': String(open('delete')),
          onclick: () => (open('delete') ? closeMode(t.id, '[data-act=delete]') : openMode('delete', t.id, '[data-act=confirm-cancel]')) })
      ]));
      if (open('delete') || open('overwrite')) {
        const del = open('delete');
        li.appendChild(el('div', { class: 'tpl-confirm' + (del ? '' : ' is-overwrite'), role: 'group', 'aria-label': del ? '삭제 확인' : '덮어쓰기 확인' }, [
          el('p', { text: del ? '‘' + t.name + '’ 템플릿을 삭제할까요? 되돌릴 수 없어요.' : '‘' + t.name + '’을(를) 지금 편집 중인 설정으로 덮어쓸까요? 이전 설정은 사라져요.' }),
          el('div', { class: 'row' }, [
            el('button', { type: 'button', class: 'soft-btn', 'data-act': 'confirm-cancel', text: '취소', onclick: () => closeMode(t.id, '[data-act=' + (del ? 'delete' : 'overwrite') + ']') }),
            el('button', { type: 'button', class: del ? 'primary-btn danger-btn' : 'primary-btn', 'data-act': del ? 'confirm-delete' : 'confirm-overwrite', text: del ? '삭제하기' : '덮어쓰기',
              onclick: () => (del ? deleteTemplate(t.id) : overwriteTemplate(t.id)) })
          ])
        ]));
      }
      if (open('rename')) {
        const inputId = 'tpl-rename-' + t.id;
        const name = el('input', { type: 'text', class: 'input', id: inputId, value: t.name, autocomplete: 'off' });
        const form = el('form', { class: 'tpl-rename', novalidate: '' }, [
          el('label', { class: 'label', for: inputId, text: '새 이름' }), name,
          el('div', { class: 'row' }, [
            el('button', { type: 'button', class: 'soft-btn', text: '취소', onclick: () => closeMode(t.id, '[data-act=rename]') }),
            el('button', { type: 'submit', class: 'primary-btn', 'data-act': 'save-rename', text: '저장' })
          ])
        ]);
        form.addEventListener('submit', (ev) => { ev.preventDefault(); renameTemplate(t.id, name.value); });
        li.appendChild(form);
      }
      list.appendChild(li);
    });
    tplUi.flash = null;
  }
  function focusIn(id, sel) {
    const li = id && document.querySelector('.tpl-item[data-id="' + CSS.escape(id) + '"]');
    const target = li && li.querySelector(sel);
    if (!target) return;
    target.focus();
    if (target.tagName === 'INPUT' && target.type === 'text') target.select(); // rename: whole name selected
  }
  function defaultTemplateName() {
    const names = new Set(templates.map((t) => t.name));
    let n = templates.length + 1;
    while (names.has('템플릿 ' + n)) n++;
    return '템플릿 ' + n;
  }
  function checkName(raw, allowDefault) {
    let name = String(raw || '').trim();
    if (!name && allowDefault) name = defaultTemplateName();
    const n = cpLen(name);
    if (!n) return { error: '템플릿 이름을 입력해 주세요.' };
    if (n > 40) return { error: '템플릿 이름은 40자까지 쓸 수 있어요.' };
    return { name };
  }
  function persistTemplates(prev) {
    if (!saveTemplates()) { templates = prev; renderTemplates(); return false; }
    return true;
  }
  $('tpl-save-form').addEventListener('submit', (e) => {
    e.preventDefault();
    history.commit();
    const c = checkName($('tpl-name').value, true);
    if (c.error) { notify(c.error, 'error'); $('tpl-name').focus(); return; }
    const prev = templates.slice();
    const now = new Date().toISOString();
    const t = Object.assign({ id: newId(new Set(templates.map((x) => x.id))), name: c.name }, stateToSchema(state), { createdAt: now, updatedAt: now });
    templates = [t].concat(templates);
    if (!persistTemplates(prev)) return;
    tplUi.flash = new Set([t.id]);
    $('tpl-name').value = '';
    $('tpl-name').placeholder = defaultTemplateName();
    renderTemplates();
    notify('‘' + t.name + '’ 템플릿을 저장했어요.', 'ok');
  });
  function applyTemplate(id) {
    const t = templates.find((x) => x.id === id);
    if (!t) return;
    history.commit();
    state = schemaToState(t, state);
    ui.selected = state.texts.length ? state.texts[state.texts.length - 1].id : (ui.image ? 'image' : null);
    ui.textId = isText(ui.selected) ? ui.selected : null;
    history.commit();
    syncAll();
    notify('‘' + t.name + '’ 템플릿을 불러왔어요. 이미지는 그대로예요.', 'ok', { label: '되돌리기', fn: doUndo });
  }
  function renameTemplate(id, raw) {
    const c = checkName(raw, false);
    if (c.error) { notify(c.error, 'error'); return; }
    const prev = templates.slice();
    templates = templates.map((t) => (t.id === id ? Object.assign(clone(t), { name: c.name, updatedAt: new Date().toISOString() }) : t));
    if (!persistTemplates(prev)) return;
    closeMode(id, '[data-act=rename]');
    notify('이름을 ‘' + c.name + '’(으)로 바꿨어요.', 'ok');
  }
  function overwriteTemplate(id) {
    history.commit();
    const prev = templates.slice();
    let name = '';
    templates = templates.map((t) => {
      if (t.id !== id) return t;
      name = t.name;
      return Object.assign({ id: t.id, name: t.name }, stateToSchema(state), { createdAt: t.createdAt, updatedAt: new Date().toISOString() });
    });
    if (!persistTemplates(prev)) return;
    tplUi.flash = new Set([id]);
    closeMode(id, '[data-act=overwrite]');
    notify('‘' + name + '’ 템플릿을 현재 설정으로 덮어썼어요.', 'ok');
  }
  function deleteTemplate(id) {
    const t = templates.find((x) => x.id === id);
    const prev = templates.slice();
    const idx = templates.findIndex((x) => x.id === id);
    templates = templates.filter((x) => x.id !== id);
    if (!persistTemplates(prev)) return;
    tplUi.mode = null; tplUi.id = null;
    renderTemplates();
    const next = templates[Math.min(idx, templates.length - 1)];
    if (next) focusIn(next.id, '[data-act=load]'); else $('tpl-name').focus();
    $('tpl-name').placeholder = defaultTemplateName();
    notify('‘' + (t ? t.name : '') + '’ 템플릿을 삭제했어요.', 'ok');
  }
  $('tpl-export-btn').addEventListener('click', () => {
    if (!templates.length) { notify('내보낼 템플릿이 없어요. 먼저 템플릿을 저장해 주세요.', 'error'); return; }
    const blob = new Blob([JSON.stringify(templatesDoc(), null, 2)], { type: 'application/json' });
    triggerDownload(blob, 'jjal-templates-' + stamp(new Date()).date + '.json');
    notify('템플릿 ' + templates.length + '개를 JSON으로 내보냈어요.', 'ok');
  });
  $('tpl-import-btn').addEventListener('click', () => $('tpl-import-input').click());
  $('tpl-import-input').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) importTemplatesFile(f);
  });

  /* =====================================================================
   * 8. Import / export JSON
   * =================================================================== */
  function stamp(d) {
    const p = (n) => String(n).padStart(2, '0');
    return { date: d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()), time: p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) };
  }
  async function importTemplatesFile(file) {
    if (file.size > 2 * 1024 * 1024) { notify('JSON 파일이 너무 커요(최대 2MB).', 'error'); return; }
    let text;
    try { text = await file.text(); } catch (e) { notify('파일을 읽을 수 없어요.', 'error'); return; }
    return importTemplatesText(text);
  }
  /** Locate the first JSON syntax error and describe it briefly in Korean ("3번째 줄 5번째 칸: …"). */
  function describeJsonError(src) {
    let i = 0;
    const fail = (what) => { throw { pos: i, what }; };
    const ws = () => { while (i < src.length && ' \t\n\r'.indexOf(src[i]) !== -1) i++; };
    const lit = (w) => { if (src.startsWith(w, i)) i += w.length; else fail('알 수 없는 값'); };
    const str = () => {
      i++;
      while (i < src.length) {
        const c = src[i];
        if (c === '"') { i++; return; }
        if (c === '\\') { i += 2; continue; }
        if (c < ' ') fail('문자열 안에 줄바꿈이 있어요');
        i++;
      }
      fail('따옴표(")가 닫히지 않았어요');
    };
    const num = () => { const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(src.slice(i)); if (!m) fail('알 수 없는 값'); i += m[0].length; };
    const val = () => {
      ws();
      const c = src[i];
      if (c === undefined) fail('내용이 중간에 끝났어요(괄호가 닫히지 않았을 수 있어요)');
      if (c === '{') {
        i++; ws();
        if (src[i] === '}') { i++; return; }
        for (;;) {
          ws();
          if (src[i] !== '"') fail(src[i] === '}' ? '마지막 항목 뒤에 쉼표(,)가 남아 있어요' : src[i] === undefined ? '내용이 중간에 끝났어요(} 가 없어요)' : '이름은 큰따옴표로 감싸야 해요');
          str(); ws();
          if (src[i] !== ':') fail('콜론(:)이 필요해요');
          i++; val(); ws();
          if (src[i] === ',') { i++; continue; }
          if (src[i] === '}') { i++; return; }
          fail(src[i] === undefined ? '내용이 중간에 끝났어요(} 가 없어요)' : '쉼표(,)나 } 가 필요해요');
        }
      }
      if (c === '[') {
        i++; ws();
        if (src[i] === ']') { i++; return; }
        for (;;) {
          ws();
          if (src[i] === ']') fail('마지막 항목 뒤에 쉼표(,)가 남아 있어요');
          val(); ws();
          if (src[i] === ',') { i++; continue; }
          if (src[i] === ']') { i++; return; }
          fail(src[i] === undefined ? '내용이 중간에 끝났어요(] 가 없어요)' : '쉼표(,)나 ] 가 필요해요');
        }
      }
      if (c === '"') return str();
      if (c === 't') return lit('true');
      if (c === 'f') return lit('false');
      if (c === 'n') return lit('null');
      if (c === '-' || (c >= '0' && c <= '9')) return num();
      fail(c === "'" ? '작은따옴표 대신 큰따옴표(")를 써야 해요' : '예상하지 못한 글자 ' + JSON.stringify(c));
    };
    try {
      if (!src.trim()) return '파일이 비어 있어요';
      val(); ws();
      if (i < src.length) fail('끝난 뒤에 다른 내용이 더 있어요');
      return '형식이 올바르지 않아요';
    } catch (err) {
      if (!err || err.pos === undefined) return '형식이 올바르지 않아요';
      const before = src.slice(0, err.pos).split('\n');
      return before.length + '번째 줄 ' + (before[before.length - 1].length + 1) + '번째 칸 — ' + err.what;
    }
  }
  /** Parse → validate everything → only then append + save. Returns {ok, message}. */
  function importTemplatesText(text) {
    let doc;
    try { doc = JSON.parse(String(text).replace(/^\uFEFF/, '')); }
    catch (e) {
      const msg = 'JSON 문법 오류: ' + describeJsonError(String(text).replace(/^\uFEFF/, ''));
      notify(msg, 'error'); return { ok: false, message: msg };
    }
    const r = validateDoc(doc);
    if (!r.ok) { const msg = validationMessage(r); notify(msg, 'error'); return { ok: false, message: msg }; }
    if (!r.templates.length) { const msg = '가져올 템플릿이 없어요(templates가 비어 있어요).'; notify(msg, 'error'); return { ok: false, message: msg }; }
    const incoming = normalizeTemplates(r.templates, templates);
    const prev = templates.slice();
    templates = incoming.concat(templates); // imported go on top, like newly created ones
    if (!persistTemplates(prev)) return { ok: false, message: 'save failed' };
    tplUi.flash = new Set(incoming.map((t) => t.id));
    tplUi.mode = null;
    renderTemplates();
    const msg = '템플릿 ' + incoming.length + '개를 가져왔어요.' + (r.migrated ? ' ' + V1_NOTE : '') + (incoming.renamed ? ' (겹치는 ID ' + incoming.renamed + '개는 새 ID로 바꿨어요)' : '');
    notify(msg, 'ok');
    return { ok: true, message: msg };
  }



  /* =====================================================================
   * 9. Download (await fonts, toBlob)
   * =================================================================== */
  /**
   * Render at full output size with the SAME render() on a canvas attached to the document
   * (lang="ko", so font fallback and measuring match the preview exactly), then toBlob.
   */
  async function exportCanvas(format) {
    format = format === 'jpeg' ? 'jpeg' : 'png';
    history.commit();
    await ensureFonts(state, 4000);
    const [W, H] = outSize();
    // JPEG has no alpha: fill a transparent background with white (same render function).
    const s = format === 'jpeg' && state.transparent ? Object.assign({}, state, { transparent: false, background: '#FFFFFF' }) : state;
    ui.adjustDraft = false;
    const r = renderFresh(s, ui.image, W, H, 'full');
    try {
      renderPreview(); // keep the preview identical to the file (fonts may have just loaded)
      const blob = await new Promise((res) => r.canvas.toBlob(res, 'image/' + format, format === 'jpeg' ? 0.92 : undefined));
      if (!blob) throw new Error('toBlob failed');
      return { blob, layout: r.info };
    } finally { r.canvas.remove(); }
  }
  async function exportBlob(format) { return (await exportCanvas(format)).blob; }
  function fileName(format) {
    const s = stamp(new Date());
    return 'jjal-' + state.ratio.replace(':', 'x') + '-' + s.date + '-' + s.time + (format === 'jpeg' ? '.jpg' : '.png');
  }
  function triggerDownload(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name; a.rel = 'noopener';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  let exporting = false;
  async function download(fmt) {
    if (exporting) return;
    exporting = true; exportBtn.disabled = true;
    try {
      const blob = await exportBlob(fmt);
      const name = fileName(fmt);
      triggerDownload(blob, name);
      let msg = name + ' 파일을 받았어요.';
      if (fmt === 'jpeg' && state.transparent) msg += ' JPEG는 투명을 지원하지 않아 흰색으로 채웠어요.';
      if (!ui.image) msg += ' (이미지 없이 텍스트만 담겼어요)';
      notify(msg, 'ok');
    } catch (e) {
      notify('파일을 만들지 못했어요. 다시 시도해 주세요.', 'error');
    } finally { exporting = false; exportBtn.disabled = false; }
  }

  /* =====================================================================
   * Boot
   * =================================================================== */
  function boot() {
    if (coarse) {
      $('empty-desc').textContent = 'PNG·JPEG, 10MB 이하 사진을 골라 주세요';
      $('empty-kbd').hidden = true;
    }
    const notices = [];
    const d = loadDraft();
    if (d && d.corrupt) notices.push('저장된 작업을 읽을 수 없어 기본 설정으로 시작해요.');
    else if (d) {
      state = d.settings;
      if (state.texts.some((t) => t.content.trim())) $('draft-hint').hidden = false;
    }
    const tl = loadTemplates();
    templates = tl.list;
    if (tl.corrupt) notices.push('저장된 템플릿을 읽을 수 없어 빈 목록으로 시작해요. (원래 내용은 따로 보관했어요)');
    if (tl.skipped) notices.push('저장된 템플릿 ' + tl.skipped + '개를 읽을 수 없어 건너뛰었어요. (원래 내용은 따로 보관했어요)');
    history.reset();
    const sel = d && !d.corrupt && d.selected && textById(d.selected) ? d.selected : (state.texts[0] ? state.texts[0].id : null);
    ui.selected = sel; ui.textId = sel;
    updateImageUi();
    renderPreview();
    sectionsFor('text');
    select(sel, { keepSections: true });
    renderTemplates();
    fitCanvas();
    renderPreview();
    refreshFontsThenRender();
    updateHistoryButtons();
    if (notices.length) notify(notices.join(' '), 'error');
    requestAnimationFrame(fitCanvas);
  }
  boot();

  // Automation hook, only with ?debug in the URL.
  if (/[?&]debug\b/.test(location.search)) {
    window.jjal = {
      exportBlob, exportCanvas, render, layoutText, validateDoc, validateImageFile, importTemplatesText,
      get state() { return clone(state); },
      get templates() { return clone(templates); },
      get layout() { return ui.layout; },
      get selected() { return ui.selected; },
      get hasImage() { return !!ui.image; },
      select: (id) => select(id),
      addText, deleteText, duplicateText, moveLayer,
      history: { undo: doUndo, redo: doRedo }
    };
  }
})();
