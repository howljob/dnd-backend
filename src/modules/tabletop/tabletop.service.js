const path = require('path');
const fs = require('fs/promises');
const crypto = require('crypto');
const pool = require('../../db/pool');
const dice = require('./dice');
const profileService = require('../profile/profile.service');
const portraitStorage = require('../profile/portrait-storage');

const UPLOADS_VTT_DIR = path.join(process.cwd(), 'uploads', 'vtt');
const ALLOWED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const ALLOWED_AUDIO_MIME = new Set(['audio/mpeg', 'audio/mp3', 'audio/ogg', 'audio/wav', 'audio/x-wav', 'audio/wave']);
const MAX_MAP_BYTES = 12 * 1024 * 1024;
const MAX_TOKEN_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const UPLOAD_FILE_RE = /^\/uploads\/vtt\/[a-f0-9]{32}\.(png|jpg|webp|gif|mp3|ogg|wav)$/i;
// Портрет персонажа (uploads/portraits) тоже годится картинкой токена.
const PORTRAIT_URL_RE = /^\/uploads\/portraits\/[A-Za-z0-9_.-]+\.(png|jpe?g|webp|gif)$/i;
// Минимум 4 px: на картах с мелкой клеткой полклетки — это 8–10 px, прежний порог 16 px
// откатывал такой размер к 0,75 клетки.
const TOKEN_SIZE_MIN = 4;
const TOKEN_SIZE_MAX = 1600;

/** Виды файлов библиотеки стола: карта, картинка токена, музыка. */
const FILE_KINDS = {
  map: { mimes: ALLOWED_IMAGE_MIME, maxBytes: MAX_MAP_BYTES, badType: 'INVALID_IMAGE_TYPE', badTypeMessage: 'Invalid image type' },
  image: { mimes: ALLOWED_IMAGE_MIME, maxBytes: MAX_TOKEN_IMAGE_BYTES, badType: 'INVALID_IMAGE_TYPE', badTypeMessage: 'Invalid image type' },
  audio: { mimes: ALLOWED_AUDIO_MIME, maxBytes: MAX_AUDIO_BYTES, badType: 'INVALID_AUDIO_TYPE', badTypeMessage: 'Invalid audio type' }
};

// Музыка стола: один трек на сцену, живёт в опубликованном состоянии (слышат все).
// startedAt ставит сервер — чтобы часы игроков не влияли на синхронизацию;
// offset — с какой секунды трека пошло воспроизведение (или где поставили паузу).
const DEFAULT_MUSIC_STATE = {
  url: null, fileId: null, name: '', playing: false, loop: false, offset: 0, startedAt: null, updatedAt: null
};

const DEFAULT_SCENE_STATE = {
  music: DEFAULT_MUSIC_STATE,
  mapUrl: null,
  mapSize: { w: 2400, h: 1600 },
  // feetPerCell — сколько футов в клетке (калибровка сетки по карте), для линейки и шаблонов.
  grid: { enabled: false, cellPx: 70, offsetX: 0, offsetY: 0, feetPerCell: 5 },
  tokens: [],
  templates: [],
  measure: { active: false, points: [] },
  initiative: { active: false, round: 1, turnIndex: 0, entries: [] },
  gmNotes: [],
  // Туман: enabled — весь лист скрыт, ops — по порядку «открыть/скрыть» круг или прямоугольник.
  fog: { enabled: false, ops: [], revealed: [] },
  // Рисунки (кисть, круг, прямоугольник) — живут в опубликованной сцене, рисуют все, видят все сразу.
  drawings: []
};

function createHttpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function isUuid(value) {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function requireAuthUser(auth) {
  if (!auth || !isUuid(auth.userId)) {
    throw createHttpError(401, 'Unauthorized');
  }
}

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return patch;
  }
  const out = { ...base };
  for (const key of Object.keys(patch)) {
    const pv = patch[key];
    const bv = out[key];
    if (
      pv
      && typeof pv === 'object'
      && !Array.isArray(pv)
      && bv
      && typeof bv === 'object'
      && !Array.isArray(bv)
    ) {
      out[key] = deepMerge(bv, pv);
    } else {
      out[key] = pv;
    }
  }
  return out;
}

function mergeScenePatch(current, patch) {
  if (!patch || typeof patch !== 'object') {
    return normalizeSceneState(current);
  }

  const curTok = Array.isArray(current.tokens) ? current.tokens : [];
  let next = { ...current };

  if (Array.isArray(patch.tokens)) {
    // Полная замена списка — только когда клиент явно просит (tokensMode: 'replace': удаление токена).
    // Во всех остальных случаях список сливается по id: знакомые токены получают новые поля,
    // незнакомые добавляются в конец, а те, кого в присланном списке нет, остаются на месте.
    // Раньше список с новым токеном принимался целиком — и если у приславшего он успел устареть,
    // чужие токены пропадали или откатывались назад.
    if (patch.tokensMode === 'replace') {
      next.tokens = patch.tokens.filter((t) => t && t.id);
    } else {
      const byId = new Map(curTok.map((t) => [t.id, { ...t }]));
      for (const p of patch.tokens) {
        if (!p || !p.id) continue;
        if (byId.has(p.id)) Object.assign(byId.get(p.id), p);
        else byId.set(p.id, { ...p });
      }
      next.tokens = Array.from(byId.values());
    }
    const { tokens: _t, tokensMode: _m, tokensRemove: _r, ...rest } = patch;
    next = deepMerge(next, rest);
  } else {
    const { tokensRemove: _r, ...rest } = patch;
    next = deepMerge(current, rest);
  }

  // Удаление токенов по id (tokensRemove): клиенту не нужно присылать весь список —
  // и в черновик не попадают чужие «живые» значения остальных токенов.
  if (Array.isArray(patch.tokensRemove) && patch.tokensRemove.length) {
    const gone = new Set(patch.tokensRemove.map((id) => String(id)));
    next.tokens = (Array.isArray(next.tokens) ? next.tokens : []).filter((t) => t && !gone.has(String(t.id)));
  }

  return normalizeSceneState(next);
}

function normalizeSceneState(raw) {
  return deepMerge({ ...DEFAULT_SCENE_STATE }, raw && typeof raw === 'object' ? raw : {});
}

const TOKEN_MAX_CONDITIONS = 12;
const TOKEN_HP_FIELDS = ['hpCurrent', 'hpMax', 'tempHp'];
// Отметка на токене: dead — мёртв, dying — умирает, none — отметку не показывать;
// поля нет (null) — отметка ставится сама по хитам (см. tokenLifeMark).
const TOKEN_LIFE_STATES = new Set(['dead', 'dying', 'none']);

/**
 * Какую отметку показывать на токене: «мёртв», «умирает» или ничего. Выставленное вручную
 * главнее; иначе при нуле хитов персонаж игрока «умирает» (у него спасброски от смерти),
 * а существо без владельца — «мёртв». Нужна на сервере, потому что чужие хиты игрокам не уходят.
 */
function tokenLifeMark(token) {
  if (!token || typeof token !== 'object') return null;
  if (token.lifeState === 'dead' || token.lifeState === 'dying') return token.lifeState;
  if (token.lifeState === 'none') return null;
  if (token.hpCurrent === null || token.hpCurrent === undefined) return null;
  if (Number(token.hpCurrent) > 0 || !(Number(token.hpMax) > 0)) return null;
  return token.ownerUserId || token.characterId ? 'dying' : 'dead';
}

function clampNumberOrNull(value, min, max) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function shortText(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** Состояния токена: значок + подпись (стандартное состояние из вики или своё). */
function sanitizeTokenConditions(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((c) => c && typeof c === 'object')
    .slice(0, TOKEN_MAX_CONDITIONS)
    .map((c) => ({
      id: shortText(c.id, 40) || `c-${Math.random().toString(36).slice(2, 10)}`,
      slug: shortText(c.slug, 40) || null,
      icon: shortText(c.icon, 8) || '●',
      label: shortText(c.label, 40)
    }));
}

/** Линейка: до 8 точек с числовыми координатами, кто мерит, когда. */
function sanitizeMeasure(measure, userId) {
  const points = Array.isArray(measure?.points)
    ? measure.points
      .filter((p) => p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)))
      .slice(0, 8)
      .map((p) => ({ x: Math.round(Number(p.x)), y: Math.round(Number(p.y)) }))
    : [];
  return {
    active: points.length >= 2,
    points,
    userId: userId || null,
    label: shortText(measure?.label, 60),
    at: Date.now()
  };
}

/* --- Рисунки: кисть (ломаная), круг, прямоугольник --- */

const DRAWING_KINDS = new Set(['path', 'circle', 'rect']);
const DRAWINGS_MAX = 300;
const DRAWING_POINTS_MAX = 600;
const COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

function sanitizeColor(value, fallback) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s === 'none') return 'none';
  return COLOR_RE.test(s) ? s.toLowerCase() : fallback;
}

/** Один рисунок с клиента → безопасная запись (автор и время ставит сервер). */
function sanitizeDrawing(raw, userId) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = typeof raw.kind === 'string' ? raw.kind : '';
  if (!DRAWING_KINDS.has(kind)) return null;
  const num = (v, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.round(Math.min(max, Math.max(min, n)));
  };
  const out = {
    id: shortText(raw.id, 40) || crypto.randomUUID(),
    kind,
    stroke: sanitizeColor(raw.stroke, '#ffffff'),
    fill: kind === 'path' ? 'none' : sanitizeColor(raw.fill, 'none'),
    width: num(raw.width, 1, 20) ?? 3,
    userId: userId || null,
    at: Date.now()
  };
  if (kind === 'path') {
    const points = Array.isArray(raw.points) ? raw.points : [];
    out.points = points
      .filter((p) => p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)))
      .slice(0, DRAWING_POINTS_MAX)
      .map((p) => ({ x: num(p.x, -100000, 100000), y: num(p.y, -100000, 100000) }));
    if (out.points.length < 2) return null;
    return out;
  }
  out.x = num(raw.x, -100000, 100000);
  out.y = num(raw.y, -100000, 100000);
  if (out.x === null || out.y === null) return null;
  if (kind === 'circle') {
    out.r = num(raw.r, 2, 10000);
    if (out.r === null) return null;
    return out;
  }
  out.w = num(raw.w, 2, 20000);
  out.h = num(raw.h, 2, 20000);
  if (out.w === null || out.h === null) return null;
  return out;
}

/**
 * Операции над списком рисунков: add (новые), remove (по id), clear.
 * Игрок добавляет свои и удаляет только свои; мастер — любые. Лишние старые
 * рисунки сверх лимита отбрасываются.
 */
function applyDrawingOps(current, ops, { userId, isGm }) {
  const list = Array.isArray(current) ? current.filter((d) => d && d.id) : [];
  const src = ops && typeof ops === 'object' && !Array.isArray(ops) ? ops : {};
  let next = list;
  if (src.clear) {
    next = isGm ? [] : next.filter((d) => String(d.userId || '') !== String(userId || ''));
  }
  if (Array.isArray(src.remove) && src.remove.length) {
    const ids = new Set(src.remove.map((id) => shortText(id, 40)).filter(Boolean));
    next = next.filter((d) => !ids.has(d.id) || (!isGm && String(d.userId || '') !== String(userId || '')));
  }
  // Сдвиг и размер: меняется только геометрия (x, y, r, w, h, points), автор/цвета/время остаются.
  if (Array.isArray(src.update) && src.update.length) {
    const updates = new Map(src.update.filter((u) => u && u.id).map((u) => [shortText(u.id, 40), u]));
    next = next.map((d) => {
      const u = updates.get(d.id);
      if (!u) return d;
      if (!isGm && String(d.userId || '') !== String(userId || '')) return d;
      const geometry = {};
      for (const key of ['x', 'y', 'r', 'w', 'h', 'points']) {
        if (key in u) geometry[key] = u[key];
      }
      const merged = sanitizeDrawing({ ...d, ...geometry }, d.userId);
      if (!merged) return d;
      return { ...merged, id: d.id, userId: d.userId, at: d.at, stroke: d.stroke, fill: d.fill, width: d.width };
    });
  }
  if (Array.isArray(src.add) && src.add.length) {
    const existing = new Set(next.map((d) => d.id));
    for (const raw of src.add.slice(0, 20)) {
      const d = sanitizeDrawing(raw, userId);
      if (!d || existing.has(d.id)) continue;
      existing.add(d.id);
      next = [...next, d];
    }
  }
  if (next.length > DRAWINGS_MAX) next = next.slice(next.length - DRAWINGS_MAX);
  return next;
}

/** Поля токена, которые приходят с клиента, приводим к безопасным значениям. */
function sanitizeToken(token) {
  if (!token || typeof token !== 'object') return token;
  const out = { ...token };
  for (const key of TOKEN_HP_FIELDS) {
    if (key in out) out[key] = clampNumberOrNull(out[key], 0, 9999);
  }
  if ('conditions' in out) out.conditions = sanitizeTokenConditions(out.conditions);
  if ('gmNote' in out) out.gmNote = shortText(out.gmNote, 2000);
  // Заметка мастера есть, но значок 📝 на токене спрятан.
  if ('hideNoteIcon' in out) out.hideNoteIcon = out.hideNoteIcon === true || out.hideNoteIcon === 'true';
  if ('label' in out) out.label = shortText(out.label, 80);
  // Картинка токена — файл из библиотеки игры (/uploads/vtt/…) или портрет персонажа.
  if ('imageUrl' in out) {
    const url = shortText(out.imageUrl, 200);
    const fromLibrary = url && UPLOAD_FILE_RE.test(url) && !/\.(mp3|ogg|wav)$/i.test(url);
    out.imageUrl = fromLibrary || (url && PORTRAIT_URL_RE.test(url)) ? url : null;
  }
  // Размер — в пикселях карты, в разумных пределах.
  if ('size' in out) {
    const size = Number(out.size);
    out.size = Number.isFinite(size) ? Math.min(TOKEN_SIZE_MAX, Math.max(TOKEN_SIZE_MIN, Math.round(size))) : 48;
  }
  // Закреплён на карте: часть карты, никто не двигает (снять может только мастер).
  if ('locked' in out) out.locked = Boolean(out.locked);
  // Поворот картинки токена в градусах, 0–359 (360 и больше — по кругу, отрицательные — тоже).
  if ('rotation' in out) {
    const deg = Number(out.rotation);
    out.rotation = Number.isFinite(deg) ? ((Math.round(deg) % 360) + 360) % 360 : 0;
  }
  // Слой: токен с большим числом рисуется поверх остальных («Наверх» / «Вниз» в карточке).
  if ('z' in out) {
    const z = Number(out.z);
    out.z = Number.isFinite(z) ? Math.max(-1000, Math.min(1000, Math.round(z))) : 0;
  }
  // Отметка «мёртв / умирает», выставленная вручную; иначе null — ставится сама по хитам.
  if ('lifeState' in out) out.lifeState = TOKEN_LIFE_STATES.has(out.lifeState) ? out.lifeState : null;
  // Кадрирование картинки токена: приближение (1–5) и сдвиг в процентах размера токена.
  if ('imgScale' in out) {
    const s = Number(out.imgScale);
    out.imgScale = Number.isFinite(s) ? Math.max(1, Math.min(5, Math.round(s * 100) / 100)) : 1;
  }
  for (const key of ['imgX', 'imgY']) {
    if (key in out) {
      const v = Number(out[key]);
      out[key] = Number.isFinite(v) ? Math.max(-200, Math.min(200, Math.round(v))) : 0;
    }
  }
  // Подпись с именем под токеном: по умолчанию скрыта, мастер включает галочкой.
  if ('showName' in out) out.showName = out.showName === true || out.showName === 'true';
  // Цифры хитов под токеном показываются только по двойному клику (галочка в карточке токена).
  if ('hpOnDblClick' in out) out.hpOnDblClick = out.hpOnDblClick === true || out.hpOnDblClick === 'true';
  return out;
}

/**
 * Музыка сцены (пишет только мастер): файл из библиотеки, играет/пауза, повтор,
 * позиция. Время старта ставит сервер при каждом включении воспроизведения.
 */
function sanitizeMusic(patch, current) {
  const cur = { ...DEFAULT_MUSIC_STATE, ...(current && typeof current === 'object' ? current : {}) };
  const src = patch && typeof patch === 'object' ? patch : {};
  const out = { ...cur };
  if ('url' in src) {
    const url = shortText(src.url, 200);
    out.url = url && UPLOAD_FILE_RE.test(url) && /\.(mp3|ogg|wav)$/i.test(url) ? url : null;
    if (!out.url) {
      out.fileId = null;
      out.name = '';
      out.playing = false;
      out.offset = 0;
    }
  }
  if ('fileId' in src) out.fileId = isUuid(src.fileId) ? src.fileId : null;
  if ('name' in src) out.name = shortText(src.name, 255);
  if ('loop' in src) out.loop = Boolean(src.loop);
  if ('offset' in src) out.offset = clampNumberOrNull(Number(src.offset) * 1000, 0, 86400 * 1000) / 1000 || 0;
  if ('playing' in src) out.playing = Boolean(src.playing) && Boolean(out.url);
  const now = Date.now();
  if (out.playing) {
    // Любое изменение при воспроизведении (включение, перемотка) — новая точка отсчёта.
    const restarted = !cur.playing || 'offset' in src || ('url' in src && src.url !== cur.url);
    out.startedAt = restarted || !cur.startedAt ? now : cur.startedAt;
  } else {
    out.startedAt = null;
  }
  out.updatedAt = now;
  return out;
}

/**
 * Что из опубликованной сцены видит игрок: без скрытых объектов и заметок мастера;
 * хиты — только у своих токенов (мастер видит хиты всех).
 */
function filterPublishedStateForPlayer(state, viewerUserId = null) {
  const normalized = normalizeSceneState(state);
  const out = JSON.parse(JSON.stringify(normalized));
  delete out.gmNotes;
  delete out.publishBase;
  if (Array.isArray(out.tokens)) {
    out.tokens = out.tokens
      .filter((t) => !t.hidden && t.visibility !== 'gm')
      .map((t) => {
        const copy = { ...t };
        delete copy.gmNote;
        delete copy.hideNoteIcon;
        // Отметку «мёртв / умирает» видят все — считаем её здесь, пока хиты ещё не отрезаны.
        copy.lifeMark = tokenLifeMark(t);
        const isOwner = viewerUserId && copy.ownerUserId && String(copy.ownerUserId) === String(viewerUserId);
        if (!isOwner) {
          for (const key of TOKEN_HP_FIELDS) delete copy[key];
        }
        return copy;
      });
  }
  if (Array.isArray(out.templates)) {
    out.templates = out.templates.filter((t) => !t.hidden && t.visibility !== 'gm');
  }
  return out;
}

/* --- Публикация: черновик мастера сливается с «живой» сценой, а не затирает её --- */

// Что меняется прямо во время игры и всегда берётся из живой сцены.
const PUBLISH_LIVE_KEYS = ['drawings', 'measure', 'initiative', 'music'];
// Поля токена, которые игроки меняют сами во время игры.
const TOKEN_LIVE_FIELDS = ['x', 'y', 'size', 'rotation', 'hpCurrent', 'hpMax', 'tempHp', 'conditions', 'z', 'lifeState'];

/** Сравнение значений сцены по содержимому (порядок ключей не важен, undefined = «нет поля»). */
function deepEqual(a, b) {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  const aArr = Array.isArray(a);
  if (aArr !== Array.isArray(b)) return false;
  if (aArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (a[key] === undefined && b[key] === undefined) continue;
    if (!deepEqual(a[key], b[key])) return false;
  }
  return true;
}

/** Черновик без служебного снимка прошлой публикации (клиенту он не нужен). */
function withoutPublishBase(state) {
  if (!state || typeof state !== 'object' || !('publishBase' in state)) return state;
  const { publishBase: _base, ...rest } = state;
  return rest;
}

/**
 * Токены при публикации. base — токены на момент прошлой публикации (или null, если
 * сцена публикуется впервые после появления слияния).
 * - есть и в черновике, и в игре: берём живой токен и накладываем только то, что мастер
 *   поменял в черновике после прошлой публикации;
 * - только в черновике: новый — добавляем; был опубликован раньше — значит, его убрали
 *   в игре, не возвращаем;
 * - только в игре: появился во время игры — оставляем; был в прошлой публикации — значит,
 *   мастер удалил его в черновике, убираем.
 */
function mergeTokensForPublish(draftTokens, publishedTokens, baseTokens) {
  const ok = (t) => t && typeof t === 'object' && t.id;
  const draftList = (Array.isArray(draftTokens) ? draftTokens : []).filter(ok);
  const pubList = (Array.isArray(publishedTokens) ? publishedTokens : []).filter(ok);
  const baseById = new Map((Array.isArray(baseTokens) ? baseTokens : []).filter(ok).map((t) => [t.id, t]));
  const pubById = new Map(pubList.map((t) => [t.id, t]));
  const draftIds = new Set();
  const out = [];
  for (const d of draftList) {
    if (draftIds.has(d.id)) continue;
    draftIds.add(d.id);
    const p = pubById.get(d.id);
    const b = baseById.get(d.id);
    if (!p) {
      if (!b) out.push({ ...d });
      continue;
    }
    if (!b) {
      // Снимка нет (старая сцена): токен игрока живёт в игре — его положение, хиты и
      // состояния берём оттуда; остальное (и токены без владельца) — из черновика.
      const t = { ...d };
      if (p.ownerUserId) {
        for (const field of TOKEN_LIVE_FIELDS) {
          if (field in p) t[field] = p[field];
        }
      }
      out.push(t);
      continue;
    }
    const t = { ...p };
    const keys = new Set([...Object.keys(d), ...Object.keys(b)]);
    for (const key of keys) {
      if (deepEqual(d[key], b[key])) continue;
      if (key in d) t[key] = d[key];
      else delete t[key];
    }
    out.push(t);
  }
  for (const p of pubList) {
    if (draftIds.has(p.id) || baseById.has(p.id)) continue;
    out.push({ ...p });
  }
  return out;
}

/**
 * Публикация сцены: что мастер подготовил в черновике — уходит игрокам, а то, что успело
 * измениться в самой игре (ходы игроков, хиты, рисунки, инициатива, музыка), сохраняется.
 * Возвращает новое опубликованное состояние и новый черновик (со снимком publishBase —
 * по нему в следующий раз видно, что именно мастер поменял в черновике).
 */
function mergeForPublish(draftRaw, publishedRaw) {
  const draft = normalizeSceneState(draftRaw);
  const live = withoutPublishBase(normalizeSceneState(publishedRaw));
  const base = draft.publishBase && typeof draft.publishBase === 'object' && !Array.isArray(draft.publishBase)
    ? draft.publishBase
    : null;
  const published = { ...live };
  const snapshot = {};
  for (const key of Object.keys(draft)) {
    if (key === 'publishBase' || key === 'tokens' || PUBLISH_LIVE_KEYS.includes(key)) continue;
    const changedInDraft = !base || !(key in base) || !deepEqual(draft[key], base[key]);
    published[key] = changedInDraft || !(key in live) ? draft[key] : live[key];
    snapshot[key] = published[key];
  }
  published.tokens = mergeTokensForPublish(draft.tokens, live.tokens, base ? base.tokens : null);
  snapshot.tokens = published.tokens;
  const nextDraft = { ...draft, ...snapshot, publishBase: JSON.parse(JSON.stringify(snapshot)) };
  return { published, draft: nextDraft };
}

/**
 * Открыть транзакцию и заблокировать строку сцены: две правки одной сцены, пришедшие
 * одновременно, выполняются по очереди, и вторая не затирает первую.
 */
async function withLockedScene(gameId, sceneId, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const res = await client.query(
      `SELECT ${SCENE_ROW_COLUMNS} FROM tabletop_scenes WHERE game_id = $1 AND id = $2 FOR UPDATE`,
      [gameId, sceneId]
    );
    if (!res.rows[0]) {
      throw createHttpError(404, 'Scene not found');
    }
    const out = await fn(client, res.rows[0]);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function getMyMembership(auth, gameId) {
  requireAuthUser(auth);
  if (!isUuid(gameId)) {
    throw createHttpError(400, 'Invalid game id');
  }

  const result = await pool.query(
    `SELECT member_role, status
     FROM game_memberships
     WHERE game_id = $1 AND user_id = $2
     LIMIT 1`,
    [gameId, auth.userId]
  );

  const row = result.rows[0];
  if (!row || row.status !== 'approved') {
    throw createHttpError(403, 'Not an approved member of this game');
  }

  return { isGm: row.member_role === 'gm' };
}

async function assertGameExists(gameId) {
  const result = await pool.query('SELECT id FROM games WHERE id = $1 LIMIT 1', [gameId]);
  if (!result.rows[0]) {
    throw createHttpError(404, 'Game not found');
  }
}

/**
 * Черновик, каким его видит мастер: его заготовки поверх живой игры — то есть ровно то,
 * что получат игроки, если нажать «Опубликовать» сейчас. Так мастер и в режиме черновика
 * сразу видит ходы игроков (положение, хиты, состояния их токенов), а не картину на
 * момент прошлой публикации. Считается тем же слиянием, что и сама публикация.
 */
function previewDraftForGm(draftRaw, publishedRaw) {
  return withoutPublishBase(mergeForPublish(draftRaw, publishedRaw).published);
}

function mapSceneRow(row, { forPlayer, isGm, viewerUserId = null }) {
  const draft = isGm ? previewDraftForGm(row.draft_state, row.published_state) : null;
  const published = withoutPublishBase(normalizeSceneState(row.published_state));

  return {
    id: row.id,
    gameId: row.game_id,
    name: row.name,
    sortOrder: row.sort_order,
    isActive: row.is_active,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    draftState: isGm ? draft : undefined,
    publishedState: forPlayer ? filterPublishedStateForPlayer(published, viewerUserId) : published,
    publishedStateGmView: isGm ? published : undefined
  };
}

async function ensureDefaultScene(gameId) {
  const cnt = await pool.query(
    'SELECT COUNT(*)::int AS c FROM tabletop_scenes WHERE game_id = $1',
    [gameId]
  );
  if (Number(cnt.rows[0].c) > 0) {
    return;
  }

  const payload = JSON.stringify(DEFAULT_SCENE_STATE);
  await pool.query(
    `INSERT INTO tabletop_scenes (game_id, name, sort_order, is_active, draft_state, published_state)
     VALUES ($1, 'Main', 0, true, $2::jsonb, $2::jsonb)`,
    [gameId, payload]
  );
}

async function getTabletopBundle(auth, gameId) {
  await assertGameExists(gameId);
  const { isGm } = await getMyMembership(auth, gameId);
  await ensureDefaultScene(gameId);

  const scenesResult = await pool.query(
    `SELECT id, game_id, name, sort_order, is_active, draft_state, published_state, created_at, updated_at
     FROM tabletop_scenes
     WHERE game_id = $1
     ORDER BY sort_order ASC, created_at ASC`,
    [gameId]
  );

  const allScenes = scenesResult.rows.map((row) => mapSceneRow(row, { forPlayer: !isGm, isGm, viewerUserId: auth.userId }));

  const active = allScenes.find((s) => s.isActive) || allScenes[0] || null;
  // Игрок получает только ту сцену, на которой идёт игра: остальные (заготовки мастера
  // на будущее) ему не отправляются вовсе.
  const scenes = isGm ? allScenes : (active ? [active] : []);

  return {
    gameId,
    isGm,
    editorMode: isGm,
    scenes,
    activeSceneId: active?.id || null,
    // Серверные часы — клиент считает сдвиг своих часов и синхронизирует музыку.
    serverNow: Date.now()
  };
}

const SCENE_ROW_COLUMNS = 'id, game_id, name, sort_order, is_active, draft_state, published_state, created_at, updated_at';

/** Название сцены: без лишних пробелов, не длиннее 180 знаков, пустое → 'Scene'. */
function normalizeSceneName(raw) {
  const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 180) : '';
  return name || 'Scene';
}

/** Две сцены одной игры не могут называться одинаково (регистр и пробелы не в счёт). */
async function assertSceneNameFree(gameId, name, { exceptSceneId = null, client = pool } = {}) {
  const res = await client.query(
    `SELECT id FROM tabletop_scenes
     WHERE game_id = $1 AND lower(name) = lower($2) AND ($3::uuid IS NULL OR id <> $3::uuid)
     LIMIT 1`,
    [gameId, name, exceptSceneId]
  );
  if (res.rows[0]) {
    const err = createHttpError(409, 'Scene with this name already exists');
    err.code = 'SCENE_NAME_TAKEN';
    throw err;
  }
}

/** Следующий порядковый номер — новая сцена встаёт в конец списка. */
async function nextSceneSortOrder(gameId, client = pool) {
  const res = await client.query(
    'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM tabletop_scenes WHERE game_id = $1',
    [gameId]
  );
  return Number(res.rows[0]?.next) || 0;
}

async function createScene(auth, gameId, data) {
  const { isGm } = await getMyMembership(auth, gameId);
  if (!isGm) {
    throw createHttpError(403, 'Only GM can create scenes');
  }

  const payload = data && typeof data === 'object' ? data : {};
  const name = normalizeSceneName(payload.name);
  await assertSceneNameFree(gameId, name);
  const sortOrder = Number.isFinite(Number(payload.sortOrder)) ? Number(payload.sortOrder) : await nextSceneSortOrder(gameId);

  const stateJson = JSON.stringify(DEFAULT_SCENE_STATE);
  const result = await pool.query(
    `INSERT INTO tabletop_scenes (game_id, name, sort_order, is_active, draft_state, published_state)
     VALUES ($1, $2, $3, false, $4::jsonb, $4::jsonb)
     RETURNING ${SCENE_ROW_COLUMNS}`,
    [gameId, name, sortOrder, stateJson]
  );

  return mapSceneRow(result.rows[0], { forPlayer: false, isGm: true });
}

async function renameScene(auth, gameId, sceneId, data) {
  const { isGm } = await getMyMembership(auth, gameId);
  if (!isGm) {
    throw createHttpError(403, 'Only GM can rename scenes');
  }
  if (!isUuid(sceneId)) {
    throw createHttpError(400, 'Invalid scene id');
  }
  const payload = data && typeof data === 'object' ? data : {};
  if (typeof payload.name !== 'string' || !payload.name.trim()) {
    throw createHttpError(400, 'name required');
  }
  const name = normalizeSceneName(payload.name);
  await assertSceneNameFree(gameId, name, { exceptSceneId: sceneId });

  const result = await pool.query(
    `UPDATE tabletop_scenes SET name = $3, updated_at = now()
     WHERE game_id = $1 AND id = $2
     RETURNING ${SCENE_ROW_COLUMNS}`,
    [gameId, sceneId, name]
  );
  if (!result.rows[0]) {
    throw createHttpError(404, 'Scene not found');
  }
  return mapSceneRow(result.rows[0], { forPlayer: false, isGm: true });
}

/**
 * Удалить сцену. Активную и единственную удалить нельзя — стол без сцены не живёт,
 * а игроки смотрят именно активную.
 */
async function deleteScene(auth, gameId, sceneId) {
  const { isGm } = await getMyMembership(auth, gameId);
  if (!isGm) {
    throw createHttpError(403, 'Only GM can delete scenes');
  }
  if (!isUuid(sceneId)) {
    throw createHttpError(400, 'Invalid scene id');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const all = await client.query(
      'SELECT id, is_active FROM tabletop_scenes WHERE game_id = $1 FOR UPDATE',
      [gameId]
    );
    const target = all.rows.find((r) => r.id === sceneId);
    if (!target) {
      throw createHttpError(404, 'Scene not found');
    }
    if (target.is_active) {
      const err = createHttpError(409, 'Active scene cannot be deleted');
      err.code = 'SCENE_ACTIVE';
      throw err;
    }
    if (all.rows.length <= 1) {
      const err = createHttpError(409, 'The only scene cannot be deleted');
      err.code = 'SCENE_LAST';
      throw err;
    }
    await client.query('DELETE FROM tabletop_scenes WHERE game_id = $1 AND id = $2', [gameId, sceneId]);
    await client.query('COMMIT');
    return { id: sceneId };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

/** Имя копии: «Название (копия)», «Название (копия 2)», … — первое свободное. */
async function pickCopyName(gameId, baseName, client) {
  const existing = await client.query(
    'SELECT lower(name) AS n FROM tabletop_scenes WHERE game_id = $1',
    [gameId]
  );
  const taken = new Set(existing.rows.map((r) => r.n));
  const root = baseName.replace(/\s*\(копия(?: \d+)?\)$/i, '').trim() || baseName;
  for (let i = 1; i < 1000; i += 1) {
    const candidate = `${root} (копия${i > 1 ? ` ${i}` : ''})`.slice(0, 180);
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${root} (копия ${Date.now()})`.slice(0, 180);
}

/**
 * Дубликат сцены: карта, сетка, токены, туман, рисунки, инициатива — всё как в оригинале,
 * и черновик, и опубликованное. Линейка и воспроизведение музыки в копию не переносятся
 * (это сиюминутное состояние, а не содержимое сцены). Копия встаёт в конец списка, не активна.
 */
async function duplicateScene(auth, gameId, sceneId) {
  const { isGm } = await getMyMembership(auth, gameId);
  if (!isGm) {
    throw createHttpError(403, 'Only GM can duplicate scenes');
  }
  if (!isUuid(sceneId)) {
    throw createHttpError(400, 'Invalid scene id');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const src = await client.query(
      `SELECT ${SCENE_ROW_COLUMNS} FROM tabletop_scenes WHERE game_id = $1 AND id = $2 LIMIT 1`,
      [gameId, sceneId]
    );
    const row = src.rows[0];
    if (!row) {
      throw createHttpError(404, 'Scene not found');
    }
    const resetTransient = (state) => {
      const st = normalizeSceneState(state);
      st.measure = { ...DEFAULT_SCENE_STATE.measure, points: [] };
      if (st.music && typeof st.music === 'object') {
        st.music = { ...st.music, playing: false, startedAt: null, offset: 0 };
      }
      return st;
    };
    const name = await pickCopyName(gameId, row.name, client);
    const sortOrder = await nextSceneSortOrder(gameId, client);
    const inserted = await client.query(
      `INSERT INTO tabletop_scenes (game_id, name, sort_order, is_active, draft_state, published_state)
       VALUES ($1, $2, $3, false, $4::jsonb, $5::jsonb)
       RETURNING ${SCENE_ROW_COLUMNS}`,
      [gameId, name, sortOrder, JSON.stringify(resetTransient(row.draft_state)), JSON.stringify(resetTransient(row.published_state))]
    );
    await client.query('COMMIT');
    return mapSceneRow(inserted.rows[0], { forPlayer: false, isGm: true });
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function setActiveScene(auth, gameId, sceneId) {
  const { isGm } = await getMyMembership(auth, gameId);
  if (!isGm) {
    throw createHttpError(403, 'Only GM can change active scene');
  }
  if (!isUuid(sceneId)) {
    throw createHttpError(400, 'Invalid scene id');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'UPDATE tabletop_scenes SET is_active = false, updated_at = now() WHERE game_id = $1',
      [gameId]
    );
    const upd = await client.query(
      `UPDATE tabletop_scenes
       SET is_active = true, updated_at = now()
       WHERE game_id = $1 AND id = $2
       RETURNING id, game_id, name, sort_order, is_active, draft_state, published_state, created_at, updated_at`,
      [gameId, sceneId]
    );
    if (!upd.rows[0]) {
      throw createHttpError(404, 'Scene not found');
    }
    await client.query('COMMIT');
    return mapSceneRow(upd.rows[0], { forPlayer: false, isGm: true });
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function patchSceneState(auth, gameId, sceneId, body) {
  const { isGm } = await getMyMembership(auth, gameId);
  if (!isUuid(sceneId)) {
    throw createHttpError(400, 'Invalid scene id');
  }

  const payload = body && typeof body === 'object' ? body : {};
  const patch = payload.patch && typeof payload.patch === 'object' ? payload.patch : null;
  if (!patch) {
    throw createHttpError(400, 'patch object required');
  }

  const target = payload.target === 'published' ? 'published' : 'draft';
  if (!isGm && target === 'draft') {
    throw createHttpError(403, 'Players cannot edit draft');
  }

  // Чтение и запись сцены — в одной транзакции с блокировкой строки: одновременные
  // правки (два игрока рисуют, мастер двигает токен) не затирают друг друга.
  return withLockedScene(gameId, sceneId, async (client, scene) => {
    if (!isGm) {
      const cur = withoutPublishBase(normalizeSceneState(scene.published_state));
      const tokenUpdates = Array.isArray(patch.tokens) ? patch.tokens : null;
      const measurePatch = patch.measure && typeof patch.measure === 'object' ? patch.measure : null;
      const drawingOps = patch.drawings && typeof patch.drawings === 'object' && !Array.isArray(patch.drawings) ? patch.drawings : null;
      const otherKeys = Object.keys(patch).filter((k) => !['tokens', 'tokensMode', 'measure', 'drawings'].includes(k));
      if ((!tokenUpdates && !measurePatch && !drawingOps) || otherKeys.length > 0) {
        throw createHttpError(403, 'Players may only update their own tokens, the ruler and drawings');
      }
      // Линейка видна всем: игрок может показать своё измерение (две точки, подпись).
      if (measurePatch) {
        cur.measure = sanitizeMeasure(measurePatch, auth.userId);
      }
      // Рисунки: игрок добавляет свои и стирает только свои.
      if (drawingOps) {
        cur.drawings = applyDrawingOps(cur.drawings, drawingOps, { userId: auth.userId, isGm: false });
      }
      const byId = new Map((cur.tokens || []).map((t) => [t.id, { ...t }]));
      for (const raw of tokenUpdates || []) {
        if (!raw || !raw.id) continue;
        const ex = byId.get(raw.id);
        if (!ex || ex.ownerUserId !== auth.userId) continue;
        // Владелец токена: положение, размер, поворот, хиты и состояния. Заметки мастера,
        // владелец, скрытость, подпись, показ имени и закрепление — только мастер.
        // Закреплённый токен — часть карты: игрок его не двигает и не меняет размер.
        const t = sanitizeToken(raw);
        if (!ex.locked) {
          if (typeof t.x === 'number') ex.x = t.x;
          if (typeof t.y === 'number') ex.y = t.y;
          if (typeof t.size === 'number') ex.size = t.size;
          if (typeof t.rotation === 'number') ex.rotation = t.rotation;
        }
        for (const key of TOKEN_HP_FIELDS) {
          if (key in t) ex[key] = t[key];
        }
        if ('hpOnDblClick' in t) ex.hpOnDblClick = t.hpOnDblClick;
        if ('conditions' in t) ex.conditions = t.conditions;
        // Слой своего токена («Наверх» / «Вниз») и отметку «мёртв / умирает» владелец ставит сам.
        if (typeof t.z === 'number') ex.z = t.z;
        if ('lifeState' in t) ex.lifeState = t.lifeState;
      }
      const merged = normalizeSceneState({ ...cur, tokens: Array.from(byId.values()) });
      const result = await client.query(
        `UPDATE tabletop_scenes
         SET published_state = $3::jsonb, updated_at = now()
         WHERE game_id = $1 AND id = $2
         RETURNING ${SCENE_ROW_COLUMNS}`,
        [gameId, sceneId, JSON.stringify(merged)]
      );
      // Игроку — только то, что ему положено видеть: без черновика, скрытых токенов и заметок мастера.
      return mapSceneRow(result.rows[0], { forPlayer: true, isGm: false, viewerUserId: auth.userId });
    }

    const current = normalizeSceneState(target === 'published' ? scene.published_state : scene.draft_state);
    // publishBase — служебный снимок прошлой публикации, с клиента не принимается.
    const { publishBase: _ignored, ...safePatch } = patch;
    if (Array.isArray(patch.tokens)) safePatch.tokens = patch.tokens.map((t) => sanitizeToken(t));
    if (Array.isArray(patch.tokensRemove)) {
      safePatch.tokensRemove = patch.tokensRemove.filter((id) => typeof id === 'string' && id).slice(0, 500);
    }
    // Мастер видит черновик поверх живой игры и может тронуть токен, которого в самом черновике
    // нет (появился во время игры). Такой токен сначала переносится в черновик целиком — и в
    // снимок прошлой публикации, чтобы при публикации было видно, что именно мастер в нём поменял
    // (или что он его удалил).
    let liveRemove = null;
    if (target === 'draft' && patch.tokensMode !== 'replace') {
      const live = withoutPublishBase(normalizeSceneState(scene.published_state));
      const liveById = new Map((live.tokens || []).filter((t) => t && t.id).map((t) => [String(t.id), t]));
      const draftIds = new Set((current.tokens || []).filter((t) => t && t.id).map((t) => String(t.id)));
      const touched = [
        ...(Array.isArray(safePatch.tokens) ? safePatch.tokens.map((t) => t && t.id) : []),
        ...(safePatch.tokensRemove || [])
      ].filter(Boolean).map((id) => String(id));
      const seedIds = [...new Set(touched)].filter((id) => !draftIds.has(id) && liveById.has(id));
      if (seedIds.length) {
        const copy = (id) => JSON.parse(JSON.stringify(liveById.get(id)));
        const hasBase = current.publishBase && typeof current.publishBase === 'object' && !Array.isArray(current.publishBase);
        if (hasBase) {
          const baseTokens = Array.isArray(current.publishBase.tokens) ? current.publishBase.tokens : [];
          const baseIds = new Set(baseTokens.filter((t) => t && t.id).map((t) => String(t.id)));
          current.tokens = [...(current.tokens || []), ...seedIds.map(copy)];
          current.publishBase = {
            ...current.publishBase,
            tokens: [...baseTokens, ...seedIds.filter((id) => !baseIds.has(id)).map(copy)]
          };
        } else {
          // Снимка нет (сцена ещё не публиковалась после появления слияния): правку поля переносим
          // в черновик вместе с токеном, а удаление выполняем сразу в живой сцене — отложить его нечем.
          const removing = new Set((safePatch.tokensRemove || []).map((id) => String(id)));
          current.tokens = [...(current.tokens || []), ...seedIds.filter((id) => !removing.has(id)).map(copy)];
          liveRemove = seedIds.filter((id) => removing.has(id));
          if (liveRemove.length) {
            const gone = new Set(liveRemove);
            const nextLive = { ...live, tokens: (live.tokens || []).filter((t) => t && !gone.has(String(t.id))) };
            await client.query(
              'UPDATE tabletop_scenes SET published_state = $3::jsonb, updated_at = now() WHERE game_id = $1 AND id = $2',
              [gameId, sceneId, JSON.stringify(nextLive)]
            );
          }
        }
      }
    }
    if (patch.measure && typeof patch.measure === 'object') safePatch.measure = sanitizeMeasure(patch.measure, auth.userId);
    if (patch.music && typeof patch.music === 'object') safePatch.music = sanitizeMusic(patch.music, current.music);
    // Рисунки мастера: операции add/remove/clear над текущим списком (целый список извне не принимается).
    if ('drawings' in patch) {
      const ops = patch.drawings && typeof patch.drawings === 'object' && !Array.isArray(patch.drawings) ? patch.drawings : {};
      safePatch.drawings = applyDrawingOps(current.drawings, ops, { userId: auth.userId, isGm: true });
    }
    let mergedState = mergeScenePatch(current, safePatch);
    if (target === 'published') mergedState = withoutPublishBase(mergedState);

    const column = target === 'published' ? 'published_state' : 'draft_state';
    const result = await client.query(
      `UPDATE tabletop_scenes
       SET ${column} = $3::jsonb, updated_at = now()
       WHERE game_id = $1 AND id = $2
       RETURNING ${SCENE_ROW_COLUMNS}`,
      [gameId, sceneId, JSON.stringify(mergedState)]
    );
    return mapSceneRow(result.rows[0], { forPlayer: false, isGm: true });
  });
}

async function publishScene(auth, gameId, sceneId) {
  const { isGm } = await getMyMembership(auth, gameId);
  if (!isGm) {
    throw createHttpError(403, 'Only GM can publish');
  }
  if (!isUuid(sceneId)) {
    throw createHttpError(400, 'Invalid scene id');
  }

  return withLockedScene(gameId, sceneId, async (client, scene) => {
    // Черновик не затирает игру, а сливается с ней: ходы игроков, хиты, рисунки,
    // инициатива и музыка остаются как есть (см. mergeForPublish).
    const merged = mergeForPublish(scene.draft_state, scene.published_state);
    const result = await client.query(
      `UPDATE tabletop_scenes
       SET draft_state = $3::jsonb, published_state = $4::jsonb, updated_at = now()
       WHERE game_id = $1 AND id = $2
       RETURNING ${SCENE_ROW_COLUMNS}`,
      [gameId, sceneId, JSON.stringify(merged.draft), JSON.stringify(merged.published)]
    );
    return mapSceneRow(result.rows[0], { forPlayer: false, isGm: true });
  });
}

/** Размер PNG/JPEG/GIF/WebP по заголовку файла — чтобы карта сразу вставала в свой размер. */
function readImageSize(buffer, mime) {
  try {
    if (mime === 'image/png' && buffer.length >= 24 && buffer.toString('ascii', 1, 4) === 'PNG') {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    if (mime === 'image/gif' && buffer.length >= 10) {
      return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
    }
    if (mime === 'image/jpeg') {
      let offset = 2;
      while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) { offset += 1; continue; }
        const marker = buffer[offset + 1];
        const length = buffer.readUInt16BE(offset + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
        }
        offset += 2 + length;
      }
    }
    if (mime === 'image/webp' && buffer.length >= 30 && buffer.toString('ascii', 0, 4) === 'RIFF') {
      const chunk = buffer.toString('ascii', 12, 16);
      if (chunk === 'VP8X') {
        return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
      }
      if (chunk === 'VP8 ') {
        return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
      }
      if (chunk === 'VP8L') {
        const b0 = buffer[21]; const b1 = buffer[22]; const b2 = buffer[23]; const b3 = buffer[24];
        return { width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) };
      }
    }
  } catch (e) {
    /* размер не критичен */
  }
  return { width: null, height: null };
}

/**
 * Имя загруженного файла: multer отдаёт его как latin1, поэтому русские названия
 * («тема.mp3») приходят кракозябрами — перекодируем, если это действительно UTF-8.
 */
function decodeOriginalName(raw) {
  const text = String(raw || '');
  if (!text || /[^\u0000-ÿ]/.test(text)) return text; // уже нормальная строка
  const decoded = Buffer.from(text, 'latin1').toString('utf8');
  return decoded.includes('�') ? text : decoded;
}

/** Расширение файла по MIME — имя на диске случайное, расширение честное. */
function extensionForMime(mime) {
  switch (mime) {
    case 'image/png': return '.png';
    case 'image/jpeg': return '.jpg';
    case 'image/webp': return '.webp';
    case 'image/gif': return '.gif';
    case 'audio/mpeg':
    case 'audio/mp3': return '.mp3';
    case 'audio/ogg': return '.ogg';
    default: return '.wav';
  }
}

/**
 * Загрузка файла в библиотеку игры (только мастер): карта (map), картинка токена (image)
 * или музыка (audio). У каждого вида свои типы и предел размера.
 */
async function saveUploadedFile(auth, gameId, file, kindRaw) {
  const kind = String(kindRaw || 'map').toLowerCase();
  const spec = FILE_KINDS[kind];
  if (!spec) {
    throw createHttpError(400, 'Unknown file kind');
  }
  const { isGm } = await getMyMembership(auth, gameId);
  if (!isGm) {
    throw createHttpError(403, 'Only GM can upload files');
  }
  if (!file || !file.buffer) {
    throw createHttpError(400, 'File required');
  }
  if (file.size > spec.maxBytes) {
    const error = createHttpError(400, 'File too large');
    error.code = 'FILE_TOO_LARGE';
    throw error;
  }
  const mime = String(file.mimetype || '').toLowerCase();
  if (!spec.mimes.has(mime)) {
    const error = createHttpError(400, spec.badTypeMessage);
    error.code = spec.badType;
    throw error;
  }

  await fs.mkdir(UPLOADS_VTT_DIR, { recursive: true });
  const name = `${crypto.randomBytes(16).toString('hex')}${extensionForMime(mime)}`;
  const full = path.join(UPLOADS_VTT_DIR, name);
  await fs.writeFile(full, file.buffer);

  const url = `/uploads/vtt/${name}`;
  const { width, height } = kind === 'audio' ? { width: null, height: null } : readImageSize(file.buffer, mime);
  // Запись в библиотеку игры: файл можно будет поставить снова или удалить.
  const originalName = decodeOriginalName(file.originalname).slice(0, 255);
  const inserted = await pool.query(
    `INSERT INTO tabletop_files (game_id, uploaded_by, kind, url, original_name, mime, size_bytes, width, height)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id, created_at`,
    [gameId, auth.userId, kind, url, originalName, mime, file.size, width, height]
  );

  return { url, kind, mime, size: file.size, width, height, fileId: inserted.rows[0].id, name: originalName };
}

async function saveUploadedMap(auth, gameId, file) {
  return saveUploadedFile(auth, gameId, file, 'map');
}

function mapFileRow(row) {
  return {
    id: row.id,
    kind: row.kind,
    url: row.url,
    name: row.original_name || '',
    mime: row.mime,
    size: Number(row.size_bytes) || 0,
    width: row.width,
    height: row.height,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
  };
}

/**
 * Библиотека файлов — мастеру. scope = 'all': файлы этой игры и всё, что этот мастер загружал
 * в других своих играх (общая библиотека: музыка, карты, картинки токенов). У каждого файла —
 * игра, откуда он; удалять можно только файлы этой игры (deleteGameFile).
 */
async function listGameFiles(auth, gameId, options = {}) {
  const { isGm } = await getMyMembership(auth, gameId);
  if (!isGm) {
    throw createHttpError(403, 'Only GM can see the game library');
  }
  const all = options.scope === 'all';
  const result = await pool.query(
    `SELECT f.id, f.kind, f.url, f.original_name, f.mime, f.size_bytes, f.width, f.height, f.created_at,
            f.game_id, g.title AS game_title
     FROM tabletop_files f
     INNER JOIN games g ON g.id = f.game_id
     WHERE f.game_id = $1 ${all ? 'OR f.uploaded_by = $2' : ''}
     ORDER BY (f.game_id = $1) DESC, f.created_at DESC`,
    all ? [gameId, auth.userId] : [gameId]
  );
  return result.rows.map((row) => ({
    ...mapFileRow(row),
    gameId: row.game_id,
    gameTitle: row.game_title,
    fromThisGame: row.game_id === gameId
  }));
}

/** Убирает ссылки на удалённый файл из состояния сцены: карта, картинки токенов, музыка. */
function stripFileFromState(stateRaw, url) {
  const state = normalizeSceneState(stateRaw);
  let changed = false;
  if (state.mapUrl === url) {
    state.mapUrl = null;
    changed = true;
  }
  if (Array.isArray(state.tokens)) {
    state.tokens = state.tokens.map((t) => {
      if (t && t.imageUrl === url) {
        changed = true;
        return { ...t, imageUrl: null };
      }
      return t;
    });
  }
  if (state.music && state.music.url === url) {
    state.music = { ...DEFAULT_MUSIC_STATE, updatedAt: Date.now() };
    changed = true;
  }
  return { state, changed };
}

/**
 * Удалить файл из библиотеки и с диска; из сцен, где он стоит картой/картинкой токена/музыкой,
 * ссылка убирается. Мастер удаляет файлы этой игры, а также свои собственные файлы,
 * загруженные в других его играх (общая библиотека) — тогда ссылка убирается из сцен всех игр,
 * где файл стоял. affectedGameIds — игры, которым надо разослать обновление сцены.
 */
async function deleteGameFile(auth, gameId, fileId) {
  const { isGm } = await getMyMembership(auth, gameId);
  if (!isGm) {
    throw createHttpError(403, 'Only GM can delete files');
  }
  if (!isUuid(fileId)) {
    throw createHttpError(400, 'Invalid file id');
  }
  const found = await pool.query(
    `SELECT id, url, game_id FROM tabletop_files
     WHERE id = $1 AND (game_id = $2 OR uploaded_by = $3)
     LIMIT 1`,
    [fileId, gameId, auth.userId]
  );
  const row = found.rows[0];
  if (!row) {
    throw createHttpError(404, 'File not found');
  }
  // Файл из другой игры: удалять можно, только пока пользователь и там остаётся мастером.
  if (row.game_id !== gameId) {
    const other = await pool.query(
      `SELECT 1 FROM game_memberships
       WHERE game_id = $1 AND user_id = $2 AND member_role = 'gm' AND status = 'approved'
       LIMIT 1`,
      [row.game_id, auth.userId]
    );
    if (!other.rows[0]) {
      throw createHttpError(403, 'Only the GM of the game that owns the file can delete it');
    }
  }
  await pool.query('DELETE FROM tabletop_files WHERE id = $1', [fileId]);
  // Сцены любых игр, где файл упоминается (карта, картинка токена, музыка): ссылка убирается.
  const scenes = await pool.query(
    `SELECT id, game_id, draft_state, published_state
     FROM tabletop_scenes
     WHERE draft_state::text LIKE $1 OR published_state::text LIKE $1`,
    [`%${row.url}%`]
  );
  const affectedGameIds = new Set([gameId, row.game_id]);
  for (const scene of scenes.rows) {
    const draft = stripFileFromState(scene.draft_state, row.url);
    const published = stripFileFromState(scene.published_state, row.url);
    if (!draft.changed && !published.changed) continue;
    affectedGameIds.add(scene.game_id);
    // eslint-disable-next-line no-await-in-loop
    await pool.query(
      `UPDATE tabletop_scenes SET draft_state = $2::jsonb, published_state = $3::jsonb, updated_at = now() WHERE id = $1`,
      [scene.id, JSON.stringify(draft.state), JSON.stringify(published.state)]
    );
  }
  const fileName = path.basename(String(row.url));
  if (/^[a-f0-9]{32}\.(png|jpg|webp|gif|mp3|ogg|wav)$/i.test(fileName)) {
    await fs.unlink(path.join(UPLOADS_VTT_DIR, fileName)).catch(() => {});
  }
  return { ok: true, affectedGameIds: Array.from(affectedGameIds) };
}

async function listGameCharacters(auth, gameId) {
  await getMyMembership(auth, gameId);

  const result = await pool.query(
    `SELECT gc.id, gc.character_id, gc.user_id, gc.created_at, uc.name, uc.level, uc.class_name, uc.game_system, uc.portrait_path
     FROM game_characters gc
     INNER JOIN user_characters uc ON uc.id = gc.character_id
     WHERE gc.game_id = $1
     ORDER BY uc.name ASC`,
    [gameId]
  );

  return result.rows.map((row) => ({
    id: row.id,
    characterId: row.character_id,
    userId: row.user_id,
    name: row.name,
    level: row.level,
    className: row.class_name,
    gameSystem: row.game_system,
    // Когда персонажа привели за стол — вкладка «Персонаж» показывает игроку последнего.
    linkedAt: row.created_at,
    // Портрет персонажа — токен берёт его картинкой автоматически.
    portraitUrl: row.portrait_path ? portraitStorage.portraitUrl(row.portrait_path) : null
  }));
}

/**
 * Лист персонажа, приведённого за этот стол: владельцу и мастеру игры.
 * Раньше мастер получал «персонаж не найден», потому что фронт искал лист
 * только среди собственных персонажей.
 */
async function getGameCharacterSheet(auth, gameId, characterId) {
  const { isGm } = await getMyMembership(auth, gameId);
  if (!isUuid(characterId)) {
    throw createHttpError(400, 'Invalid character id');
  }

  const result = await pool.query(
    `SELECT uc.*, gc.user_id AS link_user_id, u.display_name AS owner_name
     FROM game_characters gc
     INNER JOIN user_characters uc ON uc.id = gc.character_id
     INNER JOIN users u ON u.id = gc.user_id
     WHERE gc.game_id = $1 AND gc.character_id = $2
     LIMIT 1`,
    [gameId, characterId]
  );
  const row = result.rows[0];
  if (!row) {
    throw createHttpError(404, 'Character is not at this table');
  }
  if (!isGm && row.link_user_id !== auth.userId) {
    throw createHttpError(403, 'Only the owner or the GM can view this sheet');
  }

  return {
    ...profileService.mapCharacterRow(row),
    userId: row.link_user_id,
    ownerName: row.owner_name,
    isOwner: row.link_user_id === auth.userId
  };
}

/**
 * Мастер игры правит лист персонажа игрока, приведённого за этот стол (помочь исправить,
 * добавить, удалить). Сохраняется сам шаблон персонажа игрока — тот же, что игрок правит
 * в мастерской. Владелец тоже может сохранять этим путём. Портрет меняется отдельно
 * (uploadGameCharacterPortrait / deleteGameCharacterPortrait).
 */
async function updateGameCharacterSheet(auth, gameId, characterId, data) {
  const { isGm } = await getMyMembership(auth, gameId);
  if (!isUuid(characterId)) {
    throw createHttpError(400, 'Invalid character id');
  }
  const result = await pool.query(
    `SELECT uc.*, gc.user_id AS link_user_id, u.display_name AS owner_name
     FROM game_characters gc
     INNER JOIN user_characters uc ON uc.id = gc.character_id
     INNER JOIN users u ON u.id = gc.user_id
     WHERE gc.game_id = $1 AND gc.character_id = $2
     LIMIT 1`,
    [gameId, characterId]
  );
  const row = result.rows[0];
  if (!row) {
    throw createHttpError(404, 'Character is not at this table');
  }
  if (!isGm && row.user_id !== auth.userId) {
    throw createHttpError(403, 'Only the owner or the GM can edit this sheet');
  }
  const saved = await profileService.updateCharacterRow(row, data);
  return {
    ...saved,
    userId: row.link_user_id,
    ownerName: row.owner_name,
    isOwner: row.link_user_id === auth.userId
  };
}

/** Строка персонажа, приведённого за этот стол; доступ — владелец или мастер игры. */
async function getEditableGameCharacterRow(auth, gameId, characterId) {
  const { isGm } = await getMyMembership(auth, gameId);
  if (!isUuid(characterId)) {
    throw createHttpError(400, 'Invalid character id');
  }
  const result = await pool.query(
    `SELECT uc.*, gc.user_id AS link_user_id, u.display_name AS owner_name
     FROM game_characters gc
     INNER JOIN user_characters uc ON uc.id = gc.character_id
     INNER JOIN users u ON u.id = gc.user_id
     WHERE gc.game_id = $1 AND gc.character_id = $2
     LIMIT 1`,
    [gameId, characterId]
  );
  const row = result.rows[0];
  if (!row) {
    throw createHttpError(404, 'Character is not at this table');
  }
  if (!isGm && row.user_id !== auth.userId) {
    throw createHttpError(403, 'Only the owner or the GM can edit this sheet');
  }
  return row;
}

/**
 * Портрет персонажа за столом: мастер игры (или сам владелец) ставит картинку в лист
 * персонажа, приведённого за этот стол. Сохраняется в сам шаблон персонажа игрока.
 */
async function uploadGameCharacterPortrait(auth, gameId, characterId, file) {
  const row = await getEditableGameCharacterRow(auth, gameId, characterId);
  const saved = await profileService.setCharacterPortraitRow(row, file);
  return { ...saved, userId: row.link_user_id, ownerName: row.owner_name, isOwner: row.link_user_id === auth.userId };
}

async function deleteGameCharacterPortrait(auth, gameId, characterId) {
  const row = await getEditableGameCharacterRow(auth, gameId, characterId);
  const saved = await profileService.clearCharacterPortraitRow(row);
  return { ...saved, userId: row.link_user_id, ownerName: row.owner_name, isOwner: row.link_user_id === auth.userId };
}

async function addGameCharacter(auth, gameId, data) {
  const { isGm } = await getMyMembership(auth, gameId);
  const payload = data && typeof data === 'object' ? data : {};
  const characterId = typeof payload.characterId === 'string' ? payload.characterId.trim() : '';
  if (!isUuid(characterId)) {
    throw createHttpError(400, 'Invalid characterId');
  }

  const charRes = await pool.query(
    `SELECT id, user_id FROM user_characters WHERE id = $1 LIMIT 1`,
    [characterId]
  );
  const character = charRes.rows[0];
  if (!character) {
    throw createHttpError(404, 'Character not found');
  }

  const ownerUserId = character.user_id;
  if (!isGm && ownerUserId !== auth.userId) {
    throw createHttpError(403, 'Can only add your own character unless GM');
  }

  await getMyMembership(auth, gameId);
  const memberRes = await pool.query(
    `SELECT status FROM game_memberships WHERE game_id = $1 AND user_id = $2 LIMIT 1`,
    [gameId, ownerUserId]
  );
  if (!memberRes.rows[0] || memberRes.rows[0].status !== 'approved') {
    throw createHttpError(400, 'Character owner must be an approved member');
  }

  try {
    const ins = await pool.query(
      `INSERT INTO game_characters (game_id, character_id, user_id)
       VALUES ($1, $2, $3)
       RETURNING id, game_id, character_id, user_id`,
      [gameId, characterId, ownerUserId]
    );
    return ins.rows[0];
  } catch (e) {
    if (String(e.code) === '23505') {
      throw createHttpError(409, 'Character already in this game');
    }
    throw e;
  }
}

async function removeGameCharacter(auth, gameId, linkId) {
  const { isGm } = await getMyMembership(auth, gameId);
  if (!isUuid(linkId)) {
    throw createHttpError(400, 'Invalid id');
  }

  const rowRes = await pool.query(
    `SELECT id, user_id FROM game_characters WHERE id = $1 AND game_id = $2 LIMIT 1`,
    [linkId, gameId]
  );
  const row = rowRes.rows[0];
  if (!row) {
    throw createHttpError(404, 'Link not found');
  }
  if (!isGm && row.user_id !== auth.userId) {
    throw createHttpError(403, 'Forbidden');
  }

  await pool.query('DELETE FROM game_characters WHERE id = $1', [linkId]);
  return { ok: true };
}

/* --- T6.1: серверный лог событий стола (table_events) --- */

const EVENT_TYPES = new Set(['roll', 'action', 'chat', 'playerDisconnected', 'playerReconnected']);
const CHAT_MAX_LENGTH = 1000;
const ACTION_TYPES = new Set(['attack', 'spell', 'ability']);
// healing — бросок лечения заклинанием («Лечение ран»), считается как урон, но подписывается иначе.
const ROLL_KINDS = new Set(['hit', 'damage', 'check', 'healing']);
const EVENTS_PAGE_LIMIT = 100;
const EVENTS_MAX_LIMIT = 200;

function mapEventRow(row) {
  return {
    id: Number(row.id),
    gameId: row.game_id,
    sessionId: row.session_id || null,
    type: row.type,
    actorUserId: row.actor_user_id || null,
    actorName: row.actor_name || null,
    payload: row.payload && typeof row.payload === 'object' ? row.payload : {},
    isPrivate: Boolean(row.is_private),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
  };
}

async function getLiveSessionId(gameId) {
  const result = await pool.query(
    `SELECT id FROM game_sessions
     WHERE game_id = $1 AND status = 'live'
     ORDER BY starts_at DESC
     LIMIT 1`,
    [gameId]
  );
  return result.rows[0]?.id || null;
}

async function getUserDisplayName(userId) {
  if (!isUuid(userId)) return null;
  const result = await pool.query(
    'SELECT display_name FROM users WHERE id = $1 LIMIT 1',
    [userId]
  );
  return result.rows[0]?.display_name || null;
}

async function insertTableEvent({ gameId, type, actorUserId, actorName, payload, isPrivate }) {
  if (!EVENT_TYPES.has(type)) {
    throw createHttpError(400, 'Unknown event type');
  }
  const sessionId = await getLiveSessionId(gameId);
  const result = await pool.query(
    `INSERT INTO table_events (game_id, session_id, type, actor_user_id, actor_name, payload, is_private)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
     RETURNING id, game_id, session_id, type, actor_user_id, actor_name, payload, is_private, created_at`,
    [
      gameId,
      sessionId,
      type,
      actorUserId || null,
      actorName || null,
      JSON.stringify(payload && typeof payload === 'object' ? payload : {}),
      Boolean(isPrivate)
    ]
  );
  return mapEventRow(result.rows[0]);
}

function normalizeShortText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLength);
}

/**
 * «От чьего имени»: участник может подписать бросок, действие или сообщение именем персонажа,
 * приведённого за этот стол, — своего, а мастер — любого. Чужой или посторонний персонаж
 * молча не принимается: запись уйдёт от имени аккаунта.
 */
async function resolveSpeaker(auth, gameId, characterId, isGm) {
  if (!isUuid(characterId)) return null;
  const result = await pool.query(
    `SELECT uc.id, uc.name, uc.user_id
     FROM game_characters gc
     INNER JOIN user_characters uc ON uc.id = gc.character_id
     WHERE gc.game_id = $1 AND gc.character_id = $2
     LIMIT 1`,
    [gameId, characterId]
  );
  const row = result.rows[0];
  if (!row) return null;
  if (!isGm && row.user_id !== auth.userId) return null;
  const name = normalizeShortText(row.name, 120);
  return name ? { characterId: row.id, name } : null;
}

/** Формула как текст: принимается только то, что умеет бросить dice.rollFormula. */
function sanitizeFormulaText(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    return dice.rollFormula(value).formula;
  } catch (e) {
    return '';
  }
}

/**
 * «Что бросить следом» у броска попадания: формула урона (или лечения), для универсального
 * оружия — ещё и двуручная. В ленте автор видит кнопку «Урон» прямо под попаданием.
 */
function sanitizeFollowUp(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const formula = sanitizeFormulaText(raw.formula);
  if (!formula) return null;
  const out = { kind: raw.kind === 'healing' ? 'healing' : 'damage', formula };
  const twoHanded = sanitizeFormulaText(raw.formulaTwoHanded);
  if (twoHanded) out.formulaTwoHanded = twoHanded;
  const detail = normalizeShortText(raw.detail, 500);
  if (detail) out.detail = detail;
  return out;
}

/**
 * Бросок кубиков: формула пересчитывается сервером (dice.rollFormula),
 * клиентский результат не принимается вовсе.
 */
const ROLL_VISIBILITIES = new Set(['all', 'gm', 'secret']);

/**
 * Кому виден бросок: all — всем; gm — мастеру и бросавшему; secret — только мастеру,
 * бросавший видит лишь факт броска без результата. Старое поле private: true = gm.
 */
function normalizeRollVisibility(payload) {
  if (ROLL_VISIBILITIES.has(payload.visibility)) return payload.visibility;
  return payload.private ? 'gm' : 'all';
}

/**
 * Событие глазами конкретного зрителя: секретный бросок не-мастеру (в том числе автору)
 * отдаётся без результата — только формула и подпись.
 */
function eventForViewer(event, viewer) {
  if (!event || viewer?.isGm) return event;
  if (event.payload?.visibility !== 'secret') return event;
  // Секретное действие (атака / заклинание): что сделали — видно, результаты бросков — нет.
  if (event.type === 'action') {
    const p = event.payload || {};
    return {
      ...event,
      payload: {
        ...p,
        rolls: (Array.isArray(p.rolls) ? p.rolls : []).map((r) => ({ kind: r.kind, formula: r.formula, mode: r.mode || null, hidden: true })),
        hidden: true
      }
    };
  }
  if (event.type !== 'roll') return event;
  const p = event.payload || {};
  return {
    ...event,
    payload: { formula: p.formula, label: p.label || null, mode: p.mode || null, speaker: p.speaker || null, visibility: 'secret', hidden: true }
  };
}

async function createRollEvent(auth, gameId, data) {
  const { isGm } = await getMyMembership(auth, gameId);
  const payload = data && typeof data === 'object' ? data : {};
  const speaker = await resolveSpeaker(auth, gameId, payload.characterId, isGm);
  const label = normalizeShortText(payload.label, 120);
  const visibility = normalizeRollVisibility(payload);
  const isPrivate = visibility !== 'all';

  // Преимущество/помеха: формула бросается дважды, берётся лучший/худший итог.
  const mode = payload.mode === 'advantage' || payload.mode === 'disadvantage'
    ? payload.mode
    : null;

  let eventPayload;
  if (mode) {
    const first = dice.rollFormula(payload.formula);
    const second = dice.rollFormula(payload.formula);
    const chosen = mode === 'advantage'
      ? (first.total >= second.total ? first : second)
      : (first.total <= second.total ? first : second);
    eventPayload = {
      formula: chosen.formula,
      label: label || null,
      mode,
      attempts: [
        { total: first.total, detail: first.detail },
        { total: second.total, detail: second.detail }
      ],
      total: chosen.total,
      detail: chosen.detail,
      visibility
    };
  } else {
    const roll = dice.rollFormula(payload.formula);
    eventPayload = {
      formula: roll.formula,
      label: label || null,
      total: roll.total,
      detail: roll.detail,
      visibility
    };
  }
  if (speaker) eventPayload.speaker = speaker;

  const actorName = await getUserDisplayName(auth.userId);
  return insertTableEvent({
    gameId,
    type: 'roll',
    actorUserId: auth.userId,
    actorName,
    payload: eventPayload,
    isPrivate
  });
}

/**
 * Структурированное действие (атака / заклинание / способность), PRD §5.4.6.
 * Все броски внутри действия тоже считает сервер.
 */
async function createActionEvent(auth, gameId, data) {
  const { isGm } = await getMyMembership(auth, gameId);
  const payload = data && typeof data === 'object' ? data : {};
  const speaker = await resolveSpeaker(auth, gameId, payload.characterId, isGm);

  const actionType = normalizeShortText(payload.actionType, 20);
  if (!ACTION_TYPES.has(actionType)) {
    throw createHttpError(400, 'Unknown action type');
  }

  const source = normalizeShortText(payload.source, 120);
  if (!source) {
    throw createHttpError(400, 'Action source is required');
  }

  const target = normalizeShortText(payload.target, 120);
  const detail = normalizeShortText(payload.detail, 500);
  // Имя персонажа, от лица которого совершается действие (для строки в ленте).
  const character = normalizeShortText(payload.character, 120);

  let spellLevel = null;
  if (payload.spellLevel !== undefined && payload.spellLevel !== null && payload.spellLevel !== '') {
    const lvl = Number(payload.spellLevel);
    if (!Number.isInteger(lvl) || lvl < 0 || lvl > 9) {
      throw createHttpError(400, 'Invalid spell level');
    }
    spellLevel = lvl;
  }

  const rollsIn = Array.isArray(payload.rolls) ? payload.rolls.slice(0, 3) : [];
  const rolls = [];
  for (const item of rollsIn) {
    if (!item || typeof item !== 'object') continue;
    const kind = normalizeShortText(item.kind, 20);
    if (!ROLL_KINDS.has(kind)) {
      throw createHttpError(400, 'Unknown roll kind');
    }
    // Помеха/преимущество на попадание и проверку: две попытки, берётся лучшая/худшая.
    const mode = (kind === 'hit' || kind === 'check')
      && (item.mode === 'advantage' || item.mode === 'disadvantage')
      ? item.mode
      : null;
    if (mode) {
      const first = dice.rollFormula(item.formula);
      const second = dice.rollFormula(item.formula);
      const chosen = mode === 'advantage'
        ? (first.total >= second.total ? first : second)
        : (first.total <= second.total ? first : second);
      rolls.push({
        kind,
        formula: chosen.formula,
        total: chosen.total,
        detail: chosen.detail,
        mode,
        attempts: [
          { total: first.total, detail: first.detail },
          { total: second.total, detail: second.detail }
        ]
      });
      continue;
    }
    const result = dice.rollFormula(item.formula);
    rolls.push({
      kind,
      formula: result.formula,
      total: result.total,
      detail: result.detail
    });
  }

  // Видимость, как у обычного броска: всем, мастеру (и бросавшему) или секретно (только мастеру).
  const visibility = normalizeRollVisibility(payload);
  const actorName = await getUserDisplayName(auth.userId);
  const eventPayload = {
    actionType,
    source,
    target: target || null,
    detail: detail || null,
    // Имя персонажа в строке «… атакует …»: проверенное по столу главнее присланного текстом.
    character: (speaker && speaker.name) || character || null,
    spellLevel,
    rolls,
    visibility
  };
  if (speaker) eventPayload.speaker = speaker;
  // Кнопка «Урон» под попаданием — только если попадание в этом действии действительно бросали.
  const followUp = rolls.some((r) => r.kind === 'hit') ? sanitizeFollowUp(payload.followUp) : null;
  if (followUp) eventPayload.followUp = followUp;
  // Статья заклинания в справочнике — чтобы по клику в ленте раскрыть его описание.
  if (actionType === 'spell') {
    // Адреса статей бывают и кириллицей («огненный-шар-205»): буквы, цифры, дефис, подчёркивание.
    const slug = normalizeShortText(payload.spellSlug, 120);
    if (/^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(slug)) eventPayload.spellSlug = slug;
  }
  return insertTableEvent({
    gameId,
    type: 'action',
    actorUserId: auth.userId,
    actorName,
    payload: eventPayload,
    isPrivate: visibility !== 'all'
  });
}

/**
 * Сообщение чата в ленте стола: любой участник игры, текст до 1000 знаков,
 * переводы строк сохраняются, видно всем за столом.
 */
async function createChatEvent(auth, gameId, data) {
  const { isGm } = await getMyMembership(auth, gameId);
  const speaker = await resolveSpeaker(auth, gameId, data && typeof data === 'object' ? data.characterId : null, isGm);
  const raw = data && typeof data === 'object' && typeof data.text === 'string' ? data.text : '';
  const text = raw.replace(/\r\n?/g, '\n').trim().slice(0, CHAT_MAX_LENGTH);
  if (!text) {
    throw createHttpError(400, 'Chat message is empty');
  }
  const actorName = await getUserDisplayName(auth.userId);
  return insertTableEvent({
    gameId,
    type: 'chat',
    actorUserId: auth.userId,
    actorName,
    payload: speaker ? { text, speaker } : { text },
    isPrivate: false
  });
}

/* --- Лента: удалить запись, скрыть её от игроков --- */

async function getLiveEventRow(client, gameId, eventId) {
  const id = Number(eventId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw createHttpError(400, 'Invalid event id');
  }
  const result = await client.query(
    `SELECT id, game_id, session_id, type, actor_user_id, actor_name, payload, is_private, created_at
     FROM table_events
     WHERE id = $1 AND game_id = $2 AND deleted_at IS NULL
     LIMIT 1
     FOR UPDATE`,
    [id, gameId]
  );
  if (!result.rows[0]) {
    throw createHttpError(404, 'Event not found');
  }
  return result.rows[0];
}

async function withEventTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Удалить запись ленты. Мастер — любую; игрок — только своё сообщение чата
 * (броски и действия игрок убрать не может: иначе неудачный бросок можно «спрятать»).
 * Запись помечается удалённой и больше нигде не показывается.
 */
async function deleteTableEvent(auth, gameId, eventId) {
  const { isGm } = await getMyMembership(auth, gameId);
  return withEventTransaction(async (client) => {
    const row = await getLiveEventRow(client, gameId, eventId);
    const ownChat = row.type === 'chat' && row.actor_user_id === auth.userId;
    if (!isGm && !ownChat) {
      throw createHttpError(403, 'Only the GM can delete this entry');
    }
    await client.query(
      'UPDATE table_events SET deleted_at = now(), deleted_by = $2 WHERE id = $1',
      [row.id, auth.userId]
    );
    return { id: Number(row.id), gameId };
  });
}

/**
 * Мастер скрывает запись от игроков (её продолжают видеть мастер и автор) или
 * возвращает обратно ту, что скрыл сам. Изначально приватные броски так не раскрываются.
 */
async function setTableEventHidden(auth, gameId, eventId, hidden) {
  const { isGm } = await getMyMembership(auth, gameId);
  if (!isGm) {
    throw createHttpError(403, 'Only the GM can hide feed entries');
  }
  return withEventTransaction(async (client) => {
    const row = await getLiveEventRow(client, gameId, eventId);
    const payload = row.payload && typeof row.payload === 'object' ? { ...row.payload } : {};
    if (hidden) {
      if (row.is_private) return mapEventRow(row);
      payload.hiddenByGm = true;
      payload.visibilityBeforeHide = payload.visibility || null;
      payload.visibility = 'gm';
    } else {
      if (!row.is_private || payload.hiddenByGm !== true) return mapEventRow(row);
      if (payload.visibilityBeforeHide) payload.visibility = payload.visibilityBeforeHide;
      else delete payload.visibility;
      delete payload.hiddenByGm;
      delete payload.visibilityBeforeHide;
    }
    const result = await client.query(
      `UPDATE table_events SET is_private = $2, payload = $3::jsonb WHERE id = $1
       RETURNING id, game_id, session_id, type, actor_user_id, actor_name, payload, is_private, created_at`,
      [row.id, Boolean(hidden), JSON.stringify(payload)]
    );
    return mapEventRow(result.rows[0]);
  });
}

/** Служебное событие (отключение/возврат игрока) — пишет сам сервер. */
async function createPresenceEvent(gameId, type, userId) {
  if (type !== 'playerDisconnected' && type !== 'playerReconnected') {
    throw createHttpError(400, 'Unknown presence event type');
  }
  const actorName = await getUserDisplayName(userId);
  return insertTableEvent({
    gameId,
    type,
    actorUserId: userId,
    actorName,
    payload: {},
    isPrivate: false
  });
}

/**
 * История событий. Игрок видит все публичные + свои приватные; мастер — всё.
 * before/after — id события (пагинация назад / докачка после reconnect).
 */
async function listTableEvents(auth, gameId, query = {}) {
  const { isGm } = await getMyMembership(auth, gameId);

  const rawLimit = Number(query.limit);
  const limit = Number.isInteger(rawLimit) && rawLimit > 0
    ? Math.min(rawLimit, EVENTS_MAX_LIMIT)
    : EVENTS_PAGE_LIMIT;

  const conditions = ['game_id = $1', 'deleted_at IS NULL'];
  const values = [gameId];

  if (!isGm) {
    values.push(auth.userId);
    conditions.push(`(is_private = false OR actor_user_id = $${values.length})`);
  }

  const before = Number(query.before);
  if (Number.isFinite(before) && before > 0) {
    values.push(Math.floor(before));
    conditions.push(`id < $${values.length}`);
  }

  const after = Number(query.after);
  if (Number.isFinite(after) && after >= 0) {
    values.push(Math.floor(after));
    conditions.push(`id > $${values.length}`);
  }

  const result = await pool.query(
    `SELECT id, game_id, session_id, type, actor_user_id, actor_name, payload, is_private, created_at
     FROM table_events
     WHERE ${conditions.join(' AND ')}
     ORDER BY id DESC
     LIMIT ${limit}`,
    values
  );
  // Секретные броски в истории игрока — без результата.
  if (!isGm) {
    return result.rows.reverse().map((row) => eventForViewer(mapEventRow(row), { isGm: false }));
  }

  // Отдаём по возрастанию id — так проще рисовать ленту.
  return result.rows.map(mapEventRow).reverse();
}

module.exports = {
  DEFAULT_SCENE_STATE,
  deepMerge,
  mergeScenePatch,
  mergeForPublish,
  mergeTokensForPublish,
  deleteTableEvent,
  setTableEventHidden,
  deepEqual,
  tokenLifeMark,
  sanitizeToken,
  sanitizeDrawing,
  applyDrawingOps,
  normalizeSceneState,
  getGameCharacterSheet,
  updateGameCharacterSheet,
  uploadGameCharacterPortrait,
  deleteGameCharacterPortrait,
  filterPublishedStateForPlayer,
  getTabletopBundle,
  createScene,
  renameScene,
  deleteScene,
  duplicateScene,
  setActiveScene,
  patchSceneState,
  publishScene,
  saveUploadedMap,
  saveUploadedFile,
  sanitizeMusic,
  DEFAULT_MUSIC_STATE,
  listGameFiles,
  deleteGameFile,
  readImageSize,
  listGameCharacters,
  addGameCharacter,
  removeGameCharacter,
  ensureDefaultScene,
  getMyMembership,
  mapSceneRow,
  createRollEvent,
  eventForViewer,
  createActionEvent,
  createChatEvent,
  createPresenceEvent,
  listTableEvents,
  getUserDisplayName
};
