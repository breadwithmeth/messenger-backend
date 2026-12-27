import { Request, Response } from 'express';
import { createLogger } from '../config/logging.js';
import { getBilling } from '../services/wabaBilling.js';

const logger = createLogger();
const TIMEZONE = process.env.ORGANIZATION_TIMEZONE || 'Asia/Almaty';

/** GET /api/waba/billing?month=2026-12 — расходы WhatsApp Business за месяц. */
export const getWabaBilling = async (req: Request, res: Response) => {
  // en-CA даёт формат YYYY-MM-DD.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(new Date());
  const month = typeof req.query.month === 'string' && req.query.month ? req.query.month : today.slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month > today.slice(0, 7)) {
    return res.status(400).json({ error: 'Укажите месяц в виде 2026-12, не позже текущего.' });
  }
  try {
    res.json({ month, accounts: await getBilling(res.locals.organizationId, month, today) });
  } catch (error) {
    logger.error('[WABA billing] не удалось получить расходы:', error);
    res.status(500).json({ error: 'Не удалось загрузить расходы.' });
  }
};
