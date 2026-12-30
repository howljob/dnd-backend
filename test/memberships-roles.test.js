// Смена роли участника стола (PATCH /api/game-memberships/:id/role):
// создатель игры назначает любого участника мастером или возвращает в игроки;
// мастер у стола один — прежний становится игроком; чужим нельзя; мест игроков не больше лимита.
//
// Запуск: PGDATABASE=dnd_hub_test npm test (тест пишет в базу).

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const app = require('../src/app');
const pool = require('../src/db/pool');

let server;
let baseUrl;

async function api(method, path, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    // не-JSON ответ
  }
  return { status: res.status, json };
}

async function registerAndLogin(suffix) {
  const email = `memberships-roles-${Date.now()}-${suffix}-${Math.floor(Math.random() * 1e6)}@test.local`;
  const password = 'Roles-Passw0rd!';
  const reg = await api('POST', '/api/auth/register', { email, password, displayName: `Roles ${suffix}` });
  assert.equal(reg.status, 201, `register: ${JSON.stringify(reg.json)}`);
  await pool.query('UPDATE users SET email_confirmed_at = now() WHERE email = $1', [email]);
  const login = await api('POST', '/api/auth/login', { email, password });
  assert.equal(login.status, 200, `login: ${JSON.stringify(login.json)}`);
  return { token: login.json.token, user: login.json.user };
}

async function roleNotifications(userId, gameId) {
  const res = await pool.query(
    `SELECT payload->>'role' AS role
     FROM community_notifications
     WHERE user_id = $1 AND entity_id = $2 AND notification_type = 'game_role_changed'
     ORDER BY created_at ASC`,
    [userId, gameId]
  );
  return res.rows.map((row) => row.role);
}

test.before(async () => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await pool.end();
});

test('состав стола: создатель назначает мастера и возвращает в игроки', async () => {
  const creator = await registerAndLogin('creator');
  const anna = await registerAndLogin('anna');
  const boris = await registerAndLogin('boris');
  const clara = await registerAndLogin('clara');
  const pendingUser = await registerAndLogin('pending');
  const outsider = await registerAndLogin('outsider');

  // Игру создал игрок («ищу мастера»): мастера в ней нет.
  const types = await api('GET', '/api/game-types');
  const created = await api('POST', '/api/games', {
    title: `Roles ${Date.now()}`,
    description: 'Тест смены ролей',
    gameTypeId: types.json.items[0].id,
    startsAt: new Date(Date.now() + 24 * 3600e3).toISOString(),
    maxPlayers: 3,
    language: 'ru',
    playerLevel: 'beginner',
    isPaid: false,
    priceAmount: null,
    format: 'online',
    location: null,
    creatorRole: 'player',
    kind: 'one_shot'
  }, creator.token);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const gameId = created.json.game.id;
  const listPath = `/api/games/${gameId}/memberships`;

  const join = async (user) => {
    const res = await api('POST', `/api/games/${gameId}/join`, { requestedRole: 'player', message: 'тест' }, user.token);
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json.membership.id;
  };
  const approve = async (id) => {
    const res = await api('PATCH', `/api/game-memberships/${id}/approve`, {}, creator.token);
    assert.equal(res.status, 200, JSON.stringify(res.json));
  };
  const roles = async () => {
    const res = await api('GET', listPath, undefined, creator.token);
    return Object.fromEntries(res.json.items.map((m) => [m.user.id, `${m.memberRole}:${m.status}`]));
  };
  const setRole = (id, role, token) => api('PATCH', `/api/game-memberships/${id}/role`, { role }, token);

  const annaId = await join(anna);
  const borisId = await join(boris);
  await approve(annaId);
  await approve(borisId);
  const pendingId = await join(pendingUser);
  const creatorId = (await api('GET', listPath, undefined, creator.token)).json.items
    .find((m) => m.user.id === creator.user.id).id;
  assert.equal((await roles())[creator.user.id], 'player:approved');

  // Права и проверки.
  assert.equal((await setRole(annaId, 'gm')).status, 401, 'без входа');
  assert.equal((await setRole(annaId, 'gm', anna.token)).status, 403, 'участник сам себя');
  assert.equal((await setRole(annaId, 'gm', outsider.token)).status, 403, 'посторонний');
  assert.equal((await setRole(annaId, 'boss', creator.token)).status, 400, 'неизвестная роль');
  assert.equal((await setRole(pendingId, 'gm', creator.token)).status, 400, 'заявка ещё не принята');
  assert.equal((await setRole('not-an-id', 'gm', creator.token)).status, 400, 'плохой id');
  assert.equal((await roles())[anna.user.id], 'player:approved', 'отказы ничего не изменили');

  // Создатель назначает мастером Анну.
  const toGm = await setRole(annaId, 'gm', creator.token);
  assert.equal(toGm.status, 200, JSON.stringify(toGm.json));
  assert.equal(toGm.json.membership.memberRole, 'gm');
  assert.equal((await roles())[anna.user.id], 'gm:approved');
  assert.deepEqual(await roleNotifications(anna.user.id, gameId), ['gm']);
  const game1 = await api('GET', `/api/games/${gameId}`, undefined, creator.token);
  assert.equal(game1.json.game.summary.hasApprovedGm, true);

  // Повтор той же роли ничего не меняет и не шлёт второе уведомление.
  assert.equal((await setRole(annaId, 'gm', creator.token)).status, 200);
  assert.deepEqual(await roleNotifications(anna.user.id, gameId), ['gm']);

  // Создатель делает мастером себя: Анна становится игроком, мастер по-прежнему один.
  const selfGm = await setRole(creatorId, 'gm', creator.token);
  assert.equal(selfGm.status, 200, JSON.stringify(selfGm.json));
  const afterSelf = await roles();
  assert.equal(afterSelf[creator.user.id], 'gm:approved');
  assert.equal(afterSelf[anna.user.id], 'player:approved');
  assert.deepEqual(await roleNotifications(anna.user.id, gameId), ['gm', 'player']);
  assert.deepEqual(await roleNotifications(creator.user.id, gameId), [], 'себе уведомление не шлём');

  // Стол: мастером теперь считается создатель, Анна — игрок.
  const tableForCreator = await api('GET', `/api/tabletop/games/${gameId}`, undefined, creator.token);
  assert.equal(tableForCreator.status, 200, JSON.stringify(tableForCreator.json));
  assert.equal(tableForCreator.json.data.isGm, true);
  const tableForAnna = await api('GET', `/api/tabletop/games/${gameId}`, undefined, anna.token);
  assert.equal(tableForAnna.json.data.isGm, false);

  // Мест игроков три: Анна, Борис и Клара. Вернуть мастера в игроки некуда — отказ.
  const claraId = await join(clara);
  await approve(claraId);
  const noSlot = await setRole(creatorId, 'player', creator.token);
  assert.equal(noSlot.status, 409, JSON.stringify(noSlot.json));
  assert.equal((await roles())[creator.user.id], 'gm:approved');

  // Передать роль мастера игроку можно и при полном столе: мастер и игрок меняются местами.
  const swap = await setRole(borisId, 'gm', creator.token);
  assert.equal(swap.status, 200, JSON.stringify(swap.json));
  const afterSwap = await roles();
  assert.equal(afterSwap[boris.user.id], 'gm:approved');
  assert.equal(afterSwap[creator.user.id], 'player:approved');
  const game2 = await api('GET', `/api/games/${gameId}`, undefined, creator.token);
  assert.equal(game2.json.game.summary.approvedPlayers, 3);

  // Мастера возвращают в игроки, когда место есть: стол снова без мастера.
  const kick = await api('PATCH', `/api/game-memberships/${claraId}/kick`, {}, creator.token);
  assert.equal(kick.status, 200, JSON.stringify(kick.json));
  const back = await setRole(borisId, 'player', creator.token);
  assert.equal(back.status, 200, JSON.stringify(back.json));
  const game3 = await api('GET', `/api/games/${gameId}`, undefined, creator.token);
  assert.equal(game3.json.game.summary.hasApprovedGm, false);
  assert.deepEqual(await roleNotifications(boris.user.id, gameId), ['gm', 'player']);
});

test('права мастера стола: сессии и анкету ведёт мастер, состав и саму игру — создатель', async () => {
  const creator = await registerAndLogin('owner');
  const anna = await registerAndLogin('gm-anna');
  const outsider = await registerAndLogin('stranger');

  const types = await api('GET', '/api/game-types');
  const created = await api('POST', '/api/games', {
    title: `Master rights ${Date.now()}`,
    description: 'Тест прав мастера',
    gameTypeId: types.json.items[0].id,
    startsAt: new Date(Date.now() + 24 * 3600e3).toISOString(),
    maxPlayers: 4,
    language: 'ru',
    playerLevel: 'beginner',
    isPaid: false,
    priceAmount: null,
    format: 'online',
    location: null,
    creatorRole: 'player',
    kind: 'one_shot'
  }, creator.token);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const gameId = created.json.game.id;
  const joined = await api('POST', `/api/games/${gameId}/join`, { requestedRole: 'player', message: 'тест' }, anna.token);
  const annaMembershipId = joined.json.membership.id;
  assert.equal((await api('PATCH', `/api/game-memberships/${annaMembershipId}/approve`, {}, creator.token)).status, 200);

  const sessionBody = () => ({ startsAt: new Date(Date.now() + 48 * 3600e3).toISOString(), durationMinutes: 180 });
  const newSession = (token) => api('POST', `/api/games/${gameId}/sessions`, sessionBody(), token);
  const patchGame = (body, token) => api('PATCH', `/api/games/${gameId}`, body, token);
  const profile = { style: 'Боёвка и юмор', requirements: 'Микрофон' };

  // Мастера у стола нет: сессию не назначит никто, анкету не изменит никто.
  assert.equal((await newSession(creator.token)).status, 403, 'создатель-игрок назначает сессию');
  assert.equal((await newSession(anna.token)).status, 403, 'игрок назначает сессию');
  assert.equal((await patchGame({ tableProfile: profile }, creator.token)).status, 403, 'создатель-игрок правит анкету');
  // Саму игру создатель правит по-прежнему — в том числе если форма прислала анкету без изменений.
  const renamed = await patchGame({ title: 'Новое название', tableProfile: {} }, creator.token);
  assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
  assert.equal(renamed.json.game.title, 'Новое название');

  // Создатель назначает мастером Анну — теперь сессии и анкета её.
  assert.equal((await api('PATCH', `/api/game-memberships/${annaMembershipId}/role`, { role: 'gm' }, creator.token)).status, 200);
  const session = await newSession(anna.token);
  assert.equal(session.status, 201, JSON.stringify(session.json));
  const sessionId = session.json.session.id;
  assert.equal((await newSession(creator.token)).status, 403, 'создатель при живом мастере назначает сессию');
  assert.equal((await newSession(outsider.token)).status, 403);
  assert.equal((await newSession()).status, 401);

  const savedProfile = await patchGame({ tableProfile: profile }, anna.token);
  assert.equal(savedProfile.status, 200, JSON.stringify(savedProfile.json));
  assert.deepEqual(savedProfile.json.game.tableProfile, profile);
  assert.equal(savedProfile.json.game.title, 'Новое название', 'правка анкеты не трогает игру');
  assert.equal((await patchGame({ title: 'Захват' }, anna.token)).status, 403, 'мастер-не-создатель правит название');
  assert.equal((await patchGame({ title: 'Захват', tableProfile: profile }, anna.token)).status, 403);
  assert.equal((await patchGame({ tableProfile: { style: 'Чужое' } }, creator.token)).status, 403);
  assert.equal((await patchGame({ tableProfile: { style: 'Чужое' } }, outsider.token)).status, 403);
  // Создатель по-прежнему правит игру; анкета мастера при этом цела.
  const again = await patchGame({ description: 'Обновлённое описание', tableProfile: profile }, creator.token);
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.deepEqual(again.json.game.tableProfile, profile);

  // Перенос, начало и завершение сессии — тоже мастер.
  const later = new Date(Date.now() + 72 * 3600e3).toISOString();
  assert.equal((await api('PATCH', `/api/sessions/${sessionId}`, { startsAt: later }, creator.token)).status, 403);
  assert.equal((await api('PATCH', `/api/sessions/${sessionId}`, { startsAt: later }, anna.token)).status, 200);
  assert.equal((await api('POST', `/api/sessions/${sessionId}/start`, {}, creator.token)).status, 403);
  assert.equal((await api('POST', `/api/sessions/${sessionId}/start`, {}, anna.token)).status, 200);
  assert.equal((await api('POST', `/api/sessions/${sessionId}/finish`, {}, anna.token)).status, 200);

  // Присутствие отмечает мастер; в списке — игроки (создатель в их числе), мастера в нём нет.
  const attendance = await api('GET', `/api/sessions/${sessionId}/attendance`, undefined, anna.token);
  assert.equal(attendance.status, 200, JSON.stringify(attendance.json));
  const listed = (attendance.json.attendance?.items || attendance.json.items).map((item) => item.userId);
  assert.deepEqual(listed, [creator.user.id]);

  // В оценках «мастер» — Анна, а не создатель.
  const forCreator = await api('GET', `/api/profile/rating/session/${sessionId}`, undefined, creator.token);
  assert.equal(forCreator.status, 200, JSON.stringify(forCreator.json));
  const ctx = forCreator.json.context || forCreator.json;
  const annaRow = ctx.participants.find((p) => p.id === anna.user.id);
  assert.equal(annaRow.isMaster, true);
  const forAnna = await api('GET', `/api/profile/rating/session/${sessionId}`, undefined, anna.token);
  const ctxAnna = forAnna.json.context || forAnna.json;
  assert.equal(ctxAnna.participants.find((p) => p.id === creator.user.id).isMaster, false);
});

test('права мастера стола: создатель-мастер ведёт сессии и анкету как раньше', async () => {
  const master = await registerAndLogin('classic');
  const types = await api('GET', '/api/game-types');
  const created = await api('POST', '/api/games', {
    title: `Classic ${Date.now()}`,
    description: 'Создатель — мастер',
    gameTypeId: types.json.items[0].id,
    startsAt: new Date(Date.now() + 24 * 3600e3).toISOString(),
    maxPlayers: 4,
    language: 'ru',
    playerLevel: 'beginner',
    isPaid: false,
    priceAmount: null,
    format: 'online',
    location: null,
    creatorRole: 'gm',
    kind: 'one_shot'
  }, master.token);
  const gameId = created.json.game.id;
  const session = await api('POST', `/api/games/${gameId}/sessions`, {
    startsAt: new Date(Date.now() + 48 * 3600e3).toISOString(), durationMinutes: 120
  }, master.token);
  assert.equal(session.status, 201, JSON.stringify(session.json));
  const saved = await api('PATCH', `/api/games/${gameId}`, { title: 'И название', tableProfile: { style: 'Классика' } }, master.token);
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.deepEqual(saved.json.game.tableProfile, { style: 'Классика' });
});
