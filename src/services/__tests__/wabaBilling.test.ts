jest.mock('axios', () => ({ __esModule: true, default: { get: jest.fn() } }));
jest.mock('../../config/prisma', () => ({ __esModule: true, default: { organizationPhone: { findMany: jest.fn() } } }));
jest.mock('../../config/logging', () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }));

import axios from 'axios';
import prisma from '../../config/prisma';
import { getBilling, summarizeBilling } from '../wabaBilling';

const at = (iso: string) => Date.parse(iso) / 1000;
const get = axios.get as jest.Mock;
const findMany = prisma.organizationPhone.findMany as jest.Mock;
const phone = (wabaId: string) => ({ wabaId, wabaAccessToken: 'test', displayName: 'Номер', phoneJid: '1@s.whatsapp.net' });

describe('расходы WhatsApp', () => {
  it('раскладывает по дням и категориям, прошлый месяц считает отдельно', () => {
    const result = summarizeBilling(
      [
        // Полночь аккаунта в UTC+5: по UTC это ещё предыдущий день.
        { start: at('2026-11-30T19:00:00Z'), pricing_category: 'SERVICE', pricing_type: 'REGULAR', volume: 10, cost: 0.1 },
        { start: at('2026-12-01T19:00:00Z'), pricing_category: 'SERVICE', pricing_type: 'FREE_CUSTOMER_SERVICE', volume: 5, cost: 0 },
        { start: at('2026-12-01T19:00:00Z'), pricing_category: 'UTILITY', pricing_type: 'REGULAR', volume: 2, cost: 0.2 },
        { start: at('2026-11-29T19:00:00Z'), pricing_category: 'UTILITY', pricing_type: 'REGULAR', volume: 9, cost: 3 },
        { start: at('2026-10-30T19:00:00Z'), pricing_category: 'UTILITY', pricing_type: 'REGULAR', volume: 9, cost: 7 },
      ],
      '2026-12',
      '2026-12-03'
    );
    expect(result).toEqual({
      total: 0.3,
      previousTotal: 3,
      daily: [
        { date: '2026-12-01', cost: 0.1, messages: 10 },
        { date: '2026-12-02', cost: 0.2, messages: 7 },
        { date: '2026-12-03', cost: 0, messages: 0 },
      ],
      categories: [
        { category: 'UTILITY', paid: 2, free: 0, cost: 0.2 },
        { category: 'SERVICE', paid: 10, free: 5, cost: 0.1 },
      ],
    });
  });

  it('один аккаунт запрашивает один раз и помнит ответ', async () => {
    findMany.mockResolvedValue([phone('A'), phone('A')]);
    get.mockImplementation((_url, { params }) =>
      Promise.resolve({ data: params.fields.startsWith('pricing') ? { pricing_analytics: { data: [] } } : { name: 'Счёт', currency: 'USD' } })
    );
    const [account, ...rest] = await getBilling(1, '2026-12', '2026-12-03');
    expect(rest).toHaveLength(0);
    expect(account).toMatchObject({ name: 'Счёт', currency: 'USD', total: 0, error: null });
    await getBilling(1, '2026-12', '2026-12-03');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('объясняет отказ и не прячет его за нулём', async () => {
    findMany.mockResolvedValue([phone('B')]);
    get.mockRejectedValue({ response: { data: { error: { code: 200, message: 'no' } } } });
    const [account] = await getBilling(2, '2026-12', '2026-12-03');
    expect(account.error).toContain('whatsapp_business_management');
    expect(account.total).toBeUndefined();
  });
});
