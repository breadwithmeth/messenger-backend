import type { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { createLogger } from '../config/logging.js';
import prisma from '../config/prisma.js';
import { chatVisibilityWhere, userCanAccessHrChats } from '../auth/hrAccess.js';
import { chatTags, hasTag } from '../services/chatTags.js';
import { findWaitingChats } from '../services/waitingService.js';

const logger = createLogger();
const CHANNELS = ['whatsapp', 'telegram', 'website'];

/**
 * Счётчики незакрытых чатов для меню и вкладок.
 * channel и tag сужают только вкладки: каналы и метки в меню всегда считаются целиком.
 */
export async function getChatSummary(req: Request, res: Response) {
  try {
    const { organizationId, userId } = res.locals;
    const includeHr = userCanAccessHrChats(res.locals);
    const active: Prisma.ChatWhereInput = {
      organizationId,
      ...chatVisibilityWhere(includeHr),
      status: { notIn: ['closed', 'resolved'] },
    };
    const { channel, tag } = req.query;
    const scope: Prisma.ChatWhereInput = {
      ...active,
      ...(typeof channel === 'string' && CHANNELS.includes(channel) ? { channel } : {}),
      ...(typeof tag === 'string' && tag ? { tags: hasTag(tag) } : {}),
    };

    const waitingIds = (await findWaitingChats(organizationId, { includeHr })).map((item) => item.chatId);
    const [all, mine, unassigned, waiting, channels, tagged] = await Promise.all([
      prisma.chat.count({ where: scope }),
      prisma.chat.count({ where: { ...scope, assignedUserId: userId } }),
      prisma.chat.count({ where: { ...scope, assignedUserId: null } }),
      prisma.chat.count({ where: { ...scope, id: { in: waitingIds } } }),
      prisma.chat.groupBy({ by: ['channel'], where: active, _count: { _all: true } }),
      prisma.chat.findMany({ where: { ...active, tags: { not: null } }, select: { tags: true } }),
    ]);

    const tags = new Map<string, number>();
    tagged.flatMap((chat) => chatTags(chat.tags)).forEach((name) => tags.set(name, (tags.get(name) ?? 0) + 1));

    res.json({
      views: { all, waiting, mine, unassigned },
      waitingTotal: waitingIds.length,
      channels: Object.fromEntries(channels.map((item) => [item.channel, item._count._all])),
      tags: [...tags].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ru')),
    });
  } catch (error: any) {
    logger.error({ error: error.message }, '[getChatSummary] Ошибка подсчёта чатов');
    res.status(500).json({ error: 'Не удалось посчитать чаты' });
  }
}
