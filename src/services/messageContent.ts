import type { proto } from '@whiskeysockets/baileys';

/** Служебные события: ответа не требуют, тикет не открывают, непрочитанными не считаются. */
export const QUIET_TYPES = ['reaction', 'protocol', 'system'];
export const isQuietType = (type: string) => QUIET_TYPES.includes(type);

export const UNSUPPORTED_TEXT = 'Этот тип сообщения не поддерживается. Попросите клиента написать текстом.';

type Content = { type: string; content: string };
export type MediaKind = 'image' | 'video' | 'audio' | 'document' | 'sticker';
export type BaileysContent = Content & {
  media?: { kind: MediaKind; node: any };
  quoted?: { id?: string; text: string };
  /** Сообщение, к которому относится реакция или удаление. */
  targetId?: string;
  emoji?: string;
};

const LABELS: Record<string, string> = {
  image: '[Изображение]',
  video: '[Видео]',
  audio: '[Аудио]',
  document: '[Документ]',
  sticker: '[Стикер]',
  interactive_flow: '[Форма]',
};

/** Как показать сообщение в цитате. */
export const quoteText = (type: string, content?: string | null) => content?.trim() || LABELS[type] || '[Сообщение]';

const clip = (text: string, max = 80) => {
  const line = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(line);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : line;
};
const target = (quoted?: string | null) => (quoted?.trim() ? ` на сообщение «${clip(quoted)}»` : '');

export const reactionText = (emoji?: string | null, quoted?: string | null) =>
  emoji ? `Реакция ${emoji}${target(quoted)}` : 'Клиент убрал реакцию';

export const revokedText = (quoted?: string | null) =>
  quoted?.trim() ? `Клиент удалил сообщение «${clip(quoted)}»` : 'Клиент удалил сообщение';

export function locationText(
  location: { latitude?: number | null; longitude?: number | null; name?: string | null; address?: string | null },
  title = 'Геолокация'
) {
  const { latitude, longitude, name, address } = location;
  const place = [name, address !== name ? address : null].filter(Boolean).join(', ') || title;
  if (latitude == null || longitude == null) return `📍 ${place}`;
  return `📍 ${place}\nКоординаты: ${latitude}, ${longitude}\nКарта: https://www.google.com/maps?q=${latitude},${longitude}`;
}

const contactText = (contacts: Array<{ name?: string | null; phones: Array<string | null | undefined> }>) =>
  contacts
    .map(({ name, phones }) => {
      const known = [...new Set(phones.filter(Boolean))].join(', ');
      return `Контакт: ${[name?.trim(), known].filter(Boolean).join(', ') || 'без имени и номера'}`;
    })
    .join('\n') || 'Контакт: без имени и номера';

const vcardPhones = (vcard?: string | null) =>
  (vcard ?? '')
    .split(/\r?\n/)
    .filter((line) => /^([\w-]+\.)?TEL[;:]/i.test(line))
    .map((line) => line.slice(line.lastIndexOf(':') + 1).trim());

/**
 * Типы WhatsApp Business, у которых нет отдельной обработки в контроллере.
 * null — сообщение само по себе ничего не несёт и не сохраняется.
 */
export function parseWabaContent(message: any, quoted?: string | null): Content | null {
  switch (message?.type) {
    case 'reaction':
      return { type: 'reaction', content: reactionText(message.reaction?.emoji, quoted) };
    case 'sticker':
      return { type: 'sticker', content: '' };
    case 'contacts':
      return {
        type: 'contact',
        content: contactText(
          (message.contacts ?? []).map((contact: any) => ({
            name: contact.name?.formatted_name || contact.name?.first_name || contact.org?.company,
            phones: (contact.phones ?? []).map((phone: any) => phone.phone || phone.wa_id),
          }))
        ),
      };
    case 'system':
      return {
        type: 'system',
        content:
          message.system?.type === 'user_changed_number'
            ? `Клиент сменил номер WhatsApp${message.system.wa_id ? `. Новый номер: +${message.system.wa_id}` : ''}`
            : message.system?.body || 'Служебное сообщение WhatsApp',
      };
    case 'order': {
      const items = message.order?.product_items ?? [];
      const lines = items.map((item: any) => `• ${item.product_retailer_id} × ${item.quantity}`);
      return { type: 'order', content: ['Заказ из каталога WhatsApp', message.order?.text, ...lines].filter(Boolean).join('\n') };
    }
    case 'unsupported':
      // Фотографии альбома приходят следом отдельными сообщениями.
      if (message.unsupported?.type === 'album') return null;
      return { type: 'unsupported', content: UNSUPPORTED_TEXT };
    default:
      return { type: 'unsupported', content: UNSUPPORTED_TEXT };
  }
}

/** Не сообщения, а служебные данные внутри WhatsApp. */
const SILENT_KEYS = [
  'senderKeyDistributionMessage',
  'fastRatchetKeySenderKeyDistributionMessage',
  'albumMessage',
  'pinInChatMessage',
  'keepInChatMessage',
  'stickerSyncRmrMessage',
  'encReactionMessage',
  'pollUpdateMessage',
  'messageHistoryNotice',
  'limitSharingMessage',
  'placeholderMessage',
];

const PROTOCOL_REVOKE = 0;
const PROTOCOL_EDIT = 14;

function parseBody(m: proto.IMessage): BaileysContent | null {
  const media = (kind: MediaKind, node: any, content?: string | null): BaileysContent => ({
    type: kind,
    content: content ?? '',
    media: { kind, node },
  });
  const text = (content?: string | null): BaileysContent => ({ type: 'text', content: content || UNSUPPORTED_TEXT });

  if (m.conversation) return text(m.conversation);
  if (m.extendedTextMessage) return text(m.extendedTextMessage.text);
  if (m.imageMessage) return media('image', m.imageMessage, m.imageMessage.caption);
  if (m.videoMessage) return media('video', m.videoMessage, m.videoMessage.caption);
  if (m.ptvMessage) return media('video', m.ptvMessage);
  if (m.audioMessage) return media('audio', m.audioMessage);
  if (m.documentMessage) return media('document', m.documentMessage, m.documentMessage.caption);
  if (m.stickerMessage) return media('sticker', m.stickerMessage);
  if (m.lottieStickerMessage) return { type: 'sticker', content: '' };

  if (m.locationMessage) {
    const { degreesLatitude, degreesLongitude, name, address } = m.locationMessage;
    return { type: 'location', content: locationText({ latitude: degreesLatitude, longitude: degreesLongitude, name, address }) };
  }
  if (m.liveLocationMessage) {
    const { degreesLatitude, degreesLongitude, caption } = m.liveLocationMessage;
    return {
      type: 'live_location',
      content: locationText({ latitude: degreesLatitude, longitude: degreesLongitude, name: caption }, 'Клиент делится геопозицией'),
    };
  }
  const contacts = m.contactMessage ? [m.contactMessage] : m.contactsArrayMessage?.contacts;
  if (contacts) {
    return {
      type: 'contact',
      content: contactText(contacts.map((contact) => ({ name: contact.displayName, phones: vcardPhones(contact.vcard) }))),
    };
  }
  if (m.reactionMessage) {
    const { text: emoji, key } = m.reactionMessage;
    return { type: 'reaction', content: reactionText(emoji), targetId: key?.id ?? undefined, emoji: emoji || undefined };
  }
  if (m.protocolMessage) {
    const { type, key, editedMessage } = m.protocolMessage;
    if (type === PROTOCOL_REVOKE) return { type: 'protocol', content: revokedText(), targetId: key?.id ?? undefined };
    if (type === PROTOCOL_EDIT) {
      const edited = parseBaileysContent(editedMessage);
      return edited?.content ? { type: 'text', content: `Сообщение исправлено:\n\n${edited.content}` } : null;
    }
    return null;
  }

  if (m.buttonsResponseMessage) return text(m.buttonsResponseMessage.selectedDisplayText);
  if (m.templateButtonReplyMessage) return text(m.templateButtonReplyMessage.selectedDisplayText);
  if (m.listResponseMessage) return text(m.listResponseMessage.title);
  if (m.interactiveResponseMessage) return text(m.interactiveResponseMessage.body?.text);
  if (m.templateMessage) {
    const template = m.templateMessage.hydratedTemplate ?? m.templateMessage.hydratedFourRowTemplate;
    return text(
      [template?.hydratedTitleText, template?.hydratedContentText].filter(Boolean).join('\n\n') ||
        m.templateMessage.interactiveMessageTemplate?.body?.text
    );
  }
  if (m.interactiveMessage) return text(m.interactiveMessage.body?.text);
  if (m.buttonsMessage) return text(m.buttonsMessage.contentText);
  if (m.listMessage) return text([m.listMessage.title, m.listMessage.description].filter(Boolean).join('\n\n'));

  const poll = m.pollCreationMessage ?? m.pollCreationMessageV2 ?? m.pollCreationMessageV3;
  if (poll) return text([`Опрос: ${poll.name ?? ''}`.trim(), ...(poll.options ?? []).map((o) => `• ${o.optionName}`)].join('\n'));
  if (m.eventMessage) return text(['Мероприятие:', m.eventMessage.name, m.eventMessage.description].filter(Boolean).join(' '));
  if (m.groupInviteMessage) return text(`Приглашение в группу «${m.groupInviteMessage.groupName ?? ''}»`);
  if (m.productMessage) return text(['Товар:', m.productMessage.product?.title, m.productMessage.body].filter(Boolean).join(' '));
  if (m.orderMessage) {
    return { type: 'order', content: ['Заказ из каталога WhatsApp', m.orderMessage.message].filter(Boolean).join('\n') };
  }
  if (m.call) return { type: 'call', content: 'Звонок в WhatsApp' };

  const keys = Object.entries(m).filter(([, value]) => value != null).map(([key]) => key);
  if (keys.length === 0 || keys.some((key) => SILENT_KEYS.includes(key))) return null;
  return { type: 'unsupported', content: UNSUPPORTED_TEXT };
}

/** Исчезающие, одноразовые сообщения, документы с подписью и фото из альбома лежат внутри обёртки `{ message }`. */
function unwrap(message?: proto.IMessage | null): proto.IMessage | null | undefined {
  let current = message;
  for (let depth = 0; current && depth < 5; depth++) {
    const wrapper: any = Object.values(current).find((value: any) => value?.message && typeof value.message === 'object');
    if (!wrapper) break;
    current = wrapper.message;
  }
  return current;
}

/** Разбор сообщения с телефона, подключённого по QR. null — сохранять нечего. */
export function parseBaileysContent(message?: proto.IMessage | null): BaileysContent | null {
  const m = unwrap(message);
  if (!m) return null;
  const parsed = parseBody(m);
  if (!parsed) return null;

  const context = Object.values(m).find((value: any) => value?.contextInfo?.quotedMessage)?.contextInfo;
  if (context) {
    const quoted = parseBaileysContent(context.quotedMessage);
    parsed.quoted = { id: context.stanzaId ?? undefined, text: quoteText(quoted?.type ?? '', quoted?.content) };
  }
  return parsed;
}
