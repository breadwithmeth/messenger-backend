import { Router } from 'express';
import { authMiddleware } from '../middlewares/authMiddleware.js';
import { requireRole } from '../middlewares/requireRole.js';
import {
  createQuickReply,
  deleteQuickReply,
  getSettings,
  listQuickReplies,
  updateQuickReply,
  updateSettings,
} from '../controllers/settingsController.js';

const router = Router();
const managers = requireRole(['admin', 'manager']);

router.use(authMiddleware);

router.get('/', getSettings);
router.put('/', managers, updateSettings);

router.get('/quick-replies', listQuickReplies);
router.post('/quick-replies', managers, createQuickReply);
router.put('/quick-replies/:id', managers, updateQuickReply);
router.delete('/quick-replies/:id', managers, deleteQuickReply);

export default router;
