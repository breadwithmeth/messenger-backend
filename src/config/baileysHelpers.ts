import type { proto, WASocket } from '@whiskeysockets/baileys';

/** Значения совпадают с WebSocket.readyState. */
export const WS_STATE = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 } as const;

type SocketClientLike = {
  isOpen?: boolean;
  isConnecting?: boolean;
  isClosing?: boolean;
  isClosed?: boolean;
};

/**
 * В Baileys 7 `sock.ws` — обёртка без `readyState`, у неё есть только флаги
 * isOpen / isConnecting / isClosing / isClosed.
 */
export function getSocketReadyState(sock?: Pick<WASocket, 'ws'> | null): number | undefined {
  const ws = sock?.ws as SocketClientLike | undefined;
  if (!ws) return undefined;
  if (ws.isOpen) return WS_STATE.OPEN;
  if (ws.isConnecting) return WS_STATE.CONNECTING;
  if (ws.isClosing) return WS_STATE.CLOSING;
  return WS_STATE.CLOSED;
}

export function isSocketOpen(sock?: Pick<WASocket, 'ws'> | null): boolean {
  return getSocketReadyState(sock) === WS_STATE.OPEN;
}

export function isSocketActive(sock?: Pick<WASocket, 'ws'> | null): boolean {
  const state = getSocketReadyState(sock);
  return state === WS_STATE.CONNECTING || state === WS_STATE.OPEN;
}

const LOGGED_OUT = 401;
const CONNECTION_REPLACED = 440;

export function isConflictDisconnect(statusCode?: number, message?: string): boolean {
  const text = (message ?? '').toLowerCase();
  return statusCode === CONNECTION_REPLACED || text.includes('conflict') || text.includes('replaced');
}

/** Переподключаемся после любого обрыва, кроме ручного отключения, выхода и вытеснения другой сессией. */
export function shouldReconnect(params: {
  statusCode?: number;
  message?: string;
  manualReason?: string;
}): boolean {
  if (params.manualReason) return false;
  if (params.statusCode === LOGGED_OUT) return false;
  return !isConflictDisconnect(params.statusCode, params.message);
}

/**
 * Контент для повторной отправки. Возвращаем только собственный текст:
 * медиа хранится не в исходном виде, а чужие сообщения пересылать нельзя.
 */
export function toRetryMessage(
  stored: { fromMe: boolean; type: string; content: string } | null | undefined
): proto.IMessage | undefined {
  if (!stored?.fromMe || stored.type !== 'text' || !stored.content) return undefined;
  return { conversation: stored.content };
}

const DELIVERY_ORDER = ['pending', 'sent', 'delivered', 'read'] as const;
export type DeliveryStatus = (typeof DELIVERY_ORDER)[number] | 'failed';

/** proto.WebMessageInfo.Status: 0 ERROR, 1 PENDING, 2 SERVER_ACK, 3 DELIVERY_ACK, 4 READ, 5 PLAYED. */
export function mapDeliveryStatus(status?: number | null): DeliveryStatus | undefined {
  switch (status) {
    case 0: return 'failed';
    case 1: return 'pending';
    case 2: return 'sent';
    case 3: return 'delivered';
    case 4:
    case 5: return 'read';
    default: return undefined;
  }
}

/** Статусы, которые можно заменить на `next`: квитанции приходят не по порядку, назад не откатываем. */
export function statusesReplaceableBy(next: DeliveryStatus): string[] {
  if (next === 'failed') return ['pending', 'sent'];
  return ['failed', 'received', ...DELIVERY_ORDER.slice(0, DELIVERY_ORDER.indexOf(next))];
}
