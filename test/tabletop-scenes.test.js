// Сцены стола: одинаковые названия запрещены, переименование, дублирование со всем
// содержимым, удаление (не активную и не единственную), права мастера.
//
// Запуск: npm test (база должна быть поднята и мигрирована).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const app = require('../src/app');
const pool = require('../src/db/pool');

let server;
let baseUrl;

const unwrap = (json) => (json && json.data) || json;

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
  const email = `tt-scenes-${Date.now()}-${suffix}-${Math.floor(Math.random() * 1e6)}@test.local`;
  const password = 'Tt-Scenes-Passw0rd!';
  const reg = await api('POST', '/api/auth/register', { email, password, displayName: `Scenes ${suffix}` });
  assert.equal(reg.status, 201, `register: ${JSON.stringify(reg.json)}`);
  await pool.query('UPDATE users SET email_confirmed_at = now() WHERE email = $1', [email]);
  const login = await api('POST', '/api/auth/login', { email, password });
  assert.equal(login.status, 200);
  return { token: login.json.token, user: login.json.user };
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

test('сцены: уникальные названия, переименование, дубликат, удаление, права', async () => {
  const master = await registerAndLogin('master');
  const player = await registerAndLogin('player');
  const types = await api('GET', '/api/game-types');
  const created = await api('POST', '/api/games', {
    title: `Scenes ${Date.now()}`,
    description: 'Тест сцен',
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
    kind: 'one_shot',
    tableProfile: { style: '', expectedDuration: '', newcomerThreshold: '', requirements: '' }
  }, master.token);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const gameId = created.json.game.id;
  await api('POST', `/api/games/${gameId}/join`, { requestedRole: 'player', message: 'иду' }, player.token);
  const mem = await api('GET', `/api/games/${gameId}/memberships`, undefined, master.token);
  const pending = mem.json.items.find((m) => m.user.id === player.user.id);
  await api('PATCH', `/api/game-memberships/${pending.id}/approve`, {}, master.token);

  const scenes = `/api/tabletop/games/${gameId}/scenes`;
  const bundle0 = unwrap((await api('GET', `/api/tabletop/games/${gameId}`, undefined, master.token)).json);
  const mainId = bundle0.activeSceneId;
  assert.ok(mainId, 'нет сцены по умолчанию');

  // Создание: имя подрезается, одинаковое (даже в другом регистре и с пробелами) — 409.
  const tavern = await api('POST', scenes, { name: '  Таверна   «Пьяный   дракон» ' }, master.token);
  assert.equal(tavern.status, 201, JSON.stringify(tavern.json));
  assert.equal(tavern.json.scene.name, 'Таверна «Пьяный дракон»');
  assert.equal(tavern.json.scene.isActive, false);
  const dup = await api('POST', scenes, { name: 'таверна «пьяный дракон»' }, master.token);
  assert.equal(dup.status, 409);
  assert.equal(dup.json.code, 'SCENE_NAME_TAKEN');
  const sameAsMain = await api('POST', scenes, { name: 'main' }, master.token);
  assert.equal(sameAsMain.status, 409, 'сцена по умолчанию «Main» тоже занимает имя');
  const byPlayer = await api('POST', scenes, { name: 'Подвал' }, player.token);
  assert.equal(byPlayer.status, 403);

  // Переименование: в занятое — 409, в своё же имя — можно, пустое — 400.
  const tavernId = tavern.json.scene.id;
  const renameTaken = await api('POST', `${scenes}/${tavernId}/rename`, { name: 'MAIN' }, master.token);
  assert.equal(renameTaken.status, 409);
  assert.equal(renameTaken.json.code, 'SCENE_NAME_TAKEN');
  const renameSame = await api('POST', `${scenes}/${tavernId}/rename`, { name: 'Таверна «Пьяный дракон»' }, master.token);
  assert.equal(renameSame.status, 200);
  const renameEmpty = await api('POST', `${scenes}/${tavernId}/rename`, { name: '   ' }, master.token);
  assert.equal(renameEmpty.status, 400);
  const renamed = await api('POST', `${scenes}/${tavernId}/rename`, { name: 'Таверна' }, master.token);
  assert.equal(renamed.status, 200);
  assert.equal(renamed.json.scene.name, 'Таверна');
  const renameByPlayer = await api('POST', `${scenes}/${tavernId}/rename`, { name: 'Чужое' }, player.token);
  assert.equal(renameByPlayer.status, 403);

  // Наполняем «Таверну»: черновик и опубликованное отличаются; музыка играет, линейка натянута.
  const draftPatch = await api('PATCH', `${scenes}/${tavernId}`, {
    target: 'draft',
    patch: {
      grid: { enabled: true, cellPx: 64 },
      tokens: [{ id: 't1', x: 100, y: 120, size: 64, label: 'Гоблин', gmNote: 'трус' }],
      fog: { enabled: true },
      drawings: { add: [{ id: 'd1', kind: 'circle', x: 10, y: 10, r: 20, stroke: '#ff0000' }] }
    }
  }, master.token);
  assert.equal(draftPatch.status, 200, JSON.stringify(draftPatch.json));
  const pubPatch = await api('PATCH', `${scenes}/${tavernId}`, {
    target: 'published',
    patch: {
      tokens: [{ id: 'p1', x: 5, y: 5, size: 48, label: 'Старый' }],
      measure: { active: true, points: [{ x: 0, y: 0 }, { x: 100, y: 0 }] }
    }
  }, master.token);
  assert.equal(pubPatch.status, 200, JSON.stringify(pubPatch.json));

  // Дубликат: имя «(копия)», затем «(копия 2)»; содержимое обеих частей скопировано,
  // линейка и воспроизведение музыки сброшены; копия не активна и стоит в конце.
  const copy1 = await api('POST', `${scenes}/${tavernId}/duplicate`, {}, master.token);
  assert.equal(copy1.status, 201, JSON.stringify(copy1.json));
  assert.equal(copy1.json.scene.name, 'Таверна (копия)');
  assert.equal(copy1.json.scene.isActive, false);
  assert.notEqual(copy1.json.scene.id, tavernId);
  // Сам черновик копии — как в исходной сцене (смотрим в базе: мастеру наружу уходит уже
  // черновик поверх живой игры, см. ниже).
  const rawCopy = await pool.query('SELECT draft_state FROM tabletop_scenes WHERE id = $1', [copy1.json.scene.id]);
  const d = rawCopy.rows[0].draft_state;
  assert.equal(d.grid.enabled, true);
  assert.equal(d.grid.cellPx, 64);
  assert.equal(d.tokens.length, 1);
  assert.equal(d.tokens[0].label, 'Гоблин');
  assert.equal(d.tokens[0].gmNote, 'трус');
  assert.equal(d.fog.enabled, true);
  assert.equal(d.drawings.length, 1);
  // Мастеру черновик отдаётся поверх живой игры — то, что получится после «Опубликовать»:
  // его заготовки (сетка, туман, гоблин) плюс токен, появившийся в самой игре.
  const view = copy1.json.scene.draftState;
  assert.equal(view.grid.cellPx, 64);
  assert.equal(view.fog.enabled, true);
  assert.deepEqual(view.tokens.map((t) => t.label), ['Гоблин', 'Старый']);
  assert.equal(view.tokens[0].gmNote, 'трус');
  const p = copy1.json.scene.publishedStateGmView;
  assert.equal(p.tokens[0].label, 'Старый');
  assert.deepEqual(p.measure.points, [], 'линейка в копию не переносится');
  const copy2 = await api('POST', `${scenes}/${tavernId}/duplicate`, {}, master.token);
  assert.equal(copy2.json.scene.name, 'Таверна (копия 2)');
  const copyOfCopy = await api('POST', `${scenes}/${copy1.json.scene.id}/duplicate`, {}, master.token);
  assert.equal(copyOfCopy.json.scene.name, 'Таверна (копия 3)', 'копия копии не плодит «(копия) (копия)»');
  const dupByPlayer = await api('POST', `${scenes}/${tavernId}/duplicate`, {}, player.token);
  assert.equal(dupByPlayer.status, 403);
  const list = unwrap((await api('GET', `/api/tabletop/games/${gameId}`, undefined, master.token)).json).scenes;
  assert.deepEqual(list.map((s) => s.name), ['Main', 'Таверна', 'Таверна (копия)', 'Таверна (копия 2)', 'Таверна (копия 3)']);

  // Удаление: активную нельзя, игроку нельзя, остальные — можно; единственную — нельзя.
  const delActive = await api('DELETE', `${scenes}/${mainId}`, undefined, master.token);
  assert.equal(delActive.status, 409);
  assert.equal(delActive.json.code, 'SCENE_ACTIVE');
  const delByPlayer = await api('DELETE', `${scenes}/${tavernId}`, undefined, player.token);
  assert.equal(delByPlayer.status, 403);
  for (const s of [copy1, copy2, copyOfCopy]) {
    const del = await api('DELETE', `${scenes}/${s.json.scene.id}`, undefined, master.token);
    assert.equal(del.status, 200, JSON.stringify(del.json));
  }
  const delMissing = await api('DELETE', `${scenes}/${copy1.json.scene.id}`, undefined, master.token);
  assert.equal(delMissing.status, 404);
  // Делаем «Таверну» активной и удаляем «Main»; остаётся одна — её удалить нельзя.
  await api('POST', `${scenes}/${tavernId}/active`, {}, master.token);
  const delMain = await api('DELETE', `${scenes}/${mainId}`, undefined, master.token);
  assert.equal(delMain.status, 200);
  const after = unwrap((await api('GET', `/api/tabletop/games/${gameId}`, undefined, master.token)).json);
  assert.deepEqual(after.scenes.map((s) => s.name), ['Таверна']);
  assert.equal(after.activeSceneId, tavernId);
  // Единственная сцена одновременно и активная — код про активную важнее, стол не остаётся пустым.
  const delLast = await api('DELETE', `${scenes}/${tavernId}`, undefined, master.token);
  assert.equal(delLast.status, 409);
  // Имя удалённой сцены снова свободно.
  const reuse = await api('POST', scenes, { name: 'Main' }, master.token);
  assert.equal(reuse.status, 201);
  // Игрок получает только сцену, на которой идёт игра, — без черновика и заготовок мастера.
  const playerView = unwrap((await api('GET', `/api/tabletop/games/${gameId}`, undefined, player.token)).json);
  assert.deepEqual(playerView.scenes.map((s) => s.id), [tavernId]);
  assert.ok(playerView.scenes.every((s) => s.draftState === undefined && s.publishedStateGmView === undefined));

  // --- Публикация и одновременные правки ---
  // Мастер готовит сцену в черновике и публикует: токен игрока, скрытый токен с заметкой.
  const prep = await api('PATCH', `${scenes}/${tavernId}`, {
    target: 'draft',
    patch: {
      tokensMode: 'replace',
      tokens: [
        { id: 'hero', x: 10, y: 10, size: 48, label: 'Герой', ownerUserId: player.user.id, hpCurrent: 10, hpMax: 10 },
        { id: 'spy', x: 30, y: 30, size: 48, label: 'Шпион', hidden: true, gmNote: 'секрет' }
      ],
      publishBase: { tokens: [] }
    }
  }, master.token);
  assert.equal(prep.status, 200, JSON.stringify(prep.json));
  const pub1 = await api('POST', `${scenes}/${tavernId}/publish`, {}, master.token);
  assert.equal(pub1.status, 200, JSON.stringify(pub1.json));
  assert.ok(!('publishBase' in pub1.json.scene.draftState), 'служебный снимок публикации не должен уходить клиенту');
  assert.ok(pub1.json.scene.publishedStateGmView.tokens.some((t) => t.id === 'p1'), 'токен, добавленный в игре, пережил публикацию');

  // Игрок двигает своего героя. В ответе — только то, что игроку можно видеть.
  const move = await api('PATCH', `${scenes}/${tavernId}`, {
    target: 'published',
    patch: { tokens: [{ id: 'hero', x: 222, y: 333, hpCurrent: 4 }, { id: 'spy', x: 1, y: 1 }] }
  }, player.token);
  assert.equal(move.status, 200, JSON.stringify(move.json));
  assert.equal(move.json.scene.draftState, undefined, 'игроку не должен уходить черновик мастера');
  assert.equal(move.json.scene.publishedStateGmView, undefined);
  assert.ok(!move.json.scene.publishedState.tokens.some((t) => t.id === 'spy'), 'скрытый токен не должен уходить игроку');
  assert.ok(!JSON.stringify(move.json).includes('секрет'), 'заметка мастера не должна уходить игроку');

  // Мастер в черновике двигает шпиона и публикует: ход игрока не откатывается.
  await api('PATCH', `${scenes}/${tavernId}`, { target: 'draft', patch: { tokens: [{ id: 'spy', x: 80, y: 90 }] } }, master.token);
  const pub2 = await api('POST', `${scenes}/${tavernId}/publish`, {}, master.token);
  assert.equal(pub2.status, 200);
  const liveTokens = new Map(pub2.json.scene.publishedStateGmView.tokens.map((t) => [t.id, t]));
  assert.deepEqual({ x: liveTokens.get('hero').x, y: liveTokens.get('hero').y, hp: liveTokens.get('hero').hpCurrent }, { x: 222, y: 333, hp: 4 });
  assert.deepEqual({ x: liveTokens.get('spy').x, y: liveTokens.get('spy').y }, { x: 80, y: 90 });
  assert.equal(pub2.json.scene.draftState.tokens.find((t) => t.id === 'hero').x, 222, 'черновик после публикации догоняет игру');

  // Двадцать рисунков одновременно от игрока и мастера — ни один не теряется.
  const before = pub2.json.scene.publishedStateGmView.drawings.length;
  const burst = [];
  for (let i = 0; i < 10; i += 1) {
    burst.push(api('PATCH', `${scenes}/${tavernId}`, {
      target: 'published',
      patch: { drawings: { add: [{ id: `pl-${i}`, kind: 'circle', x: i, y: i, r: 5 }] } }
    }, player.token));
    burst.push(api('PATCH', `${scenes}/${tavernId}`, {
      target: 'published',
      patch: { drawings: { add: [{ id: `gm-${i}`, kind: 'circle', x: i, y: i, r: 5 }] } }
    }, master.token));
  }
  const burstRes = await Promise.all(burst);
  assert.ok(burstRes.every((r) => r.status === 200), 'все одновременные правки должны пройти');
  const finalView = unwrap((await api('GET', `/api/tabletop/games/${gameId}`, undefined, master.token)).json);
  const finalScene = finalView.scenes.find((sc) => sc.id === tavernId);
  assert.equal(finalScene.publishedStateGmView.drawings.length, before + 20, 'одновременные рисунки не должны затирать друг друга');
});

test('черновик поверх живой игры: мастер видит ходы игроков и правит токены, которых нет в черновике', async () => {
  const master = await registerAndLogin('preview-master');
  const player = await registerAndLogin('preview-player');
  const types = await api('GET', '/api/game-types');
  const created = await api('POST', '/api/games', {
    title: `Preview ${Date.now()}`,
    description: 'Тест черновика поверх игры',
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
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const gameId = created.json.game.id;
  await api('POST', `/api/games/${gameId}/join`, { requestedRole: 'player', message: 'иду' }, player.token);
  const mem = await api('GET', `/api/games/${gameId}/memberships`, undefined, master.token);
  await api('PATCH', `/api/game-memberships/${mem.json.items.find((m) => m.user.id === player.user.id).id}/approve`, {}, master.token);

  const scenes = `/api/tabletop/games/${gameId}/scenes`;
  const bundle = async (token) => unwrap((await api('GET', `/api/tabletop/games/${gameId}`, undefined, token)).json);
  const sceneId = (await bundle(master.token)).activeSceneId;
  const scenePath = `${scenes}/${sceneId}`;
  const sceneOf = async () => (await bundle(master.token)).scenes.find((s) => s.id === sceneId);
  const byId = (state) => new Map((state.tokens || []).map((t) => [t.id, t]));
  const patch = (target, body, token = master.token) => api('PATCH', scenePath, { target, patch: body }, token);

  // Сцена ещё ни разу не публиковалась. Мастер ставит токены прямо в игру (галочка черновика снята).
  assert.equal((await patch('published', { tokens: [
    { id: 'hero', x: 100, y: 100, size: 48, label: 'Герой', ownerUserId: player.user.id, hpCurrent: 10, hpMax: 10 },
    { id: 'wolf', x: 10, y: 10, size: 48, label: 'Волк', gmNote: 'кусается' },
    { id: 'rat', x: 20, y: 20, size: 48, label: 'Крыса' }
  ] })).status, 200);
  // В режиме черновика мастер их видит, хотя в самом черновике их нет.
  let scene = await sceneOf();
  assert.deepEqual([...byId(scene.draftState).keys()].sort(), ['hero', 'rat', 'wolf']);

  // Игрок ходит — мастер в режиме черновика видит ход сразу.
  assert.equal((await patch('published', { tokens: [{ id: 'hero', x: 333, y: 222, hpCurrent: 6 }] }, player.token)).status, 200);
  scene = await sceneOf();
  assert.deepEqual({ x: byId(scene.draftState).get('hero').x, y: byId(scene.draftState).get('hero').y, hp: byId(scene.draftState).get('hero').hpCurrent }, { x: 333, y: 222, hp: 6 });

  // Мастер в черновике двигает волка, которого в черновике не было: токен переносится целиком.
  const moved = await patch('draft', { tokens: [{ id: 'wolf', x: 99 }] });
  assert.equal(moved.status, 200, JSON.stringify(moved.json));
  const wolfDraft = byId(moved.json.scene.draftState).get('wolf');
  assert.deepEqual({ x: wolfDraft.x, y: wolfDraft.y, label: wolfDraft.label, note: wolfDraft.gmNote }, { x: 99, y: 10, label: 'Волк', note: 'кусается' });
  assert.equal(byId(moved.json.scene.publishedStateGmView).get('wolf').x, 10, 'игроки правку черновика пока не видят');
  // Снимка публикации ещё нет: удаление токена, которого нет в черновике, выполняется сразу в игре.
  const ratGone = await patch('draft', { tokensRemove: ['rat'] });
  assert.equal(ratGone.status, 200, JSON.stringify(ratGone.json));
  assert.equal(byId(ratGone.json.scene.publishedStateGmView).has('rat'), false);
  assert.equal(byId(ratGone.json.scene.draftState).has('rat'), false);

  // Публикация: волк на новом месте со всеми своими полями, ход игрока цел.
  const pub1 = await api('POST', `${scenePath}/publish`, {}, master.token);
  assert.equal(pub1.status, 200, JSON.stringify(pub1.json));
  const live1 = byId(pub1.json.scene.publishedStateGmView);
  assert.deepEqual({ x: live1.get('wolf').x, label: live1.get('wolf').label, note: live1.get('wolf').gmNote }, { x: 99, label: 'Волк', note: 'кусается' });
  assert.deepEqual({ x: live1.get('hero').x, hp: live1.get('hero').hpCurrent }, { x: 333, hp: 6 });

  // Теперь снимок есть. Во время игры появилась летучая мышь; мастер в черновике её удаляет и
  // переименовывает героя, а игрок тем временем снова ходит.
  assert.equal((await patch('published', { tokens: [{ id: 'bat', x: 50, y: 50, size: 48, label: 'Мышь' }] })).status, 200);
  const staged = await patch('draft', { tokens: [{ id: 'hero', label: 'Герой Света' }], tokensRemove: ['bat'] });
  assert.equal(staged.status, 200, JSON.stringify(staged.json));
  assert.equal(byId(staged.json.scene.draftState).has('bat'), false, 'в черновике мыши уже нет');
  assert.equal(byId(staged.json.scene.publishedStateGmView).has('bat'), true, 'у игроков мышь остаётся до публикации');
  assert.equal((await patch('published', { tokens: [{ id: 'hero', x: 400, y: 400 }] }, player.token)).status, 200);
  scene = await sceneOf();
  assert.deepEqual({ x: byId(scene.draftState).get('hero').x, label: byId(scene.draftState).get('hero').label }, { x: 400, label: 'Герой Света' });
  // Игроку черновик не уходит, и переименование он пока не видит.
  const playerScene = (await bundle(player.token)).scenes[0];
  assert.equal(playerScene.draftState, undefined);
  assert.equal(byId(playerScene.publishedState).get('hero').label, 'Герой');

  const pub2 = await api('POST', `${scenePath}/publish`, {}, master.token);
  const live2 = byId(pub2.json.scene.publishedStateGmView);
  assert.equal(live2.has('bat'), false, 'после публикации мышь удалена');
  assert.deepEqual({ x: live2.get('hero').x, y: live2.get('hero').y, label: live2.get('hero').label, hp: live2.get('hero').hpCurrent }, { x: 400, y: 400, label: 'Герой Света', hp: 6 });
  assert.equal(live2.get('wolf').x, 99);
});
