import {
  getSocketReadyState,
  isSocketActive,
  isSocketOpen,
  mapDeliveryStatus,
  shouldReconnect,
  statusesReplaceableBy,
  toRetryMessage,
} from '../baileysHelpers';

const sock = (ws: object) => ({ ws }) as any;

describe('состояние сокета Baileys 7', () => {
  it('определяется по флагам обёртки, а не по readyState', () => {
    expect(getSocketReadyState(sock({ isOpen: true }))).toBe(1);
    expect(getSocketReadyState(sock({ isConnecting: true }))).toBe(0);
    expect(getSocketReadyState(sock({ isClosed: true }))).toBe(3);
    expect(getSocketReadyState(undefined)).toBeUndefined();
  });

  it('подключающийся сокет активен, но не открыт', () => {
    expect(isSocketActive(sock({ isConnecting: true }))).toBe(true);
    expect(isSocketOpen(sock({ isConnecting: true }))).toBe(false);
    expect(isSocketActive(sock({ isClosing: true }))).toBe(false);
  });
});

describe('shouldReconnect', () => {
  it.each([408, 428, 500, 503, 515, undefined])('переподключается после обрыва с кодом %s', (statusCode) => {
    expect(shouldReconnect({ statusCode })).toBe(true);
  });

  it('не переподключается после выхода, вытеснения и ручного отключения', () => {
    expect(shouldReconnect({ statusCode: 401 })).toBe(false);
    expect(shouldReconnect({ statusCode: 440 })).toBe(false);
    expect(shouldReconnect({ message: 'Stream Errored (conflict)' })).toBe(false);
    expect(shouldReconnect({ statusCode: 428, manualReason: 'manual' })).toBe(false);
  });
});

describe('toRetryMessage', () => {
  it('возвращает собственный текст', () => {
    expect(toRetryMessage({ fromMe: true, type: 'text', content: 'Привет' })).toEqual({ conversation: 'Привет' });
  });

  it('не возвращает чужие сообщения, медиа и неизвестные ID', () => {
    expect(toRetryMessage({ fromMe: false, type: 'text', content: 'секрет' })).toBeUndefined();
    expect(toRetryMessage({ fromMe: true, type: 'image', content: 'подпись' })).toBeUndefined();
    expect(toRetryMessage(null)).toBeUndefined();
  });
});

describe('статусы доставки', () => {
  it('переводит коды WhatsApp', () => {
    expect([0, 1, 2, 3, 4, 5].map(mapDeliveryStatus)).toEqual([
      'failed', 'pending', 'sent', 'delivered', 'read', 'read',
    ]);
    expect(mapDeliveryStatus(undefined)).toBeUndefined();
  });

  it('не откатывает прочитанное назад', () => {
    expect(statusesReplaceableBy('delivered')).not.toContain('read');
    expect(statusesReplaceableBy('read')).toEqual(expect.arrayContaining(['sent', 'delivered']));
    expect(statusesReplaceableBy('failed')).not.toContain('delivered');
  });
});
