import type { OrganizationSettings } from '@prisma/client';
import prisma from '../config/prisma.js';
import { createLogger } from '../config/logging.js';
import { findWaitingChats } from './waitingService.js';
import { notifyChatsUpdated } from './socketService.js';

const logger = createLogger();

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BATCH = 200;

export type AutomationResult = { closed: number; released: number; escalated: number };

type ChatChange = {
  chatId: number;
  /** Чат меняем, только если он остался таким же, каким его увидело правило. */
  guard: Record<string, unknown>;
  data: Record<string, unknown>;
  history: { changeType: string; oldValue?: string | null; newValue?: string | null; description: string };
};

async function applyChange(organizationId: number, change: ChatChange): Promise<boolean> {
  const applied = await prisma.$transaction(async (tx) => {
    const { count } = await tx.chat.updateMany({
      where: { id: change.chatId, organizationId, ...change.guard },
      data: change.data,
    });
    if (count === 0) return false;
    await tx.ticketHistory.create({ data: { chatId: change.chatId, ...change.history } });
    return true;
  });
  if (applied) notifyChatsUpdated(organizationId, { id: change.chatId, ...change.data });
  return applied;
}

async function closeSilentTickets(settings: OrganizationSettings, now: Date): Promise<number> {
  const { organizationId, autoCloseHours } = settings;
  const candidates = await prisma.chat.findMany({
    where: {
      organizationId,
      isHr: false,
      ticketNumber: { not: null },
      // «Отложен» (pending) — способ оператора оставить тикет открытым.
      status: { in: ['new', 'open', 'in_progress'] },
      lastMessageAt: { lt: new Date(now.getTime() - autoCloseHours * HOUR) },
      messages: { some: { fromMe: true } },
    },
    select: { id: true, status: true, lastMessageAt: true },
    orderBy: { lastMessageAt: 'asc' },
    take: BATCH,
  });
  const waiting = new Set(
    (await findWaitingChats(organizationId, { includeHr: false, chatIds: candidates.map((c) => c.id) }))
      .map((c) => c.chatId)
  );

  let closed = 0;
  for (const chat of candidates) {
    if (waiting.has(chat.id)) continue;
    const reason = `Клиент не ответил за ${autoCloseHours} ч`;
    const applied = await applyChange(organizationId, {
      chatId: chat.id,
      guard: { status: chat.status, lastMessageAt: chat.lastMessageAt },
      data: { status: 'closed', closedAt: now, closeReason: reason, unreadCount: 0 },
      history: {
        changeType: 'auto_closed',
        oldValue: chat.status,
        newValue: 'closed',
        description: `Тикет закрыт автоматически: ${reason.toLowerCase()}`,
      },
    });
    if (applied) closed += 1;
  }
  return closed;
}

async function closeResolvedTickets(settings: OrganizationSettings, now: Date): Promise<number> {
  const { organizationId, closeResolvedHours } = settings;
  const candidates = await prisma.chat.findMany({
    where: {
      organizationId,
      isHr: false,
      status: 'resolved',
      resolvedAt: { lt: new Date(now.getTime() - closeResolvedHours * HOUR) },
    },
    select: { id: true },
    take: BATCH,
  });

  let closed = 0;
  for (const chat of candidates) {
    const applied = await applyChange(organizationId, {
      chatId: chat.id,
      guard: { status: 'resolved' },
      data: { status: 'closed', closedAt: now, closeReason: 'Решён', unreadCount: 0 },
      history: {
        changeType: 'auto_closed',
        oldValue: 'resolved',
        newValue: 'closed',
        description: `Решённый тикет закрыт автоматически через ${closeResolvedHours} ч`,
      },
    });
    if (applied) closed += 1;
  }
  return closed;
}

async function handleWaitingChats(
  settings: OrganizationSettings,
  now: Date
): Promise<Pick<AutomationResult, 'released' | 'escalated'>> {
  const { organizationId } = settings;
  const result = { released: 0, escalated: 0 };
  const waiting = await findWaitingChats(organizationId, { includeHr: false });

  for (const chat of waiting) {
    const minutes = (now.getTime() - chat.waitingSince.getTime()) / MINUTE;

    if (settings.escalateEnabled && minutes >= settings.slaMinutes && ['low', 'normal', 'medium'].includes(chat.priority)) {
      const applied = await applyChange(organizationId, {
        chatId: chat.chatId,
        guard: { priority: chat.priority },
        data: { priority: 'high' },
        history: {
          changeType: 'priority_changed',
          oldValue: chat.priority,
          newValue: 'high',
          description: `Приоритет повышен автоматически: клиент ждёт дольше ${settings.slaMinutes} мин`,
        },
      });
      if (applied) result.escalated += 1;
    }

    if (settings.autoReleaseEnabled && chat.assignedUserId && minutes >= settings.autoReleaseMinutes) {
      const applied = await applyChange(organizationId, {
        chatId: chat.chatId,
        // Только что взятый чат не отбираем, даже если клиент ждал давно.
        guard: {
          assignedUserId: chat.assignedUserId,
          OR: [
            { assignedAt: null },
            { assignedAt: { lt: new Date(now.getTime() - settings.autoReleaseMinutes * MINUTE) } },
          ],
        },
        data: { assignedUserId: null, assignedAt: null },
        history: {
          changeType: 'auto_released',
          oldValue: String(chat.assignedUserId),
          description: `Чат возвращён в очередь: нет ответа ${settings.autoReleaseMinutes} мин`,
        },
      });
      if (applied) result.released += 1;
    }
  }
  return result;
}

export async function runTicketAutomation(now = new Date()): Promise<AutomationResult> {
  const total: AutomationResult = { closed: 0, released: 0, escalated: 0 };
  const organizations = await prisma.organizationSettings.findMany({
    where: {
      OR: [
        { autoCloseEnabled: true },
        { closeResolvedEnabled: true },
        { autoReleaseEnabled: true },
        { escalateEnabled: true },
      ],
    },
  });

  for (const settings of organizations) {
    try {
      if (settings.autoCloseEnabled) total.closed += await closeSilentTickets(settings, now);
      if (settings.closeResolvedEnabled) total.closed += await closeResolvedTickets(settings, now);
      if (settings.autoReleaseEnabled || settings.escalateEnabled) {
        const { released, escalated } = await handleWaitingChats(settings, now);
        total.released += released;
        total.escalated += escalated;
      }
    } catch (err) {
      logger.error({ err, organizationId: settings.organizationId }, '[TicketAutomation] ошибка обработки организации');
    }
  }
  return total;
}

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

export function startTicketAutomation(): void {
  stopTicketAutomation();
  timer = setInterval(() => {
    if (running) return;
    running = true;
    runTicketAutomation()
      .then((result) => {
        if (result.closed || result.released || result.escalated) {
          logger.info(result, '[TicketAutomation] правила применены');
        }
      })
      .catch((err) => logger.error({ err }, '[TicketAutomation] ошибка запуска'))
      .finally(() => {
        running = false;
      });
  }, MINUTE);
  timer.unref?.();
}

export function stopTicketAutomation(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
