// Проверки на настоящем Postgres: правила тикетов, показатели, сотрудники.
// Запуск: npm run test:db. Без TEST_DATABASE_URL пропускаются.
const url = process.env.TEST_DATABASE_URL;
if (url) {
  const { hostname, pathname } = new URL(url);
  // Тесты очищают базу, поэтому допускается только отдельная локальная.
  if (!['127.0.0.1', 'localhost'].includes(hostname) || !pathname.endsWith('_ci')) {
    throw new Error('TEST_DATABASE_URL должен указывать на локальную базу с именем *_ci');
  }
  process.env.DATABASE_URL = url;
}

jest.mock('../socketService', () => ({ notifyChatsUpdated: jest.fn() }));
jest.mock('../../config/logging', () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import { reopenWebsiteChatIfNeeded } from '../websiteWidgetService';
import prisma from '../../config/prisma';
import { runTicketAutomation } from '../ticketAutomation';
import { findWaitingChats } from '../waitingService';
import { getChatSummary } from '../../controllers/chatSummaryController';
import { getDashboard } from '../../controllers/dashboardController';
import { updateUser } from '../../controllers/userController';

const suite = url ? describe : describe.skip;
const now = new Date('2026-12-20T12:00:00Z');
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

let org: number;
let operator: number;
let admin: number;

/** steps: [минут назад, от клиента?, отправил бот?] */
async function chat(data: Record<string, unknown>, steps: Array<[number, 'client' | 'operator' | 'bot']>) {
  const last = steps[steps.length - 1];
  const row = await prisma.chat.create({
    data: {
      organizationId: org,
      channel: 'telegram',
      ticketNumber: Math.floor(Math.random() * 1e9),
      status: 'open',
      lastMessageAt: ago(last[0]),
      ...data,
    } as any,
  });
  for (const [minutes, who] of steps) {
    await prisma.message.create({
      data: {
        organizationId: org,
        chatId: row.id,
        channel: 'telegram',
        content: who,
        fromMe: who !== 'client',
        senderUserId: who === 'operator' ? operator : null,
        timestamp: ago(minutes),
      },
    });
  }
  return row.id;
}

const load = (id: number) => prisma.chat.findUniqueOrThrow({ where: { id }, include: { ticketHistory: true } });
const settings = (data: Record<string, unknown>) =>
  prisma.organizationSettings.upsert({
    where: { organizationId: org },
    create: { organizationId: org, ...data },
    update: data,
  });

function response(locals: Record<string, unknown>) {
  const res: any = { locals, statusCode: 200 };
  res.status = (code: number) => ((res.statusCode = code), res);
  res.json = (body: unknown) => ((res.body = body), res);
  return res;
}

suite('работа с базой', () => {
  beforeEach(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "Organization" RESTART IDENTITY CASCADE');
    org = (await prisma.organization.create({ data: { name: 'test' } })).id;
    const user = (email: string, role: string) =>
      prisma.user.create({ data: { organizationId: org, email, role, passwordHash: 'x', name: email } });
    operator = (await user('op@example.test', 'employee')).id;
    admin = (await user('admin@example.test', 'admin')).id;
  });
  afterAll(() => prisma.$disconnect());

  describe('кто ждёт ответа', () => {
    it('считает от первого неотвеченного сообщения клиента', async () => {
      const waiting = await chat({}, [[90, 'client'], [80, 'operator'], [40, 'client'], [10, 'client']]);
      await chat({}, [[50, 'client'], [5, 'operator']]);
      await chat({ status: 'closed' }, [[50, 'client']]);
      const rows = await findWaitingChats(org, { includeHr: true });
      expect(rows.map((row) => row.chatId)).toEqual([waiting]);
      expect(rows[0].waitingSince).toEqual(ago(40));
    });

    it('после передачи оператору ответы бота не считаются', async () => {
      const id = await chat({}, [[90, 'client'], [60, 'client'], [59, 'bot']]);
      expect(await findWaitingChats(org, { includeHr: true })).toHaveLength(0);
      await prisma.botDialog.create({ data: { chatId: id, handedOff: true, handedOffAt: ago(59) } });
      const [row] = await findWaitingChats(org, { includeHr: true });
      expect(row.waitingSince).toEqual(ago(59));
    });

    it('реакция клиента ответа не требует', async () => {
      const id = await chat({}, [[50, 'client'], [40, 'operator']]);
      const add = (type: string, minutes: number) =>
        prisma.message.create({
          data: { organizationId: org, chatId: id, channel: 'whatsapp', type, content: 'x', fromMe: false, timestamp: ago(minutes) },
        });
      await add('reaction', 30);
      expect(await findWaitingChats(org, { includeHr: true })).toHaveLength(0);
      await add('contact', 20);
      expect((await findWaitingChats(org, { includeHr: true }))[0].waitingSince).toEqual(ago(20));
    });

    it('скрывает HR-чаты без доступа', async () => {
      await chat({ isHr: true }, [[10, 'client']]);
      expect(await findWaitingChats(org, { includeHr: false })).toHaveLength(0);
    });
  });

  describe('автозакрытие', () => {
    it('ничего не делает, пока выключено', async () => {
      const id = await chat({}, [[9000, 'client'], [8000, 'operator']]);
      await settings({});
      expect(await runTicketAutomation(now)).toEqual({ closed: 0, released: 0, escalated: 0 });
      expect((await load(id)).status).toBe('open');
    });

    it('закрывает только чаты, где молчит клиент', async () => {
      const day = 24 * 60;
      await settings({ autoCloseEnabled: true, autoCloseHours: 24 });
      const silent = await chat({}, [[day + 60, 'client'], [day + 30, 'operator']]);
      const fresh = await chat({}, [[day, 'client'], [day - 30, 'operator']]);
      const unanswered = await chat({}, [[day + 90, 'operator'], [day + 60, 'client']]);
      const parked = await chat({ status: 'pending' }, [[day + 60, 'client'], [day + 30, 'operator']]);
      const hr = await chat({ isHr: true }, [[day + 60, 'client'], [day + 30, 'operator']]);

      expect((await runTicketAutomation(now)).closed).toBe(1);

      const closed = await load(silent);
      expect(closed).toMatchObject({ status: 'closed', closedAt: now, closeReason: 'Клиент не ответил за 24 ч' });
      expect(closed.ticketHistory.map((item) => item.changeType)).toEqual(['auto_closed']);

      // Клиент написал снова: новый тикет не должен хранить причину закрытия прошлого.
      await prisma.$transaction((tx) => reopenWebsiteChatIfNeeded(tx, closed));
      expect(await load(silent)).toMatchObject({ status: 'new', closedAt: null, closeReason: null });
      for (const id of [fresh, unanswered, hr]) expect((await load(id)).status).toBe('open');
      expect((await load(parked)).status).toBe('pending');
      expect((await runTicketAutomation(now)).closed).toBe(0);
    });

    it('закрывает решённые тикеты после срока', async () => {
      await settings({ closeResolvedEnabled: true, closeResolvedHours: 1 });
      const old = await chat({ status: 'resolved', resolvedAt: ago(61) }, [[70, 'operator']]);
      const recent = await chat({ status: 'resolved', resolvedAt: ago(30) }, [[70, 'operator']]);
      await runTicketAutomation(now);
      expect((await load(old)).status).toBe('closed');
      expect((await load(recent)).status).toBe('resolved');
    });
  });

  it('повышает приоритет и возвращает забытый чат в очередь, но не только что взятый', async () => {
    await settings({ escalateEnabled: true, slaMinutes: 15, autoReleaseEnabled: true, autoReleaseMinutes: 60 });
    const forgotten = await chat({ assignedUserId: operator, assignedAt: ago(200) }, [[70, 'client']]);
    const justTaken = await chat({ assignedUserId: operator, assignedAt: ago(2), priority: 'urgent' }, [[70, 'client']]);

    expect(await runTicketAutomation(now)).toEqual({ closed: 0, released: 1, escalated: 1 });
    expect(await load(forgotten)).toMatchObject({ assignedUserId: null, priority: 'high' });
    expect(await load(justTaken)).toMatchObject({ assignedUserId: operator, priority: 'urgent' });
  });

  it('показатели главной страницы считаются верно', async () => {
    const real = Date.now();
    const at = (minutes: number) => new Date(real - minutes * 60_000);
    const { id } = await prisma.chat.create({
      data: { organizationId: org, channel: 'telegram', status: 'open', ticketNumber: 1, assignedUserId: operator },
    });
    const message = (minutes: number, fromMe: boolean) =>
      prisma.message.create({
        data: { organizationId: org, chatId: id, content: 'x', fromMe, senderUserId: fromMe ? operator : null, timestamp: at(minutes) },
      });
    // Ответы через 10 и 30 минут, затем клиент ждёт 20 минут.
    await message(120, false);
    await message(118, false);
    await message(110, true);
    await message(100, false);
    await message(70, true);
    await message(20, false);
    await prisma.ticketHistory.createMany({
      data: [
        { chatId: id, changeType: 'ticket_created', newValue: '1' },
        { chatId: id, changeType: 'auto_closed', newValue: 'closed' },
      ],
    });

    const asAdmin = response({ organizationId: org, userId: admin, isHr: false });
    await getDashboard({ query: { days: '7' } } as any, asAdmin);
    expect(asAdmin.body.totals).toEqual({
      incoming: 4, outgoing: 2, opened: 1, closed: 1, autoClosed: 1, medianReplySeconds: 1200, slaPercent: 50,
    });
    expect(asAdmin.body.now).toMatchObject({ waiting: 1, overdue: 1, open: 1, unassigned: 0, mine: 0 });
    expect(asAdmin.body.previousTotals.incoming).toBe(0);
    expect(asAdmin.body.daily.reduce((sum: number, day: any) => sum + day.incoming, 0)).toBe(4);
    expect(asAdmin.body.hourly).toHaveLength(24);
    expect(asAdmin.body.operators).toHaveLength(2);
    expect(asAdmin.body.longestWaiting[0].chatId).toBe(id);

    const asOperator = response({ organizationId: org, userId: operator, isHr: false });
    await getDashboard({ query: {} } as any, asOperator);
    expect(asOperator.body.operators.map((item: any) => item.id)).toEqual([operator]);
  });

  it('счётчики чатов: вкладки сужаются по каналу и метке, меню считается целиком', async () => {
    await chat({ tags: '["оплата"]', assignedUserId: operator }, [[9, 'client']]);
    await chat({ tags: '["предоплата"]', channel: 'website' }, [[9, 'client'], [5, 'operator']]);
    await chat({ tags: '["оплата"]', status: 'closed' }, [[9, 'client']]);
    await chat({ tags: '["оплата"]', isHr: true }, [[9, 'client']]);
    const summary = async (query: Record<string, string>) => {
      const res = response({ organizationId: org, userId: operator, isHr: false });
      await getChatSummary({ query } as any, res);
      return res.body;
    };

    const whole = await summary({});
    expect(whole).toMatchObject({
      views: { all: 2, waiting: 1, mine: 1, unassigned: 1 },
      waitingTotal: 1,
      channels: { telegram: 1, website: 1 },
      tags: [{ name: 'оплата', count: 1 }, { name: 'предоплата', count: 1 }],
    });
    const byTag = await summary({ tag: 'оплата' });
    expect(byTag.views).toEqual({ all: 1, waiting: 1, mine: 1, unassigned: 0 });
    expect(byTag.channels).toEqual(whole.channels);
    expect((await summary({ channel: 'website' })).views.all).toBe(1);
  });

  describe('сотрудники', () => {
    const update = async (by: number, id: number, body: unknown) => {
      const res = response({});
      await updateUser({ user: { userId: by, organizationId: org }, params: { id: String(id) }, body } as any, res);
      return res;
    };

    it('отключение возвращает открытые чаты в очередь', async () => {
      const open = await chat({ assignedUserId: operator }, [[5, 'client']]);
      const res = await update(admin, operator, { isActive: false });
      expect(res.body).toMatchObject({ isActive: false, releasedChats: 1 });
      expect(res.body.passwordHash).toBeUndefined();
      expect((await load(open)).assignedUserId).toBeNull();
    });

    it('нельзя отключить себя, а менеджер не может назначить администратора', async () => {
      expect((await update(admin, admin, { isActive: false })).statusCode).toBe(400);
      await prisma.user.update({ where: { id: operator }, data: { role: 'manager' } });
      expect((await update(operator, admin, { isActive: false })).statusCode).toBe(403);
      expect((await update(operator, operator, { role: 'admin' })).statusCode).toBe(403);
    });
  });
});
