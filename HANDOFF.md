# DND Backend Handoff

## 2026-12-30 — Новый боевой сервер

- Прежний сервер потерян вместе с базой и `uploads`. Новый: код в `/opt/dnd-backend` (пользователь `dndhub`, systemd `dnd-backend`, порт 4000 закрыт снаружи), PostgreSQL 16 на самом сервере (база `dnd_hub`, роль `dndhub`), nginx проксирует `/api`, `/uploads`, `/ws/`, `/health`; `client_max_body_size 25m`. `.env` создан на сервере (секреты сгенерированы там же), `NODE_ENV=production`, `JWT_ACCESS_EXPIRES_IN=365d`, `CORS_ORIGINS` — адреса сайта.
- Выкачен коммит `5ccee9d` (эта ветка): `npm ci`, `npm run migrate:up` (38 таблиц), `WIKI_ASSETS_DIR=/var/www/dnd/assets/wiki npm run wiki:import-reference`.
- Бэкапы — см. пометку в начале `docs/backup-setup.md`. SMTP не настроен.

---

## 2026-12-28 — Стол: 17 правок и доработок (ветка fix/table-bugs)

- **Сцены и токены.** `mergeScenePatch`: список токенов заменяется целиком только при `tokensMode: 'replace'`; иначе патч сливается по id, новые id дописываются (раньше патч с новым токеном затирал весь список — отсюда «пропадающие токены»). Правки сцены и публикация — в транзакции с блокировкой строки (`withLockedScene`). Публикация — трёхстороннее слияние со снимком `publishBase` (`mergeForPublish`, `mergeTokensForPublish`): ход игры (позиции и хиты токенов игроков, рисунки, линейка, инициатива, музыка — `PUBLISH_LIVE_KEYS`) сохраняется, правки черновика доходят до игроков. Новые поля токена: `hideNoteIcon`, `z` (слой), `lifeState` (''|none|dying|dead), `imgScale/imgX/imgY` (кадрирование); игроку вместо чужих хитов уходит только `lifeMark`. Игроку не уходят черновик, `publishBase`, заготовки сцен и заметки мастера.
- **Лента.** `rollDice` / `action` / `chat` принимают `characterId` → `payload.speaker { characterId, name }` (сервер проверяет: свой персонаж за этим столом, мастеру — любой). `action`: `followUp { kind, formula, formulaTwoHanded?, detail? }` (только если есть бросок попадания; формулы проверяются `dice.rollFormula`), `spellSlug` (только заклинания; буквы/цифры/`_`/`-`, включая кириллицу, ≤ 120). Удаление записи — мягкое: колонки `table_events.deleted_at / deleted_by` (миграция `1798487774993_table-events-soft-delete.js`, `down` проверен): мастер — любую, игрок — только своё сообщение чата (`deleteTableEvent`). Скрыть/показать запись игрокам — только мастер (`setTableEventHidden`: `is_private`, `payload.hiddenByGm`, `visibilityBeforeHide`).
- **WS.** Новые кадры: клиент→сервер `deleteEvent {eventId}`, `hideEvent {eventId, hidden}`, `measure {sceneId, points}`, `mapPing {x, y, sceneId}`; сервер→клиент `eventDeleted {id}`, `eventUpdated {item}`, `measure`, `charactersChanged` (`notifyTabletopCharacters`).
- **Файлы и портреты.** Мастер удаляет свой файл библиотеки и из другой своей игры (пока он там мастер; `deleteGameFile` → `affectedGameIds`). Мастер ставит и убирает портрет в листе персонажа игрока, приведённого за стол (`uploadGameCharacterPortrait` / `deleteGameCharacterPortrait`, права — `getEditableGameCharacterRow`).
- **Тесты.** `PGDATABASE=dnd_hub_test npm test` — 35/35. Тесты пишут в базу — запускать только на `dnd_hub_test`.
- **При выкате:** `npm run migrate:up` (одна новая миграция, только добавляет две колонки).
- **Мастер стола ≠ создатель игры (2026-12-30).** `src/modules/games/game-master.js`: `getGameMasterUserId(gameId, creatorId)` — участник с `member_role = 'gm'` (approved); мастера нет и создатель не записан игроком (старые игры) — создатель; создатель-игрок («ищу мастера») — `null`. `isGameMaster(auth, …)` — мастер или админ. На него переведены: сессии (`assertGameMaster`: создать, перенести, начать, завершить, отменить, присутствие; в списке присутствия нет мастера, а не создателя), анкета стола (`PATCH /api/games/:id` c `tableProfile` — только мастер; остальные поля игры — только создатель; неизменённая анкета в запросе создателя не считается правкой), оценки (`isMaster`, `contextRole`). Состав (заявки, исключение, роли) — по-прежнему создатель.
- **Черновик мастеру — поверх живой игры (2026-12-30).** `mapSceneRow` для мастера отдаёт `draftState = previewDraftForGm(draft, published)` (результат `mergeForPublish` без `publishBase`): ходы игроков видны в режиме черновика сразу. `mergeScenePatch` понимает `tokensRemove: [ids]`. В `patchSceneState` (мастер, `target: 'draft'`): токен, которого нет в черновике, но есть в живой сцене, при правке/удалении сначала копируется в черновик и в `publishBase.tokens`; если снимка нет — правка переносит токен в черновик, а удаление выполняется сразу в `published_state`. В базе `draft_state` по-прежнему хранит только заготовки мастера. Письма dev-режима: имя файла в `var/outbox` теперь `<timestamp>-<случайная добавка>-<тип>.html` (одновременные письма затирали друг друга). `npm test` — 41/41.
- **Смена роли участника:** `PATCH /api/game-memberships/:id/role { role: 'gm' | 'player' }` (`setMembershipRole`) — создатель игры или админ; только принятый участник; мастер один (прежний становится игроком, в транзакции с блокировкой состава); в игроки — только если есть свободное место (409 `No player slots available`); уведомление `game_role_changed` (`payload.role`) тем, чью роль поменяли. Тест `test/memberships-roles.test.js`. `npm test` — 38/38. Миграций нет.

---

## 2026-10-15 — Лист: использования, свои Сл спасброска и бонус атаки (ветка fix/sheet-uses)

- `normalizeSheet`: `uses[]` — до 30 записей `{ name ≤ 80, total 0–99, used ≤ total, reset ∈ short|long|none (иначе long) }`, не массив → 400; `spellcasting.saveDc` (null или 1–40) и `spellcasting.attackBonus` (null или −10…30) — null означает «считается сам»; `attacks[].damageType` ≤ 40 (всегда присутствует, пусто — ''). Миграций нет. `npm test` — 30/30.
- Прод: `JWT_ACCESS_EXPIRES_IN=365d` в `.env` (2026-10-15, было 7d; копия до правки `/root/dnd-backend.env.bak-20261015`).

---

## 2026-10-15 — Лист: варианты КД/скорости, мультикласс костей хитов, тип урона (ветка fix/sheet-fields)

- `normalizeSheet` (`character-sheet.js`): `combat.acVariants` и `combat.speedVariants` — до 6 записей `{ label ≤ 40, value }` (0–99 / 0–120, `normalizeVariants`); `combat.hitDiceTotal` 0–20 (0 — равно уровню); `combat.hitDiceExtra` — до 3 строк `{ die ∈ 1d4…1d20, total 0–20, used ≤ total }` (`normalizeHitDiceExtra`); `attacks[].damageType` ≤ 40; `weaponOverrides[name].damageType` ≤ 40 (запись хранится и без формул, если есть тип).
- Тест `test/character-sheet.test.js` расширен. `npm test` — 29/29. Миграций нет.

---

## 2026-10-10 — Перенос персонажа из Roll20 по PDF (ветка fix/roll20-import)

- `POST /api/profile/characters/import/roll20` (multipart, поле `file`, до 10 МБ, только вход): PDF листа «D&D 5E by Roll20», сохранённый из браузера («Печать → PDF»). Файл разбирается в памяти и не сохраняется; ответ `{ ok, character, report }` — черновик в формате API (лист прогнан через `normalizeSheet`) и список «проверьте» `[{ code, params }]`. Ошибки: 400 `NOT_PDF` / `FILE_TOO_LARGE` / `PDF_REQUIRED`, 422 `NOT_ROLL20_SHEET` / `PDF_UNREADABLE`.
- Разбор — `src/modules/profile/roll20-import.js` (зависимость `pdfjs-dist` 6.3.289, legacy-сборка, `isEvalSupported: false`, до 40 страниц и 20 с): полей формы в таком PDF нет, значения ищутся по подписям листа и их расположению, масштаб — по расстоянию «СПАСБРОСКИ» → «НАВЫКИ». Страницы: основная (шапка, характеристики, спасброски/навыки по порядку `SKILL_IDS`, КД/инициатива/скорость, хиты, кости хитов, атаки, кошелёк, снаряжение, личность, список особенностей), вторая (продолжение снаряжения/атак), заклинаний (по заголовкам кругов с ячейками), «Особенности и черты» (описания по колонкам). Владения — из чисел: значение − модификатор ≥ бонуса мастерства.
- Сверка со справочником — `roll20-import.service.js`: класс по названию / подклассу (`payload.sections.subclasses`) / началу обрезанного слова («Школа Некромантии Wi…» → «Волшебник (Школа Некромантии)»), уровень — из костей хитов, если строка класса обрезана; заклинания по рус./англ. названию (круг из справочника, повторы убираются); обрезанные названия атак дописываются по снаряжению, оружию (`Арбалет, лёгкий` ↔ `Лёгкий арбалет`) и заклинаниям; кампания — из заголовка PDF («… | Roll20»); мировоззрение — к списку листа.
- Тест: `test/roll20-import.test.js` на образце `test/fixtures/roll20-sheet.pdf`. `npm test` — 28/28. Миграций нет; при выкате нужен `npm install` (новая зависимость).

---

## 2026-10-10 — Общая библиотека, секретные действия, умения и снаряжение (ветка fix/library-sheet)

- `GET /api/tabletop/games/:gameId/files?scope=all` — мастеру: файлы этой игры и всё, что он загружал в других своих играх (`uploaded_by`), с `gameId`, `gameTitle`, `fromThisGame`. Удаление по-прежнему только файлов этой игры (чужой — 404). Без `scope` — как раньше.
- Действие (`action`, WS): принимает `visibility` (`all|gm|secret`, `private`), `isPrivate` — не `all`; `eventForViewer` у секретного действия для не-мастера убирает `total/detail/attempts` у каждого броска (`hidden: true`) — в рассылке и истории.
- Лист: `equipment[]` — `{ name, qty 1–9999, weight фунты|null }` (строки → количество 1, до 60); `features[]` — `{ name, source, roll, description, collapsed }` (до 60, не массив → 400); избранное вида `feature`. Копия на столе (`game-characters`) хранит названия, при синхронизации в шаблон количество и вес берутся у того же предмета.
- Тесты: `tabletop-events` (секретное действие), `character-sheet` (снаряжение, умения), `tabletop-files` (общая библиотека). `npm test` — 26/26. Миграций нет.

---

## 2026-10-10 — Лист игрока у мастера, избранное, время привязки (ветка fix/character-tab)

- `PUT /api/tabletop/games/:gameId/characters/:characterId/sheet` (`updateGameCharacterSheet`): мастер игры (или владелец) сохраняет лист персонажа, приведённого за этот стол; сохраняется шаблон игрока (`user_characters`), портрет не меняется. Общий путь сохранения — `profileService.updateCharacterRow(row, data)` (его же зовёт `updateCharacter` владельца). Другой игрок и мастер чужой игры — 403, персонаж не за этим столом — 404.
- `listGameCharacters` отдаёт `linkedAt` (`game_characters.created_at`) — вкладка «Персонаж» показывает игроку последнего приведённого.
- Лист: `favorites` — до 40 записей `{ type, key }` (`check|save` + характеристика, `skill` + id навыка, `initiative|hitdie|spellattack` без ключа, `weapon|attack|spell` + название), без повторов (`normalizeFavorites` в character-sheet.js).
- Тесты: `test/tabletop-character-sheet.test.js` (права, замена персонажа), `test/character-sheet.test.js` (избранное). `npm test` — 25/25. Миграций нет.

---

## 2026-10-10 — Токены: поворот и показ имени (ветка fix/tokens-3)

- `sanitizeToken`: `rotation` — целые градусы 0–359 по кругу (725 → 5, −90 → 270, мусор → 0), `showName` — только `true` даёт показ имени. Игрок-владелец может менять `rotation` своего токена (как x/y/size, кроме закреплённого); `showName` — только мастер. Миграций нет.
- Тест: `test/tabletop-scene-merge.test.js`. `npm test` — 23/23.

---

## 2026-10-09 — Лист персонажа: поля трёх страниц официального листа (ветка fix/character-sheet2)

- `normalizeSheet` (`src/modules/profile/character-sheet.js`) принимает и зажимает новые поля, миграций нет (jsonb `user_characters.sheet`): `combat.hitDiceUsed` (0–20), `combat.deathSaves {successes, failures}` (0–3); `proficienciesLanguages` (2000), `featuresTraits` (4000); `attacks[]` ({name, bonus, damage}, до 20, пустые строки отбрасываются, не массив → 400); `money {cp, sp, ep, gp, pp}`; `appearance {age, height, weight, eyes, skin, hair}` (по 60); `allies {text, orgName, symbol}`; `additionalFeatures`, `treasure` (4000); `spellcasting {className, ability ∈ int|wis|cha|''}`; `spellSlots {1..9: {total, used}}` (0–20, всегда все девять кругов); у заклинаний `level` 0–9 (нет — разбор из `type`: «заговор» → 0, первая цифра → круг) и `prepared`, лимит 120 записей.
- Тест: `test/character-sheet.test.js`. `npm test` — 22/22.

---

## 2026-10-08 — Видимость бросков: все / мастер / секрет (ветка fix/dice-menu)

- Кадр `rollDice` принимает `visibility`: `all` (всем), `gm` (мастеру и бросавшему; старое `private: true` = `gm`, теперь доступно и игрокам), `secret` (только мастеру). В `payload` события пишется `visibility`; `is_private` = не `all`.
- `eventForViewer(event, { isGm })`: секретный бросок не-мастеру (в том числе автору) отдаётся без `total/detail/attempts`, с `hidden: true` — применяется в рассылке WS (`broadcastEvent`) и в истории (`listTableEvents` для игрока, то есть и REST, и `events` при подписке).
- Тест: `test/tabletop-events.test.js` (шаги 2а/2б, история). `npm test` — 21/21.

---

## 2026-10-08 — Сцены: уникальные названия, переименование, дубликат, удаление (ветка fix/scenes)

- Название сцены уникально в игре (без учёта регистра и лишних пробелов): `POST …/scenes` и `POST …/scenes/:id/rename` отвечают 409 `SCENE_NAME_TAKEN`. Новая сцена встаёт в конец (`sort_order` = max+1).
- `POST …/scenes/:id/duplicate` — копия черновика и опубликованного (карта, сетка, токены, туман, рисунки, инициатива); линейка и воспроизведение музыки сбрасываются; имя «X (копия)», «X (копия 2)», копия копии не плодит скобки; копия не активна.
- `DELETE …/scenes/:id` — активную нельзя (409 `SCENE_ACTIVE`), единственную нельзя (409 `SCENE_LAST`). Все три — только мастер, после каждого `notifyTabletopGame`.
- Тест: `test/tabletop-scenes.test.js`. `npm test` — 21/21.

---

## 2026-10-07 — Рисунки на карте (ветка fix/drawing)

- `published_state.drawings[]` — кисть (`path`, points ≤ 600), `circle` (x, y, r), `rect` (x, y, w, h); `stroke`/`fill` — `#hex` или `none`, `width` 1–20; `userId` и `at` ставит сервер (`sanitizeDrawing`). Патч принимает только операции `drawings: { add: [...], remove: [ids], clear: true }` (`applyDrawingOps`): игрок добавляет свои и стирает только свои (в т. ч. `clear`), мастер — любые; лимит 300 рисунков на сцену (старые отбрасываются). Живут в опубликованной сцене у всех ролей, как линейка.
- Операция `update: [{ id, x, y, r, w, h, points }]` (ветка fix/drawing-move) — сдвиг и размер: меняется только геометрия, автор/цвета/время остаются; игрок — только свои.
- Тесты: `test/tabletop-scene-merge.test.js`. `npm test` — 20/20.

---

## 2026-10-07 — Токены: портрет персонажа, размер, закрепление (ветка fix/tokens-2)

- `listGameCharacters` отдаёт `portraitUrl` (uploads/portraits) — фронт ставит портрет картинкой токена при связывании и показывает его у токенов персонажей без своей картинки.
- `sanitizeToken`: `imageUrl` принимает и `/uploads/portraits/<имя>.(png|jpg|webp|gif)` (PORTRAIT_URL_RE), `size` зажимается 16…1600 px (не число → 48), `locked` — булево. Закреплённый токен (`locked`) — часть карты: в патче игрока его x/y/size игнорируются (мастер может всё).
- Тест: `test/tabletop-scene-merge.test.js`. `npm test` — 18/18.

---

## 2026-10-07 — Чат в ленте стола (ветка fix/tabletop-chat)

- Новый кадр WebSocket `chat` {text}: любой участник игры, текст до 1000 знаков (CHAT_MAX_LENGTH), переводы строк сохраняются, пустое → 400. `createChatEvent` пишет в `table_events` тип `chat` (payload {text}, не приватное), рассылается всем подписчикам как обычное событие; в REST-истории и при подписке отдаётся вместе с бросками. Миграций нет (у `type` нет ограничения в БД).
- Тест: `test/tabletop-events.test.js` (шаг 3б). `npm test` — 17/17.

---

## 2026-10-07 — Музыка стола и библиотека с видами файлов (ветка fix/tabletop-music)

- **Загрузка в библиотеку** — `POST /api/tabletop/games/:id/files` (multipart: `file` + `kind` = `map` | `image` | `audio`), только мастер. Пределы по виду: карта 12 МБ (png/jpeg/webp/gif), картинка токена 4 МБ, музыка 20 МБ (`audio/mpeg|mp3|ogg|wav`); коды ошибок `FILE_TOO_LARGE`, `INVALID_IMAGE_TYPE`, `INVALID_AUDIO_TYPE`. Старый `map-upload` остаётся обёрткой над `saveUploadedFile(…, 'map')`. Имя файла перекодируется из latin1 (multer) — русские названия больше не кракозябры. На проде nginx `client_max_body_size` нужно поднять до 25m.
- **Музыка в сцене** — `published_state.music` { url, fileId, name, playing, loop, offset (сек), startedAt, updatedAt }: пишет только мастер (`patchScene`, target published), `sanitizeMusic` проверяет url (`/uploads/vtt/*.mp3|ogg|wav`), а `startedAt` ставит сервер при каждом включении/перемотке; `offset` — позиция старта или паузы. В сборке стола появилось `serverNow` — клиент считает сдвиг часов и держит позицию.
- **Картинка токена** — `token.imageUrl` (только `/uploads/vtt/*` картинка, `sanitizeToken`). Удаление файла (`DELETE …/files/:id`) снимает его отовсюду: карта сцены, картинки токенов, музыка (`stripFileFromState`).
- Тест: `test/tabletop-files.test.js`. `npm test` — 17/17.

---

## 2026-10-07 — Броски из оружия и заклинаний, раздел вики «Инвентарь» (ветка fix/tabletop-rolls)

- **Раздел вики «Инвентарь»** — таблица `wiki_inventory` (миграция `1791380390899_wiki-inventory`), секция `inventory` в `wiki-reference.service.js` (entityType `inventory`, фильтров нет). Записи — 17 статей dnd.su из `/articles/inventory/` (оружие, доспехи и щиты, снаряжение, инструменты, яды, безделушки, артефакты, сокровищница…); сводная статья «Доспехи, Оружие, Снаряжение и Инструменты» пропущена как дубль. Источник — `assets/wiki/inventory/articles.json` фронта, его докачивает `fetch-dnd-su-meta.js inventory` (`--force` — перекачать всё); HTML статьи переводится в markdown своим разборщиком `src/scripts/dndsu-html.js` (заголовки, абзацы, списки, GFM-таблицы с объединёнными строками-категориями, вложенные карточки монстров, внутренние ссылки dnd.su). Импортёр: `normalizeInventoryRow`, в `payload.data` для «Оружия» — `weapons[]` (`damageFormula` «1d8», `damageType`, `propertyKeys` finesse/versatile/thrown/ammunition/…, `versatileFormula`, `range`, `ranged`, `martial`), для «Доспехов и щитов» — `armor[]` (`acBase`, `addsDex`, `dexMax`, `strength`, `stealthDisadvantage`). Парсеры — `wiki-parsers.js` (`parseWeaponTable`, `parseArmorTable`, `parseInventoryData`) работают по markdown, покрыты `wiki:selftest`.
- **Бросок заклинания** — `parseSpellData` добавляет `data.roll`: `kind` (damage/healing/other), `formula` («8d6», «1d4+1»), `damageType` (именительный падеж, как в статблоках dnd.su), `attack` (melee/ranged/spell — «атака заклинанием»), `save` (str…cha — «спасбросок Ловкости»), `addsAbilityModifier` («+ ваш модификатор базовой характеристики»), `perSlot` {formula, step} из «На больших уровнях», `cantripScaling` {5: «2d10», 11: …, 17: …}. Текст приводится к NFC — dnd.su отдаёт «ё» разложенной. Разобрано у 301 заклинания из 522; где формулировки нет, поле пустое (ничего не выдумывается).
- **Стол**: `ROLL_KINDS` + `healing` (бросок лечения в действии `spell`). Тесты: `test/wiki-reference.test.js` расширен проверками инвентаря и `roll`; `npm test` — 14/14.
- Выкат: миграция, затем `wiki:import-reference` с `WIKI_ASSETS_DIR=/var/www/dnd/assets/wiki` после выката фронта (там новый `inventory/articles.json`).

---

## 2026-10-06 — Вики, порция «Данные» (ветка fix/wiki-data)

- **Разбор данных dnd.su в поля** — `src/scripts/wiki-parsers.js`, вызывается импортёром. Результат в `payload.data` (детальная ручка отдаёт его как `item.data`): монстр — размер/тип/мировоззрение, КД, хиты и кость хитов, скорость по видам, шесть характеристик с модификаторами, спасброски, навыки, чувства, языки, опасность (`challenge`, `challengeValue`, `xp`), бонус мастерства, умения/действия/бонусные/реакции/легендарные (списки `{name, text}`), логово, описание; заклинание — `level` числом (заговор = 0), школа, время, дистанция, компоненты (В/С/М + материал), длительность, `concentration`, `ritual`, классы списком (TCE-варианты отдельно), «На больших уровнях» отдельно; предмет — тип/подтип, редкость (канонические слова), настройка, стоимость, коды книг; черта — требование; раса — размер и скорость; предыстория — навыки/инструменты/языки. `filters` (в списке — `stats`) хранит плоские значения для фильтров; старые ключи (`level`, `school`, `cast_time`, `classes` строкой) сохранены ради листа персонажа.
- **Чего нет в выгрузках — тянется с dnd.su** скриптом `src/scripts/fetch-dnd-su-meta.js` (докачивает, ничего не выдумывает): русские имена и книги монстров → `assets/wiki/bestiary/names-ru.json` фронта, признак «ритуал» и строка «уровень, школа» заклинаний → `assets/wiki/spells/meta-dnd-su.json`. Импортёр читает их из `WIKI_ASSETS_DIR`; на сервере в интернет не ходит. Заголовок страницы dnd.su — эталон названия (3 заклинания с «/» в имени исправлены по нему).
- **Поиск** — миграция `1791291533979_wiki-search-indexes`: `pg_trgm`, generated-колонка `search_vector` (russian, веса name > summary > content) и GIN-индексы по вектору и `lower(name)`/`lower(name_en)`. `GET /api/wiki/reference/:section/entities?q=` — порядок: точное название → начало → вхождение → текст (`sort=relevance`, по умолчанию при `q`); без `q` по умолчанию `name`. Новая ручка `GET /api/wiki/reference/search?q=&limit=` — по всем разделам сразу, с итогами по разделам.
- **Фильтры** — точное совпадение (а не ILIKE): `FILTER_FIELDS` в сервисе задаёт ключи раздела (`select` / `multi` для списков «бард, волшебник» / `boolean`), несколько значений через запятую. Сортировки по разделам: spells `level`, bestiary `challenge`, items `rarity`. `GET …/:section/filters` отдаёт только эти поля, значения упорядочены (уровень, опасность, редкость — по смыслу) + список `sorts`.
- Порция «Списки» (fix/wiki-lists): в `filters` бестиария добавлены `ac` и `hp` (КД и хиты для карточек списка) — требует переимпорта.
- Тесты: `test/wiki-reference.test.js` (пропускается без импортированной вики), `npm run wiki:selftest` расширен проверками парсеров. Выкат: миграция + `wiki:import-reference` с `WIKI_ASSETS_DIR=/var/www/dnd/assets/wiki` после выката фронта (там новые json).

---

## 2026-10-05 — Приватность списка участников игры (ветка fix/memberships-privacy)

- `GET /api/games/:id/memberships` теперь через `optionalAuth`, состав ответа зависит от спрашивающего: мастер (создатель) и админ — все заявки с текстами; остальные, включая гостей, — только подтверждённый состав без `message`/`characterConcept` плюс своя заявка в любом статусе. `summary` считается по всем строкам, как раньше.
- Клиенты, которым нужны pending-заявки, обязаны слать токен мастера (фронт: мастерская, страница игры; карточка каталога шлёт токен ради своей заявки).
- Тест: `test/memberships-privacy.test.js`. `npm test` — 6/6.

---

## 2026-09-16 — Трек T6 «Игровой стол» (волна 2, ветка track/t6)

- **Лог событий стола:** таблица `table_events` (миграция `1789515229826`, id — bigserial для пагинации `?before=` и докачки `?after=`), привязка к live-сессии `game_sessions`, `is_private` для приватных бросков мастера. REST `GET /api/tabletop/games/:id/events`.
- **WS-протокол** (`tabletop.ws.js`): авторизация только auth-кадром (5 с, `?token=` удалён — T6.5); новые типы `rollDice` (формула пересчитывается сервером — `src/modules/tabletop/dice.js`, crypto.randomInt; режим advantage/disadvantage) и `action` (attack/spell/ability, структура PRD §5.4.6, `payload.character` — имя персонажа для ленты); при `subscribe` — последние 100 событий; события присутствия `playerDisconnected`/`playerReconnected` при обрыве/возврате (T6.6).
- **Консолидация T6.4:** роуты/сервис legacy `tabletop_rooms` удалены, `DROP TABLE` миграцией `1789559695575` (down восстанавливает структуру из 000017+000024).
- Тесты: `test/tabletop-events.test.js` (двухклиентская рассылка ≤1 с, приватность, действия, обрыв/возврат, история; auth-кадр). `npm test` — 5/5.
- Не тронуто по договорённости с треком T5: таблица `game_characters` и ручки `/api/tabletop/games/:id/characters`.

---

## 2026-09-16 — Трек T8 «Сообщество и доверие» (ветка track/t8)

- **T8.1** Оценки привязаны к сессии: `user_reputation_ratings.session_id` (миграция `1789515320000`), уникальность (author, target, session). `POST /api/profile/rating` требует `sessionId` завершённой сессии, где участвовали оба; роль контекста выводится сервером (мастер → gm); повтор → 409. `GET /api/profile/rating/session/:id` — участники для экрана «Оцените игру». Легаси-оценки без session_id остаются в среднем балле.
- **T8.2** `session_attendance` (миграция `1789515330000`): `GET/PUT /api/sessions/:id/attendance` — отмечает мастер после finish; в `GET /api/profile/rating` добавлен блок `attendance {present, total}`.
- **T8.3** Кик и жалобы (миграция `1789515340000`): статус `kicked` у memberships (повторная заявка → 403), `PATCH /api/game-memberships/:id/kick`; модуль `reports` (`POST /api/reports` — участник той же игры, включая мастера; кикнутый может жаловаться), модуль `admin-reports` (`GET /api/admin/reports`, `PATCH .../resolve|dismiss` + admin-audit); всем админам уведомление `report_created`.
- **T8.4** Передача игры (миграция `1789515350000`): `game_transfer_requests`, эндпойнты на `/api/games/:id/transfer-request` (create/get/approve/decline/complete). Complete — любым участником после `TRANSFER_TIMEOUT_DAYS` (из `.env`, дефолт 7, есть в `env.js`); раньше срока → 403 с датой. Передача: creator_id → кандидат, кандидат GM, старый мастер — участник; сессии/персонажи не трогаются.
- **T8.5** Новые типы уведомлений: `game_kicked`, `report_created`, `transfer_requested`, `transfer_declined`, `transfer_completed`, `session_finished_rate` (рассылается участникам при finish сессии).
- Проверки: `npm test` 3/3, e2e фронта 11/11 (включая новый `trust-smoke`).

*(ниже — исторический handoff первых итераций, во многом устарел)*


## Project State

- Project path: `c:\projects\dnd-backend`
- Stack: Node.js, Express, PostgreSQL, `pg`, `node-pg-migrate`
- Module system: CommonJS
- Git status: this folder is **not** a git repository (`.git` is missing)

## What Was Done

### 1. Minimal backend skeleton

Created the basic backend structure and startup files:

- `src/config/env.js`
- `src/app.js`
- `src/server.js`
- `.env`
- `.env.example`

Current backend startup:

- dev: `npm run dev`
- start: `npm start`

### 2. PostgreSQL connection setup

Added PostgreSQL connection via `pg`:

- `src/db/pool.js`

Current pool uses explicit config fields:

- `host`
- `port`
- `database`
- `user`
- `password`

Values come from `src/config/env.js`.

### 3. Migrations

Created initial migration:

- `migrations/000001_create_users.js`

Migration does:

- creates extension `pgcrypto`
- creates table `users`
- adds role check constraint

Important migration fixes made during the session:

- removed `migrations/package.json`
- migrated file format to CommonJS (`exports.up`, `exports.down`)
- configured `node-pg-migrate` to use explicit DB config from `migration-config.json`

### 4. Docker Compose for PostgreSQL

Created:

- `docker-compose.yml`
- `migration-config.json`

Docker/Postgres details:

- image: `postgres:16`
- container: `dnd-postgres`
- external port: `55432`
- internal port: `5432`

### 5. Auth module

Created minimal auth module:

- `src/modules/auth/auth.routes.js`
- `src/modules/auth/auth.controller.js`
- `src/modules/auth/auth.service.js`

Connected auth routes in:

- `src/app.js`

## Current API Endpoints

### Health

- `GET /health`

Response:

```json
{
  "ok": true,
  "service": "dnd-backend",
  "env": "development"
}
```

### Register

- `POST /api/auth/register`

Input:

```json
{
  "email": "user@example.com",
  "password": "123456",
  "displayName": "User Name",
  "role": "player"
}
```

Rules:

- required: `email`, `password`, `displayName`, `role`
- email is normalized with `trim().toLowerCase()`
- allowed roles: `player`, `gm`
- duplicate email returns `409`
- password is hashed with `bcrypt`

Success response:

```json
{
  "ok": true,
  "user": {
    "id": "...",
    "email": "...",
    "displayName": "...",
    "role": "...",
    "language": "ru"
  }
}
```

### Login

- `POST /api/auth/login`

Input:

```json
{
  "email": "user@example.com",
  "password": "123456"
}
```

Rules:

- required: `email`, `password`
- email is normalized with `trim().toLowerCase()`
- user is loaded by email
- password is checked with `bcrypt.compare`
- wrong email or password returns `401`
- error message is unified: `Invalid email or password`

Success response:

```json
{
  "ok": true,
  "user": {
    "id": "...",
    "email": "...",
    "displayName": "...",
    "role": "...",
    "language": "ru"
  }
}
```

## Current Important Files

- `package.json`
- `.env`
- `.env.example`
- `migration-config.json`
- `docker-compose.yml`
- `src/config/env.js`
- `src/db/pool.js`
- `src/app.js`
- `src/server.js`
- `src/modules/auth/auth.routes.js`
- `src/modules/auth/auth.controller.js`
- `src/modules/auth/auth.service.js`
- `migrations/000001_create_users.js`

## Current Environment / DB Config

Expected local values:

- `PORT=4000`
- `PGHOST=localhost`
- `PGPORT=55432`
- `PGDATABASE=dnd_hub`
- `PGUSER=postgres`
- `PGPASSWORD=postgres`

Migration config is duplicated explicitly in:

- `migration-config.json`

## Commands That Should Work

Start backend:

```bash
npm run dev
```

Start docker postgres:

```bash
docker compose up -d
```

Run migrations:

```bash
npm run migrate:up
```

Rollback latest migration:

```bash
npm run migrate:down
```

## Known Results From This Session

- `npm run migrate:up` was fixed and successfully completed after:
  - moving to explicit migration config
  - removing `migrations/package.json`
  - converting migration file to CommonJS
- `users` table is already created
- backend auth endpoints were added
- frontend UI was **not implemented**, because no frontend/static files were found in this workspace
- commit/push was **not done**, because `c:\projects\dnd-backend` is not a git repo

## Files Created Or Changed During Session

Created:

- `.env`
- `.env.example`
- `docker-compose.yml`
- `migration-config.json`
- `src/config/env.js`
- `src/app.js`
- `src/server.js`
- `src/db/pool.js`
- `src/modules/auth/auth.routes.js`
- `src/modules/auth/auth.controller.js`
- `src/modules/auth/auth.service.js`
- `migrations/000001_create_users.js`

Deleted:

- `migrations/package.json`

Updated multiple times during debugging:

- `package.json`
- `.env`
- `.env.example`
- `src/config/env.js`
- `migrations/000001_create_users.js`

## Recommended Next Steps

1. Add JWT-based auth issuance on successful login.
2. Add refresh token strategy and secure cookie flow.
3. Add request validation helpers to avoid repeating controller/service checks.
4. Add auth-related tests for register and login.
5. Add frontend registration/login page in the actual frontend project or serve a temporary static page from backend if desired.
6. Initialize git in this folder or move the project into the real repository before committing.

## Quick Resume Prompt

If continuing in a new session, use something like:

> Read `HANDOFF.md` in `c:\projects\dnd-backend` and continue from the current backend state. The backend already has register/login, Docker Postgres on port 55432, migrations working, and no git repo is initialized in this folder.


## 2026-09-16 — Track T3 «Аккаунт» (ветка track/t3)

- **Почта (T3.1):** `src/mail/mailer.js` (nodemailer) + `src/mail/templates.js` (русские шаблоны: подтверждение почты, сброс пароля). Без SMTP-переменных в `.env` — dev-режим: письмо пишется файлом в `var/outbox/<timestamp>-<тип>.html` (в `.gitignore`) + строка `[mail]` в лог. Значения-заглушки из `.env.example` считаются «не настроено». Инструкция для пользователя: `docs/email-setup.md`.
- **Подтверждение email (T3.2):** миграция `1789515492365_account-email-confirmation` — `users.email_confirmed_at` (существующие пользователи backfill'ом подтверждены) + таблица `auth_action_tokens` (SHA-256-хэш токена, тип `confirm_email`/`password_reset`, срок, `used_at`). Эндпоинты: `POST /api/auth/confirm-email`, `POST /api/auth/resend-confirmation` (лимит 3/час), `GET /api/auth/me`. Middleware `requireConfirmedEmail` стоит на `POST /api/games` и `POST /api/profile/rating` (403 c `code: EMAIL_NOT_CONFIRMED`).
- **Восстановление пароля (T3.3):** `POST /api/auth/forgot-password` (всегда 200, существование email не раскрывается, тихий лимит 3/час), `POST /api/auth/reset-password` (токен одноразовый, срок 1 час, отзыв ВСЕХ сессий).
- **OAuth (T3.4):** `auth.oauth.service|controller` — `GET /api/auth/providers`, `GET /api/auth/oauth/:provider`, `GET /api/auth/oauth/:provider/callback`. Google (code flow) и VK ID (OAuth 2.1 + PKCE S256) прямыми fetch-запросами без SDK; state в httpOnly-cookie против CSRF; связка по email или создание аккаунта с `email_confirmed_at = now()`. Провайдер включается ключами в `.env` (`GOOGLE_CLIENT_ID/SECRET`, `VKID_CLIENT_ID/SECRET`, `OAUTH_CALLBACK_BASE`) — см. `docs/oauth-setup.md`. Ключей нет — `/providers` пуст, кнопок на фронте нет.
- **Сессии и аватары (T3.5):** `POST /api/auth/logout` отзывает текущую сессию. `POST /api/profile/me/avatar` (multer, `uploads/avatars`, 2 МБ, только изображения; старый файл удаляется), статика `/uploads/avatars`, в базе относительный путь. `PATCH /api/profile/me` без поля `avatar` аватар не трогает; `avatar: null` удаляет (и файл тоже).
- ⚠️ Для прода: nginx должен раздавать/проксировать `/uploads` на бэкенд, иначе файловые аватары не видны.
- Тесты: `npm test` 3/3; e2e фронта `account-smoke.spec.js` покрывает весь цикл (читает письма из `var/outbox`).

---

## 2026-09-16 — Track T5 «Персонажи» (ветка track/t5, волна 2)

- `user_characters`: лист персонажа теперь в `sheet` jsonb (+`portrait_path`),
  `notes` — обычные заметки; миграция `1789515327878` переносит старый JSON
  из notes (портрет-dataURL → `sheet.legacyPortrait`); чтение старого формата
  v1 из notes поддерживается на лету (`src/modules/profile/character-sheet.js`).
- Портреты — файлы в `uploads/portraits` (`POST/DELETE /api/profile/characters/:id/portrait`,
  multer 2МБ, статика `/uploads/portraits`); легаси data-URL конвертируется в
  файл при сохранении листа. `DELETE /api/profile/characters/:id` — удаление
  с каскадом привязок.
- `express.json` глобально 1mb; локальные исключения 12mb (`/api/community`,
  вложения-dataURL — убрать в T8) и 4mb (`/api/profile/me`, аватар — убрать в T3.5).
- Модуль `game-characters` (T5.4): `game_characters.state` jsonb (hp, hpMax,
  tempHp, level, inventory, notes) + `created_from_sheet` — независимая копия
  на стол; `POST /api/games/:gameId/characters/:characterId/link`,
  `GET|PATCH /api/games/:gameId/my-character`, `POST .../sync-to-template`.
  Ручки `/api/tabletop/games/:id/characters` не тронуты; их привязки без
  state дополняются лениво.
- Импортёр вики: `payload.meta` у классов (кость хитов, формулы хитов,
  владения, спасброски, навыки, стартовое снаряжение) — источник данных для
  листа и мастера создания на фронте. `payload.sections` не менялся.
- Метрики (T5.7): таблица `metrics_events`, событие `storage_limit_approach`
  при >80% лимита `STORAGE_LIMIT_MB` (.env, дефолт 100 МБ) — считает аватар +
  портреты + карты сцен мастера; дедуп 24 часа.

