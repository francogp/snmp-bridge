import type { IncomingMessage, ServerResponse } from 'node:http';

import type { AuthSessionPayload } from '../src/shared/auth.ts';
import type { TelegramMePayload } from '../src/shared/telegram.ts';

export type FixtureJsonReader = (
  req: IncomingMessage,
  onParsed: (parsed: Record<string, unknown>) => void
) => void;

export function createFixtureTelegramHandler(readJson: FixtureJsonReader) {
  const tgSettingsByUser = new Map<string, TelegramMePayload['settings']>();
  const tgSubsByUser = new Map<string, Record<string, Record<string, string>>>();
  const buildTgPayload = (username: string, role: 'admin' | 'viewer'): TelegramMePayload => ({
    bot: {
      enabled: true,
      configured: true,
      bot_username: 'fixture_bot',
      protect_content: true,
      hold_down_sec: 60,
      default_cooldown_sec: 300,
      last_error: null
    },
    can_edit_chat_id: role === 'admin',
    min_cooldown_sec: role === 'admin' ? 0 : 60,
    settings: tgSettingsByUser.get(username) ?? {
      enabled: false,
      chat_id: null,
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: false,
      notify_security_anomaly: false,
      cooldown_sec: 300
    },
    subscriptions: tgSubsByUser.get(username) ?? {}
  });

  const sendJson = (res: ServerResponse, status: number, payload: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };

  return (
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    session: AuthSessionPayload
  ): boolean => {
    if (!pathname.startsWith('/topology/me/telegram')) return false;
    if (!session.authenticated || !session.username || !session.role) {
      sendJson(res, 401, { detail: 'Auth required' });
      return true;
    }
    const user = session.username.toLowerCase();
    const role = session.role;
    if (pathname === '/topology/me/telegram' && req.method === 'GET') {
      sendJson(res, 200, buildTgPayload(user, role));
      return true;
    }
    if (pathname === '/topology/me/telegram' && req.method === 'PUT') {
      readJson(req, (parsed) => {
        const prev = buildTgPayload(user, role).settings;
        tgSettingsByUser.set(user, { ...prev, ...(parsed as Partial<typeof prev>) });
        sendJson(res, 200, buildTgPayload(user, role));
      });
      return true;
    }
    if (pathname === '/topology/me/telegram/test' && req.method === 'POST') {
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (pathname === '/topology/me/telegram/node' && req.method === 'PUT') {
      readJson(req, (parsed) => {
        const subs = { ...tgSubsByUser.get(user) };
        const id = typeof parsed.id === 'string' ? parsed.id : '';
        subs[id] =
          parsed.alerts && typeof parsed.alerts === 'object' && !Array.isArray(parsed.alerts)
            ? (parsed.alerts as Record<string, string>)
            : {};
        tgSubsByUser.set(user, subs);
        sendJson(res, 200, buildTgPayload(user, role));
      });
      return true;
    }
    if (pathname === '/topology/me/telegram/subscriptions/bulk' && req.method === 'POST') {
      readJson(req, (parsed) => {
        const subs = { ...tgSubsByUser.get(user) };
        const nodeIds = Array.isArray(parsed.node_ids) ? (parsed.node_ids as string[]) : [];
        const setObj =
          parsed.set && typeof parsed.set === 'object' && !Array.isArray(parsed.set)
            ? (parsed.set as Record<string, string>)
            : {};
        for (const id of nodeIds) {
          const cur = { ...subs[id] };
          for (const [k, v] of Object.entries(setObj)) {
            if (v === 'off') delete cur[k];
            else cur[k] = v;
          }
          subs[id] = cur;
        }
        tgSubsByUser.set(user, subs);
        sendJson(res, 200, buildTgPayload(user, role));
      });
      return true;
    }
    return false;
  };
}
