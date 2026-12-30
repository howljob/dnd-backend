const express = require('express');
const membershipsController = require('./memberships.controller');
const { requireAuth, optionalAuth } = require('../../middleware/auth.middleware');

const gameMembershipsRouter = express.Router();
const membershipActionsRouter = express.Router();

// Список открыт всем, но состав ответа зависит от того, кто спрашивает (см. сервис).
gameMembershipsRouter.get('/:id/memberships', optionalAuth, membershipsController.listMemberships);
gameMembershipsRouter.post('/:id/join', requireAuth, membershipsController.joinGame);

membershipActionsRouter.patch('/:id/approve', requireAuth, membershipsController.approveMembership);
membershipActionsRouter.patch('/:id/reject', requireAuth, membershipsController.rejectMembership);
membershipActionsRouter.patch('/:id/cancel', requireAuth, membershipsController.cancelMembership);
// T8.3: мастер исключает участника из игры.
membershipActionsRouter.patch('/:id/kick', requireAuth, membershipsController.kickMembership);
// Создатель игры назначает участника мастером стола или возвращает в игроки.
membershipActionsRouter.patch('/:id/role', requireAuth, membershipsController.setMembershipRole);

module.exports = {
  gameMembershipsRouter,
  membershipActionsRouter
};
