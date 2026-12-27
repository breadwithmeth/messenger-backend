import { Prisma } from '@prisma/client';
import prisma from '../config/prisma.js';
import { QUIET_TYPES } from './messageContent.js';

export type WaitingChat = { chatId: number; waitingSince: Date; assignedUserId: number | null; priority: string };

type WaitingOptions = {
  includeHr: boolean;
  chatIds?: number[];
};

/**
 * Чаты, в которых клиент ждёт ответа, и время, с которого он ждёт.
 *
 * Ответом считается любое исходящее сообщение. Исключение — чат, переданный ботом
 * оператору: там ответы бота не считаются, а ожидание идёт с момента передачи.
 * Реакции и служебные события ответа не требуют.
 */
export async function findWaitingChats(
  organizationId: number,
  { includeHr, chatIds }: WaitingOptions
): Promise<WaitingChat[]> {
  if (chatIds && chatIds.length === 0) return [];

  const byIds = chatIds ? Prisma.sql`AND c."id" IN (${Prisma.join(chatIds)})` : Prisma.empty;
  const byHr = includeHr ? Prisma.empty : Prisma.sql`AND c."isHr" = false`;

  return prisma.$queryRaw<WaitingChat[]>(Prisma.sql`
    SELECT c."id" AS "chatId",
           c."assignedUserId",
           c."priority",
           CASE WHEN d."handedOff" THEN GREATEST(w.since, COALESCE(d."handedOffAt", w.since)) ELSE w.since END AS "waitingSince"
    FROM "Chat" c
    LEFT JOIN "BotDialog" d ON d."chatId" = c."id"
    CROSS JOIN LATERAL (
      SELECT MAX(o."timestamp") AS at
      FROM "Message" o
      WHERE o."chatId" = c."id"
        AND o."fromMe" = true
        AND (o."senderUserId" IS NOT NULL OR COALESCE(d."handedOff", false) = false)
    ) reply
    CROSS JOIN LATERAL (
      SELECT MIN(m."timestamp") AS since
      FROM "Message" m
      WHERE m."chatId" = c."id"
        AND m."fromMe" = false
        AND m."type" NOT IN (${Prisma.join(QUIET_TYPES)})
        AND (reply.at IS NULL OR m."timestamp" > reply.at)
    ) w
    WHERE c."organizationId" = ${organizationId}
      AND c."status" NOT IN ('closed', 'resolved')
      AND w.since IS NOT NULL
      ${byHr}
      ${byIds}
    ORDER BY "waitingSince" ASC
  `);
}
