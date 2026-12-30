const pool = require('../../db/pool');

/**
 * Кто мастер стола.
 *
 * Мастер — участник игры с ролью «мастер» (member_role = 'gm', заявка принята). Его назначает
 * создатель игры. Если такого участника нет, а создатель не записан в игру игроком (старые игры,
 * где у создателя нет записи в составе), мастером считается создатель. Создатель, который сам
 * записан игроком («ищу мастера»), мастером не считается — у стола мастера нет (null).
 */
async function getGameMasterUserId(gameId, creatorId, db = pool) {
  const result = await db.query(
    `SELECT user_id, member_role
     FROM game_memberships
     WHERE game_id = $1
       AND status = 'approved'
       AND (member_role = 'gm' OR user_id = $2)`,
    [gameId, creatorId]
  );
  const gm = result.rows.find((row) => row.member_role === 'gm');

  if (gm) {
    return gm.user_id;
  }

  const creatorIsPlayer = result.rows.some(
    (row) => row.user_id === creatorId && row.member_role === 'player'
  );

  return creatorIsPlayer ? null : creatorId || null;
}

/** Может ли пользователь действовать как мастер стола (мастер или администратор сайта). */
async function isGameMaster(auth, gameId, creatorId, db = pool) {
  if (!auth || !auth.userId) {
    return false;
  }

  if (auth.role === 'admin') {
    return true;
  }

  return (await getGameMasterUserId(gameId, creatorId, db)) === auth.userId;
}

module.exports = {
  getGameMasterUserId,
  isGameMaster
};
