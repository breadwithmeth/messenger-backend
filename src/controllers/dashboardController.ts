import { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import prisma from '../config/prisma.js';
import { createLogger } from '../config/logging.js';
import { chatVisibilityWhere, userCanAccessHrChats } from '../auth/hrAccess.js';
import { normalizeAppRole } from '../auth/roleUtils.js';
import { QUIET_TYPES } from '../services/messageContent.js';
import { findWaitingChats } from '../services/waitingService.js';
import { getOrganizationSettings } from './settingsController.js';

const logger = createLogger();

const DAY_MS = 24 * 60 * 60 * 1000;
const ONLINE_WINDOW_MS = 5 * 60 * 1000;
const PERIODS = [1, 7, 30, 90];
const DEFAULT_TIMEZONE = process.env.ORGANIZATION_TIMEZONE || 'Asia/Almaty';

function resolveTimezone(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return DEFAULT_TIMEZONE;
  try {
    return new Intl.DateTimeFormat('en', { timeZone: raw }).resolvedOptions().timeZone;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

type Scope = { organizationId: number; includeHr: boolean; from: Date; to: Date; tz: string };

const hrFilter = (includeHr: boolean) => (includeHr ? Prisma.empty : Prisma.sql`AND c."isHr" = false`);
const local = (column: Prisma.Sql, tz: string) => Prisma.sql`((${column} AT TIME ZONE 'UTC') AT TIME ZONE ${tz})`;

/** Открытия и закрытия тикетов берём из истории: при переоткрытии чат теряет closedAt. */
const OPENED = Prisma.sql`h."changeType" IN ('ticket_created', 'ticket_reopened')`;
const CLOSED = Prisma.sql`(h."changeType" = 'auto_closed' OR (h."changeType" = 'status_changed' AND h."newValue" = 'closed'))`;

/**
 * Время ответа: от первого сообщения клиента, на которое ещё не ответили, до первого ответа сотрудника.
 */
const turnsCte = ({ organizationId, includeHr, from, to }: Scope) => Prisma.sql`
  msgs AS (
    SELECT m."chatId", m."timestamp" AS ts, m."fromMe" AS out, m."senderUserId" AS uid,
           LAG(m."fromMe") OVER (PARTITION BY m."chatId" ORDER BY m."timestamp", m."id") AS prev_out
    FROM "Message" m
    JOIN "Chat" c ON c."id" = m."chatId"
    WHERE c."organizationId" = ${organizationId} ${hrFilter(includeHr)}
      AND m."timestamp" >= ${from} AND m."timestamp" < ${to}
      AND m."type" NOT IN (${Prisma.join(QUIET_TYPES)})
  ),
  turns AS (
    SELECT t."chatId", t.ts, r.uid, EXTRACT(EPOCH FROM (r.ts - t.ts)) AS seconds
    FROM msgs t
    JOIN LATERAL (
      SELECT n.ts, n.uid FROM msgs n
      WHERE n."chatId" = t."chatId" AND n.out AND n.uid IS NOT NULL AND n.ts >= t.ts
      ORDER BY n.ts LIMIT 1
    ) r ON true
    WHERE t.out = false AND COALESCE(t.prev_out, true) = true
  )`;

async function loadTotals(scope: Scope, slaMinutes: number) {
  const { organizationId, includeHr, from, to } = scope;
  const [messages, tickets, replies] = await Promise.all([
    prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT COUNT(*) FILTER (WHERE NOT m."fromMe")::int AS incoming,
             COUNT(*) FILTER (WHERE m."fromMe")::int AS outgoing
      FROM "Message" m JOIN "Chat" c ON c."id" = m."chatId"
      WHERE c."organizationId" = ${organizationId} ${hrFilter(includeHr)}
        AND m."timestamp" >= ${from} AND m."timestamp" < ${to}`),
    prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT COUNT(*) FILTER (WHERE ${OPENED})::int AS opened,
             COUNT(*) FILTER (WHERE ${CLOSED})::int AS closed,
             COUNT(*) FILTER (WHERE h."changeType" = 'auto_closed')::int AS "autoClosed"
      FROM "TicketHistory" h JOIN "Chat" c ON c."id" = h."chatId"
      WHERE c."organizationId" = ${organizationId} ${hrFilter(includeHr)}
        AND h."createdAt" >= ${from} AND h."createdAt" < ${to}`),
    prisma.$queryRaw<any[]>(Prisma.sql`
      WITH ${turnsCte(scope)}
      SELECT COUNT(*)::int AS replies,
             (PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY seconds))::float AS median,
             (100.0 * COUNT(*) FILTER (WHERE seconds <= ${slaMinutes * 60}) / NULLIF(COUNT(*), 0))::float AS "slaPercent"
      FROM turns`),
  ]);

  return {
    incoming: messages[0].incoming as number,
    outgoing: messages[0].outgoing as number,
    opened: tickets[0].opened as number,
    closed: tickets[0].closed as number,
    autoClosed: tickets[0].autoClosed as number,
    medianReplySeconds: (replies[0].median ?? null) as number | null,
    slaPercent: (replies[0].slaPercent ?? null) as number | null,
  };
}

async function loadSeries({ organizationId, includeHr, from, to, tz }: Scope) {
  const [messages, tickets, hours, channels] = await Promise.all([
    prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT to_char(${local(Prisma.sql`m."timestamp"`, tz)}, 'YYYY-MM-DD') AS date,
             COUNT(*) FILTER (WHERE NOT m."fromMe")::int AS incoming,
             COUNT(*) FILTER (WHERE m."fromMe")::int AS outgoing
      FROM "Message" m JOIN "Chat" c ON c."id" = m."chatId"
      WHERE c."organizationId" = ${organizationId} ${hrFilter(includeHr)}
        AND m."timestamp" >= ${from} AND m."timestamp" < ${to}
      GROUP BY 1`),
    prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT to_char(${local(Prisma.sql`h."createdAt"`, tz)}, 'YYYY-MM-DD') AS date,
             COUNT(*) FILTER (WHERE ${OPENED})::int AS opened,
             COUNT(*) FILTER (WHERE ${CLOSED})::int AS closed
      FROM "TicketHistory" h JOIN "Chat" c ON c."id" = h."chatId"
      WHERE c."organizationId" = ${organizationId} ${hrFilter(includeHr)}
        AND h."createdAt" >= ${from} AND h."createdAt" < ${to}
      GROUP BY 1`),
    prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT EXTRACT(HOUR FROM ${local(Prisma.sql`m."timestamp"`, tz)})::int AS hour, COUNT(*)::int AS incoming
      FROM "Message" m JOIN "Chat" c ON c."id" = m."chatId"
      WHERE c."organizationId" = ${organizationId} ${hrFilter(includeHr)} AND NOT m."fromMe"
        AND m."timestamp" >= ${from} AND m."timestamp" < ${to}
      GROUP BY 1`),
    prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT c."channel", COUNT(DISTINCT c."id")::int AS chats
      FROM "Message" m JOIN "Chat" c ON c."id" = m."chatId"
      WHERE c."organizationId" = ${organizationId} ${hrFilter(includeHr)}
        AND m."timestamp" >= ${from} AND m."timestamp" < ${to}
      GROUP BY 1 ORDER BY 2 DESC`),
  ]);

  const messagesByDate = new Map(messages.map((row) => [row.date, row]));
  const ticketsByDate = new Map(tickets.map((row) => [row.date, row]));
  const incomingByHour = new Map(hours.map((row) => [row.hour, row.incoming]));

  // en-CA даёт формат YYYY-MM-DD.
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: tz });
  const dates = new Set<string>();
  for (let time = from.getTime(); time < to.getTime(); time += DAY_MS / 2) dates.add(formatter.format(time));
  dates.add(formatter.format(to));

  return {
    daily: [...dates].map((date) => ({
      date,
      incoming: messagesByDate.get(date)?.incoming ?? 0,
      outgoing: messagesByDate.get(date)?.outgoing ?? 0,
      opened: ticketsByDate.get(date)?.opened ?? 0,
      closed: ticketsByDate.get(date)?.closed ?? 0,
    })),
    hourly: Array.from({ length: 24 }, (_, hour) => ({ hour, incoming: incomingByHour.get(hour) ?? 0 })),
    channels: channels as { channel: string; chats: number }[],
  };
}

async function loadOperators(scope: Scope) {
  const { organizationId, includeHr, from, to } = scope;
  const [users, sent, closed, replies] = await Promise.all([
    prisma.user.findMany({
      where: { organizationId, isActive: true },
      select: {
        id: true,
        name: true,
        email: true,
        lastSeenAt: true,
        _count: {
          select: {
            assignedChats: { where: { status: { notIn: ['closed', 'resolved'] }, ...chatVisibilityWhere(includeHr) } },
          },
        },
      },
    }),
    prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT m."senderUserId" AS id, COUNT(*)::int AS count
      FROM "Message" m JOIN "Chat" c ON c."id" = m."chatId"
      WHERE c."organizationId" = ${organizationId} ${hrFilter(includeHr)} AND m."senderUserId" IS NOT NULL
        AND m."timestamp" >= ${from} AND m."timestamp" < ${to}
      GROUP BY 1`),
    prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT h."userId" AS id, COUNT(*)::int AS count
      FROM "TicketHistory" h JOIN "Chat" c ON c."id" = h."chatId"
      WHERE c."organizationId" = ${organizationId} ${hrFilter(includeHr)} AND h."userId" IS NOT NULL AND ${CLOSED}
        AND h."createdAt" >= ${from} AND h."createdAt" < ${to}
      GROUP BY 1`),
    prisma.$queryRaw<any[]>(Prisma.sql`
      WITH ${turnsCte(scope)}
      SELECT uid AS id, (PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY seconds))::float AS median
      FROM turns GROUP BY 1`),
  ]);

  const sentById = new Map(sent.map((row) => [row.id, row.count]));
  const closedById = new Map(closed.map((row) => [row.id, row.count]));
  const medianById = new Map(replies.map((row) => [row.id, row.median]));
  const onlineSince = Date.now() - ONLINE_WINDOW_MS;

  return users
    .map((user) => ({
      id: user.id,
      name: user.name || user.email,
      isOnline: (user.lastSeenAt?.getTime() ?? 0) > onlineSince,
      openChats: user._count.assignedChats,
      sent: (sentById.get(user.id) ?? 0) as number,
      closed: (closedById.get(user.id) ?? 0) as number,
      medianReplySeconds: (medianById.get(user.id) ?? null) as number | null,
    }))
    .sort((a, b) => b.sent - a.sent || b.openChats - a.openChats || a.name.localeCompare(b.name, 'ru'));
}

/** GET /api/analytics/dashboard?days=1|7|30|90&tz=Asia/Almaty */
export async function getDashboard(req: Request, res: Response) {
  const organizationId = res.locals.organizationId as number;
  const userId = res.locals.userId as number;
  const includeHr = userCanAccessHrChats(res.locals);
  const requestedDays = Number(req.query.days);
  const days = PERIODS.includes(requestedDays) ? requestedDays : 7;
  const tz = resolveTimezone(req.query.tz);
  const now = new Date();
  const from = new Date(now.getTime() - days * DAY_MS);
  const scope: Scope = { organizationId, includeHr, from, to: now, tz };
  const previous: Scope = { ...scope, from: new Date(from.getTime() - days * DAY_MS), to: from };

  try {
    const settings = await getOrganizationSettings(organizationId);
    const openWhere = {
      organizationId,
      status: { notIn: ['closed', 'resolved'] },
      ...chatVisibilityWhere(includeHr),
    };

    const [waiting, open, unassigned, mine, totals, previousTotals, series, operators, currentUser] = await Promise.all([
      findWaitingChats(organizationId, { includeHr }),
      prisma.chat.count({ where: openWhere }),
      prisma.chat.count({ where: { ...openWhere, assignedUserId: null } }),
      prisma.chat.count({ where: { ...openWhere, assignedUserId: userId } }),
      loadTotals(scope, settings.slaMinutes),
      loadTotals(previous, settings.slaMinutes),
      loadSeries(scope),
      loadOperators(scope),
      prisma.user.findUnique({ where: { id: userId }, select: { role: true } }),
    ]);

    const longest = waiting.slice(0, 6);
    const details = await prisma.chat.findMany({
      where: { id: { in: longest.map((item) => item.chatId) } },
      select: { id: true, name: true, channel: true, assignedUser: { select: { name: true, email: true } } },
    });
    const detailById = new Map(details.map((chat) => [chat.id, chat]));
    const overdueBefore = now.getTime() - settings.slaMinutes * 60_000;
    const canSeeTeam = ['admin', 'manager'].includes(normalizeAppRole(currentUser?.role) ?? '');

    res.json({
      period: { days, from, to: now, tz },
      slaMinutes: settings.slaMinutes,
      now: {
        waiting: waiting.length,
        overdue: waiting.filter((item) => item.waitingSince.getTime() < overdueBefore).length,
        open,
        unassigned,
        mine,
        online: operators.filter((operator) => operator.isOnline).length,
      },
      totals,
      previousTotals,
      ...series,
      operators: canSeeTeam ? operators : operators.filter((operator) => operator.id === userId),
      longestWaiting: longest.map((item) => {
        const chat = detailById.get(item.chatId);
        return {
          chatId: item.chatId,
          name: chat?.name ?? null,
          channel: chat?.channel ?? null,
          waitingSince: item.waitingSince,
          assignedTo: chat?.assignedUser ? chat.assignedUser.name || chat.assignedUser.email : null,
        };
      }),
    });
  } catch (err) {
    logger.error({ err }, '[getDashboard] ошибка');
    res.status(500).json({ error: 'Не удалось загрузить показатели' });
  }
}
