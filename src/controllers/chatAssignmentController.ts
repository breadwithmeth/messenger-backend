// src/controllers/chatAssignmentController.ts

import { Request, Response } from 'express';
import { prisma } from '../config/authStorage.js';
import { notifyNewMessage } from '../services/socketService.js';
import { createLogger } from '../config/logging.js';
import { chatVisibilityWhere, messageVisibilityWhere, userCanAccessHrChats } from '../auth/hrAccess.js';

const logger = createLogger();

/**
 * Назначает чат определенному оператору
 */
export const assignChatToOperator = async (req: Request, res: Response) => {
  const organizationId = res.locals.organizationId;
  const currentUserId = res.locals.userId;
  const { chatId, operatorId: operatorIdRaw, priority } = req.body;
  const canAccessHrChats = userCanAccessHrChats(res.locals);

  // Если operatorId не передан или равен 0, используем текущего авторизованного пользователя
  const resolvedOperatorId =
    operatorIdRaw === undefined || operatorIdRaw === null || operatorIdRaw === 0 || operatorIdRaw === '0'
      ? currentUserId
      : operatorIdRaw;

  if (!organizationId) {
    logger.warn('[assignChatToOperator] organizationId не определен в res.locals.');
    return res.status(401).json({ error: 'Несанкционированный доступ' });
  }

  if (!chatId || isNaN(parseInt(chatId, 10))) {
    logger.warn(`[assignChatToOperator] Некорректный chatId: "${chatId}"`);
    return res.status(400).json({ error: 'Некорректный chatId' });
  }

  if (!resolvedOperatorId) {
    logger.warn('[assignChatToOperator] operatorId не указан и не удалось определить из сессии');
    return res.status(400).json({ error: 'operatorId обязателен' });
  }

  const operatorId = typeof resolvedOperatorId === 'string' ? parseInt(resolvedOperatorId, 10) : resolvedOperatorId;

  if (!Number.isInteger(operatorId)) {
    logger.warn(`[assignChatToOperator] Некорректный operatorId: "${resolvedOperatorId}"`);
    return res.status(400).json({ error: 'Некорректный operatorId' });
  }

  try {
    const chatIdNum = parseInt(chatId, 10);
    
    // Проверяем, что чат принадлежит организации
    const chat = await prisma.chat.findFirst({
      where: {
        id: chatIdNum,
        organizationId: organizationId,
        ...chatVisibilityWhere(canAccessHrChats),
      },
    });

    if (!chat) {
      logger.warn(`[assignChatToOperator] Чат с ID ${chatIdNum} не найден для организации ${organizationId}`);
      return res.status(404).json({ error: 'Чат не найден' });
    }

    const wasUnassigned = !chat.assignedUserId;

    // Проверяем, что оператор принадлежит организации
    const operator = await prisma.user.findFirst({
      where: {
        id: operatorId,
        organizationId: organizationId,
      },
    });

    if (!operator) {
      logger.warn(`[assignChatToOperator] Оператор с ID ${operatorId} не найден для организации ${organizationId}`);
      return res.status(404).json({ error: 'Оператор не найден' });
    }

    if (!operator.isActive) {
      return res.status(400).json({ error: 'Сотрудник отключён, выберите другого' });
    }

    if (chat.isHr && !operator.isHr) {
      return res.status(403).json({ error: 'HR-чат можно назначить только HR-пользователю' });
    }

    // Назначаем чат оператору
    const updatedChat = await prisma.chat.update({
      where: { id: chatIdNum },
      data: {
        assignedUserId: operatorId,
        assignedAt: new Date(),
        status: 'open',
        priority: chat.channel === 'website' ? 'urgent' : priority ?? chat.priority,
      },
      include: {
        assignedUser: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    if (chat.assignedUserId !== operatorId) {
      await prisma.ticketHistory.create({
        data: {
          chatId: chatIdNum,
          userId: currentUserId,
          changeType: 'assigned',
          newValue: String(operatorId),
          description: `Ответственный: ${operator.name || operator.email}`,
        },
      });
    }

    if (wasUnassigned && updatedChat.assignedUser) {
      // Патчим последнее входящее, если оно пришло без ответственного до взятия чата
      const recentThreshold = new Date(Date.now() - 15 * 60 * 1000);
      const lastIncoming = await prisma.message.findFirst({
        where: {
          chatId: chatIdNum,
          ...messageVisibilityWhere(canAccessHrChats),
          fromMe: false,
          timestamp: { gte: recentThreshold },
        },
        orderBy: { timestamp: 'desc' },
      });

      if (lastIncoming) {
        try {
          notifyNewMessage(organizationId, {
            id: lastIncoming.id,
            chatId: lastIncoming.chatId,
            content: lastIncoming.content,
            type: lastIncoming.type,
            mediaUrl: lastIncoming.mediaUrl,
            filename: lastIncoming.filename,
            fromMe: lastIncoming.fromMe,
            timestamp: lastIncoming.timestamp,
            status: lastIncoming.status,
            senderJid: lastIncoming.senderJid,
            channel: lastIncoming.channel,
            hasResponsible: true,
            responsibleUser: updatedChat.assignedUser,
          });
        } catch (notifyErr: any) {
          logger.error('[assignChatToOperator] Не удалось обновить ответственного для последнего сообщения:', notifyErr.message);
        }
      }
    }

    logger.info(`✅ Чат ${chatId} назначен оператору ${operatorId} (${operator.name})`);
    res.status(200).json({
      success: true,
      chat: updatedChat,
      message: `Чат назначен оператору ${operator.name}`,
    });
  } catch (error: any) {
    logger.error(`❌ Ошибка при назначении чата ${chatId} оператору ${operatorId}:`, error);
    res.status(500).json({
      error: 'Не удалось назначить чат оператору',
      details: error.message,
    });
  }
};

/**
 * Снимает назначение чата с оператора
 */
export const unassignChat = async (req: Request, res: Response) => {
  const organizationId = res.locals.organizationId;
  const { chatId } = req.body;
  const canAccessHrChats = userCanAccessHrChats(res.locals);

  if (!organizationId) {
    logger.warn('[unassignChat] organizationId не определен в res.locals.');
    return res.status(401).json({ error: 'Несанкционированный доступ' });
  }

  if (!chatId || isNaN(parseInt(chatId, 10))) {
    logger.warn(`[unassignChat] Некорректный chatId: "${chatId}"`);
    return res.status(400).json({ error: 'Некорректный chatId' });
  }

  try {
    const chatIdNum = parseInt(chatId, 10);
    
    // Проверяем, что чат принадлежит организации
    const chat = await prisma.chat.findFirst({
      where: {
        id: chatIdNum,
        organizationId: organizationId,
        ...chatVisibilityWhere(canAccessHrChats),
      },
    });

    if (!chat) {
      logger.warn(`[unassignChat] Чат с ID ${chatIdNum} не найден для организации ${organizationId}`);
      return res.status(404).json({ error: 'Чат не найден' });
    }

    // Снимаем назначение
    const updatedChat = await prisma.chat.update({
      where: { id: chatIdNum },
      data: {
        assignedUserId: null,
        assignedAt: null,
        status: 'open',
      },
    });

    if (chat.assignedUserId) {
      await prisma.ticketHistory.create({
        data: {
          chatId: chatIdNum,
          userId: res.locals.userId,
          changeType: 'unassigned',
          oldValue: String(chat.assignedUserId),
          description: 'Чат возвращён в общую очередь',
        },
      });
    }

    logger.info(`✅ Назначение чата ${chatId} снято`);
    res.status(200).json({
      success: true,
      chat: updatedChat,
      message: 'Назначение чата снято',
    });
  } catch (error: any) {
    logger.error(`❌ Ошибка при снятии назначения чата ${chatId}:`, error);
    res.status(500).json({
      error: 'Не удалось снять назначение чата',
      details: error.message,
    });
  }
};

/**
 * Получает список всех чатов, назначенных текущему оператору за определенный промежуток времени
 * Поддерживает фильтрацию по времени: ?from=2024-01-01T00:00:00Z&to=2024-01-02T23:59:59Z
 * Поддерживает фильтрацию по статусу: ?status=open (опционально)
 * Возвращает чаты со всеми статусами (open, closed) если статус не указан
 */
export const getMyAssignedChats = async (req: Request, res: Response) => {
  const organizationId = res.locals.organizationId;
  const userId = res.locals.userId;
  const { from, to, status } = req.query;
  const canAccessHrChats = userCanAccessHrChats(res.locals);

  if (!organizationId || !userId) {
    logger.warn('[getMyAssignedChats] organizationId или userId не определены в res.locals.');
    return res.status(401).json({ error: 'Несанкционированный доступ' });
  }

  try {
    // Построение фильтра по времени
    let dateFilter: any = {};
    
    if (from || to) {
      const fromDate = from ? new Date(from as string) : undefined;
      const toDate = to ? new Date(to as string) : new Date(); // Если "до" не указано, используем текущее время
      
      // Валидация дат
      if (fromDate && isNaN(fromDate.getTime())) {
        logger.warn(`[getMyAssignedChats] Некорректная дата "from": "${from}"`);
        return res.status(400).json({ error: 'Некорректная дата "from". Используйте формат ISO 8601.' });
      }
      
      if (isNaN(toDate.getTime())) {
        logger.warn(`[getMyAssignedChats] Некорректная дата "to": "${to}"`);
        return res.status(400).json({ error: 'Некорректная дата "to". Используйте формат ISO 8601.' });
      }

      // Добавляем фильтр по времени последнего сообщения
      if (fromDate && toDate) {
        dateFilter.lastMessageAt = {
          gte: fromDate,
          lte: toDate,
        };
      } else if (fromDate) {
        dateFilter.lastMessageAt = {
          gte: fromDate,
        };
      } else if (toDate) {
        dateFilter.lastMessageAt = {
          lte: toDate,
        };
      }
      
      logger.info(`[getMyAssignedChats] Применен фильтр по времени: от ${fromDate?.toISOString() || 'не указано'} до ${toDate.toISOString()}`);
    }
    const assignedChats = await prisma.chat.findMany({
      where: {
        organizationId: organizationId,
        // assignedUserId: userId,
        // Опциональная фильтрация по статусу
        ...(status && typeof status === 'string' ? { status } : {}),
        ...chatVisibilityWhere(canAccessHrChats),
        ...dateFilter, // Добавляем фильтр по времени
      },
      include: {
        organizationPhone: {
          select: {
            id: true,
            phoneJid: true,
            displayName: true,
          },
        },
        assignedUser: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        messages: {
          where: messageVisibilityWhere(canAccessHrChats),
          take: 1,
          orderBy: {
            timestamp: 'desc',
          },
          select: {
            id: true,
            content: true,
            senderJid: true,
            timestamp: true,
            fromMe: true,
            type: true,
            isReadByOperator: true,
          },
        },
        _count: {
          select: {
            messages: {
              where: {
                ...messageVisibilityWhere(canAccessHrChats),
                isReadByOperator: false,
                fromMe: false,
              },
            },
          },
        },
      },
      orderBy: [
        { priority: 'desc' },
        { unreadCount: 'desc' },
        { lastMessageAt: 'desc' },
      ],
    });

    // Преобразуем результат для удобства
    const chatsWithLastMessage = assignedChats.map(chat => ({
      ...chat,
      unreadCount: chat._count.messages,
      lastMessage: chat.messages.length > 0 ? chat.messages[0] : null,
      messages: undefined,
      _count: undefined,
    }));

    logger.info(`✅ Получено ${assignedChats.length} назначенных чатов для пользователя ${userId}${from || to ? ' с фильтром по времени' : ''}`);
    res.status(200).json({ 
      chats: chatsWithLastMessage,
      total: assignedChats.length,
      filters: {
        from: from ? new Date(from as string).toISOString() : null,
        to: to ? new Date(to as string).toISOString() : (from ? new Date().toISOString() : null)
      }
    });
  } catch (error: any) {
    logger.error(`❌ Ошибка при получении назначенных чатов для пользователя ${userId}:`, error);
    res.status(500).json({
      error: 'Не удалось получить назначенные чаты',
      details: error.message,
    });
  }
};

/**
 * Получает список всех неназначенных чатов для организации
 * Поддерживает фильтрацию по времени: ?from=2024-01-01T00:00:00Z&to=2024-01-02T23:59:59Z
 */
export const getUnassignedChats = async (req: Request, res: Response) => {
  const organizationId = res.locals.organizationId;
  const { from, to } = req.query;
  const canAccessHrChats = userCanAccessHrChats(res.locals);

  if (!organizationId) {
    logger.warn('[getUnassignedChats] organizationId не определен в res.locals.');
    return res.status(401).json({ error: 'Несанкционированный доступ' });
  }

  try {
    // Построение фильтра по времени
    let dateFilter: any = {};
    
    if (from || to) {
      const fromDate = from ? new Date(from as string) : undefined;
      const toDate = to ? new Date(to as string) : new Date(); // Если "до" не указано, используем текущее время
      
      // Валидация дат
      if (fromDate && isNaN(fromDate.getTime())) {
        logger.warn(`[getUnassignedChats] Некорректная дата "from": "${from}"`);
        return res.status(400).json({ error: 'Некорректная дата "from". Используйте формат ISO 8601.' });
      }
      
      if (isNaN(toDate.getTime())) {
        logger.warn(`[getUnassignedChats] Некорректная дата "to": "${to}"`);
        return res.status(400).json({ error: 'Некорректная дата "to". Используйте формат ISO 8601.' });
      }

      // Добавляем фильтр по времени последнего сообщения
      if (fromDate && toDate) {
        dateFilter.lastMessageAt = {
          gte: fromDate,
          lte: toDate,
        };
      } else if (fromDate) {
        dateFilter.lastMessageAt = {
          gte: fromDate,
        };
      } else if (toDate) {
        dateFilter.lastMessageAt = {
          lte: toDate,
        };
      }
      
      logger.info(`[getUnassignedChats] Применен фильтр по времени: от ${fromDate?.toISOString() || 'не указано'} до ${toDate.toISOString()}`);
    }
    const unassignedChats = await prisma.chat.findMany({
      where: {
        organizationId: organizationId,
        assignedUserId: null,
        status: {
          in: ['open'],
        },
        ...chatVisibilityWhere(canAccessHrChats),
        ...dateFilter, // Добавляем фильтр по времени
      },
      include: {
        organizationPhone: {
          select: {
            id: true,
            phoneJid: true,
            displayName: true,
          },
        },
        messages: {
          where: messageVisibilityWhere(canAccessHrChats),
          take: 1,
          orderBy: {
            timestamp: 'desc',
          },
          select: {
            id: true,
            content: true,
            senderJid: true,
            timestamp: true,
            fromMe: true,
            type: true,
            isReadByOperator: true,
          },
        },
        _count: {
          select: {
            messages: {
              where: {
                ...messageVisibilityWhere(canAccessHrChats),
                isReadByOperator: false,
                fromMe: false,
              },
            },
          },
        },
      },
      orderBy: [
        { priority: 'desc' },
        { unreadCount: 'desc' },
        { lastMessageAt: 'desc' },
      ],
    });

    // Преобразуем результат для удобства
    const chatsWithLastMessage = unassignedChats.map(chat => ({
      ...chat,
      unreadCount: chat._count.messages,
      lastMessage: chat.messages.length > 0 ? chat.messages[0] : null,
      messages: undefined,
      _count: undefined,
    }));

    logger.info(`✅ Получено ${unassignedChats.length} неназначенных чатов для организации ${organizationId}${from || to ? ' с фильтром по времени' : ''}`);
    res.status(200).json({ 
      chats: chatsWithLastMessage,
      total: unassignedChats.length,
      filters: {
        from: from ? new Date(from as string).toISOString() : null,
        to: to ? new Date(to as string).toISOString() : (from ? new Date().toISOString() : null)
      }
    });
  } catch (error: any) {
    logger.error(`❌ Ошибка при получении неназначенных чатов для организации ${organizationId}:`, error);
    res.status(500).json({
      error: 'Не удалось получить неназначенные чаты',
      details: error.message,
    });
  }
};

/**
 * Изменяет приоритет чата
 */
export const setChatPriority = async (req: Request, res: Response) => {
  const organizationId = res.locals.organizationId;
  const { chatId, priority } = req.body;
  const canAccessHrChats = userCanAccessHrChats(res.locals);

  if (!organizationId) {
    logger.warn('[setChatPriority] organizationId не определен в res.locals.');
    return res.status(401).json({ error: 'Несанкционированный доступ' });
  }

  if (!chatId || isNaN(parseInt(chatId, 10))) {
    logger.warn(`[setChatPriority] Некорректный chatId: "${chatId}"`);
    return res.status(400).json({ error: 'Некорректный chatId' });
  }

  if (!['low', 'normal', 'high', 'urgent', 'medium'].includes(priority)) {
    logger.warn(`[setChatPriority] Некорректный приоритет: "${priority}"`);
    return res.status(400).json({ error: 'Некорректный приоритет. Допустимые значения: low, normal, high, urgent' });
  }

  try {
    const chatIdNum = parseInt(chatId, 10);
    
    // Проверяем, что чат принадлежит организации
    const chat = await prisma.chat.findFirst({
      where: {
        id: chatIdNum,
        organizationId: organizationId,
        ...chatVisibilityWhere(canAccessHrChats),
      },
    });

    if (!chat) {
      logger.warn(`[setChatPriority] Чат с ID ${chatIdNum} не найден для организации ${organizationId}`);
      return res.status(404).json({ error: 'Чат не найден' });
    }

    // Обновляем приоритет
    const updatedChat = await prisma.chat.update({
      where: { id: chatIdNum },
      data: { priority },
    });

    if (chat.priority !== priority) {
      await prisma.ticketHistory.create({
        data: {
          chatId: chatIdNum,
          userId: res.locals.userId,
          changeType: 'priority_changed',
          oldValue: chat.priority,
          newValue: priority,
          description: 'Приоритет изменён',
        },
      });
    }

    logger.info(`✅ Приоритет чата ${chatIdNum} изменен на ${priority}`);
    res.status(200).json({
      success: true,
      chat: updatedChat,
      message: `Приоритет чата изменен на ${priority}`,
    });
  } catch (error: any) {
    logger.error(`❌ Ошибка при изменении приоритета чата ${chatId}:`, error);
    res.status(500).json({
      error: 'Не удалось изменить приоритет чата',
      details: error.message,
    });
  }
};

/**
 * Закрывает чат
 */
export const closeChat = async (req: Request, res: Response) => {
  const organizationId = res.locals.organizationId;
  const { chatId, reason } = req.body;
  const canAccessHrChats = userCanAccessHrChats(res.locals);

  if (!organizationId) {
    logger.warn('[closeChat] organizationId не определен в res.locals.');
    return res.status(401).json({ error: 'Несанкционированный доступ' });
  }

  if (!chatId || isNaN(parseInt(chatId, 10))) {
    logger.warn(`[closeChat] Некорректный chatId: "${chatId}"`);
    return res.status(400).json({ error: 'Некорректный chatId' });
  }

  try {
    const chatIdNum = parseInt(chatId, 10);
    
    // Проверяем, что чат принадлежит организации
    const chat = await prisma.chat.findFirst({
      where: {
        id: chatIdNum,
        organizationId: organizationId,
        ...chatVisibilityWhere(canAccessHrChats),
      },
    });

    if (!chat) {
      logger.warn(`[closeChat] Чат с ID ${chatIdNum} не найден для организации ${organizationId}`);
      return res.status(404).json({ error: 'Чат не найден' });
    }

    if (chat.status === 'closed') {
      return res.status(200).json({ success: true, chat, message: 'Чат уже закрыт' });
    }

    const closeReason = typeof reason === 'string' && reason.trim() ? reason.trim() : null;
    const [updatedChat] = await prisma.$transaction([
      prisma.chat.update({
        where: { id: chatIdNum },
        data: { status: 'closed', closedAt: new Date(), closeReason, unreadCount: 0 },
      }),
      prisma.ticketHistory.create({
        data: {
          chatId: chatIdNum,
          userId: res.locals.userId ?? null,
          changeType: 'status_changed',
          oldValue: chat.status,
          newValue: 'closed',
          description: `Чат закрыт сотрудником${closeReason ? `: ${closeReason}` : ''}`,
        },
      }),
    ]);

    logger.info(`✅ Чат ${chatId} закрыт`);
    res.status(200).json({
      success: true,
      chat: updatedChat,
      message: 'Чат закрыт',
    });
  } catch (error: any) {
    logger.error(`❌ Ошибка при закрытии чата ${chatId}:`, error);
    res.status(500).json({
      error: 'Не удалось закрыть чат',
      details: error.message,
    });
  }
};
