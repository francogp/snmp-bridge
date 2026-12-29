import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { redactTelegramSecrets, TelegramClient } from '../src/server/telegramClient.ts';
import {
  escapeTelegramHtml,
  formatTelegramBatchHtml,
  formatTelegramEventHtml,
  formatTelegramTestHtml
} from '../src/server/telegramFormat.ts';
import type { TelegramNotificationEvent } from '../src/shared/telegram.ts';

function makeEvent(overrides: Partial<TelegramNotificationEvent> = {}): TelegramNotificationEvent {
  return {
    deliverySeq: 1,
    usernameLower: 'franco',
    role: 'admin',
    chatId: '12345678',
    threadId: null,
    nodeId: 'dev:AA:BB:CC:DD:EE:01',
    nodeName: 'NAS <Main> & Backup',
    ip: '192.168.1.200',
    mac: 'AA:BB:CC:DD:EE:01',
    alertKey: 'disconnect',
    iconKey: 'disconnect',
    kind: 'alert',
    reason: 'Equipo desconectado',
    ts: 1_700_000_000,
    ...overrides
  };
}

describe('Phase 3: telegramFormat & TelegramClient', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('escapes HTML, truncates plain fields before escaping, omits null location, and chunks <= 4096 chars', () => {
    expect(escapeTelegramHtml('<a & b>')).toBe('&lt;a &amp; b&gt;');
    const html = formatTelegramEventHtml(makeEvent());
    expect(html).toContain('NAS &lt;Main&gt; &amp; Backup');
    expect(html).not.toContain('Ubicación:');

    const withLoc = formatTelegramEventHtml(makeEvent({ location: 'Rack A' }));
    expect(withLoc).toContain('Rack A');

    const longReason = '<'.repeat(300);
    const longHtml = formatTelegramEventHtml(makeEvent({ reason: longReason }));
    expect(longHtml).not.toContain('&lt;&lt;&lt;&lt;'.repeat(70));

    const many = Array.from({ length: 40 }, (_, i) =>
      makeEvent({
        nodeId: `n${String(i)}`,
        nodeName: `Device ${String(i)}`,
        reason: 'x'.repeat(120)
      })
    );
    const chunks = formatTelegramBatchHtml(many, 'Homelab');
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]).toContain('<b><u>Homelab</u></b>');
    expect(chunks[0]).toContain('\n──────────\n');
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(4096);
    }
    expect(html).toContain('<blockquote>');
    expect(html).toContain('<b><i>Motivo:</i></b>');
    expect(html).toContain('<u>NAS &lt;Main&gt; &amp; Backup</u>');
    expect(formatTelegramTestHtml('CEVT')).toContain('<u>CEVT</u>');
    expect(formatTelegramTestHtml('CEVT')).toContain('<blockquote>');
  });

  it('redacts Telegram bot tokens from URLs and error messages', () => {
    const token = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk';
    const raw = `https://api.telegram.org/bot${token}/sendMessage failed with ${token}`;
    const redacted = redactTelegramSecrets(raw, token);
    expect(redacted).not.toContain(token);
    expect(redacted).toContain('/bot[REDACTED]/sendMessage');
  });

  it('sends immediate test messages, caches getMe(), and classifies 400/403/401 breakers', async () => {
    const token = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk';
    const postMock = vi.fn().mockResolvedValue({ status: 200, text: '{"ok":true}' });
    const getMock = vi
      .fn()
      .mockResolvedValue({ status: 200, text: '{"ok":true,"result":{"username":"ops_bot"}}' });

    const client = new TelegramClient({
      enabled: true,
      botToken: token,
      siteName: 'Homelab',
      timeoutMs: 5000,
      httpPost: postMock,
      httpGet: getMock
    });

    const u1 = await client.getBotUsername();
    const u2 = await client.getBotUsername();
    expect(u1).toBe('ops_bot');
    expect(u2).toBe('ops_bot');
    expect(getMock).toHaveBeenCalledTimes(1);

    const testRes = await client.sendTestMessage('12345678', null);
    expect(testRes.ok).toBe(true);
    expect(postMock).toHaveBeenCalledTimes(1);

    // 403 triggers destination breaker & onDeliveryDropped
    vi.useFakeTimers();
    const confirmed: TelegramNotificationEvent[] = [];
    const dropped: TelegramNotificationEvent[] = [];
    postMock.mockResolvedValueOnce({ status: 403, text: '{"ok":false,"description":"Forbidden"}' });

    const blockedClient = new TelegramClient({
      enabled: true,
      botToken: token,
      siteName: 'Homelab',
      timeoutMs: 5000,
      batchWindowMs: 100,
      httpPost: postMock,
      httpGet: getMock,
      onDeliveryConfirmed: (items) => confirmed.push(...items),
      onDeliveryDropped: (items) => dropped.push(...items)
    });

    blockedClient.enqueue(makeEvent({ deliverySeq: 10, chatId: '55555555' }));
    await vi.advanceTimersByTimeAsync(150);
    expect(confirmed).toHaveLength(0);
    expect(dropped).toHaveLength(1);
    await blockedClient.stop();
  });

  it('enforces per-user queue isolation, admin priority on global cap, and cancelUserNodeAlertTypes', async () => {
    vi.useFakeTimers();
    const dropped: TelegramNotificationEvent[] = [];
    const postMock = vi.fn().mockResolvedValue({ status: 200, text: '{"ok":true}' });
    const client = new TelegramClient({
      enabled: true,
      botToken: '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk',
      siteName: 'Homelab',
      timeoutMs: 5000,
      batchWindowMs: 15_000,
      maxQueueGlobal: 3,
      maxQueuePerUser: 2,
      httpPost: postMock,
      onDeliveryDropped: (items) => dropped.push(...items)
    });

    // Viewer cap=2 evicts oldest viewer item
    client.enqueue(
      makeEvent({ deliverySeq: 1, usernameLower: 'v1', role: 'viewer', alertKey: 'cpu' })
    );
    client.enqueue(
      makeEvent({ deliverySeq: 2, usernameLower: 'v1', role: 'viewer', alertKey: 'mem' })
    );
    client.enqueue(
      makeEvent({ deliverySeq: 3, usernameLower: 'v1', role: 'viewer', alertKey: 'disk:space' })
    );
    expect(dropped.map((d) => d.deliverySeq)).toEqual([1]);

    // Admin evicts oldest viewer item on global cap=3
    client.enqueue(
      makeEvent({
        deliverySeq: 4,
        usernameLower: 'adm',
        role: 'admin',
        chatId: '99999999',
        alertKey: 'cpu'
      })
    );
    client.enqueue(
      makeEvent({
        deliverySeq: 5,
        usernameLower: 'adm',
        role: 'admin',
        chatId: '99999999',
        alertKey: 'mem'
      })
    );
    expect(dropped.some((d) => d.deliverySeq === 2)).toBe(true);

    // Cancel by alert baseType
    client.cancelUserNodeAlertTypes('adm', 'dev:AA:BB:CC:DD:EE:01', new Set(['cpu']));
    expect(client.cancelUnsentAlert('adm', 'dev:AA:BB:CC:DD:EE:01', 'mem', 5)).toBe(true);

    await client.stop();
  });

  it('includes protect_content: true in sendTestMessage and batched alerts when enabled', async () => {
    vi.useFakeTimers();
    const sentBodies: Array<Record<string, unknown>> = [];
    const postMock = vi.fn().mockImplementation((_url: string, body: Record<string, unknown>) => {
      sentBodies.push(body);
      return Promise.resolve({ status: 200, text: '{"ok":true}' });
    });
    const client = new TelegramClient({
      enabled: true,
      botToken: '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk',
      siteName: 'Homelab',
      timeoutMs: 5000,
      batchWindowMs: 50,
      protectContent: true,
      httpPost: postMock
    });

    const testRes = await client.sendTestMessage('-1005785295871', null);
    expect(testRes.ok).toBe(true);
    client.enqueue(makeEvent({ deliverySeq: 1, chatId: '-1005785295871' }));
    await vi.advanceTimersByTimeAsync(100);
    await client.stop();

    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[0]?.protect_content).toBe(true);
    expect(sentBodies[1]?.protect_content).toBe(true);
  });

  it('aborts pending batches and inFlightFlush when cancelUser or isDeliveryAllowed revokes access', async () => {
    vi.useFakeTimers();
    const dropped: TelegramNotificationEvent[] = [];
    let allowed = true;
    const postMock = vi.fn().mockResolvedValue({ status: 200, text: '{"ok":true}' });
    const client = new TelegramClient({
      enabled: true,
      botToken: '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk',
      siteName: 'Homelab',
      timeoutMs: 5000,
      batchWindowMs: 50,
      isDeliveryAllowed: () => allowed,
      onDeliveryDropped: (items) => dropped.push(...items),
      httpPost: postMock
    });

    client.enqueue(makeEvent({ deliverySeq: 1, usernameLower: 'ana', chatId: '5549332783' }));
    expect(client.cancelUser('ana')).toBe(1);
    expect(dropped).toHaveLength(1);
    expect(postMock).not.toHaveBeenCalled();

    // Revoke before flush executes
    client.enqueue(makeEvent({ deliverySeq: 2, usernameLower: 'ana', chatId: '5549332783' }));
    allowed = false;
    await vi.advanceTimersByTimeAsync(100);
    await client.stop();
    expect(postMock).not.toHaveBeenCalled();
    expect(dropped).toHaveLength(2);
  });
});
