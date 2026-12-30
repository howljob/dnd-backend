const tabletopService = require('./tabletop.service');
const { notifyTabletopGame, notifyTabletopCharacters } = require('./tabletop.ws');

function handleError(res, error) {
  if ([400, 401, 403, 404, 409].includes(error.statusCode)) {
    return res.status(error.statusCode).json({
      ok: false,
      message: error.message,
      ...(error.code ? { code: error.code } : {})
    });
  }

  // eslint-disable-next-line no-console
  console.error(error);
  return res.status(500).json({
    ok: false,
    message: 'Internal server error'
  });
}

async function getGameBundle(req, res) {
  try {
    const data = await tabletopService.getTabletopBundle(req.auth, req.params.gameId);
    return res.status(200).json({
      ok: true,
      data
    });
  } catch (error) {
    return handleError(res, error);
  }
}

async function postScene(req, res) {
  try {
    const scene = await tabletopService.createScene(req.auth, req.params.gameId, req.body);
    await notifyTabletopGame(req.params.gameId);
    return res.status(201).json({
      ok: true,
      scene
    });
  } catch (error) {
    return handleError(res, error);
  }
}

async function patchScene(req, res) {
  try {
    const scene = await tabletopService.patchSceneState(
      req.auth,
      req.params.gameId,
      req.params.sceneId,
      req.body
    );
    await notifyTabletopGame(req.params.gameId);
    return res.status(200).json({
      ok: true,
      scene
    });
  } catch (error) {
    return handleError(res, error);
  }
}

async function publishScene(req, res) {
  try {
    const scene = await tabletopService.publishScene(
      req.auth,
      req.params.gameId,
      req.params.sceneId
    );
    await notifyTabletopGame(req.params.gameId);
    return res.status(200).json({
      ok: true,
      scene
    });
  } catch (error) {
    return handleError(res, error);
  }
}

async function renameScene(req, res) {
  try {
    const scene = await tabletopService.renameScene(req.auth, req.params.gameId, req.params.sceneId, req.body);
    await notifyTabletopGame(req.params.gameId);
    return res.status(200).json({ ok: true, scene });
  } catch (error) {
    return handleError(res, error);
  }
}

async function deleteScene(req, res) {
  try {
    const result = await tabletopService.deleteScene(req.auth, req.params.gameId, req.params.sceneId);
    await notifyTabletopGame(req.params.gameId);
    return res.status(200).json({ ok: true, ...result });
  } catch (error) {
    return handleError(res, error);
  }
}

async function duplicateScene(req, res) {
  try {
    const scene = await tabletopService.duplicateScene(req.auth, req.params.gameId, req.params.sceneId);
    await notifyTabletopGame(req.params.gameId);
    return res.status(201).json({ ok: true, scene });
  } catch (error) {
    return handleError(res, error);
  }
}

async function setActiveScene(req, res) {
  try {
    const scene = await tabletopService.setActiveScene(
      req.auth,
      req.params.gameId,
      req.params.sceneId
    );
    await notifyTabletopGame(req.params.gameId);
    return res.status(200).json({
      ok: true,
      scene
    });
  } catch (error) {
    return handleError(res, error);
  }
}

async function uploadMap(req, res) {
  try {
    const file = req.file;
    const result = await tabletopService.saveUploadedMap(
      req.auth,
      req.params.gameId,
      file
        ? {
          buffer: file.buffer,
          mimetype: file.mimetype,
          size: file.size,
          originalname: file.originalname
        }
        : null
    );
    return res.status(201).json({
      ok: true,
      ...result
    });
  } catch (error) {
    return handleError(res, error);
  }
}

async function listGameEvents(req, res) {
  try {
    const items = await tabletopService.listTableEvents(req.auth, req.params.gameId, req.query);
    return res.status(200).json({
      ok: true,
      items
    });
  } catch (error) {
    return handleError(res, error);
  }
}

/** Загрузка в библиотеку игры: карта, картинка токена или музыка (вид — поле kind). */
async function uploadFile(req, res) {
  try {
    const file = req.file;
    const kind = (req.body && req.body.kind) || req.query.kind || 'map';
    const result = await tabletopService.saveUploadedFile(
      req.auth,
      req.params.gameId,
      file
        ? {
          buffer: file.buffer,
          mimetype: file.mimetype,
          size: file.size,
          originalname: file.originalname
        }
        : null,
      kind
    );
    return res.status(201).json({ ok: true, ...result });
  } catch (error) {
    return handleError(res, error);
  }
}

async function listGameFiles(req, res) {
  try {
    const items = await tabletopService.listGameFiles(req.auth, req.params.gameId, { scope: req.query.scope });
    return res.status(200).json({ ok: true, items });
  } catch (error) {
    return handleError(res, error);
  }
}

async function deleteGameFile(req, res) {
  try {
    const { affectedGameIds = [], ...result } = await tabletopService.deleteGameFile(req.auth, req.params.gameId, req.params.fileId);
    // Файл мог стоять в сценах других игр мастера — их столы тоже получают обновление.
    const gameIds = new Set([req.params.gameId, ...affectedGameIds]);
    await Promise.all(Array.from(gameIds).map((id) => notifyTabletopGame(id)));
    return res.status(200).json({ ok: true, ...result });
  } catch (error) {
    return handleError(res, error);
  }
}

async function getGameCharacterSheet(req, res) {
  try {
    const item = await tabletopService.getGameCharacterSheet(
      req.auth,
      req.params.gameId,
      req.params.characterId
    );
    return res.status(200).json({
      ok: true,
      item
    });
  } catch (error) {
    return handleError(res, error);
  }
}

async function uploadGameCharacterPortrait(req, res) {
  try {
    const item = await tabletopService.uploadGameCharacterPortrait(
      req.auth,
      req.params.gameId,
      req.params.characterId,
      req.file
    );
    // Портрет виден на токене и в списке персонажей стола — всем за столом уходит обновление.
    await notifyTabletopGame(req.params.gameId);
    notifyTabletopCharacters(req.params.gameId);
    return res.status(200).json({ ok: true, item });
  } catch (error) {
    return handleError(res, error);
  }
}

async function deleteGameCharacterPortrait(req, res) {
  try {
    const item = await tabletopService.deleteGameCharacterPortrait(
      req.auth,
      req.params.gameId,
      req.params.characterId
    );
    await notifyTabletopGame(req.params.gameId);
    notifyTabletopCharacters(req.params.gameId);
    return res.status(200).json({ ok: true, item });
  } catch (error) {
    return handleError(res, error);
  }
}

async function listGameCharacters(req, res) {
  try {
    const items = await tabletopService.listGameCharacters(req.auth, req.params.gameId);
    return res.status(200).json({
      ok: true,
      items
    });
  } catch (error) {
    return handleError(res, error);
  }
}

async function addGameCharacter(req, res) {
  try {
    const row = await tabletopService.addGameCharacter(req.auth, req.params.gameId, req.body);
    notifyTabletopCharacters(req.params.gameId);
    return res.status(201).json({
      ok: true,
      link: row
    });
  } catch (error) {
    return handleError(res, error);
  }
}

async function updateGameCharacterSheet(req, res) {
  try {
    const item = await tabletopService.updateGameCharacterSheet(
      req.auth,
      req.params.gameId,
      req.params.characterId,
      req.body
    );
    return res.status(200).json({
      ok: true,
      item
    });
  } catch (error) {
    return handleError(res, error);
  }
}

async function removeGameCharacter(req, res) {
  try {
    const result = await tabletopService.removeGameCharacter(
      req.auth,
      req.params.gameId,
      req.params.linkId
    );
    notifyTabletopCharacters(req.params.gameId);
    return res.status(200).json({
      ok: true,
      ...result
    });
  } catch (error) {
    return handleError(res, error);
  }
}

module.exports = {
  getGameBundle,
  postScene,
  patchScene,
  publishScene,
  renameScene,
  deleteScene,
  duplicateScene,
  setActiveScene,
  uploadMap,
  listGameEvents,
  uploadFile,
  listGameFiles,
  deleteGameFile,
  uploadGameCharacterPortrait,
  deleteGameCharacterPortrait,
  getGameCharacterSheet,
  updateGameCharacterSheet,
  listGameCharacters,
  addGameCharacter,
  removeGameCharacter
};
