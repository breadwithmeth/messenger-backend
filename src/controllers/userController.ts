import '../config/logging.js';
import { Request, Response } from 'express';
import bcrypt from 'bcrypt';
import { AuthRequest } from '../middlewares/authMiddleware.js'; // Импортируем AuthRequest
import { normalizeAppRole } from '../auth/roleUtils.js';
import prisma from '../config/prisma.js';

const MIN_PASSWORD = 8;
const ONLINE_WINDOW_MS = 5 * 60 * 1000;

const PUBLIC_FIELDS = {
  id: true,
  email: true,
  name: true,
  role: true,
  isHr: true,
  isActive: true,
  lastSeenAt: true,
  createdAt: true,
} as const;

async function isAdmin(userId?: number): Promise<boolean> {
  if (!userId) return false;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
  return normalizeAppRole(user?.role) === 'admin';
}

/**
 * Создание нового пользователя (оператора или администратора).
 * ID организации берется из токена аутентифицированного пользователя.
 */
export const createUser = async (req: AuthRequest, res: Response) => { // Используем AuthRequest
  const { email, password, name, role, isHr } = req.body;
  
  // Получаем ID организации из объекта user, добавленного authMiddleware
  const organizationId = req.user?.organizationId;

  // Валидация обязательных полей
  if (!email || !password || !name) {
    return res.status(400).json({ error: 'Email, password, and name are required' });
  }

  // Проверка, что organizationId доступен
  if (!organizationId) {
    return res.status(401).json({ error: 'Could not determine user organization. Invalid token.' });
  }

  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    return res.status(400).json({ error: `Пароль: не меньше ${MIN_PASSWORD} знаков` });
  }

  try {
    // 1. Проверяем, существует ли организация (дополнительная проверка)
    const organization = await prisma.organization.findUnique({
      where: { id: organizationId },
    });

    if (!organization) {
      return res.status(404).json({ error: 'Organization not found' });
    }

    // 2. Хешируем пароль
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    // 3. Создаем пользователя в базе данных с ID организации создателя
    const normalizedRole = normalizeAppRole(typeof role === 'string' ? role : undefined) || 'employee';
    const requestedIsHr = isHr === true;

    if (requestedIsHr) {
      if (!req.user?.userId) {
        return res.status(401).json({ error: 'Could not determine current user.' });
      }

      const creator = await prisma.user.findFirst({
        where: {
          id: req.user.userId,
          organizationId,
        },
        select: {
          isHr: true,
          role: true,
        },
      });
      const creatorRole = normalizeAppRole(creator?.role);

      if (!creator?.isHr && creatorRole !== 'admin') {
        return res.status(403).json({ error: 'Only HR users or admins can grant HR access' });
      }
    }

    if (normalizedRole === 'admin' && !(await isAdmin(req.user?.userId))) {
      return res.status(403).json({ error: 'Назначить администратора может только администратор' });
    }

    const newUser = await prisma.user.create({
      data: {
        email,
        passwordHash,
        name,
        organizationId: organizationId, // Используем ID из токена
        role: normalizedRole,
        isHr: requestedIsHr,
      },
    });

    // 4. Убираем хеш пароля из ответа для безопасности
    const { passwordHash: _, ...userWithoutPassword } = newUser;

    res.status(201).json(userWithoutPassword);
  } catch (error: any) {
    // Обработка ошибки, если пользователь с таким email уже существует
    if (error.code === 'P2002' && error.meta?.target?.includes('email')) {
      return res.status(409).json({ error: 'Сотрудник с таким email уже есть' });
    }
    console.error('Error creating user:', error);
    res.status(500).json({ error: 'Internal server error while creating user' });
  }
};

// Получение списка пользователей (операторов) для организации текущего пользователя
export const getUsersByOrganization = async (req: Request, res: Response) => {
  try {
    // --- ИСПРАВЛЕНО: Получаем organizationId из req.user, а не из res.locals.user ---
    const { organizationId } = (req as any).user;

    if (!organizationId) {
      return res.status(400).json({ message: 'Organization ID не найден в токене' });
    }

    const users = await prisma.user.findMany({
      where: { organizationId },
      select: {
        ...PUBLIC_FIELDS,
        _count: { select: { assignedChats: { where: { status: { notIn: ['closed', 'resolved'] } } } } },
      },
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
    });

    const onlineSince = Date.now() - ONLINE_WINDOW_MS;
    res.status(200).json(
      users.map(({ _count, ...user }) => ({
        ...user,
        role: normalizeAppRole(user.role) ?? 'employee',
        openChats: _count.assignedChats,
        isOnline: user.isActive && (user.lastSeenAt?.getTime() ?? 0) > onlineSince,
      }))
    );
  } catch (error) {
    console.error('Ошибка при получении пользователей по организации:', error);
    res.status(500).json({ message: 'Внутренняя ошибка сервера' });
  }
};

// --- НОВЫЙ МЕТОД ---
// Получение информации о текущем пользователе (себе)
export const getMe = async (req: Request, res: Response) => {
  try {
    const { userId } = (req as any).user;

    if (!userId) {
      return res.status(400).json({ message: 'User ID не найден в токене' });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        isHr: true,
        organizationId: true,
        createdAt: true,
      },
    });

    if (!user) {
      return res.status(404).json({ message: 'Пользователь не найден' });
    }

    res.status(200).json(user);
  } catch (error) {
    console.error('Ошибка при получении данных пользователя:', error);
    res.status(500).json({ message: 'Внутренняя ошибка сервера' });
  }
};

/**
 * Изменить сотрудника. PATCH /api/users/:id
 * Менеджер управляет сотрудниками, администраторов меняет только администратор.
 */
export const updateUser = async (req: AuthRequest, res: Response) => {
  const organizationId = req.user?.organizationId;
  const currentUserId = req.user?.userId;
  const id = Number(req.params.id);
  const { name, role, isHr, isActive, password } = req.body ?? {};

  if (!organizationId || !currentUserId) return res.status(401).json({ error: 'Нет доступа' });
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Некорректный сотрудник' });

  try {
    const target = await prisma.user.findFirst({ where: { id, organizationId } });
    if (!target) return res.status(404).json({ error: 'Сотрудник не найден' });

    const currentIsAdmin = await isAdmin(currentUserId);
    const targetRole = normalizeAppRole(target.role);
    const nextRole = role === undefined ? undefined : normalizeAppRole(String(role));

    if (role !== undefined && !nextRole) return res.status(400).json({ error: 'Неизвестная роль' });
    if (!currentIsAdmin && (targetRole === 'admin' || nextRole === 'admin')) {
      return res.status(403).json({ error: 'Управлять администраторами может только администратор' });
    }
    if (!currentIsAdmin && isHr !== undefined && isHr !== target.isHr) {
      return res.status(403).json({ error: 'Доступ к HR-чатам выдаёт администратор' });
    }
    if (id === currentUserId && (isActive === false || (nextRole && nextRole !== targetRole))) {
      return res.status(400).json({ error: 'Нельзя отключить себя или изменить собственную роль' });
    }

    const data: Record<string, unknown> = {};
    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'Укажите имя' });
      data.name = name.trim();
    }
    if (nextRole) data.role = nextRole;
    if (typeof isHr === 'boolean') data.isHr = isHr;
    if (typeof isActive === 'boolean') data.isActive = isActive;
    if (password !== undefined) {
      if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
        return res.status(400).json({ error: `Пароль: не меньше ${MIN_PASSWORD} знаков` });
      }
      data.passwordHash = await bcrypt.hash(password, 10);
    }

    const { user, releasedChats } = await prisma.$transaction(async (tx) => {
      const user = await tx.user.update({ where: { id }, data, select: PUBLIC_FIELDS });
      if (isActive !== false || !target.isActive) return { user, releasedChats: 0 };

      // Открытые чаты отключённого сотрудника возвращаем в очередь, чтобы клиенты не потерялись.
      const chats = await tx.chat.findMany({
        where: { organizationId, assignedUserId: id, status: { notIn: ['closed', 'resolved'] } },
        select: { id: true },
      });
      await tx.chat.updateMany({
        where: { id: { in: chats.map((chat) => chat.id) } },
        data: { assignedUserId: null, assignedAt: null },
      });
      await tx.ticketHistory.createMany({
        data: chats.map((chat) => ({
          chatId: chat.id,
          userId: currentUserId,
          changeType: 'unassigned',
          oldValue: String(id),
          description: `Чат возвращён в очередь: сотрудник ${target.name || target.email} отключён`,
        })),
      });
      return { user, releasedChats: chats.length };
    });

    res.json({ ...user, releasedChats });
  } catch (error) {
    console.error('Ошибка при изменении сотрудника:', error);
    res.status(500).json({ error: 'Не удалось сохранить изменения' });
  }
};
