import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve, sep } from 'node:path';

import type { AuthSessionPayload } from '../src/shared/auth.ts';
import {
  applyThresholdsPatch,
  DEFAULT_THRESHOLDS,
  validateSettingsUpdatePatch,
  type SettingsApiPayload,
  type ThresholdsConfig
} from '../src/shared/thresholds.ts';
import type { ManagedUserSummary } from '../src/shared/users.ts';
import { TEST_AUTH_ENV, TEST_VIEWER_PASS, TEST_VIEWER_USER } from '../tests/helpers/testAuth.ts';
import { createFixtureTelegramHandler } from './fixtureTelegram.ts';

const DIST_UI_DIR = resolve(process.cwd(), 'dist', 'ui');

export interface FixtureServerHandle {
  readonly url: string;
  readonly close: () => Promise<void>;
}

function readFixtureJsonBody(
  req: IncomingMessage,
  onParsed: (parsed: Record<string, unknown>) => void
): void {
  let body = '';
  req.on('data', (chunk: Buffer) => {
    body += chunk.toString('utf8');
  });
  req.on('end', () => {
    onParsed(JSON.parse(body || '{}') as Record<string, unknown>);
  });
}

export interface FixtureServerOptions {
  readonly authSession?: AuthSessionPayload;
}

export function startTopologyFixtureServer(
  topology: unknown,
  fixtureOpts?: FixtureServerOptions
): Promise<FixtureServerHandle> {
  const defaultSession: AuthSessionPayload = fixtureOpts?.authSession ?? {
    authenticated: true,
    username: 'admin',
    role: 'admin',
    expires_at: 9_999_999_999,
    public_viewer_enabled: false
  };
  let currentSession: AuthSessionPayload = defaultSession;
  let currentThresholds: ThresholdsConfig = DEFAULT_THRESHOLDS;
  const currentRuntime = {
    site_name: 'Homelab',
    topology_ui_refresh_seconds: 30,
    offline_retention_hours: 168,
    retention_days: 30,
    db_cleanup_hour: 4
  };
  const currentSources: SettingsApiPayload['runtime_sources'] = {
    site_name: 'default',
    topology_ui_refresh_seconds: 'default',
    offline_retention_hours: 'default',
    retention_days: 'default',
    db_cleanup_hour: 'default'
  };
  const handleTelegram = createFixtureTelegramHandler(readFixtureJsonBody);
  const buildSettingsPayload = (): SettingsApiPayload => ({
    thresholds: currentThresholds,
    name_order: ['custom', 'router', 'host'],
    defaults: {
      thresholds: DEFAULT_THRESHOLDS,
      name_order: ['custom', 'router', 'host'],
      runtime: {
        site_name: 'Homelab',
        topology_ui_refresh_seconds: 30,
        offline_retention_hours: 168,
        retention_days: 30,
        db_cleanup_hour: 4
      }
    },
    runtime: { ...currentRuntime },
    runtime_sources: { ...currentSources }
  });
  const managedUsers: ManagedUserSummary[] = [
    {
      username: TEST_AUTH_ENV.AUTH_ADMIN_USER ?? 'testadmin',
      role: 'admin',
      active: true,
      is_super_admin: true,
      telegram_chat_id: null,
      created_at: null,
      updated_at: null
    }
  ];
  const handleUsersRoute = (
    req: IncomingMessage,
    res: import('node:http').ServerResponse
  ): boolean => {
    if (!currentSession.authenticated) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ detail: 'Authentication required' }));
      return true;
    }
    if (currentSession.role !== 'admin') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ detail: 'Admin role required' }));
      return true;
    }
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ users: managedUsers }));
      return true;
    }
    readFixtureJsonBody(req, (parsed) => {
      const uname = typeof parsed.username === 'string' ? parsed.username.trim() : '';
      if (req.method === 'POST') {
        managedUsers.push({
          username: uname,
          role: parsed.role === 'admin' ? 'admin' : 'viewer',
          active: true,
          is_super_admin: false,
          telegram_chat_id:
            typeof parsed.telegram_chat_id === 'string' && parsed.telegram_chat_id.trim()
              ? parsed.telegram_chat_id.trim()
              : null,
          created_at: 100,
          updated_at: 100
        });
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ users: managedUsers }));
        return;
      }
      const idx = managedUsers.findIndex((u) => u.username.toLowerCase() === uname.toLowerCase());
      if (req.method === 'PUT' && idx >= 0) {
        const prev = managedUsers[idx];
        managedUsers[idx] = {
          ...prev,
          active: typeof parsed.active === 'boolean' ? parsed.active : prev.active,
          updated_at: 200
        };
      } else if (req.method === 'DELETE' && idx >= 0) {
        managedUsers.splice(idx, 1);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ users: managedUsers }));
    });
    return true;
  };
  const srv: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/topology') {
      const html = readFileSync(join(DIST_UI_DIR, 'index.html'), 'utf8')
        .replaceAll('__REFRESH_SECONDS__', '30')
        .replaceAll('__SITE_NAME__', 'Homelab');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (url.pathname === '/topology/data') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(topology));
      return;
    }
    if (url.pathname === '/topology/history') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ router: [], devices: {} }));
      return;
    }
    if (url.pathname === '/topology/auth/session' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(currentSession));
      return;
    }
    if (url.pathname === '/topology/admin/users' && handleUsersRoute(req, res)) {
      return;
    }
    if (url.pathname === '/topology/auth/login' && req.method === 'POST') {
      readFixtureJsonBody(req, (parsed) => {
        const username = typeof parsed.username === 'string' ? parsed.username : '';
        const password = typeof parsed.password === 'string' ? parsed.password : '';
        const isAdmin =
          username === TEST_AUTH_ENV.AUTH_ADMIN_USER && password === TEST_AUTH_ENV.AUTH_ADMIN_PASS;
        const isViewer = username === TEST_VIEWER_USER && password === TEST_VIEWER_PASS;
        if (!isAdmin && !isViewer) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ detail: 'Usuario o contraseña incorrectos' }));
          return;
        }
        currentSession = {
          authenticated: true,
          username,
          role: isAdmin ? 'admin' : 'viewer',
          expires_at: 9_999_999_999,
          public_viewer_enabled: defaultSession.public_viewer_enabled
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(currentSession));
      });
      return;
    }
    if (url.pathname === '/topology/auth/logout' && req.method === 'POST') {
      currentSession = {
        authenticated: false,
        username: null,
        role: null,
        expires_at: null,
        public_viewer_enabled: defaultSession.public_viewer_enabled
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(currentSession));
      return;
    }
    if (handleTelegram(req, res, url.pathname, currentSession)) {
      return;
    }
    if (url.pathname === '/topology/settings') {
      if (req.method === 'PUT') {
        readFixtureJsonBody(req, (parsed) => {
          try {
            const patch = validateSettingsUpdatePatch(parsed);
            if (patch.thresholds) {
              currentThresholds = applyThresholdsPatch(currentThresholds, patch.thresholds);
            }
            if (patch.runtime) {
              for (const [k, v] of Object.entries(patch.runtime)) {
                const key = k as keyof typeof currentRuntime;
                if (v === null) {
                  currentSources[key] = 'default';
                } else if (v !== undefined) {
                  (currentRuntime as Record<string, string | number>)[key] = v;
                  currentSources[key] = 'db';
                }
              }
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(buildSettingsPayload()));
          } catch (err) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
          }
        });
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(buildSettingsPayload()));
      return;
    }
    if (
      (url.pathname === '/topology/node-state' ||
        url.pathname === '/topology/router-intruder-policy') &&
      req.method === 'PUT'
    ) {
      readFixtureJsonBody(req, (parsed) => {
        const topoObj = topology as { nodes?: Array<Record<string, unknown>> };
        const id = typeof parsed.id === 'string' ? parsed.id : '';
        const target = topoObj.nodes?.find((n) => n.id === id);
        if (!target) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ detail: `Node '${id}' not found` }));
          return;
        }
        if (url.pathname === '/topology/node-state') {
          if (typeof parsed.saved === 'boolean') target.saved = parsed.saved;
          if (typeof parsed.alert_mode === 'string') target.alert_mode = parsed.alert_mode;
        } else if (typeof parsed.detect_intruders === 'boolean') {
          target.detect_intruders = parsed.detect_intruders;
        }
        res.writeHead(200, {
          'content-type': 'application/json',
          ETag: '"fixture-mutated"'
        });
        res.end(JSON.stringify({ topology, etag: '"fixture-mutated"' }));
      });
      return;
    }
    if (url.pathname.startsWith('/assets/')) {
      const rel = url.pathname.replace(/^\/+/, '');
      const full = resolve(DIST_UI_DIR, rel);
      if (full.startsWith(DIST_UI_DIR + sep)) {
        const mime = full.endsWith('.css')
          ? 'text/css; charset=utf-8'
          : 'text/javascript; charset=utf-8';
        res.writeHead(200, { 'content-type': mime });
        res.end(readFileSync(full));
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolveStart) => {
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      resolveStart({
        url: `http://127.0.0.1:${String(port)}`,
        close: () => new Promise<void>((done) => srv.close(() => done()))
      });
    });
  });
}
