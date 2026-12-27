import { Request, Response } from 'express';
import prisma from '../config/prisma.js';
import { createLogger } from '../config/logging.js';

const logger = createLogger();

const DEFAULTS = {
  slaMinutes: 15,
  autoCloseEnabled: false,
  autoCloseHours: 24,
  closeResolvedEnabled: false,
  closeResolvedHours: 24,
  autoReleaseEnabled: false,
  autoReleaseMinutes: 60,
  escalateEnabled: false,
};
type Settings = typeof DEFAULTS;

const LIMITS: Partial<Record<keyof Settings, [min: number, max: number, label: string]>> = {
  slaMinutes: [1, 1440, 'Норматив ответа'],
  autoCloseHours: [1, 720, 'Срок автозакрытия'],
  closeResolvedHours: [1, 720, 'Срок закрытия решённых'],
  autoReleaseMinutes: [5, 1440, 'Срок возврата в очередь'],
};

export function parseSettings(body: unknown): { data: Partial<Settings> } | { error: string } {
  const input = (body ?? {}) as Record<string, unknown>;
  const data: Record<string, unknown> = {};

  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    const value = input[key];
    if (value === undefined) continue;

    const limit = LIMITS[key as keyof Settings];
    if (limit) {
      const [min, max, label] = limit;
      if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
        return { error: `${label}: укажите целое число от ${min} до ${max}` };
      }
    } else if (typeof value !== typeof fallback) {
      return { error: `Некорректное значение ${key}` };
    }
    data[key] = value;
  }
  return { data: data as Partial<Settings> };
}

function pickSettings(row: Settings | null): Settings {
  if (!row) return DEFAULTS;
  return Object.fromEntries(Object.keys(DEFAULTS).map((key) => [key, row[key as keyof Settings]])) as Settings;
}

export async function getOrganizationSettings(organizationId: number): Promise<Settings> {
  return pickSettings(await prisma.organizationSettings.findUnique({ where: { organizationId } }));
}

export async function getSettings(_req: Request, res: Response) {
  try {
    res.json(await getOrganizationSettings(res.locals.organizationId));
  } catch (err) {
    logger.error({ err }, '[getSettings] ошибка');
    res.status(500).json({ error: 'Не удалось загрузить настройки' });
  }
}

export async function updateSettings(req: Request, res: Response) {
  const organizationId = res.locals.organizationId as number;
  const parsed = parseSettings(req.body);
  if ('error' in parsed) return res.status(400).json({ error: parsed.error });

  try {
    const row = await prisma.organizationSettings.upsert({
      where: { organizationId },
      create: { organizationId, ...parsed.data },
      update: parsed.data,
    });
    res.json(pickSettings(row));
  } catch (err) {
    logger.error({ err }, '[updateSettings] ошибка');
    res.status(500).json({ error: 'Не удалось сохранить настройки' });
  }
}

const TITLE_MAX = 80;
const TEXT_MAX = 4000;

function parseQuickReply(body: any): { title: string; text: string } | null {
  const title = typeof body?.title === 'string' ? body.title.trim() : '';
  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  if (!title || !text || title.length > TITLE_MAX || text.length > TEXT_MAX) return null;
  return { title, text };
}

const QUICK_REPLY_ERROR = `Укажите название (до ${TITLE_MAX} знаков) и текст (до ${TEXT_MAX} знаков)`;

export async function listQuickReplies(_req: Request, res: Response) {
  try {
    const quickReplies = await prisma.quickReply.findMany({
      where: { organizationId: res.locals.organizationId },
      select: { id: true, title: true, text: true },
      orderBy: { title: 'asc' },
    });
    res.json({ quickReplies });
  } catch (err) {
    logger.error({ err }, '[listQuickReplies] ошибка');
    res.status(500).json({ error: 'Не удалось загрузить готовые ответы' });
  }
}

export async function createQuickReply(req: Request, res: Response) {
  const data = parseQuickReply(req.body);
  if (!data) return res.status(400).json({ error: QUICK_REPLY_ERROR });
  try {
    const created = await prisma.quickReply.create({
      data: { ...data, organizationId: res.locals.organizationId },
      select: { id: true, title: true, text: true },
    });
    res.status(201).json(created);
  } catch (err) {
    logger.error({ err }, '[createQuickReply] ошибка');
    res.status(500).json({ error: 'Не удалось сохранить готовый ответ' });
  }
}

export async function updateQuickReply(req: Request, res: Response) {
  const data = parseQuickReply(req.body);
  if (!data) return res.status(400).json({ error: QUICK_REPLY_ERROR });
  try {
    const where = { id: Number(req.params.id) || 0, organizationId: res.locals.organizationId };
    const { count } = await prisma.quickReply.updateMany({ where, data });
    if (!count) return res.status(404).json({ error: 'Готовый ответ не найден' });
    res.json({ id: where.id, ...data });
  } catch (err) {
    logger.error({ err }, '[updateQuickReply] ошибка');
    res.status(500).json({ error: 'Не удалось сохранить готовый ответ' });
  }
}

export async function deleteQuickReply(req: Request, res: Response) {
  try {
    const { count } = await prisma.quickReply.deleteMany({
      where: { id: Number(req.params.id) || 0, organizationId: res.locals.organizationId },
    });
    if (!count) return res.status(404).json({ error: 'Готовый ответ не найден' });
    res.status(204).end();
  } catch (err) {
    logger.error({ err }, '[deleteQuickReply] ошибка');
    res.status(500).json({ error: 'Не удалось удалить готовый ответ' });
  }
}
