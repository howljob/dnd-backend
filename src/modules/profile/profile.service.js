const fs = require('fs');
const path = require('path');
const bcrypt = require('bcrypt');
const pool = require('../../db/pool');
const characterSheet = require('./character-sheet');
const portraitStorage = require('./portrait-storage');
const metricsService = require('../metrics/metrics.service');
const sceneTokenImages = require('../tabletop/scene-token-images');
const { getGameMasterUserId } = require('../games/game-master');

const SALT_ROUNDS = 10;
// T3.5: файловые аватары
const AVATARS_DIR = path.join(__dirname, '..', '..', '..', 'uploads', 'avatars');
const GAME_ACTIVITY_EVENTS = [
  'game.created',
  'game.join_requested',
  'game.join_approved'
];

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

function parseLimit(value, fallback = 12, max = 100) {
  const raw = Number(value);
  if (!Number.isInteger(raw)) return fallback;
  return Math.min(Math.max(raw, 1), max);
}

function toIso(value) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

function normalizeProfilePayload(data) {
  const payload = data && typeof data === 'object' ? data : {};
  const displayName = typeof payload.displayName === 'string' ? payload.displayName.trim() : '';
  const bio = typeof payload.bio === 'string' ? payload.bio.trim() : '';
  // T3.5: поле avatar не прислали вовсе → аватар не трогаем (файл загружается отдельным эндпоинтом)
  const avatarProvided = Object.prototype.hasOwnProperty.call(payload, 'avatar');
  const avatarRaw = payload.avatar;
  const avatar = typeof avatarRaw === 'string' ? avatarRaw.trim() : (avatarRaw === null ? null : '');

  if (!displayName) {
    throw createHttpError(400, 'Display name is required');
  }
  if (displayName.length > 120) {
    throw createHttpError(400, 'Display name is too long');
  }
  if (bio.length > 4000) {
    throw createHttpError(400, 'Bio is too long');
  }
  if (avatarProvided && avatar !== null && avatar && avatar.length > 3 * 1024 * 1024) {
    throw createHttpError(400, 'Avatar payload is too large');
  }
  if (avatarProvided && avatar !== null && avatar) {
    const isDataImage = /^data:image\/[a-z0-9.+-]+;base64,/i.test(avatar);
    const isHttpUrl = /^https?:\/\/.+/i.test(avatar);
    const isLocalUpload = /^\/uploads\/avatars\/[A-Za-z0-9._-]+$/.test(avatar);
    if (!isDataImage && !isHttpUrl && !isLocalUpload) {
      throw createHttpError(400, 'Avatar format is not supported');
    }
  }

  return {
    displayName,
    bio,
    avatarProvided,
    avatar: avatar === '' ? null : avatar
  };
}

function normalizeOptionalText(value, maxLength = 300) {
  if (value === null || typeof value === 'undefined') {
    return null;
  }
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > maxLength) {
    throw createHttpError(400, `Field is too long (max ${maxLength})`);
  }
  return text;
}

/**
 * T5.1: лист персонажа — jsonb-колонка sheet, notes — обычные заметки.
 * Легаси-клиенты, шлющие sheetVersion:1 JSON в notes, конвертируются на лету;
 * preservedLegacyPortrait — data-URL портрета из существующей строки БД.
 */
function normalizeCharacterPayload(data, options = {}) {
  const payload = data && typeof data === 'object' ? data : {};
  const name = String(payload.name || '').trim();
  const gameSystem = String(payload.gameSystem || '').trim();
  const className = String(payload.className || '').trim();
  const race = normalizeOptionalText(payload.race, 120);
  const level = Number(payload.level);
  const campaignName = normalizeOptionalText(payload.campaignName, 180);
  const background = normalizeOptionalText(payload.background, 300);
  const statusRaw = String(payload.status || 'active').trim().toLowerCase();
  const status = statusRaw === 'archived' ? 'archived' : 'active';

  if (!name) {
    throw createHttpError(400, 'Character name is required');
  }
  if (name.length > 120) {
    throw createHttpError(400, 'Character name is too long');
  }
  if (!gameSystem) {
    throw createHttpError(400, 'Game system is required');
  }
  if (gameSystem.length > 120) {
    throw createHttpError(400, 'Game system is too long');
  }
  if (!className) {
    throw createHttpError(400, 'Class is required');
  }
  if (className.length > 120) {
    throw createHttpError(400, 'Class is too long');
  }
  if (!Number.isInteger(level) || level < 1 || level > 20) {
    throw createHttpError(400, 'Level must be an integer between 1 and 20');
  }

  let notes = normalizeOptionalText(payload.notes, 8000);
  let sheetSource = payload.sheet;

  // Обратная совместимость записи: старый клиент кладёт JSON-лист в notes.
  if (!sheetSource && notes) {
    const legacy = characterSheet.sheetFromLegacyNotes(notes, level);
    if (legacy) {
      sheetSource = legacy.sheet;
      notes = legacy.notes || null;
    }
  }

  const sheet = characterSheet.normalizeSheet(sheetSource, level, {
    preservedLegacyPortrait: options.preservedLegacyPortrait || null
  });

  return {
    name,
    gameSystem,
    className,
    race,
    level,
    campaignName,
    background,
    notes,
    sheet,
    status
  };
}

function parseSheetColumn(row) {
  let sheet = row.sheet && typeof row.sheet === 'object' ? row.sheet : {};
  let notes = row.notes || '';

  // Чтение старого формата: строка вставлена напрямую со sheetVersion:1 в notes
  // (миграция её не видела) — раскладываем на лету, без потерь.
  if ((!sheet || Object.keys(sheet).length === 0) && notes) {
    const legacy = characterSheet.sheetFromLegacyNotes(notes, Number(row.level || 1));
    if (legacy) {
      sheet = legacy.sheet;
      notes = legacy.notes || '';
    }
  }

  return { sheet, notes };
}

function mapCharacterRow(row) {
  const { sheet, notes } = parseSheetColumn(row);
  return {
    id: row.id,
    name: row.name,
    gameSystem: row.game_system,
    className: row.class_name,
    race: row.race || '',
    level: Number(row.level || 1),
    campaignName: row.campaign_name || '',
    background: row.background || '',
    notes,
    sheet,
    portraitUrl: row.portrait_path ? portraitStorage.portraitUrl(row.portrait_path) : null,
    status: row.status || 'active',
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  };
}

/**
 * T3.5: удалить старый файловый аватар с диска (best effort).
 */
function deleteLocalAvatarFile(avatarUrl) {
  if (typeof avatarUrl !== 'string' || !avatarUrl.startsWith('/uploads/avatars/')) {
    return;
  }

  const fileName = path.basename(avatarUrl);
  const filePath = path.join(AVATARS_DIR, fileName);

  fs.promises.unlink(filePath).catch(() => { /* файла уже нет — не страшно */ });
}

async function updateMyProfile(auth, data) {
  requireAuthUser(auth);
  const payload = normalizeProfilePayload(data);

  let previousAvatarUrl = null;
  if (payload.avatarProvided) {
    const prev = await pool.query('SELECT avatar_url FROM users WHERE id = $1 LIMIT 1', [auth.userId]);
    previousAvatarUrl = prev.rows[0]?.avatar_url || null;
  }

  const result = payload.avatarProvided
    ? await pool.query(
      `UPDATE users
       SET
         display_name = $2,
         bio = $3,
         avatar_url = $4,
         updated_at = now()
       WHERE id = $1
       RETURNING
         id, email, display_name, role, language, account_status, bio, avatar_url, created_at, updated_at`,
      [auth.userId, payload.displayName, payload.bio, payload.avatar]
    )
    : await pool.query(
      `UPDATE users
       SET
         display_name = $2,
         bio = $3,
         updated_at = now()
       WHERE id = $1
       RETURNING
         id, email, display_name, role, language, account_status, bio, avatar_url, created_at, updated_at`,
      [auth.userId, payload.displayName, payload.bio]
    );

  const user = result.rows[0];
  if (!user) {
    throw createHttpError(404, 'User not found');
  }

  // Старый файловый аватар больше не используется — подчищаем.
  if (payload.avatarProvided && previousAvatarUrl && previousAvatarUrl !== payload.avatar) {
    deleteLocalAvatarFile(previousAvatarUrl);
  }

  return {
    id: user.id,
    email: user.email,
    displayName: user.display_name,
    role: user.role,
    language: user.language,
    accountStatus: user.account_status,
    bio: user.bio || '',
    avatar: user.avatar_url || null,
    createdAt: user.created_at instanceof Date ? user.created_at.toISOString() : user.created_at,
    updatedAt: user.updated_at instanceof Date ? user.updated_at.toISOString() : user.updated_at
  };
}

/**
 * T3.5: аватар-файл уже сохранён multer'ом в uploads/avatars —
 * записываем ссылку в профиль и удаляем предыдущий файл.
 */
async function updateMyAvatarFile(auth, file) {
  requireAuthUser(auth);

  if (!file || !file.filename) {
    throw createHttpError(400, 'Avatar file is required');
  }

  const avatarUrl = `/uploads/avatars/${file.filename}`;

  const prev = await pool.query('SELECT avatar_url FROM users WHERE id = $1 LIMIT 1', [auth.userId]);
  if (prev.rows.length === 0) {
    deleteLocalAvatarFile(avatarUrl);
    throw createHttpError(404, 'User not found');
  }
  const previousAvatarUrl = prev.rows[0].avatar_url || null;

  const result = await pool.query(
    `UPDATE users
     SET avatar_url = $2, updated_at = now()
     WHERE id = $1
     RETURNING id, email, display_name, role, language, account_status, bio, avatar_url`,
    [auth.userId, avatarUrl]
  );

  const user = result.rows[0];

  if (previousAvatarUrl && previousAvatarUrl !== avatarUrl) {
    deleteLocalAvatarFile(previousAvatarUrl);
  }

  return {
    id: user.id,
    email: user.email,
    displayName: user.display_name,
    role: user.role,
    language: user.language,
    accountStatus: user.account_status,
    bio: user.bio || '',
    avatar: user.avatar_url || null
  };
}

async function getPersonalGames(auth) {
  requireAuthUser(auth);

  const result = await pool.query(
    `SELECT
      g.id,
      g.title,
      g.starts_at,
      g.created_at,
      g.kind,
      gt.name AS game_type_name,
      gt.slug AS game_type_slug,
      gs.slug AS status_slug,
      gs.name AS status_name,
      gm.member_role,
      gm.status AS membership_status,
      (
        SELECT COUNT(*)::int
        FROM game_memberships gm_players
        WHERE gm_players.game_id = g.id
          AND gm_players.member_role = 'player'
          AND gm_players.status = 'approved'
      ) AS approved_players,
      g.max_players
    FROM game_memberships gm
    INNER JOIN games g ON g.id = gm.game_id
    INNER JOIN game_types gt ON gt.id = g.game_type_id
    INNER JOIN game_statuses gs ON gs.id = g.status_id
    WHERE gm.user_id = $1
      AND gm.status = 'approved'
    ORDER BY g.starts_at DESC NULLS LAST, g.created_at DESC`,
    [auth.userId]
  );

  return result.rows.map((row) => ({
    id: row.id,
    title: row.title,
    kind: row.kind || 'campaign',
    system: row.game_type_name || 'TTRPG',
    systemSlug: row.game_type_slug || 'other',
    memberRole: row.member_role,
    membershipStatus: row.membership_status,
    details: `${row.game_type_name || 'TTRPG'} • ${row.member_role === 'gm' ? 'GM' : 'Player'} • ${toNumber(row.approved_players)}/${toNumber(row.max_players)}`,
    period: row.starts_at ? toIso(row.starts_at) : null,
    status: row.status_slug || 'active',
    createdAt: toIso(row.created_at),
    startsAt: row.starts_at ? toIso(row.starts_at) : null
  }));
}

async function getGameActivity(auth, query = {}) {
  requireAuthUser(auth);
  const limit = parseLimit(query.limit, 16, 100);

  const result = await pool.query(
    `SELECT
      e.id,
      e.event_type,
      e.entity_type,
      e.entity_id,
      e.payload,
      e.created_at
    FROM community_activity_events e
    WHERE e.actor_user_id = $1
      AND e.event_type = ANY($2::varchar[])
    ORDER BY e.created_at DESC
    LIMIT $3`,
    [auth.userId, GAME_ACTIVITY_EVENTS, limit]
  );

  return result.rows.map((row) => ({
    id: row.id,
    eventType: row.event_type,
    entityType: row.entity_type,
    entityId: row.entity_id,
    payload: row.payload && typeof row.payload === 'object' ? row.payload : {},
    createdAt: toIso(row.created_at)
  }));
}

const CHARACTER_COLUMNS = `
      id,
      user_id,
      name,
      game_system,
      class_name,
      race,
      level,
      campaign_name,
      background,
      notes,
      sheet,
      portrait_path,
      status,
      created_at,
      updated_at`;

async function listCharacters(auth) {
  requireAuthUser(auth);

  const result = await pool.query(
    `SELECT ${CHARACTER_COLUMNS}
    FROM user_characters
    WHERE user_id = $1
    ORDER BY updated_at DESC, created_at DESC`,
    [auth.userId]
  );

  return result.rows.map((row) => mapCharacterRow(row));
}

/** Строка персонажа с проверкой владения: чужой id — 403, нет — 404. */
async function getOwnedCharacterRow(auth, characterId) {
  requireAuthUser(auth);
  if (!isUuid(characterId)) {
    throw createHttpError(400, 'Invalid character id');
  }

  const result = await pool.query(
    `SELECT ${CHARACTER_COLUMNS}
     FROM user_characters
     WHERE id = $1
     LIMIT 1`,
    [characterId]
  );
  const row = result.rows[0];
  if (!row) {
    throw createHttpError(404, 'Character not found');
  }
  if (row.user_id !== auth.userId) {
    throw createHttpError(403, 'Forbidden');
  }
  return row;
}

async function createCharacter(auth, data) {
  requireAuthUser(auth);
  const payload = normalizeCharacterPayload(data);

  const result = await pool.query(
    `INSERT INTO user_characters (
      user_id,
      name,
      game_system,
      class_name,
      race,
      level,
      campaign_name,
      background,
      notes,
      sheet,
      status,
      created_at,
      updated_at
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now(), now())
    RETURNING ${CHARACTER_COLUMNS}`,
    [
      auth.userId,
      payload.name,
      payload.gameSystem,
      payload.className,
      payload.race,
      payload.level,
      payload.campaignName,
      payload.background,
      payload.notes,
      payload.sheet,
      payload.status
    ]
  );

  return mapCharacterRow(result.rows[0]);
}

async function updateCharacter(auth, characterId, data) {
  const existing = await getOwnedCharacterRow(auth, characterId);
  return updateCharacterRow(existing, data);
}

/**
 * Сохранение персонажа по уже проверенной строке user_characters (владелец — row.user_id).
 * Общий путь для владельца (updateCharacter) и мастера игры, правящего лист игрока за столом
 * (tabletop.service.updateGameCharacterSheet — права проверяет он).
 */
async function updateCharacterRow(existing, data) {
  const characterId = existing.id;
  const ownerUserId = existing.user_id;
  const { sheet: existingSheet } = parseSheetColumn(existing);

  const payload = normalizeCharacterPayload(data, {
    preservedLegacyPortrait: existingSheet?.legacyPortrait || null
  });

  // T5.2: легаси-портрет (data-URL из старого формата) при сохранении
  // конвертируется в файл, если файла ещё нет.
  let portraitPath = existing.portrait_path || null;
  if (!portraitPath && payload.sheet.legacyPortrait) {
    try {
      portraitPath = await portraitStorage.saveDataUrlPortrait(payload.sheet.legacyPortrait);
      delete payload.sheet.legacyPortrait;
    } catch (error) {
      // Битый легаси data-URL не должен блокировать сохранение листа.
      console.error('legacy portrait conversion failed', error);
    }
  }
  if (portraitPath && payload.sheet.legacyPortrait) {
    // Файл уже есть — легаси-копия в JSON больше не нужна.
    delete payload.sheet.legacyPortrait;
  }

  const result = await pool.query(
    `UPDATE user_characters
     SET
       name = $3,
       game_system = $4,
       class_name = $5,
       race = $6,
       level = $7,
       campaign_name = $8,
       background = $9,
       notes = $10,
       sheet = $11,
       portrait_path = $12,
       status = $13,
       updated_at = now()
     WHERE id = $1
       AND user_id = $2
     RETURNING ${CHARACTER_COLUMNS}`,
    [
      characterId,
      ownerUserId,
      payload.name,
      payload.gameSystem,
      payload.className,
      payload.race,
      payload.level,
      payload.campaignName,
      payload.background,
      payload.notes,
      payload.sheet,
      portraitPath,
      payload.status
    ]
  );

  const character = result.rows[0];
  if (!character) {
    throw createHttpError(404, 'Character not found');
  }

  return mapCharacterRow(character);
}

/** T5.3: удаление персонажа. Каскад чистит привязки game_characters. */
async function deleteCharacter(auth, characterId) {
  const existing = await getOwnedCharacterRow(auth, characterId);

  await pool.query(
    'DELETE FROM user_characters WHERE id = $1 AND user_id = $2',
    [characterId, auth.userId]
  );

  if (existing.portrait_path) {
    // Персонаж удалён — у его токенов на столах картинка портрета убирается.
    await syncTokenPortraits(existing.portrait_path, null);
    await portraitStorage.deletePortraitFile(existing.portrait_path);
  }

  return { ok: true };
}

/**
 * Портрет сменился или удалён: токены этого персонажа на столах получают новую картинку
 * (иначе у них оставался бы адрес уже стёртого файла), открытые столы — обновление.
 * Сбой здесь не должен ломать саму смену портрета.
 */
async function syncTokenPortraits(oldPath, newPath) {
  if (!oldPath) return;
  try {
    const gameIds = await sceneTokenImages.replaceTokenImageUrl(
      portraitStorage.portraitUrl(oldPath),
      newPath ? portraitStorage.portraitUrl(newPath) : null
    );
    if (gameIds.length) {
      // Подключаем сокет стола здесь, а не в начале файла: стол сам подключает этот сервис.
      const { notifyTabletopGame, notifyTabletopCharacters } = require('../tabletop/tabletop.ws');
      await Promise.all(gameIds.map((id) => notifyTabletopGame(id)));
      gameIds.forEach((id) => notifyTabletopCharacters(id));
    }
  } catch (error) {
    console.error('token portrait sync failed', error);
  }
}

/** T5.2: загрузка портрета файлом (multer, uploads/portraits). */
async function uploadCharacterPortrait(auth, characterId, file) {
  const existing = await getOwnedCharacterRow(auth, characterId);
  return setCharacterPortraitRow(existing, file);
}

/**
 * Поставить портрет по уже проверенной строке user_characters (владелец — row.user_id).
 * Общий путь для владельца и мастера игры, который правит лист игрока за столом
 * (tabletop.service.uploadGameCharacterPortrait — права проверяет он).
 */
async function setCharacterPortraitRow(existing, file) {
  if (!file || !file.buffer) {
    throw createHttpError(400, 'Portrait file is required');
  }

  const name = await portraitStorage.savePortraitBuffer(file.buffer, file.mimetype);

  const { sheet, notes } = parseSheetColumn(existing);
  if (sheet && sheet.legacyPortrait) {
    delete sheet.legacyPortrait;
  }

  const result = await pool.query(
    `UPDATE user_characters
     SET portrait_path = $3, sheet = $4, notes = $5, updated_at = now()
     WHERE id = $1 AND user_id = $2
     RETURNING ${CHARACTER_COLUMNS}`,
    [existing.id, existing.user_id, name, sheet || {}, notes || null]
  );
  if (!result.rows[0]) {
    await portraitStorage.deletePortraitFile(name);
    throw createHttpError(404, 'Character not found');
  }

  await syncTokenPortraits(existing.portrait_path, name);
  if (existing.portrait_path) {
    await portraitStorage.deletePortraitFile(existing.portrait_path);
  }

  // T5.7: после загрузки файла проверяем приближение к лимиту хранилища владельца персонажа.
  await metricsService.maybeRecordStorageLimitApproach(existing.user_id);

  return mapCharacterRow(result.rows[0]);
}

/** T5.2: удаление портрета (и легаси data-URL, если остался). */
async function deleteCharacterPortrait(auth, characterId) {
  const existing = await getOwnedCharacterRow(auth, characterId);
  return clearCharacterPortraitRow(existing);
}

/** Убрать портрет по уже проверенной строке user_characters (см. setCharacterPortraitRow). */
async function clearCharacterPortraitRow(existing) {
  const { sheet, notes } = parseSheetColumn(existing);
  if (sheet && sheet.legacyPortrait) {
    delete sheet.legacyPortrait;
  }

  const result = await pool.query(
    `UPDATE user_characters
     SET portrait_path = NULL, sheet = $3, notes = $4, updated_at = now()
     WHERE id = $1 AND user_id = $2
     RETURNING ${CHARACTER_COLUMNS}`,
    [existing.id, existing.user_id, sheet || {}, notes || null]
  );
  if (!result.rows[0]) {
    throw createHttpError(404, 'Character not found');
  }

  await syncTokenPortraits(existing.portrait_path, null);
  if (existing.portrait_path) {
    await portraitStorage.deletePortraitFile(existing.portrait_path);
  }

  return mapCharacterRow(result.rows[0]);
}

async function getRating(auth) {
  requireAuthUser(auth);
  const ratingRows = await pool.query(
    `SELECT
      context_role,
      AVG(score)::numeric(10,2) AS avg_score,
      COUNT(*)::int AS votes_count
    FROM user_reputation_ratings
    WHERE target_user_id = $1
    GROUP BY context_role`,
    [auth.userId]
  );

  const scoreByRole = {
    player: { avg: 0, votes: 0 },
    gm: { avg: 0, votes: 0 },
    social: { avg: 0, votes: 0 }
  };
  for (const row of ratingRows.rows) {
    const role = String(row.context_role || '');
    if (!scoreByRole[role]) continue;
    scoreByRole[role] = {
      avg: Math.max(0, Math.min(5, Number(Number(row.avg_score || 0).toFixed(1)))),
      votes: toNumber(row.votes_count)
    };
  }

  const totalVotes = scoreByRole.player.votes + scoreByRole.gm.votes + scoreByRole.social.votes;
  const weightedTotal = (
    scoreByRole.player.avg * scoreByRole.player.votes
    + scoreByRole.gm.avg * scoreByRole.gm.votes
    + scoreByRole.social.avg * scoreByRole.social.votes
  );
  const totalRating = totalVotes > 0 ? Number((weightedTotal / totalVotes).toFixed(1)) : 0;

  const ratingHistoryResult = await pool.query(
    `SELECT
      id,
      context_role,
      score,
      game_id,
      created_at,
      comment
    FROM user_reputation_ratings
    WHERE target_user_id = $1
    ORDER BY created_at DESC
    LIMIT 12`,
    [auth.userId]
  );
  const ratingHistory = ratingHistoryResult.rows.map((row) => ({
    id: row.id,
    eventType: 'rating.given',
    payload: {
      contextRole: row.context_role,
      score: Number(row.score || 0),
      gameId: row.game_id,
      comment: row.comment || ''
    },
    createdAt: toIso(row.created_at)
  }));

  // T8.2: надёжность — «посещено X из Y сессий», где Y — сессии,
  // на которых мастер отметил присутствие/неявку этого пользователя.
  const attendanceResult = await pool.query(
    `SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE status = 'present')::int AS present
    FROM session_attendance
    WHERE user_id = $1`,
    [auth.userId]
  );
  const attendance = {
    present: toNumber(attendanceResult.rows[0]?.present),
    total: toNumber(attendanceResult.rows[0]?.total)
  };

  return {
    attendance,
    total: totalRating,
    player: scoreByRole.player.avg,
    gm: scoreByRole.gm.avg,
    social: scoreByRole.social.avg,
    source: {
      totalVotes,
      playerVotes: scoreByRole.player.votes,
      gmVotes: scoreByRole.gm.votes,
      socialVotes: scoreByRole.social.votes
    },
    history: ratingHistory
  };
}

// T8.1: сессия + игра для проверки «оценка только внутри своей завершённой сессии».
async function getSessionForRating(sessionId) {
  const result = await pool.query(
    `SELECT
      s.id,
      s.game_id,
      s.status,
      s.starts_at,
      g.creator_id,
      g.title AS game_title
    FROM game_sessions s
    INNER JOIN games g ON g.id = s.game_id
    WHERE s.id = $1
    LIMIT 1`,
    [sessionId]
  );

  return result.rows[0] || null;
}

// Участники сессии = одобренные участники игры + мастер (создатель) —
// мастер считается участником всех своих сессий.
async function getSessionParticipantRows(session) {
  const result = await pool.query(
    `SELECT DISTINCT ON (u.id)
      u.id,
      u.display_name
    FROM users u
    LEFT JOIN game_memberships m
      ON m.user_id = u.id
      AND m.game_id = $1
      AND m.status = 'approved'
    WHERE m.id IS NOT NULL
      OR u.id = $2
    ORDER BY u.id`,
    [session.game_id, session.creator_id]
  );

  return result.rows;
}

async function getRatingSessionContext(auth, sessionId) {
  requireAuthUser(auth);

  if (!isUuid(sessionId)) {
    throw createHttpError(400, 'Invalid session id');
  }

  const session = await getSessionForRating(sessionId);
  if (!session) {
    throw createHttpError(404, 'Session not found');
  }

  if (session.status !== 'finished') {
    throw createHttpError(400, 'Session is not finished yet');
  }

  const participants = await getSessionParticipantRows(session);
  const participantIds = new Set(participants.map((row) => row.id));

  if (!participantIds.has(auth.userId)) {
    throw createHttpError(403, 'You are not a participant of this session');
  }

  const ratedResult = await pool.query(
    `SELECT target_user_id
     FROM user_reputation_ratings
     WHERE author_user_id = $1
       AND session_id = $2`,
    [auth.userId, sessionId]
  );
  const ratedIds = new Set(ratedResult.rows.map((row) => row.target_user_id));
  // «Мастер» в оценках — мастер стола, а не создатель игры.
  const masterId = await getGameMasterUserId(session.game_id, session.creator_id);

  return {
    session: {
      id: session.id,
      gameId: session.game_id,
      gameTitle: session.game_title,
      startsAt: toIso(session.starts_at),
      status: session.status
    },
    participants: participants
      .filter((row) => row.id !== auth.userId)
      .map((row) => ({
        id: row.id,
        displayName: row.display_name,
        isMaster: row.id === masterId,
        alreadyRated: ratedIds.has(row.id)
      }))
  };
}

async function submitRating(auth, data) {
  requireAuthUser(auth);
  const payload = data && typeof data === 'object' ? data : {};
  const targetUserId = typeof payload.targetUserId === 'string' ? payload.targetUserId.trim() : '';
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
  const score = Number(payload.score);
  const comment = typeof payload.comment === 'string' ? payload.comment.trim() : '';

  if (!isUuid(targetUserId)) {
    throw createHttpError(400, 'Invalid target user id');
  }
  if (targetUserId === auth.userId) {
    throw createHttpError(400, 'Cannot rate yourself');
  }
  // T8.1: оценка возможна только в привязке к сессии — «свободные» оценки закрыты.
  if (!isUuid(sessionId)) {
    throw createHttpError(400, 'sessionId is required: ratings are tied to a finished session');
  }
  if (!Number.isFinite(score) || score < 0 || score > 5) {
    throw createHttpError(400, 'Score must be between 0 and 5');
  }
  if (comment.length > 500) {
    throw createHttpError(400, 'Comment is too long');
  }

  const session = await getSessionForRating(sessionId);
  if (!session) {
    throw createHttpError(404, 'Session not found');
  }

  if (session.status !== 'finished') {
    throw createHttpError(400, 'Only finished sessions can be rated');
  }

  const participants = await getSessionParticipantRows(session);
  const participantIds = new Set(participants.map((row) => row.id));

  if (!participantIds.has(auth.userId)) {
    throw createHttpError(403, 'You can rate only sessions you participated in');
  }

  if (!participantIds.has(targetUserId)) {
    throw createHttpError(403, 'Target user is not a participant of this session');
  }

  // Роль контекста выводится из факта: мастер игры получает оценку «как мастер».
  const contextRole = targetUserId === (await getGameMasterUserId(session.game_id, session.creator_id)) ? 'gm' : 'player';

  try {
    await pool.query(
      `INSERT INTO user_reputation_ratings (
        target_user_id,
        author_user_id,
        game_id,
        session_id,
        context_role,
        score,
        comment
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [targetUserId, auth.userId, session.game_id, sessionId, contextRole, score, comment || null]
    );
  } catch (error) {
    // Уникальный индекс: один раз за сессию на человека.
    if (error.code === '23505') {
      throw createHttpError(409, 'You have already rated this participant for this session');
    }

    throw error;
  }

  return { ok: true };
}

async function listSecuritySessions(auth) {
  requireAuthUser(auth);

  const result = await pool.query(
    `SELECT
      id,
      token_id,
      user_agent,
      ip_address,
      created_at,
      last_seen_at
    FROM user_sessions
    WHERE user_id = $1
      AND revoked_at IS NULL
    ORDER BY last_seen_at DESC`,
    [auth.userId]
  );

  return result.rows.map((row) => ({
    id: row.id,
    tokenId: row.token_id,
    userAgent: row.user_agent || '',
    ipAddress: row.ip_address || '',
    createdAt: toIso(row.created_at),
    lastSeenAt: toIso(row.last_seen_at),
    isCurrent: auth.sessionId ? row.id === auth.sessionId : false
  }));
}

async function changePassword(auth, data) {
  requireAuthUser(auth);

  const payload = data && typeof data === 'object' ? data : {};
  const currentPassword = typeof payload.currentPassword === 'string' ? payload.currentPassword : '';
  const newPassword = typeof payload.newPassword === 'string' ? payload.newPassword : '';

  if (!currentPassword || !newPassword) {
    throw createHttpError(400, 'Current password and new password are required');
  }

  if (newPassword.length < 8) {
    throw createHttpError(400, 'New password must be at least 8 characters');
  }

  if (newPassword === currentPassword) {
    throw createHttpError(400, 'New password must be different from current password');
  }

  const userResult = await pool.query(
    'SELECT id, password_hash FROM users WHERE id = $1 LIMIT 1',
    [auth.userId]
  );
  const user = userResult.rows[0];
  if (!user) {
    throw createHttpError(404, 'User not found');
  }

  const passwordMatches = await bcrypt.compare(currentPassword, user.password_hash);
  if (!passwordMatches) {
    throw createHttpError(400, 'Current password is incorrect');
  }

  const nextPasswordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE users
       SET password_hash = $2, updated_at = now()
       WHERE id = $1`,
      [auth.userId, nextPasswordHash]
    );

    let revokedCount = 0;
    if (auth.sessionId) {
      const revokeResult = await client.query(
        `UPDATE user_sessions
         SET revoked_at = now(), revoked_reason = 'password_changed'
         WHERE user_id = $1
           AND revoked_at IS NULL
           AND id <> $2`,
        [auth.userId, auth.sessionId]
      );
      revokedCount = revokeResult.rowCount;
    } else {
      const revokeResult = await client.query(
        `UPDATE user_sessions
         SET revoked_at = now(), revoked_reason = 'password_changed'
         WHERE user_id = $1
           AND revoked_at IS NULL`,
        [auth.userId]
      );
      revokedCount = revokeResult.rowCount;
    }

    await client.query('COMMIT');
    return { revokedCount };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function signOutAllSessions(auth) {
  requireAuthUser(auth);

  const result = await pool.query(
    `UPDATE user_sessions
     SET revoked_at = now(), revoked_reason = 'user_sign_out_all'
     WHERE user_id = $1
       AND revoked_at IS NULL`,
    [auth.userId]
  );

  return { revokedCount: result.rowCount };
}

async function revokeSingleSession(auth, sessionId) {
  requireAuthUser(auth);

  if (!isUuid(sessionId)) {
    throw createHttpError(400, 'Invalid session id');
  }

  if (auth.sessionId && sessionId === auth.sessionId) {
    throw createHttpError(400, 'Use sign out all to close current session');
  }

  const result = await pool.query(
    `UPDATE user_sessions
     SET revoked_at = now(), revoked_reason = 'user_revoked_single'
     WHERE user_id = $1
       AND id = $2
       AND revoked_at IS NULL`,
    [auth.userId, sessionId]
  );

  if (result.rowCount === 0) {
    throw createHttpError(404, 'Session not found');
  }

  return { revokedCount: 1 };
}

async function getAchievementMetrics(auth) {
  requireAuthUser(auth);

  const profileResult = await pool.query(
    `SELECT id, email, display_name
     FROM users
     WHERE id = $1
     LIMIT 1`,
    [auth.userId]
  );
  if (!profileResult.rows[0]) {
    throw createHttpError(404, 'User not found');
  }

  const gamesResult = await pool.query(
    `WITH personal_games AS (
      SELECT
        g.id,
        gs.slug AS status_slug,
        gm.member_role,
        gt.slug AS game_type_slug
      FROM game_memberships gm
      INNER JOIN games g ON g.id = gm.game_id
      INNER JOIN game_statuses gs ON gs.id = g.status_id
      INNER JOIN game_types gt ON gt.id = g.game_type_id
      WHERE gm.user_id = $1
        AND gm.status = 'approved'
    )
    SELECT
      COUNT(*)::int AS sessions_played,
      COUNT(DISTINCT id)::int AS games_total,
      COUNT(*) FILTER (WHERE status_slug = 'active')::int AS campaigns_active,
      COUNT(*) FILTER (WHERE status_slug = 'completed')::int AS campaigns_completed,
      COUNT(*) FILTER (WHERE member_role = 'gm')::int AS gm_sessions,
      COUNT(*) FILTER (WHERE member_role = 'player')::int AS player_sessions,
      COUNT(*) FILTER (WHERE member_role = 'gm')::int AS gm_campaigns,
      COUNT(DISTINCT game_type_slug)::int AS unique_systems,
      COUNT(*) FILTER (WHERE game_type_slug = 'dnd')::int AS dnd_sessions
    FROM personal_games`,
    [auth.userId]
  );

  const notificationsResult = await pool.query(
    `SELECT
      COUNT(*) FILTER (WHERE is_read = true)::int AS notifications_read
    FROM community_notifications
    WHERE user_id = $1`,
    [auth.userId]
  );

  const games = gamesResult.rows[0] || {};
  const notifications = notificationsResult.rows[0] || {};
  const profile = profileResult.rows[0];
  const gmSessions = toNumber(games.gm_sessions);
  const playerSessions = toNumber(games.player_sessions);

  return {
    profileCompleted: profile.display_name && profile.email ? 1 : 0,
    sessionsPlayed: toNumber(games.sessions_played),
    gamesTotal: toNumber(games.games_total),
    campaignsActive: toNumber(games.campaigns_active),
    campaignsCompleted: toNumber(games.campaigns_completed),
    gmSessions,
    playerSessions,
    gmCampaigns: toNumber(games.gm_campaigns),
    uniqueSystems: toNumber(games.unique_systems),
    dndSessions: toNumber(games.dnd_sessions),
    dualRole: gmSessions > 0 && playerSessions > 0 ? 1 : 0,
    achievementCompletionPercent: 0,
    notificationsRead: toNumber(notifications.notifications_read),
    streakDays: 0
  };
}

function normalizeAchievementCatalog(data) {
  const payload = data && typeof data === 'object' ? data : {};
  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  const items = rawItems
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      const metric = typeof item.metric === 'string' ? item.metric.trim() : '';
      const target = Number(item.target);
      const points = Number(item.points);
      const rarity = typeof item.rarity === 'string' ? item.rarity.trim().toLowerCase() : 'common';
      const tier = typeof item.tier === 'string' ? item.tier.trim().toLowerCase() : 'bronze';
      const status = item.status === 'future' ? 'future' : 'mvp';

      if (!id || !metric || !Number.isFinite(target) || target <= 0) {
        return null;
      }

      return {
        id,
        metric,
        target: Math.max(1, Math.floor(target)),
        points: Number.isFinite(points) ? Math.max(0, Math.floor(points)) : 0,
        rarity: ['common', 'uncommon', 'rare', 'epic', 'legendary'].includes(rarity) ? rarity : 'common',
        tier: ['bronze', 'silver', 'gold', 'platinum'].includes(tier) ? tier : 'bronze',
        status
      };
    })
    .filter(Boolean);

  if (items.length === 0) {
    throw createHttpError(400, 'Achievement catalog payload is empty');
  }

  if (items.length > 300) {
    throw createHttpError(400, 'Achievement catalog payload is too large');
  }

  return items;
}

async function syncAchievementProgress(auth, payload) {
  requireAuthUser(auth);
  const catalogItems = normalizeAchievementCatalog(payload);
  const metrics = await getAchievementMetrics(auth);

  const progressItems = catalogItems.map((item) => {
    const metricValue = toNumber(metrics[item.metric]);
    return {
      ...item,
      progress: metricValue,
      unlocked: metricValue >= item.target
    };
  });

  const unlockedCount = progressItems.filter((item) => item.unlocked).length;
  const completionPercent = progressItems.length > 0
    ? Math.floor((unlockedCount / progressItems.length) * 100)
    : 0;

  const finalizedItems = progressItems.map((item) => {
    if (item.metric !== 'achievementCompletionPercent') {
      return item;
    }

    const progress = completionPercent;
    return {
      ...item,
      progress,
      unlocked: progress >= item.target
    };
  });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    for (const item of finalizedItems) {
      await client.query(
        `INSERT INTO user_achievement_progress (
          user_id,
          achievement_id,
          metric_key,
          progress_value,
          target_value,
          points,
          rarity,
          tier,
          status,
          unlocked_at,
          created_at,
          updated_at
        )
        VALUES (
          $1::uuid, $2::varchar, $3::varchar, $4::int, $5::int, $6::int, $7::varchar, $8::varchar, $9::varchar,
          CASE WHEN $4::int >= $5::int THEN now() ELSE NULL END,
          now(), now()
        )
        ON CONFLICT (user_id, achievement_id)
        DO UPDATE SET
          metric_key = EXCLUDED.metric_key,
          progress_value = EXCLUDED.progress_value,
          target_value = EXCLUDED.target_value,
          points = EXCLUDED.points,
          rarity = EXCLUDED.rarity,
          tier = EXCLUDED.tier,
          status = EXCLUDED.status,
          unlocked_at = CASE
            WHEN user_achievement_progress.unlocked_at IS NOT NULL THEN user_achievement_progress.unlocked_at
            WHEN EXCLUDED.progress_value >= EXCLUDED.target_value THEN now()
            ELSE NULL
          END,
          updated_at = now()`,
        [
          auth.userId,
          item.id,
          item.metric,
          item.progress,
          item.target,
          item.points,
          item.rarity,
          item.tier,
          item.status
        ]
      );
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  return {
    metrics: {
      ...metrics,
      achievementCompletionPercent: completionPercent
    },
    items: finalizedItems.map((item) => ({
      id: item.id,
      metric: item.metric,
      target: item.target,
      progress: item.progress,
      unlocked: item.unlocked,
      points: item.points,
      rarity: item.rarity,
      tier: item.tier,
      status: item.status
    }))
  };
}

module.exports = {
  updateMyProfile,
  updateMyAvatarFile,
  getPersonalGames,
  getGameActivity,
  listCharacters,
  createCharacter,
  updateCharacter,
  updateCharacterRow,
  deleteCharacter,
  uploadCharacterPortrait,
  deleteCharacterPortrait,
  setCharacterPortraitRow,
  clearCharacterPortraitRow,
  getOwnedCharacterRow,
  parseSheetColumn,
  mapCharacterRow,
  getRating,
  getRatingSessionContext,
  listSecuritySessions,
  changePassword,
  signOutAllSessions,
  revokeSingleSession,
  submitRating,
  syncAchievementProgress
};
