/**
 * Картинки токенов в сценах стола.
 *
 * Токен персонажа хранит адрес его портрета. Когда портрет меняют или удаляют, старый файл
 * стирается с диска — и токен оставался бы с «битой» картинкой. Здесь адрес заменяется на новый
 * (или убирается) во всех сценах: в черновике, в игре и в снимке прошлой публикации.
 *
 * Модуль намеренно не подключает сервис стола и сервис профиля — его зовут оба.
 */
const pool = require('../../db/pool');

function replaceInTokens(tokens, oldUrl, newUrl) {
  if (!Array.isArray(tokens)) return { tokens, changed: false };
  let changed = false;
  const next = tokens.map((t) => {
    if (t && typeof t === 'object' && t.imageUrl === oldUrl) {
      changed = true;
      return { ...t, imageUrl: newUrl || null };
    }
    return t;
  });
  return { tokens: next, changed };
}

function replaceInState(stateRaw, oldUrl, newUrl) {
  if (!stateRaw || typeof stateRaw !== 'object') return { state: stateRaw, changed: false };
  const state = { ...stateRaw };
  const own = replaceInTokens(state.tokens, oldUrl, newUrl);
  let changed = own.changed;
  if (own.changed) state.tokens = own.tokens;
  if (state.publishBase && typeof state.publishBase === 'object') {
    const base = replaceInTokens(state.publishBase.tokens, oldUrl, newUrl);
    if (base.changed) {
      state.publishBase = { ...state.publishBase, tokens: base.tokens };
      changed = true;
    }
  }
  return { state, changed };
}

/**
 * Заменить адрес картинки токенов oldUrl → newUrl (null — убрать картинку) во всех сценах.
 * Возвращает номера игр, чьи сцены изменились.
 */
async function replaceTokenImageUrl(oldUrl, newUrl) {
  if (!oldUrl || oldUrl === newUrl) return [];
  const client = await pool.connect();
  const gameIds = new Set();
  try {
    await client.query('BEGIN');
    const scenes = await client.query(
      `SELECT id, game_id, draft_state, published_state
       FROM tabletop_scenes
       WHERE draft_state::text LIKE $1 OR published_state::text LIKE $1
       FOR UPDATE`,
      [`%${oldUrl}%`]
    );
    for (const scene of scenes.rows) {
      const draft = replaceInState(scene.draft_state, oldUrl, newUrl);
      const published = replaceInState(scene.published_state, oldUrl, newUrl);
      if (!draft.changed && !published.changed) continue;
      gameIds.add(scene.game_id);
      // eslint-disable-next-line no-await-in-loop
      await client.query(
        'UPDATE tabletop_scenes SET draft_state = $2::jsonb, published_state = $3::jsonb, updated_at = now() WHERE id = $1',
        [scene.id, JSON.stringify(draft.state), JSON.stringify(published.state)]
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  return Array.from(gameIds);
}

module.exports = { replaceTokenImageUrl, replaceInState };
