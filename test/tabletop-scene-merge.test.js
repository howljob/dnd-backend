// Слияние правок сцены стола: сдвиг одного токена не стирает остальные,
// добавление и удаление — явной заменой списка.
// Запуск: npm test

const test = require('node:test');
const assert = require('node:assert/strict');

const { mergeScenePatch, filterPublishedStateForPlayer, sanitizeToken, readImageSize, sanitizeDrawing, applyDrawingOps, mapSceneRow } = require('../src/modules/tabletop/tabletop.service');

test('черновик мастера показывается поверх живой игры: ходы игроков видны сразу', () => {
  // Прошлая публикация: герой игрока и гоблин мастера.
  const base = {
    tokens: [
      { id: 'hero', x: 100, y: 100, size: 48, label: 'Герой', ownerUserId: 'p1', hpCurrent: 10, hpMax: 10 },
      { id: 'goblin', x: 300, y: 300, size: 48, label: 'Гоблин' },
      { id: 'rat', x: 500, y: 500, size: 48, label: 'Крыса' }
    ],
    grid: { enabled: true, cellPx: 70 }
  };
  // Мастер в черновике: переименовал гоблина, удалил крысу, добавил орка, сменил сетку.
  const draft = {
    tokens: [
      { id: 'hero', x: 100, y: 100, size: 48, label: 'Герой', ownerUserId: 'p1', hpCurrent: 10, hpMax: 10 },
      { id: 'goblin', x: 300, y: 300, size: 48, label: 'Гоблин-вожак' },
      { id: 'orc', x: 700, y: 700, size: 48, label: 'Орк' }
    ],
    grid: { enabled: true, cellPx: 64 },
    publishBase: JSON.parse(JSON.stringify(base))
  };
  // Игра тем временем: игрок сходил и получил урон, гоблина сдвинули, во время игры появился волк.
  const published = {
    tokens: [
      { id: 'hero', x: 420, y: 180, size: 48, label: 'Герой', ownerUserId: 'p1', hpCurrent: 4, hpMax: 10 },
      { id: 'goblin', x: 320, y: 310, size: 48, label: 'Гоблин' },
      { id: 'rat', x: 500, y: 500, size: 48, label: 'Крыса' },
      { id: 'wolf', x: 900, y: 100, size: 48, label: 'Волк' }
    ],
    grid: { enabled: true, cellPx: 70 },
    drawings: [{ id: 'd1', kind: 'circle', x: 1, y: 1, r: 5, stroke: '#ffffff', fill: 'none', width: 3, userId: 'p1' }]
  };
  const row = { id: 's1', game_id: 'g1', name: 'Сцена', sort_order: 0, is_active: true, updated_at: '2026-01-01T00:00:00.000Z', draft_state: draft, published_state: published };

  const forGm = mapSceneRow(row, { forPlayer: false, isGm: true });
  const view = new Map(forGm.draftState.tokens.map((t) => [t.id, t]));
  // Ход игрока виден мастеру сразу, без публикации.
  assert.deepEqual({ x: view.get('hero').x, y: view.get('hero').y, hp: view.get('hero').hpCurrent }, { x: 420, y: 180, hp: 4 });
  // Заготовки мастера на месте: новое имя гоблина (а положение — живое), орк добавлен, крыса удалена.
  assert.equal(view.get('goblin').label, 'Гоблин-вожак');
  assert.equal(view.get('goblin').x, 320);
  assert.equal(view.get('orc').label, 'Орк');
  assert.equal(view.has('rat'), false);
  // Токен, появившийся во время игры, тоже виден.
  assert.equal(view.get('wolf').label, 'Волк');
  assert.equal(forGm.draftState.grid.cellPx, 64);
  assert.equal('publishBase' in forGm.draftState, false);
  // Это ровно то, что получат игроки после «Опубликовать».
  assert.deepEqual(forGm.draftState.tokens, mergeForPublish(draft, published).published.tokens);
  // Игроку черновик по-прежнему не уходит; живая сцена мастеру — без изменений.
  assert.equal(mapSceneRow(row, { forPlayer: true, isGm: false, viewerUserId: 'p1' }).draftState, undefined);
  assert.equal(forGm.publishedStateGmView.tokens.find((t) => t.id === 'goblin').label, 'Гоблин');
  // Исходные данные не испорчены.
  assert.equal(draft.tokens.find((t) => t.id === 'hero').x, 100);
});

test('сцена: удаление токенов по списку id (tokensRemove), остальные не трогаются', () => {
  const current = { tokens: [{ id: 'a', x: 1, y: 1 }, { id: 'b', x: 2, y: 2 }, { id: 'c', x: 3, y: 3 }], grid: { enabled: true } };
  const next = mergeScenePatch(current, { tokensRemove: ['b', 'нет-такого'] });
  assert.deepEqual(next.tokens.map((t) => t.id), ['a', 'c']);
  assert.equal(next.grid.enabled, true);
  assert.equal('tokensRemove' in next, false);
  // Вместе с правкой другого токена — в одном запросе.
  const both = mergeScenePatch(current, { tokens: [{ id: 'a', x: 50 }], tokensRemove: ['c'] });
  assert.deepEqual(both.tokens.map((t) => [t.id, t.x]), [['a', 50], ['b', 2]]);
});

test('рисунки: кисть/круг/прямоугольник приводятся к безопасным, мусор отбрасывается', () => {
  const path = sanitizeDrawing({ kind: 'path', points: [{ x: 1.4, y: 2 }, { x: 10, y: 'x' }, { x: 20, y: 30 }], stroke: '#ABC', fill: '#ff0000', width: 99 }, 'u1');
  assert.equal(path.kind, 'path');
  assert.deepEqual(path.points, [{ x: 1, y: 2 }, { x: 20, y: 30 }]);
  assert.equal(path.stroke, '#abc');
  assert.equal(path.fill, 'none');
  assert.equal(path.width, 20);
  assert.equal(path.userId, 'u1');
  const circle = sanitizeDrawing({ kind: 'circle', x: 5, y: 6, r: 1, stroke: 'red', fill: '#00ff0080' }, 'u1');
  assert.equal(circle.r, 2);
  assert.equal(circle.stroke, '#ffffff');
  assert.equal(circle.fill, '#00ff0080');
  const rect = sanitizeDrawing({ kind: 'rect', x: 0, y: 0, w: 50, h: 40, fill: 'none' }, 'u1');
  assert.equal(rect.w, 50);
  assert.equal(rect.fill, 'none');
  assert.equal(sanitizeDrawing({ kind: 'text', x: 0, y: 0 }, 'u1'), null);
  assert.equal(sanitizeDrawing({ kind: 'path', points: [{ x: 1, y: 1 }] }, 'u1'), null);
  assert.equal(sanitizeDrawing({ kind: 'circle', x: 'a', y: 0, r: 5 }, 'u1'), null);
});

test('рисунки: игрок стирает только свои, мастер — любые; лимит списка', () => {
  const mine = { id: 'm1', kind: 'circle', x: 1, y: 1, r: 5, userId: 'u1' };
  const other = { id: 'o1', kind: 'circle', x: 1, y: 1, r: 5, userId: 'u2' };
  const list = [mine, other];
  const afterPlayerRemove = applyDrawingOps(list, { remove: ['m1', 'o1'] }, { userId: 'u1', isGm: false });
  assert.deepEqual(afterPlayerRemove.map((d) => d.id), ['o1']);
  const afterPlayerClear = applyDrawingOps(list, { clear: true }, { userId: 'u1', isGm: false });
  assert.deepEqual(afterPlayerClear.map((d) => d.id), ['o1']);
  const afterGmClear = applyDrawingOps(list, { clear: true }, { userId: 'gm', isGm: true });
  assert.deepEqual(afterGmClear, []);
  const afterGmRemove = applyDrawingOps(list, { remove: ['o1'] }, { userId: 'gm', isGm: true });
  assert.deepEqual(afterGmRemove.map((d) => d.id), ['m1']);
  const added = applyDrawingOps(list, { add: [{ id: 'n1', kind: 'rect', x: 0, y: 0, w: 10, h: 10 }, { id: 'o1', kind: 'rect', x: 0, y: 0, w: 10, h: 10 }, { kind: 'bogus' }] }, { userId: 'u1', isGm: false });
  assert.deepEqual(added.map((d) => d.id), ['m1', 'o1', 'n1']);
  assert.equal(added[2].userId, 'u1');
  // Сдвиг и размер: игрок — только свои, геометрия проверяется, автор и цвет не меняются.
  const styled = [{ ...mine, stroke: '#ff0000', width: 5, at: 123 }, { ...other, points: undefined }];
  const moved = applyDrawingOps(styled, { update: [{ id: 'm1', x: 40, y: 50, r: 9, stroke: '#000000', userId: 'hacker' }, { id: 'o1', x: 99, y: 99 }] }, { userId: 'u1', isGm: false });
  assert.deepEqual({ x: moved[0].x, y: moved[0].y, r: moved[0].r, stroke: moved[0].stroke, width: moved[0].width, userId: moved[0].userId, at: moved[0].at }, { x: 40, y: 50, r: 9, stroke: '#ff0000', width: 5, userId: 'u1', at: 123 });
  assert.equal(moved[1].x, 1, 'игрок сдвинул чужой рисунок');
  const gmMoved = applyDrawingOps(styled, { update: [{ id: 'o1', x: 99, y: 99, r: 1 }] }, { userId: 'gm', isGm: true });
  assert.deepEqual({ x: gmMoved[1].x, r: gmMoved[1].r }, { x: 99, r: 2 });
  const pathList = [{ id: 'p1', kind: 'path', points: [{ x: 0, y: 0 }, { x: 10, y: 10 }], userId: 'u1' }];
  const badPath = applyDrawingOps(pathList, { update: [{ id: 'p1', points: [{ x: 1, y: 1 }] }] }, { userId: 'u1', isGm: false });
  assert.equal(badPath[0].points.length, 2, 'ломаная из одной точки должна отклоняться');
  const many = Array.from({ length: 300 }, (_, i) => ({ id: `d${i}`, kind: 'circle', x: 0, y: 0, r: 5, userId: 'u1' }));
  const overflow = applyDrawingOps(many, { add: [{ id: 'last', kind: 'circle', x: 0, y: 0, r: 5 }] }, { userId: 'u1', isGm: false });
  assert.equal(overflow.length, 300);
  assert.equal(overflow[0].id, 'd1');
  assert.equal(overflow[299].id, 'last');
});

test('размер картинки читается из заголовка PNG', () => {
  const png = Buffer.alloc(33, 0);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(1920, 16);
  png.writeUInt32BE(1080, 20);
  assert.deepEqual(readImageSize(png, 'image/png'), { width: 1920, height: 1080 });
  assert.deepEqual(readImageSize(Buffer.alloc(4), 'image/jpeg'), { width: null, height: null });
});

const base = () => ({
  tokens: [
    { id: 'a', x: 10, y: 10, size: 48, label: 'Герой', hpCurrent: 12, hpMax: 12 },
    { id: 'b', x: 50, y: 50, size: 44, label: 'Гоблин', hpCurrent: 7, hpMax: 7 },
    { id: 'c', x: 90, y: 90, size: 44, label: 'Волк' }
  ],
  grid: { enabled: false, cellPx: 70, offsetX: 0, offsetY: 0 }
});

test('сцена: сдвиг одного токена сохраняет остальные и его метки', () => {
  const next = mergeScenePatch(base(), { tokens: [{ id: 'b', x: 200, y: 210, size: 44 }] });
  assert.equal(next.tokens.length, 3);
  const b = next.tokens.find((t) => t.id === 'b');
  assert.equal(b.x, 200);
  assert.equal(b.label, 'Гоблин');
  assert.equal(b.hpCurrent, 7);
  assert.ok(next.tokens.some((t) => t.id === 'a') && next.tokens.some((t) => t.id === 'c'));
});

test('сцена: новый токен в списке — список принимается целиком', () => {
  const tokens = [...base().tokens, { id: 'd', x: 1, y: 1, size: 40, label: 'Орк' }];
  const next = mergeScenePatch(base(), { tokens });
  assert.equal(next.tokens.length, 4);
});

test('сцена: добавление токена не стирает и не откатывает остальные', () => {
  // Прислан только новый токен — остальные остаются.
  const onlyNew = mergeScenePatch(base(), { tokens: [{ id: 'd', x: 1, y: 1, size: 40, label: 'Орк' }] });
  assert.deepEqual(onlyNew.tokens.map((t) => t.id), ['a', 'b', 'c', 'd']);
  // Прислан устаревший неполный список с новым токеном: «c» в нём нет — он не пропадает,
  // а у «a» меняются только присланные поля.
  const stale = mergeScenePatch(base(), { tokens: [{ id: 'a', x: 99 }, { id: 'd', x: 1, y: 1, size: 40, label: 'Орк' }] });
  assert.deepEqual(stale.tokens.map((t) => t.id), ['a', 'b', 'c', 'd']);
  const a = stale.tokens.find((t) => t.id === 'a');
  assert.equal(a.x, 99);
  assert.equal(a.label, 'Герой');
  assert.equal(a.hpCurrent, 12);
});

test('сцена: удаление — только с tokensMode: replace', () => {
  const without = base().tokens.filter((t) => t.id !== 'c');
  const merged = mergeScenePatch(base(), { tokens: without });
  assert.equal(merged.tokens.length, 3, 'без явного режима токен не удаляется');
  const replaced = mergeScenePatch(base(), { tokens: without, tokensMode: 'replace' });
  assert.equal(replaced.tokens.length, 2);
  assert.ok(!('tokensMode' in replaced));
});

test('сцена для игрока: хиты только своих токенов, заметки мастера скрыты', () => {
  const state = {
    tokens: [
      { id: 'a', x: 1, y: 1, size: 40, label: 'Мой', ownerUserId: 'u1', hpCurrent: 5, hpMax: 10, tempHp: 2, gmNote: 'секрет', conditions: [{ id: 'c1', slug: 'poisoned', icon: '🤢', label: 'Отравлен' }] },
      { id: 'b', x: 2, y: 2, size: 40, label: 'Чужой', ownerUserId: 'u2', hpCurrent: 3, hpMax: 9, gmNote: 'тоже секрет' }
    ]
  };
  const view = filterPublishedStateForPlayer(state, 'u1');
  const mine = view.tokens.find((t) => t.id === 'a');
  const theirs = view.tokens.find((t) => t.id === 'b');
  assert.equal(mine.hpCurrent, 5);
  assert.equal(mine.conditions[0].label, 'Отравлен');
  assert.ok(!('gmNote' in mine));
  assert.ok(!('hpCurrent' in theirs) && !('hpMax' in theirs) && !('tempHp' in theirs));
  assert.ok(!('gmNote' in theirs));
});

test('токен: значения приводятся к безопасным', () => {
  const t = sanitizeToken({
    id: 'a', hpCurrent: '93', hpMax: 'abc', tempHp: -4, gmNote: 'x'.repeat(5000),
    conditions: Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, icon: '🔥🔥🔥🔥🔥🔥', label: 'y'.repeat(100) }))
  });
  assert.equal(t.hpCurrent, 93);
  assert.equal(t.hpMax, null);
  assert.equal(t.tempHp, 0);
  assert.equal(t.gmNote.length, 2000);
  assert.equal(t.conditions.length, 12);
  assert.ok(t.conditions[0].label.length <= 40 && t.conditions[0].icon.length <= 8);
});

test('токен: картинка — из библиотеки или портрет персонажа, размер в пределах, закрепление — булево', () => {
  const lib = sanitizeToken({ id: 'a', imageUrl: '/uploads/vtt/0123456789abcdef0123456789abcdef.png' });
  assert.equal(lib.imageUrl, '/uploads/vtt/0123456789abcdef0123456789abcdef.png');
  const portrait = sanitizeToken({ id: 'a', imageUrl: '/uploads/portraits/abc-123_x.jpg' });
  assert.equal(portrait.imageUrl, '/uploads/portraits/abc-123_x.jpg');
  const bad = sanitizeToken({ id: 'a', imageUrl: 'https://evil.example/x.png' });
  assert.equal(bad.imageUrl, null);
  const traversal = sanitizeToken({ id: 'a', imageUrl: '/uploads/portraits/../../.env' });
  assert.equal(traversal.imageUrl, null);
  assert.equal(sanitizeToken({ id: 'a', size: 5 }).size, 5);
  assert.equal(sanitizeToken({ id: 'a', size: 1 }).size, 4);
  assert.equal(sanitizeToken({ id: 'a', size: 99999 }).size, 1600);
  assert.equal(sanitizeToken({ id: 'a', size: 'abc' }).size, 48);
  assert.equal(sanitizeToken({ id: 'a', size: 140.4 }).size, 140);
  assert.equal(sanitizeToken({ id: 'a', locked: 'yes' }).locked, true);
  assert.equal(sanitizeToken({ id: 'a', locked: 0 }).locked, false);
});

test('токен: поворот — целые градусы 0–359 по кругу, показ имени — булево', () => {
  assert.equal(sanitizeToken({ id: 'a', rotation: 90.4 }).rotation, 90);
  assert.equal(sanitizeToken({ id: 'a', rotation: 360 }).rotation, 0);
  assert.equal(sanitizeToken({ id: 'a', rotation: 725 }).rotation, 5);
  assert.equal(sanitizeToken({ id: 'a', rotation: -90 }).rotation, 270);
  assert.equal(sanitizeToken({ id: 'a', rotation: 'abc' }).rotation, 0);
  assert.ok(!('rotation' in sanitizeToken({ id: 'a' })));
  assert.equal(sanitizeToken({ id: 'a', showName: true }).showName, true);
  assert.equal(sanitizeToken({ id: 'a', showName: 'yes' }).showName, false);
  assert.equal(sanitizeToken({ id: 'a', showName: 1 }).showName, false);
  assert.ok(!('showName' in sanitizeToken({ id: 'a' })));
  assert.equal(sanitizeToken({ id: 'a', hpOnDblClick: true }).hpOnDblClick, true);
  assert.equal(sanitizeToken({ id: 'a', hpOnDblClick: 'nope' }).hpOnDblClick, false);
  assert.ok(!('hpOnDblClick' in sanitizeToken({ id: 'a' })));
});

test('сцена: остальные поля патча сливаются как раньше', () => {
  const next = mergeScenePatch(base(), { tokens: [{ id: 'a', x: 5, y: 5, size: 48 }], grid: { enabled: true } });
  assert.equal(next.grid.enabled, true);
  assert.equal(next.grid.cellPx, 70);
});

test('токен: слой, отметка «мёртв / умирает», кадрирование картинки', () => {
  const { tokenLifeMark } = require('../src/modules/tabletop/tabletop.service');
  assert.equal(sanitizeToken({ id: 'a', z: 3.7 }).z, 4);
  assert.equal(sanitizeToken({ id: 'a', z: 99999 }).z, 1000);
  assert.equal(sanitizeToken({ id: 'a', z: 'abc' }).z, 0);
  assert.ok(!('z' in sanitizeToken({ id: 'a' })));
  assert.equal(sanitizeToken({ id: 'a', lifeState: 'dead' }).lifeState, 'dead');
  assert.equal(sanitizeToken({ id: 'a', lifeState: 'zombie' }).lifeState, null);
  assert.deepEqual(
    (({ imgScale, imgX, imgY }) => ({ imgScale, imgX, imgY }))(sanitizeToken({ id: 'a', imgScale: 9, imgX: -500, imgY: 12.4 })),
    { imgScale: 5, imgX: -200, imgY: 12 }
  );
  assert.equal(sanitizeToken({ id: 'a', imgScale: 0.2 }).imgScale, 1);
  // Отметка по хитам: персонаж игрока при нуле «умирает», существо без владельца — «мёртв».
  assert.equal(tokenLifeMark({ hpCurrent: 0, hpMax: 10, ownerUserId: 'u1' }), 'dying');
  assert.equal(tokenLifeMark({ hpCurrent: 0, hpMax: 10 }), 'dead');
  assert.equal(tokenLifeMark({ hpCurrent: 3, hpMax: 10 }), null);
  assert.equal(tokenLifeMark({ hpCurrent: 0 }), null, 'ноль без максимума — хиты не заданы');
  assert.equal(tokenLifeMark({}), null);
  // Вручную выставленное главнее хитов.
  assert.equal(tokenLifeMark({ hpCurrent: 9, hpMax: 10, lifeState: 'dead' }), 'dead');
  assert.equal(tokenLifeMark({ hpCurrent: 0, hpMax: 10, lifeState: 'none' }), null);
  // Игрок чужих хитов не видит, а отметку «мёртв» — видит.
  const view = filterPublishedStateForPlayer({
    tokens: [
      { id: 'gob', x: 1, y: 1, hpCurrent: 0, hpMax: 7 },
      { id: 'orc', x: 2, y: 2, hpCurrent: 5, hpMax: 9 }
    ]
  }, 'u1');
  assert.equal(view.tokens[0].lifeMark, 'dead');
  assert.equal(view.tokens[0].hpCurrent, undefined);
  assert.equal(view.tokens[1].lifeMark, null);
});

/* --- Публикация: черновик сливается с ходом игры, а не затирает его --- */

const { mergeForPublish } = require('../src/modules/tabletop/tabletop.service');

test('публикация: ход игры сохраняется, правки черновика доходят до игроков', () => {
  // Первая публикация: всё из черновика, появляется снимок publishBase.
  const draft0 = {
    mapUrl: '/uploads/vtt/a.png',
    grid: { enabled: true, cellPx: 64 },
    tokens: [
      { id: 'hero', x: 10, y: 10, size: 48, label: 'Герой', ownerUserId: 'u1', hpCurrent: 12, hpMax: 12 },
      { id: 'gob', x: 50, y: 50, size: 44, label: 'Гоблин', hpCurrent: 7, hpMax: 7, gmNote: 'трус' },
      { id: 'wolf', x: 90, y: 90, size: 44, label: 'Волк' }
    ]
  };
  const first = mergeForPublish(draft0, {});
  assert.equal(first.published.mapUrl, '/uploads/vtt/a.png');
  assert.equal(first.published.grid.cellPx, 64);
  assert.deepEqual(first.published.tokens.map((t) => t.id), ['hero', 'gob', 'wolf']);
  assert.ok(first.draft.publishBase, 'в черновике должен появиться снимок публикации');
  assert.ok(!('publishBase' in first.published), 'снимок не должен попадать к игрокам');

  // Идёт игра: игрок сдвинул героя и потерял хиты, нарисовал круг, мастер «вживую» убрал
  // волка и добавил орка, пошла инициатива и музыка.
  const live = JSON.parse(JSON.stringify(first.published));
  live.tokens = live.tokens.filter((t) => t.id !== 'wolf');
  live.tokens[0] = { ...live.tokens[0], x: 300, y: 310, hpCurrent: 5, conditions: [{ id: 'c1', icon: '☠', label: 'Отравлен' }] };
  live.tokens.push({ id: 'orc', x: 1, y: 1, size: 48, label: 'Орк' });
  live.drawings = [{ id: 'd1', kind: 'circle', x: 1, y: 1, r: 5, userId: 'u1' }];
  live.initiative = { active: true, round: 3, turnIndex: 1, entries: [{ id: 'e1' }] };
  live.music = { ...live.music, url: '/uploads/vtt/m.mp3', playing: true };
  live.fog = { enabled: true, ops: [{ t: 'c', s: 'r', x: 1, y: 1, r: 9 }], revealed: [] };

  // Мастер тем временем в черновике: сдвинул гоблина, переименовал его, добавил дракона,
  // сменил сетку. Героя, волка и туман в черновике не трогал.
  const draft1 = JSON.parse(JSON.stringify(first.draft));
  draft1.tokens = draft1.tokens.map((t) => (t.id === 'gob' ? { ...t, x: 70, label: 'Гоблин-вожак' } : t));
  draft1.tokens.push({ id: 'dragon', x: 500, y: 500, size: 140, label: 'Дракон' });
  draft1.grid = { ...draft1.grid, cellPx: 80 };
  draft1.drawings = [];

  const second = mergeForPublish(draft1, live);
  const byId = new Map(second.published.tokens.map((t) => [t.id, t]));
  // Герой — как в игре (мастер его не трогал).
  assert.deepEqual(
    { x: byId.get('hero').x, y: byId.get('hero').y, hp: byId.get('hero').hpCurrent, cond: byId.get('hero').conditions.length },
    { x: 300, y: 310, hp: 5, cond: 1 }
  );
  // Гоблин — правки мастера, остальное нетронуто.
  assert.deepEqual(
    { x: byId.get('gob').x, y: byId.get('gob').y, label: byId.get('gob').label, note: byId.get('gob').gmNote },
    { x: 70, y: 50, label: 'Гоблин-вожак', note: 'трус' }
  );
  assert.ok(byId.has('dragon'), 'новый токен из черновика должен появиться');
  assert.ok(byId.has('orc'), 'токен, добавленный во время игры, не должен пропасть');
  assert.ok(!byId.has('wolf'), 'токен, убранный во время игры, не должен вернуться');
  assert.equal(second.published.grid.cellPx, 80, 'правка сетки из черновика');
  assert.equal(second.published.mapUrl, '/uploads/vtt/a.png');
  // Живое состояние остаётся живым.
  assert.equal(second.published.drawings.length, 1, 'рисунки игроков не стираются публикацией');
  assert.equal(second.published.initiative.round, 3);
  assert.equal(second.published.music.playing, true);
  assert.equal(second.published.fog.enabled, true, 'туман, открытый во время игры, не откатывается');
  // Черновик после публикации совпадает с игрой по токенам и подготовке.
  assert.deepEqual(second.draft.tokens, second.published.tokens);
  assert.deepEqual(second.draft.fog, second.published.fog);
  assert.deepEqual(second.draft.publishBase.tokens, second.published.tokens);

  // Мастер удалил токен в черновике — после публикации его нет и в игре.
  const draft2 = JSON.parse(JSON.stringify(second.draft));
  draft2.tokens = draft2.tokens.filter((t) => t.id !== 'gob');
  const third = mergeForPublish(draft2, second.published);
  assert.ok(!third.published.tokens.some((t) => t.id === 'gob'));
  // Повторная публикация без изменений ничего не меняет.
  const again = mergeForPublish(third.draft, third.published);
  assert.deepEqual(again.published, third.published);
});

test('публикация старой сцены без снимка: токены игроков берутся из игры, остальное из черновика', () => {
  const draft = {
    mapUrl: '/uploads/vtt/new.png',
    tokens: [
      { id: 'hero', x: 10, y: 10, size: 48, label: 'Герой', ownerUserId: 'u1', hpCurrent: 12 },
      { id: 'gob', x: 77, y: 77, size: 44, label: 'Гоблин' }
    ]
  };
  const live = {
    mapUrl: '/uploads/vtt/old.png',
    tokens: [
      { id: 'hero', x: 400, y: 410, size: 48, label: 'Герой', ownerUserId: 'u1', hpCurrent: 3 },
      { id: 'gob', x: 50, y: 50, size: 44, label: 'Гоблин' },
      { id: 'pet', x: 5, y: 5, size: 30, label: 'Пёс' }
    ],
    drawings: [{ id: 'd1', kind: 'circle', x: 1, y: 1, r: 5 }]
  };
  const out = mergeForPublish(draft, live);
  const byId = new Map(out.published.tokens.map((t) => [t.id, t]));
  assert.equal(out.published.mapUrl, '/uploads/vtt/new.png');
  assert.deepEqual({ x: byId.get('hero').x, hp: byId.get('hero').hpCurrent }, { x: 400, hp: 3 });
  assert.equal(byId.get('gob').x, 77);
  assert.ok(byId.has('pet'), 'токен, которого нет в черновике, не должен пропасть');
  assert.equal(out.published.drawings.length, 1);
});
