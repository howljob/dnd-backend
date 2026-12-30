// T6.1: тест серверного лога событий стола.
// Два WS-клиента (мастер и игрок): бросок игрока приходит мастеру за ≤1 с,
// приватный бросок мастера игроку не приходит, история доступна по REST
// и при повторной подписке (переподключение).
//
// Запуск: npm test (база должна быть поднята и мигрирована).

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const WebSocket = require('ws');

const app = require('../src/app');
const pool = require('../src/db/pool');
const { attachTabletopWs } = require('../src/modules/tabletop/tabletop.ws');

let server;
let baseUrl;
let wsUrl;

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
  const email = `t6-events-${Date.now()}-${suffix}-${Math.floor(Math.random() * 1e6)}@test.local`;
  const password = 'T6-Events-Passw0rd!';
  const reg = await api('POST', '/api/auth/register', {
    email,
    password,
    displayName: `T6 ${suffix}`
  });
  assert.equal(reg.status, 201, `register: ${JSON.stringify(reg.json)}`);
  // T3.2: создание игр требует подтверждённой почты — подтверждаем тестового пользователя напрямую
  await pool.query('UPDATE users SET email_confirmed_at = now() WHERE email = $1', [email]);
  const login = await api('POST', '/api/auth/login', { email, password });
  assert.equal(login.status, 200, `login: ${JSON.stringify(login.json)}`);
  return { token: login.json.token, user: login.json.user };
}

/**
 * Открывает WS, проходит auth-кадр и подписку, копит входящие сообщения.
 */
function openTableSocket(token, gameId) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const messages = [];
    const waiters = [];

    const conn = {
      ws,
      messages,
      /** Ждёт первое сообщение, удовлетворяющее predicate, не дольше timeout мс. */
      waitFor(predicate, timeoutMs = 3000) {
        const existing = messages.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            rej(new Error(`waitFor timeout: ${messages.map((m) => m.type).join(',') || 'no messages'}`));
          }, timeoutMs);
          waiters.push({ predicate, resolve: res, timer });
        });
      },
      close() {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }
    };

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].predicate(msg)) {
          clearTimeout(waiters[i].timer);
          waiters[i].resolve(msg);
          waiters.splice(i, 1);
        }
      }
    });
    ws.on('error', reject);
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'auth', token }));
      ws.send(JSON.stringify({ type: 'subscribe', gameId }));
      conn.waitFor((m) => m.type === 'bundle')
        .then(() => resolve(conn))
        .catch(reject);
    });
  });
}

test.before(async () => {
  server = http.createServer(app);
  attachTabletopWs(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
  wsUrl = `ws://127.0.0.1:${port}/ws/tabletop`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await pool.end();
});

// T6.5: до auth-кадра сервер не принимает другие кадры и закрывает соединение.
test('WS: кадр до авторизации приводит к закрытию соединения', async () => {
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let gotError = false;
    const guard = setTimeout(() => reject(new Error('соединение не закрыто')), 4000);
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'subscribe', gameId: '00000000-0000-4000-8000-000000000000' }));
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'error' && msg.code === 401) gotError = true;
    });
    ws.on('close', () => {
      clearTimeout(guard);
      try {
        assert.equal(gotError, true, 'не пришла ошибка 401');
        resolve();
      } catch (e) {
        reject(e);
      }
    });
    ws.on('error', reject);
  });
});

test('лог событий стола: рассылка, приватность, история', async () => {
  const master = await registerAndLogin('master');
  const player = await registerAndLogin('player');

  // Игра + одобренный игрок.
  const types = await api('GET', '/api/game-types');
  const gameTypeId = types.json.items[0].id;
  const created = await api('POST', '/api/games', {
    title: `T6 events ${Date.now()}`,
    description: 'Тест лога событий',
    gameTypeId,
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

  const join = await api('POST', `/api/games/${gameId}/join`, { requestedRole: 'player' }, player.token);
  assert.ok([200, 201].includes(join.status), JSON.stringify(join.json));
  const memberships = await api('GET', `/api/games/${gameId}/memberships`, undefined, master.token);
  const pending = memberships.json.items.find((m) => m.status === 'pending');
  assert.ok(pending, 'нет pending-заявки');
  const approve = await api('PATCH', `/api/game-memberships/${pending.id}/approve`, {}, master.token);
  assert.equal(approve.status, 200, JSON.stringify(approve.json));

  const masterWs = await openTableSocket(master.token, gameId);
  const playerWs = await openTableSocket(player.token, gameId);

  try {
    // 1. Бросок игрока виден мастеру за ≤1 с.
    const started = Date.now();
    playerWs.ws.send(JSON.stringify({ type: 'rollDice', formula: '1d20+3', label: 'ЛОВ' }));
    const rollMsg = await masterWs.waitFor(
      (m) => m.type === 'event' && m.item?.type === 'roll',
      3000
    );
    const deliveryMs = Date.now() - started;
    assert.ok(deliveryMs <= 1000, `бросок дошёл за ${deliveryMs} мс (> 1000)`);
    assert.equal(rollMsg.item.payload.formula, '1d20+3');
    assert.ok(rollMsg.item.payload.total >= 4 && rollMsg.item.payload.total <= 23);
    assert.equal(rollMsg.item.isPrivate, false);
    // Автору тоже пришло.
    await playerWs.waitFor((m) => m.type === 'event' && m.item?.type === 'roll');

    // 2. Приватный бросок мастера игроку не приходит.
    masterWs.ws.send(JSON.stringify({ type: 'rollDice', formula: '1d20', private: true }));
    const privateMsg = await masterWs.waitFor(
      (m) => m.type === 'event' && m.item?.isPrivate === true
    );
    assert.equal(privateMsg.item.type, 'roll');
    await new Promise((resolve) => setTimeout(resolve, 700));
    const leaked = playerWs.messages.find((m) => m.type === 'event' && m.item?.isPrivate === true);
    assert.equal(leaked, undefined, 'приватный бросок мастера утёк игроку');

    // 2а. Игрок бросает «для мастера»: видят мастер и сам игрок, результат есть у обоих.
    playerWs.ws.send(JSON.stringify({ type: 'rollDice', formula: '1d20', visibility: 'gm' }));
    const gmOnly = await masterWs.waitFor((m) => m.type === 'event' && m.item?.type === 'roll' && m.item.payload?.visibility === 'gm');
    assert.equal(gmOnly.item.isPrivate, true);
    assert.ok(Number.isInteger(gmOnly.item.payload.total));
    const gmOnlyMine = await playerWs.waitFor((m) => m.type === 'event' && m.item?.payload?.visibility === 'gm');
    assert.ok(Number.isInteger(gmOnlyMine.item.payload.total), 'автор видит результат своего броска «для мастера»');

    // 2б. Секретный бросок игрока: мастер видит результат, игрок — только факт броска.
    playerWs.ws.send(JSON.stringify({ type: 'rollDice', formula: '2d6+1', label: 'Скрытность', visibility: 'secret' }));
    const secretGm = await masterWs.waitFor((m) => m.type === 'event' && m.item?.payload?.visibility === 'secret');
    assert.ok(Number.isInteger(secretGm.item.payload.total), 'мастеру секретный результат нужен');
    assert.equal(secretGm.item.payload.hidden, undefined);
    const secretMine = await playerWs.waitFor((m) => m.type === 'event' && m.item?.payload?.visibility === 'secret');
    assert.equal(secretMine.item.payload.total, undefined, 'игрок не должен видеть секретный результат');
    assert.equal(secretMine.item.payload.detail, undefined);
    assert.equal(secretMine.item.payload.hidden, true);
    assert.equal(secretMine.item.payload.formula, '2d6+1');
    assert.equal(secretMine.item.payload.label, 'Скрытность');
    // В истории REST игрок тоже не видит результат, мастер видит.
    const secretHistoryPlayer = await api('GET', `/api/tabletop/games/${gameId}/events`, undefined, player.token);
    const secretRowPlayer = secretHistoryPlayer.json.items.find((e) => e.payload?.visibility === 'secret');
    assert.ok(secretRowPlayer && secretRowPlayer.payload.hidden === true && secretRowPlayer.payload.total === undefined);
    const secretHistoryMaster = await api('GET', `/api/tabletop/games/${gameId}/events`, undefined, master.token);
    const secretRowMaster = secretHistoryMaster.json.items.find((e) => e.payload?.visibility === 'secret');
    assert.ok(secretRowMaster && Number.isInteger(secretRowMaster.payload.total));

    // 3. Действие-заклинание в ленте у обоих со всеми частями.
    playerWs.ws.send(JSON.stringify({
      type: 'action',
      actionType: 'spell',
      source: 'Огненный шар',
      target: 'Гоблин',
      spellLevel: 3,
      rolls: [{ kind: 'damage', formula: '8d6' }]
    }));
    const actionMsg = await masterWs.waitFor((m) => m.type === 'event' && m.item?.type === 'action');
    assert.equal(actionMsg.item.payload.actionType, 'spell');
    assert.equal(actionMsg.item.payload.source, 'Огненный шар');
    assert.equal(actionMsg.item.payload.target, 'Гоблин');
    assert.equal(actionMsg.item.payload.spellLevel, 3);
    assert.equal(actionMsg.item.payload.rolls.length, 1);
    assert.ok(actionMsg.item.payload.rolls[0].total >= 8 && actionMsg.item.payload.rolls[0].total <= 48);
    assert.equal(actionMsg.item.payload.visibility, 'all');
    assert.equal(actionMsg.item.isPrivate, false);
    // Подробности по каждой кости — для ленты «15 [6,3,2+4]».
    assert.match(actionMsg.item.payload.rolls[0].detail, /^8d6\[(\d+,){7}\d+\]$/);

    // 3а. Секретное действие (атака из листа): мастер видит результат, бросавший — только факт.
    playerWs.ws.send(JSON.stringify({
      type: 'action',
      actionType: 'attack',
      source: 'Секретный кинжал',
      visibility: 'secret',
      rolls: [{ kind: 'hit', formula: '1d20+5' }, { kind: 'damage', formula: '1d4+3' }]
    }));
    const secretActGm = await masterWs.waitFor((m) => m.type === 'event' && m.item?.payload?.source === 'Секретный кинжал');
    assert.equal(secretActGm.item.isPrivate, true);
    assert.ok(Number.isInteger(secretActGm.item.payload.rolls[0].total), 'мастеру результат секретной атаки нужен');
    const secretActMine = await playerWs.waitFor((m) => m.type === 'event' && m.item?.payload?.source === 'Секретный кинжал');
    assert.equal(secretActMine.item.payload.hidden, true);
    assert.equal(secretActMine.item.payload.rolls.length, 2);
    for (const r of secretActMine.item.payload.rolls) {
      assert.equal(r.total, undefined, 'игрок не должен видеть результат секретной атаки');
      assert.equal(r.detail, undefined);
      assert.equal(r.hidden, true);
    }
    assert.equal(secretActMine.item.payload.rolls[1].formula, '1d4+3');
    const actHistory = await api('GET', `/api/tabletop/games/${gameId}/events`, undefined, player.token);
    const actRow = actHistory.json.items.find((e) => e.payload?.source === 'Секретный кинжал');
    assert.ok(actRow && actRow.payload.rolls.every((r) => r.total === undefined));

    // 3б. Сообщение чата: приходит всем с именем автора, переводы строк сохраняются,
    // пустое отклоняется, длинное обрезается до 1000 знаков.
    playerWs.ws.send(JSON.stringify({ type: 'chat', text: '  Привет, мастер!\r\nИдём в подземелье?  ' }));
    const chatMsg = await masterWs.waitFor((m) => m.type === 'event' && m.item?.type === 'chat');
    assert.equal(chatMsg.item.payload.text, 'Привет, мастер!\nИдём в подземелье?');
    assert.equal(chatMsg.item.actorUserId, player.user.id);
    assert.ok(chatMsg.item.actorName, 'у сообщения чата нет имени автора');
    assert.equal(chatMsg.item.isPrivate, false);
    await playerWs.waitFor((m) => m.type === 'event' && m.item?.type === 'chat');
    masterWs.ws.send(JSON.stringify({ type: 'chat', text: '   ' }));
    const emptyChat = await masterWs.waitFor((m) => m.type === 'error' && m.code === 400);
    assert.ok(emptyChat);
    masterWs.ws.send(JSON.stringify({ type: 'chat', text: 'я'.repeat(1500) }));
    const longChat = await playerWs.waitFor((m) => m.type === 'event' && m.item?.type === 'chat' && m.item.actorUserId === master.user.id);
    assert.equal(longChat.item.payload.text.length, 1000);

    // 3в. Линейка «на лету»: игрок тянет линейку — мастер видит её с именем игрока,
    // сам игрок свой кадр обратно не получает; пустые точки — линейку убрали.
    playerWs.ws.send(JSON.stringify({ type: 'measure', points: [{ x: 10.4, y: 20 }, { x: 'abc', y: 1 }, { x: 110, y: 220.6 }] }));
    const ruler = await masterWs.waitFor((m) => m.type === 'measure' && m.points.length === 2);
    assert.deepEqual(ruler.points, [{ x: 10, y: 20 }, { x: 110, y: 221 }]);
    assert.equal(ruler.userId, player.user.id);
    assert.ok(ruler.name, 'у линейки нет имени участника');
    playerWs.ws.send(JSON.stringify({ type: 'measure', points: [] }));
    const rulerEnd = await masterWs.waitFor((m) => m.type === 'measure' && m.points.length === 0);
    assert.equal(rulerEnd.userId, player.user.id);
    assert.ok(!playerWs.messages.some((m) => m.type === 'measure'), 'линейка не должна возвращаться тому, кто её тянет');

    // 4. Мусорная формула отклоняется.
    playerWs.ws.send(JSON.stringify({ type: 'rollDice', formula: 'DROP TABLE users' }));
    const badFormula = await playerWs.waitFor(
      (m) => m.type === 'error' && m.code === 400
    );
    assert.ok(badFormula);

    // 5. REST-история: игрок не видит приватное событие мастера, мастер видит.
    const playerEvents = await api('GET', `/api/tabletop/games/${gameId}/events`, undefined, player.token);
    assert.equal(playerEvents.status, 200);
    assert.ok(playerEvents.json.items.length >= 2);
    // Свои броски «для мастера»/секретные игрок в истории видит, чужие приватные — нет.
    assert.equal(
      playerEvents.json.items.find((e) => e.isPrivate && e.actorUserId !== player.user.id),
      undefined,
      'чужое приватное событие в истории игрока'
    );
    assert.ok(playerEvents.json.items.some((e) => e.isPrivate && e.actorUserId === player.user.id), 'свой приватный бросок в истории игрока должен быть');
    const masterEvents = await api('GET', `/api/tabletop/games/${gameId}/events`, undefined, master.token);
    assert.ok(masterEvents.json.items.some((e) => e.isPrivate), 'мастер не видит приватное в истории');

    // Пагинация ?before= отдаёт только более ранние события.
    const lastId = masterEvents.json.items[masterEvents.json.items.length - 1].id;
    const pageBefore = await api(
      'GET',
      `/api/tabletop/games/${gameId}/events?before=${lastId}`,
      undefined,
      master.token
    );
    assert.ok(pageBefore.json.items.every((e) => e.id < lastId));

    // 6. T6.6: обрыв соединения игрока → событие мастеру; возврат → событие
    // и докачка пропущенного через свежую подписку.
    playerWs.close();
    const gone = await masterWs.waitFor(
      (m) => m.type === 'event' && m.item?.type === 'playerDisconnected',
      3000
    );
    assert.equal(gone.item.actorUserId, player.user.id);

    // Пока игрок оффлайн, мастер бросает кубик — игрок должен получить это из истории.
    masterWs.ws.send(JSON.stringify({ type: 'rollDice', formula: '1d6', label: 'пока игрока нет' }));
    await masterWs.waitFor((m) => m.type === 'event' && m.item?.payload?.label === 'пока игрока нет');

    const reconnect = await openTableSocket(player.token, gameId);
    try {
      const back = await masterWs.waitFor(
        (m) => m.type === 'event' && m.item?.type === 'playerReconnected',
        3000
      );
      assert.equal(back.item.actorUserId, player.user.id);

      const history = await reconnect.waitFor((m) => m.type === 'events');
      assert.ok(history.items.length >= 2, 'история при переподключении пуста');
      // Чужих приватных событий в истории игрока нет; свой секретный бросок — без результата.
      assert.equal(history.items.find((e) => e.isPrivate && e.actorUserId !== player.user.id), undefined);
      const secretInHistory = history.items.find((e) => e.payload?.visibility === 'secret');
      assert.ok(secretInHistory && secretInHistory.payload.hidden === true && secretInHistory.payload.total === undefined);
      assert.ok(
        history.items.some((e) => e.payload?.label === 'пока игрока нет'),
        'пропущенный бросок не докачался'
      );
      assert.ok(
        history.items.some((e) => e.type === 'playerDisconnected'),
        'событие об уходе не в истории'
      );
    } finally {
      reconnect.close();
    }
  } finally {
    masterWs.close();
    playerWs.close();
  }
});


// Лента: подпись именем персонажа, кнопка «Урон» под попаданием, описание заклинания,
// удаление и скрытие записей.
test('лента: от чьего имени, урон следом, удаление и скрытие записей', async () => {
  const master = await registerAndLogin('fmaster');
  const player = await registerAndLogin('fplayer');
  const other = await registerAndLogin('fother');

  const types = await api('GET', '/api/game-types');
  const created = await api('POST', '/api/games', {
    title: `Feed ${Date.now()}`,
    description: 'Тест ленты',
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
  for (const p of [player, other]) {
    const join = await api('POST', `/api/games/${gameId}/join`, { requestedRole: 'player' }, p.token);
    assert.ok([200, 201].includes(join.status), JSON.stringify(join.json));
  }
  const memberships = await api('GET', `/api/games/${gameId}/memberships`, undefined, master.token);
  for (const m of memberships.json.items.filter((x) => x.status === 'pending')) {
    const approve = await api('PATCH', `/api/game-memberships/${m.id}/approve`, {}, master.token);
    assert.equal(approve.status, 200, JSON.stringify(approve.json));
  }

  // У каждого игрока — свой персонаж за столом.
  const bring = async (who, name) => {
    const ch = await api('POST', '/api/profile/characters', {
      name, level: 3, className: 'Воин', gameSystem: 'dnd5e', status: 'active', sheet: { abilities: { str: 16 } }
    }, who.token);
    assert.ok([200, 201].includes(ch.status), JSON.stringify(ch.json));
    const id = ch.json.item?.id || ch.json.character?.id;
    const link = await api('POST', `/api/tabletop/games/${gameId}/characters`, { characterId: id }, who.token);
    assert.ok([200, 201].includes(link.status), JSON.stringify(link.json));
    return id;
  };
  const gimli = await bring(player, 'Гимли');
  const legolas = await bring(other, 'Леголас');

  const masterWs = await openTableSocket(master.token, gameId);
  const playerWs = await openTableSocket(player.token, gameId);
  const otherWs = await openTableSocket(other.token, gameId);
  const send = (conn, frame) => conn.ws.send(JSON.stringify(frame));
  /** Отправить кадр и дождаться ошибки с нужным кодом (только среди новых сообщений). */
  const expectError = async (conn, frame, code) => {
    const from = conn.messages.length;
    send(conn, frame);
    const msg = await conn.waitFor((m) => m.type === 'error' && conn.messages.indexOf(m) >= from);
    assert.equal(msg.code, code, JSON.stringify(msg));
  };
  const byLabel = (label) => (m) => m.type === 'event' && m.item?.payload?.label === label;
  const bySource = (source) => (m) => m.type === 'event' && m.item?.payload?.source === source;
  const byText = (text) => (m) => m.type === 'event' && m.item?.payload?.text === text;

  try {
    // 1. Свой персонаж: бросок подписан его именем (имя берёт сервер, а не клиент).
    send(playerWs, { type: 'rollDice', formula: '1d20', label: 'от Гимли', characterId: gimli });
    const asGimli = await masterWs.waitFor(byLabel('от Гимли'));
    assert.deepEqual(asGimli.item.payload.speaker, { characterId: gimli, name: 'Гимли' });
    assert.equal(asGimli.item.actorUserId, player.user.id);
    // Чужой персонаж игроку не даётся — запись идёт от имени аккаунта.
    send(playerWs, { type: 'rollDice', formula: '1d20', label: 'чужим', characterId: legolas });
    const asForeign = await masterWs.waitFor(byLabel('чужим'));
    assert.equal(asForeign.item.payload.speaker, undefined);
    // Без персонажа — тоже от аккаунта.
    send(playerWs, { type: 'rollDice', formula: '1d20', label: 'аккаунтом' });
    assert.equal((await masterWs.waitFor(byLabel('аккаунтом'))).item.payload.speaker, undefined);
    // Мастер может говорить за любого персонажа стола; сообщение чата тоже подписывается.
    send(masterWs, { type: 'chat', text: 'голос Леголаса', characterId: legolas });
    const gmChat = await playerWs.waitFor(byText('голос Леголаса'));
    assert.deepEqual(gmChat.item.payload.speaker, { characterId: legolas, name: 'Леголас' });
    // Секретный бросок: подпись остаётся и у автора, и у мастера.
    send(playerWs, { type: 'rollDice', formula: '1d20', label: 'секрет', visibility: 'secret', characterId: gimli });
    const secretMine = await playerWs.waitFor(byLabel('секрет'));
    assert.equal(secretMine.item.payload.hidden, true);
    assert.equal(secretMine.item.payload.speaker.name, 'Гимли');

    // 2. Попадание с «уроном следом»: формулы проверяет сервер, мусор отбрасывается.
    send(playerWs, {
      type: 'action', actionType: 'attack', source: 'Топор', characterId: gimli, character: 'Подмена',
      rolls: [{ kind: 'hit', formula: '1d20+5' }],
      followUp: { kind: 'damage', formula: ' 1D8 + 3 ', formulaTwoHanded: '1d10+3', detail: 'урон: рубящий', junk: 'x' }
    });
    const hit = await masterWs.waitFor(bySource('Топор'));
    assert.deepEqual(hit.item.payload.followUp, { kind: 'damage', formula: '1d8+3', formulaTwoHanded: '1d10+3', detail: 'урон: рубящий' });
    assert.equal(hit.item.payload.character, 'Гимли', 'имя персонажа в строке — проверенное сервером');
    assert.equal(hit.item.payload.speaker.characterId, gimli);
    send(playerWs, {
      type: 'action', actionType: 'attack', source: 'Кривой топор',
      rolls: [{ kind: 'hit', formula: '1d20' }], followUp: { kind: 'damage', formula: 'rm -rf' }
    });
    assert.equal((await masterWs.waitFor(bySource('Кривой топор'))).item.payload.followUp, undefined);
    // «Урон следом» бывает только у попадания.
    send(playerWs, {
      type: 'action', actionType: 'attack', source: 'Просто урон',
      rolls: [{ kind: 'damage', formula: '1d8' }], followUp: { kind: 'damage', formula: '1d8' }
    });
    assert.equal((await masterWs.waitFor(bySource('Просто урон'))).item.payload.followUp, undefined);
    // Лечение следом и статья заклинания в справочнике.
    send(playerWs, {
      type: 'action', actionType: 'spell', source: 'Лечащее касание', spellLevel: 1, spellSlug: 'лечение-ран-12',
      rolls: [{ kind: 'hit', formula: '1d20+4' }], followUp: { kind: 'healing', formula: '1d8+2' }
    });
    const heal = await masterWs.waitFor(bySource('Лечащее касание'));
    assert.equal(heal.item.payload.spellSlug, 'лечение-ран-12');
    assert.deepEqual(heal.item.payload.followUp, { kind: 'healing', formula: '1d8+2' });
    send(playerWs, { type: 'action', actionType: 'spell', source: 'Странное', spellSlug: '../etc/passwd', rolls: [] });
    assert.equal((await masterWs.waitFor(bySource('Странное'))).item.payload.spellSlug, undefined);
    send(playerWs, { type: 'action', actionType: 'attack', source: 'Не заклинание', spellSlug: 'fireball', rolls: [] });
    assert.equal((await masterWs.waitFor(bySource('Не заклинание'))).item.payload.spellSlug, undefined);

    // 3. Удаление. Игрок убирает только своё сообщение чата; мастер — что угодно.
    send(playerWs, { type: 'chat', text: 'ой, не туда' });
    const oops = await otherWs.waitFor(byText('ой, не туда'));
    await expectError(otherWs, { type: 'deleteEvent', eventId: oops.item.id }, 403);
    await expectError(playerWs, { type: 'deleteEvent', eventId: asGimli.item.id }, 403);
    await expectError(playerWs, { type: 'deleteEvent', eventId: 'abc' }, 400);
    send(playerWs, { type: 'deleteEvent', eventId: oops.item.id });
    for (const conn of [masterWs, playerWs, otherWs]) {
      const gone = await conn.waitFor((m) => m.type === 'eventDeleted' && m.id === oops.item.id);
      assert.ok(gone);
    }
    await expectError(playerWs, { type: 'deleteEvent', eventId: oops.item.id }, 404);
    send(masterWs, { type: 'deleteEvent', eventId: asGimli.item.id });
    await otherWs.waitFor((m) => m.type === 'eventDeleted' && m.id === asGimli.item.id);
    const afterDelete = await api('GET', `/api/tabletop/games/${gameId}/events`, undefined, master.token);
    const ids = afterDelete.json.items.map((e) => e.id);
    assert.ok(!ids.includes(oops.item.id) && !ids.includes(asGimli.item.id), 'удалённые записи остались в истории');
    assert.ok(ids.includes(hit.item.id));
    // Запись в базе не стёрта, а помечена: кто и когда удалил.
    const mark = await pool.query('SELECT deleted_at, deleted_by FROM table_events WHERE id = $1', [oops.item.id]);
    assert.ok(mark.rows[0].deleted_at);
    assert.equal(mark.rows[0].deleted_by, player.user.id);

    // 4. Скрытие: мастер прячет запись от игроков — её видят только он и автор; потом возвращает.
    send(playerWs, { type: 'chat', text: 'спойлер' });
    const spoiler = await otherWs.waitFor(byText('спойлер'));
    await expectError(playerWs, { type: 'hideEvent', eventId: spoiler.item.id }, 403);
    send(masterWs, { type: 'hideEvent', eventId: spoiler.item.id });
    await otherWs.waitFor((m) => m.type === 'eventDeleted' && m.id === spoiler.item.id);
    for (const conn of [masterWs, playerWs]) {
      const upd = await conn.waitFor((m) => m.type === 'eventUpdated' && m.item.id === spoiler.item.id && m.item.isPrivate === true);
      assert.equal(upd.item.payload.visibility, 'gm');
      assert.equal(upd.item.payload.hiddenByGm, true);
      assert.equal(upd.item.payload.text, 'спойлер');
    }
    const hiddenForOther = await api('GET', `/api/tabletop/games/${gameId}/events`, undefined, other.token);
    assert.ok(!hiddenForOther.json.items.some((e) => e.id === spoiler.item.id), 'скрытая запись видна постороннему игроку');
    const hiddenForAuthor = await api('GET', `/api/tabletop/games/${gameId}/events`, undefined, player.token);
    assert.ok(hiddenForAuthor.json.items.some((e) => e.id === spoiler.item.id), 'автор должен видеть свою скрытую запись');
    send(masterWs, { type: 'hideEvent', eventId: spoiler.item.id, hidden: false });
    const back = await otherWs.waitFor((m) => m.type === 'eventUpdated' && m.item.id === spoiler.item.id);
    assert.equal(back.item.isPrivate, false);
    assert.equal(back.item.payload.hiddenByGm, undefined);
    assert.equal(back.item.payload.visibility, undefined);
    // Изначально приватный бросок мастера «возвратом» не раскрывается.
    send(masterWs, { type: 'rollDice', formula: '1d20', label: 'тайна мастера', visibility: 'gm' });
    const gmSecret = await masterWs.waitFor(byLabel('тайна мастера'));
    send(masterWs, { type: 'hideEvent', eventId: gmSecret.item.id, hidden: false });
    await masterWs.waitFor((m) => m.type === 'eventUpdated' && m.item.id === gmSecret.item.id && m.item.isPrivate === true);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.ok(!otherWs.messages.some((m) => (m.type === 'eventUpdated' || m.type === 'event') && m.item?.id === gmSecret.item.id), 'приватный бросок мастера утёк игроку');
  } finally {
    masterWs.close();
    playerWs.close();
    otherWs.close();
  }
});
