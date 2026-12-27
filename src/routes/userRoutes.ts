import { Router } from 'express';
import { createUser, getUsersByOrganization, getMe, updateUser } from '../controllers/userController.js';
import { authMiddleware } from '../middlewares/authMiddleware.js';
import { requireRole } from '../middlewares/requireRole.js';

const router = Router();

// Применяем middleware для всех маршрутов в этом файле
router.use(authMiddleware);

// Маршрут для создания нового пользователя (оператора)
// POST /api/users
router.post('/', requireRole(['admin', 'manager']), createUser);

// PATCH /api/users/:id — имя, роль, доступ, пароль
router.patch('/:id', requireRole(['admin', 'manager']), updateUser);

// Новый маршрут для получения списка пользователей
// GET /api/users
router.get('/all', getUsersByOrganization);

// Новый маршрут для получения информации о текущем пользователе
// GET /api/users/me
router.get('/me', getMe);

export default router;
