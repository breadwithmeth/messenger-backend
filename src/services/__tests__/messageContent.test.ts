import { isQuietType, parseBaileysContent, parseWabaContent, UNSUPPORTED_TEXT } from '../messageContent';

describe('WhatsApp Business', () => {
  it('реакция показывает эмодзи и сообщение', () => {
    const message = { type: 'reaction', reaction: { emoji: '👍', message_id: 'x' } };
    expect(parseWabaContent(message, 'Заказ\nпринят')).toEqual({ type: 'reaction', content: 'Реакция 👍 на сообщение «Заказ принят»' });
    expect(parseWabaContent(message)?.content).toBe('Реакция 👍');
    expect(parseWabaContent({ type: 'reaction', reaction: {} })?.content).toBe('Клиент убрал реакцию');
  });

  it('контакты: имя и телефон каждого', () => {
    const contacts = [
      { name: { formatted_name: 'Тест' }, phones: [{ phone: '+7 700 000 00 01', wa_id: '77000000001' }] },
      { name: { first_name: 'Два' } },
    ];
    expect(parseWabaContent({ type: 'contacts', contacts })).toEqual({
      type: 'contact',
      content: 'Контакт: Тест, +7 700 000 00 01\nКонтакт: Два',
    });
  });

  it('смена номера, альбом, неизвестный тип', () => {
    const system = { type: 'user_changed_number', wa_id: '77000000002', body: 'User A changed' };
    expect(parseWabaContent({ type: 'system', system })?.content).toBe('Клиент сменил номер WhatsApp. Новый номер: +77000000002');
    expect(parseWabaContent({ type: 'unsupported', unsupported: { type: 'album' } })).toBeNull();
    expect(parseWabaContent({ type: 'unsupported', unsupported: { type: 'unknown' } })?.content).toBe(UNSUPPORTED_TEXT);
    expect(parseWabaContent({ type: 'новый_тип' })?.type).toBe('unsupported');
  });
});

describe('телефон по QR', () => {
  const parse = (message: any) => parseBaileysContent(message);

  it('обычный текст и ответ на медиа', () => {
    expect(parse({ conversation: 'привет' })).toEqual({ type: 'text', content: 'привет' });
    const contextInfo = { stanzaId: 'Q', quotedMessage: { imageMessage: {} } };
    expect(parse({ extendedTextMessage: { text: 'да', contextInfo } })).toEqual({
      type: 'text', content: 'да', quoted: { id: 'Q', text: '[Изображение]' },
    });
    expect(parse({ imageMessage: { caption: 'вот', contextInfo } })?.quoted?.id).toBe('Q');
  });

  it('достаёт содержимое из обёрток, даже если первым идёт messageContextInfo', () => {
    const document = { documentMessage: { fileName: 'a.pdf', caption: 'счёт' } };
    const wrapped = { messageContextInfo: {}, documentWithCaptionMessage: { message: document } };
    expect(parse(wrapped)).toMatchObject({ type: 'document', content: 'счёт', media: { kind: 'document' } });
    expect(parse({ messageContextInfo: {}, ephemeralMessage: { message: wrapped } })?.type).toBe('document');
    expect(parse({ associatedChildMessage: { message: { imageMessage: {} } } })?.type).toBe('image');
  });

  it('видео скачивается, кружок тоже', () => {
    expect(parse({ videoMessage: { caption: 'к' } })).toMatchObject({ content: 'к', media: { kind: 'video' } });
    expect(parse({ ptvMessage: {} })?.media?.kind).toBe('video');
  });

  it('контакт с телефоном из vCard', () => {
    const vcard = 'BEGIN:VCARD\nFN:Тест\nitem1.TEL;waid=77000000001:+7 700 000 00 01\nEND:VCARD';
    expect(parse({ contactMessage: { displayName: 'Тест', vcard } })?.content).toBe('Контакт: Тест, +7 700 000 00 01');
  });

  it('реакции, удаление и правка', () => {
    expect(parse({ reactionMessage: { text: '❤️', key: { id: 'R' } } })).toEqual({
      type: 'reaction', content: 'Реакция ❤️', targetId: 'R', emoji: '❤️',
    });
    expect(parse({ protocolMessage: { type: 0, key: { id: 'D' } } })).toMatchObject({ type: 'protocol', targetId: 'D' });
    expect(parse({ protocolMessage: { type: 14, editedMessage: { conversation: 'две штуки' } } })).toEqual({
      type: 'text', content: 'Сообщение исправлено:\n\nдве штуки',
    });
    expect(isQuietType('reaction') && isQuietType('protocol')).toBe(true);
  });

  it('служебные данные не сохраняются, неизвестное видно', () => {
    expect(parse({ protocolMessage: { type: 4 } })).toBeNull();
    expect(parse({ senderKeyDistributionMessage: {}, messageContextInfo: {} })).toBeNull();
    expect(parse({ albumMessage: { expectedImageCount: 2 }, messageContextInfo: {} })).toBeNull();
    expect(parse({ messageContextInfo: {} })?.type).toBe('unsupported');
    expect(parse(null)).toBeNull();
  });

  it('кнопки, опрос и шаблон', () => {
    expect(parse({ buttonsResponseMessage: { selectedDisplayText: 'Да' } })?.content).toBe('Да');
    expect(parse({ messageContextInfo: {}, pollCreationMessageV3: { name: 'Когда?', options: [{ optionName: 'Сегодня' }] } })?.content)
      .toBe('Опрос: Когда?\n• Сегодня');
    expect(parse({ templateMessage: { hydratedTemplate: { hydratedContentText: 'Код' } } })?.content).toBe('Код');
  });
});
