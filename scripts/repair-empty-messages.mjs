// Восстанавливает пустые сообщения WhatsApp Business по журналу WabaWebhookLog.
// По умолчанию только считает. Запись: npm run messages:repair -- --apply
// Файлы стикеров не скачивает, строки не удаляет.
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import ts from 'typescript';

const source = readFileSync(new URL('../src/services/messageContent.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: 'ESNext', target: 'ES2022' } });
const { parseWabaContent, quoteText, isQuietType } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);

const apply = process.argv.includes('--apply');
const prisma = new PrismaClient();
const STEP = 20000;
const stats = {};
const count = (key) => (stats[key] = (stats[key] ?? 0) + 1);

const empty = await prisma.$queryRaw`
  SELECT "id", "chatId", "whatsappMessageId" AS wamid FROM "Message"
  WHERE "channel" = 'whatsapp' AND "fromMe" = false AND "type" = 'text' AND btrim("content") = ''`;
const byWamid = new Map(empty.map((row) => [row.wamid, row]));
console.log(`Пустых сообщений: ${empty.length}`);

const [{ min, max }] = await prisma.$queryRaw`SELECT MIN("id") AS min, MAX("id") AS max FROM "WabaWebhookLog"`;
for (let from = min ?? 1; from <= (max ?? 0); from += STEP) {
  const found = await prisma.$queryRaw`
    SELECT msg FROM "WabaWebhookLog" l, LATERAL jsonb_array_elements(l."payload"->'messages') msg
    WHERE l."id" >= ${from} AND l."id" < ${from + STEP} AND l."eventType" = 'messages'
      AND msg->>'type' IN ('reaction', 'sticker', 'contacts', 'system', 'unsupported', 'order')`;
  for (const { msg } of found) {
    const row = byWamid.get(msg.id);
    if (!row) continue;
    byWamid.delete(msg.id);
    const target = msg.reaction?.message_id
      ? await prisma.message.findFirst({
          where: { chatId: row.chatId, whatsappMessageId: msg.reaction.message_id },
          select: { type: true, content: true },
        })
      : null;
    const quoted = target ? quoteText(target.type, target.content) : null;
    // Альбом без содержимого уже виден в чате: помечаем служебным, фото лежат рядом.
    const data = parseWabaContent(msg, quoted) ?? { type: 'system', content: 'Клиент отправил альбом' };
    count(data.type);
    if (!apply) continue;
    await prisma.message.updateMany({
      where: { id: row.id, type: 'text', content: '' },
      data: {
        ...data,
        ...(isQuietType(data.type) ? { isReadByOperator: true } : {}),
        ...(msg.reaction?.message_id ? { quotedMessageId: msg.reaction.message_id, quotedContent: quoted } : {}),
      },
    });
  }
}
console.log(apply ? 'Исправлено:' : 'Можно исправить (ничего не записано):', stats);
console.log(`Нет в журнале, останутся пустыми: ${byWamid.size}`);
await prisma.$disconnect();
