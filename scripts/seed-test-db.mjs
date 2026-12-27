// Наполняет локальную тестовую базу правдоподобными данными.
// Запуск: npm run seed:test   (база очищается, поэтому работает только с messenger_test на этом компьютере)
import 'dotenv/config';
import bcrypt from 'bcrypt';
import { PrismaClient } from '@prisma/client';

const url = new URL(process.env.DATABASE_URL ?? 'postgresql://none');
if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname !== '/messenger_test') {
  console.error('Остановлено: DATABASE_URL должен указывать на локальную базу messenger_test.');
  process.exit(1);
}

const PASSWORD = 'test12345';
const prisma = new PrismaClient();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const now = Date.now();

// Предсказуемый генератор: данные одинаковы при каждом запуске.
let state = 20261227;
const rnd = () => ((state = (state * 1103515245 + 12345) % 2147483648) / 2147483648);
const int = (min, max) => min + Math.floor(rnd() * (max - min + 1));
const pick = (list) => list[int(0, list.length - 1)];

const NAMES = ['Айгерим Сатпаева', 'Данияр Ахметов', 'Ольга Ким', 'Тимур Жаксылыков', 'Елена Морозова', 'Арман Оспанов', 'Мария Цой', 'Руслан Бекетов', 'Динара Нурланова', 'Павел Соколов', 'Жанна Абдрахманова', 'Игорь Литвинов', 'Сауле Касымова', 'Виктор Пак', 'Асель Тулегенова', 'Наталья Волкова', 'Ерлан Мусин', 'Камила Рахимова', 'Сергей Титов', 'Алия Ибраева'];
const DIALOGS = [
  ['Здравствуйте! Когда приедет заказ?', 'Добрый день! Курьер будет у вас через 20 минут.', 'Спасибо, жду'],
  ['Можно поменять адрес доставки?', 'Да, напишите новый адрес и номер подъезда.', 'Абая 45, подъезд 2', 'Готово, адрес обновлён.'],
  ['В заказе не хватает одной позиции', 'Извините за неудобство. Какой именно?', 'Сок апельсиновый 1 л', 'Привезём бесплатно в течение часа.'],
  ['Работаете 31 декабря?', 'Да, 31 декабря работаем до 20:00.', 'Отлично, спасибо!'],
  ['Как оплатить через Kaspi?', 'Пришлём счёт на ваш номер, подтвердите, пожалуйста, телефон.', 'Да, на этот номер'],
  ['Есть подарочные наборы?', 'Есть три варианта, сейчас пришлю фото и цены.', 'Буду ждать'],
  ['Хочу вернуть товар', 'Подскажите номер заказа и причину возврата.', 'Заказ 48213, не подошёл размер', 'Оформили, деньги вернутся за 3 дня.'],
];
const OPENERS = ['Подскажите, где мой заказ?', 'Здравствуйте, есть кто-нибудь?', 'Оплата прошла, а статус не изменился', 'Можно доставку на вечер 30 декабря?', 'Не могу дозвониться курьеру', 'Сколько стоит доставка за город?'];

await prisma.$executeRawUnsafe('TRUNCATE TABLE "Organization", "Client", "Session" RESTART IDENTITY CASCADE');

const org = await prisma.organization.create({ data: { name: 'Тестовая организация' } });
const organizationId = org.id;
const passwordHash = await bcrypt.hash(PASSWORD, 10);
const people = [
  ['admin@example.test', 'Администратор', 'admin', true, 1],
  ['manager@example.test', 'Гульнара Исаева', 'manager', false, 3],
  ['aidos@example.test', 'Айдос Серик', 'employee', false, 2],
  ['irina@example.test', 'Ирина Лебедева', 'employee', false, 4],
  ['madina@example.test', 'Мадина Омарова', 'employee', false, 190],
];
const users = [];
for (const [email, name, role, isHr, seenMinutesAgo] of people) {
  users.push(await prisma.user.create({ data: { organizationId, email, name, role, isHr, passwordHash, lastSeenAt: new Date(now - seenMinutesAgo * MIN) } }));
}
await prisma.user.create({ data: { organizationId, email: 'former@example.test', name: 'Олег Дёмин', role: 'employee', isActive: false, passwordHash } });
const operators = users.slice(2);

// Номера типа waba без токена: сервер не будет открывать для них сессии WhatsApp.
const phones = [];
for (const [jid, displayName] of [['77000000001', 'Доставка Алматы'], ['77000000002', 'Поддержка']]) {
  phones.push(await prisma.organizationPhone.create({ data: { organizationId, phoneJid: `${jid}@s.whatsapp.net`, displayName, status: 'connected', connectionType: 'waba', lastConnectedAt: new Date() } }));
}

await prisma.quickReply.createMany({ data: [
  { organizationId, title: 'Приветствие', text: 'Здравствуйте! Чем могу помочь?' },
  { organizationId, title: 'График в праздники', text: '31 декабря работаем до 20:00, 1 января — выходной, со 2 января — как обычно.' },
  { organizationId, title: 'Уточнить заказ', text: 'Подскажите, пожалуйста, номер заказа — проверю статус.' },
  { organizationId, title: 'Завершение', text: 'Рады были помочь! Если появятся вопросы, напишите сюда же.' },
] });
await prisma.organizationSettings.create({ data: { organizationId } });
const widget = await prisma.websiteWidget.create({ data: { organizationId, publicKey: 'test-widget', name: 'Сайт' } });

const TAGS = ['доставка', 'оплата', 'возврат', 'новый заказ'];
let ticketNumber = 1000;
const CHATS = 90;
for (let i = 0; i < CHATS; i += 1) {
  const channel = pick(['whatsapp', 'whatsapp', 'whatsapp', 'telegram', 'website']);
  const isLive = i >= CHATS - 24;
  const ageDays = isLive ? 0 : 1 + rnd() * 27;
  // Днём обращений больше, чем ночью (UTC+5).
  const hour = Math.min(23, Math.max(0, Math.round(14 + (rnd() + rnd() + rnd() - 1.5) * 7)));
  let start = isLive ? now - int(10, 600) * MIN : Math.floor((now - ageDays * DAY) / DAY) * DAY + (hour - 5) * HOUR + int(0, 59) * MIN;
  const operator = isLive && i % 4 === 0 ? null : pick(operators);
  const waits = isLive && i % 2 === 0;
  const name = NAMES[i % NAMES.length];
  ticketNumber += 1;
  const phone = pick(phones);
  const isHr = i % 30 === 7;

  const chat = await prisma.chat.create({ data: {
    organizationId, channel, name, ticketNumber, isHr,
    remoteJid: channel === 'whatsapp' ? `7701${String(1000000 + i * 7919).slice(-7)}@s.whatsapp.net` : null,
    receivingPhoneJid: channel === 'whatsapp' ? phone.phoneJid : null,
    organizationPhoneId: channel === 'whatsapp' ? phone.id : null,
    telegramUsername: channel === 'telegram' ? `client_${i}` : null,
    assignedUserId: operator?.id ?? null, assignedAt: operator ? new Date(start + 2 * MIN) : null,
    status: operator ? 'open' : 'new',
    priority: pick(['normal', 'normal', 'normal', 'low', 'high', 'urgent']),
    tags: i % 3 === 0 ? null : JSON.stringify(TAGS.slice(i % TAGS.length).slice(0, 1 + (i % 2))),
    createdAt: new Date(start),
    ...(channel === 'website' ? { websiteWidgetId: widget.id, websiteSession: { create: { websiteWidgetId: widget.id, tokenHash: 'test', visitorName: name } } } : {}),
  } });
  await prisma.ticketHistory.create({ data: { chatId: chat.id, changeType: 'ticket_created', newValue: String(ticketNumber), description: `Создан тикет #${ticketNumber}`, createdAt: new Date(start) } });

  let at = start;
  const lines = operator ? [...pick(DIALOGS)] : [pick(OPENERS)];
  if (operator && !waits && lines.length % 2 === 1) lines.push('Всегда рады помочь! Хорошего дня.');
  if (operator && waits && lines.length % 2 === 0) lines.push(pick(OPENERS));
  const messages = lines.map((content, index) => {
    const fromMe = index % 2 === 1;
    if (index > 0) at += fromMe ? int(1, rnd() < 0.25 ? 70 : 12) * MIN : int(1, 9) * MIN;
    return { organizationId, chatId: chat.id, channel, content, fromMe, isHr, at,
      senderUserId: fromMe ? operator.id : null, organizationPhoneId: chat.organizationPhoneId, remoteJid: chat.remoteJid,
      status: fromMe ? pick(['sent', 'delivered', 'read']) : 'received' };
  });
  // Живые чаты не должны уходить в будущее.
  const shift = Math.max(0, at - (now - int(1, 45) * MIN));
  await prisma.message.createMany({ data: messages.map(({ at: ts, ...message }, index) => ({
    ...message, timestamp: new Date(ts - shift), isReadByOperator: message.fromMe || index < messages.length - 1 || !waits,
  })) });
  at -= shift;
  const unread = messages.at(-1).fromMe ? 0 : 1;

  if (!isLive) {
    const closedAt = new Date(Math.min(at + int(5, 240) * MIN, now - MIN));
    await prisma.chat.update({ where: { id: chat.id }, data: { status: 'closed', closedAt, closeReason: 'Решено', lastMessageAt: new Date(at), unreadCount: 0 } });
    await prisma.message.updateMany({ where: { chatId: chat.id }, data: { isReadByOperator: true } });
    await prisma.ticketHistory.create({ data: { chatId: chat.id, userId: operator.id, changeType: 'status_changed', oldValue: 'open', newValue: 'closed', description: 'Тикет закрыт сотрудником: решено', createdAt: closedAt } });
  } else {
    await prisma.chat.update({ where: { id: chat.id }, data: { lastMessageAt: new Date(at), unreadCount: unread } });
  }
}

console.log(`Готово: ${CHATS} чатов, сотрудников ${users.length + 1}.`);
console.log(`Вход: ${people.map(([email]) => email).join(', ')}; пароль — в scripts/seed-test-db.mjs`);
await prisma.$disconnect();
