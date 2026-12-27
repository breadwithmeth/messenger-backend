import axios from 'axios';
import prisma from '../config/prisma.js';
import { createLogger } from '../config/logging.js';

const logger = createLogger();

/** Расходы есть только в новых версиях Graph API, поэтому версию номера здесь не используем. */
const GRAPH = 'https://graph.facebook.com/v27.0';
const CACHE_MS = 10 * 60_000;
const DAY = 86_400;

export type BillingPoint = { start: number; pricing_category?: string; pricing_type?: string; volume?: number; cost?: number };
export type BillingMonth = {
  total: number;
  previousTotal: number;
  daily: Array<{ date: string; cost: number; messages: number }>;
  categories: Array<{ category: string; paid: number; free: number; cost: number }>;
};
export type BillingAccount = { id: string; name: string; currency: string | null; error: string | null } & Partial<BillingMonth>;

const shiftMonth = (month: string, by: number) => {
  const [year, index] = month.split('-').map(Number);
  return new Date(Date.UTC(year, index - 1 + by, 1)).toISOString().slice(0, 7);
};

/** Meta начинает сутки в полночь по времени аккаунта; середина суток попадает на ту же дату и в UTC. */
const pointDate = (point: BillingPoint) => new Date((point.start + DAY / 2) * 1000).toISOString().slice(0, 10);
const money = (value: number) => Math.round(value * 10_000) / 10_000;

export function summarizeBilling(points: BillingPoint[], month: string, today: string): BillingMonth {
  const previous = shiftMonth(month, -1);
  const byDate = new Map<string, { cost: number; messages: number }>();
  const byCategory = new Map<string, { paid: number; free: number; cost: number }>();
  let total = 0;
  let previousTotal = 0;

  for (const point of points) {
    const date = pointDate(point);
    const cost = Number(point.cost) || 0;
    const volume = Number(point.volume) || 0;
    if (date.startsWith(previous)) previousTotal += cost;
    if (!date.startsWith(month)) continue;

    total += cost;
    const day = byDate.get(date) ?? { cost: 0, messages: 0 };
    byDate.set(date, { cost: day.cost + cost, messages: day.messages + volume });

    const key = point.pricing_category ?? 'UNKNOWN';
    const category = byCategory.get(key) ?? { paid: 0, free: 0, cost: 0 };
    const isFree = point.pricing_type?.startsWith('FREE') ?? false;
    category[isFree ? 'free' : 'paid'] += volume;
    category.cost += cost;
    byCategory.set(key, category);
  }

  const daily: BillingMonth['daily'] = [];
  for (let time = Date.parse(`${month}-01T00:00:00Z`); ; time += DAY * 1000) {
    const date = new Date(time).toISOString().slice(0, 10);
    if (!date.startsWith(month) || date > today) break;
    const day = byDate.get(date) ?? { cost: 0, messages: 0 };
    daily.push({ date, cost: money(day.cost), messages: day.messages });
  }

  return {
    total: money(total),
    previousTotal: money(previousTotal),
    daily,
    categories: [...byCategory]
      .map(([category, value]) => ({ category, ...value, cost: money(value.cost) }))
      .sort((a, b) => b.cost - a.cost || b.paid + b.free - a.paid - a.free),
  };
}

function explain(error: any): string {
  const code = error?.response?.data?.error?.code;
  if (code === 190) return 'Meta не принимает токен этого номера: он истёк или отозван.';
  if (code === 10 || code === 100 || (code >= 200 && code <= 299)) {
    return 'Meta не отдала расходы. Скорее всего, у токена нет права whatsapp_business_management.';
  }
  if (code === 4 || code === 80007 || code === 80008) return 'Слишком много запросов к Meta. Повторите через несколько минут.';
  return 'Meta не ответила. Повторите позже.';
}

async function loadAccount(id: string, token: string, name: string, month: string, today: string): Promise<BillingAccount> {
  const get = (fields: string) =>
    axios.get(`${GRAPH}/${encodeURIComponent(id)}`, {
      params: { fields },
      headers: { Authorization: `Bearer ${token}` },
      timeout: 20_000,
    });
  // По дню запаса с каждой стороны: часовой пояс аккаунта неизвестен.
  const start = Date.parse(`${shiftMonth(month, -1)}-01T00:00:00Z`) / 1000 - DAY;
  const end = Math.min(Date.parse(`${shiftMonth(month, 1)}-01T00:00:00Z`) / 1000 + DAY, Math.floor(Date.now() / 1000));

  const [analytics, account] = await Promise.allSettled([
    get(`pricing_analytics.start(${start}).end(${end}).granularity(DAILY).dimensions(PRICING_CATEGORY,PRICING_TYPE)`),
    get('name,currency'),
  ]);
  const info = account.status === 'fulfilled' ? account.value.data : null;
  const base = { id, name: info?.name || name, currency: info?.currency ?? null };

  if (analytics.status === 'rejected') {
    const details = analytics.reason?.response?.data?.error;
    logger.warn(`[WABA billing] ${id}: ${details?.code ?? ''} ${details?.message ?? analytics.reason?.message}`);
    return { ...base, error: explain(analytics.reason) };
  }
  const points = (analytics.value.data?.pricing_analytics?.data ?? []).flatMap((item: any) => item.data_points ?? []);
  return { ...base, error: null, ...summarizeBilling(points, month, today) };
}

const cache = new Map<string, { at: number; accounts: BillingAccount[] }>();

export async function getBilling(organizationId: number, month: string, today: string): Promise<BillingAccount[]> {
  const key = `${organizationId}:${month}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.accounts;

  const phones = await prisma.organizationPhone.findMany({
    where: { organizationId, connectionType: 'waba', wabaId: { not: null }, wabaAccessToken: { not: null } },
    select: { wabaId: true, wabaAccessToken: true, displayName: true, phoneJid: true },
    orderBy: { id: 'asc' },
  });
  // Несколько номеров могут относиться к одному аккаунту, а счёт у него общий.
  const byAccount = new Map(phones.filter((phone) => phone.wabaId).map((phone) => [phone.wabaId!, phone]));
  const accounts = await Promise.all(
    [...byAccount].map(([id, phone]) =>
      loadAccount(id, phone.wabaAccessToken!, phone.displayName || phone.phoneJid.split('@')[0], month, today)
    )
  );
  if (accounts.every((account) => !account.error)) cache.set(key, { at: Date.now(), accounts });
  return accounts;
}
