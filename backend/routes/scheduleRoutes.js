const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../middleware/auth');
const ctrl = require('../controllers/scheduleController');

router.get('/', authenticateToken, ctrl.getSchedules);
router.post('/', authenticateToken, ctrl.createSchedule);
router.post('/sync-today', authenticateToken, ctrl.syncTodaySchedules);
router.patch('/:id', authenticateToken, ctrl.updateSchedule);
router.delete('/:id', authenticateToken, ctrl.deleteSchedule);
router.post('/:id/restart', authenticateToken, ctrl.restartSchedule);
router.post('/:id/pause', authenticateToken, ctrl.pauseSchedule);

module.exports = router;
