// // src/routes/chatRoutes.ts
import { Router } from 'express';
import {  listChats,getChatMessages, getChatComments, addChatComment, setChatHr } from '../controllers/chatController.js';
import { getChatSummary } from '../controllers/chatSummaryController.js';
import { authMiddleware } from '../middlewares/authMiddleware.js';

const router = Router();

router.use(authMiddleware);

router.get('/', listChats);
router.get('/summary', getChatSummary);
router.patch('/:chatId/hr', setChatHr);
router.get('/:chatId/comments', getChatComments);
router.post('/:chatId/comments', addChatComment);
router.get('/:chatId/messages', getChatMessages); // Получить сообщения из конкретного чата

export default router;
