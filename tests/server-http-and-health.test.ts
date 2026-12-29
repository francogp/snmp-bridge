import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { DigestHttpSession, httpGetText } from '../src/server/httpClient.ts';

const servers: Server[] = [];

async function startTestServer(
  handler: Parameters<typeof createServer>[1]
): Promise<{ url: string; server: Server }> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${String(addr.port)}`, server };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  while (servers.length > 0) {
    const srv = servers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
});

describe('server/httpClient', () => {
  it('fetches text, enforces maxBytes, and rejects non-2xx properly', async () => {
    const { url } = await startTestServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('hello world');
        return;
      }
      if (req.url === '/big') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('x'.repeat(500));
        return;
      }
      res.writeHead(404);
      res.end('missing');
    });

    const ok = await httpGetText(`${url}/ok`, { verifyTls: true, timeoutMs: 2000, maxBytes: 100 });
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('hello world');

    await expect(
      httpGetText(`${url}/big`, { verifyTls: true, timeoutMs: 2000, maxBytes: 10 })
    ).rejects.toThrow('MAX_RESPONSE_BYTES');

    const miss = await httpGetText(`${url}/missing`, { verifyTls: true, timeoutMs: 2000 });
    expect(miss.status).toBe(404);
  });

  it('performs Digest authentication and caches challenge across requests', async () => {
    let authCalls = 0;
    const realm = 'test-realm';
    const nonce = 'abc123nonce';
    const user = 'admin';
    const pass = 'secret';

    const { url } = await startTestServer((req, res) => {
      if (req.url === '/no-digest') {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="x"' });
        res.end('unauthorized');
        return;
      }
      if (req.url === '/err') {
        res.writeHead(500);
        res.end('boom');
        return;
      }
      const auth = req.headers.authorization;
      if (!auth?.startsWith('Digest ')) {
        res.writeHead(401, {
          'www-authenticate': `Digest realm="${realm}", nonce="${nonce}", qop="auth", opaque="op1"`
        });
        res.end('challenge');
        return;
      }
      authCalls += 1;
      const ha1 = createHash('md5').update(`${user}:${realm}:${pass}`).digest('hex');
      expect(auth).toContain(`username="${user}"`);
      expect(auth).toContain(`realm="${realm}"`);
      expect(auth).toContain('opaque="op1"');
      expect(ha1).toHaveLength(32);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('<ok/>');
    });

    const session = new DigestHttpSession(user, pass, true, 2000);
    try {
      const first = await session.getText(`${url}/protected`);
      expect(first).toBe('<ok/>');
      const second = await session.getText(`${url}/protected`);
      expect(second).toBe('<ok/>');
      expect(authCalls).toBe(2);

      await expect(session.getText(`${url}/err`)).rejects.toThrow('HTTP 500');
    } finally {
      await session.close();
    }

    const freshSession = new DigestHttpSession(user, pass, false, 2000);
    try {
      await expect(freshSession.getText(`${url}/no-digest`)).rejects.toThrow('without Digest');
    } finally {
      await freshSession.close();
    }
  });

  it('sends Title-Case Authorization header and enforces protocol, timeout, and response size guards', async () => {
    const realm = 'CSS610-8G-2S+';
    const nonce = 'fd38ac48';
    const { url } = await startTestServer((req, res) => {
      if (req.url === '/slow') {
        return; // intentionally stall to trigger timeoutMs
      }
      if (req.url === '/huge') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(Buffer.alloc(2_100_000, 0x61));
        return;
      }
      let rawAuthName: string | null = null;
      let rawAuthValue: string | null = null;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i] ?? '';
        if (name.toLowerCase() === 'authorization') {
          rawAuthName = name;
          rawAuthValue = req.rawHeaders[i + 1] ?? '';
          break;
        }
      }
      // Mimic MikroTik SwOS case-sensitive Authorization header check
      if (rawAuthName !== 'Authorization' || !rawAuthValue?.startsWith('Digest ')) {
        res.writeHead(401, {
          'www-authenticate': `Digest realm="${realm}", qop="auth", nonce="${nonce}", stale=FALSE`
        });
        res.end('<h1>401 Unauthorized</h1>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('{ok:1}');
    });

    const session = new DigestHttpSession('admin', 'secret', false, 2000);
    try {
      await expect(session.getText(`${url}/swos`)).resolves.toBe('{ok:1}');
      await expect(session.getText(`${url}/swos`)).resolves.toBe('{ok:1}');
      await expect(session.getText('ftp://127.0.0.1/file')).rejects.toThrow(
        /Unsupported protocol for DigestHttpSession/
      );
      await expect(session.getText(`${url}/huge`)).rejects.toThrow(/MAX_RESPONSE_BYTES/);
    } finally {
      await session.close();
    }

    const slowSession = new DigestHttpSession('admin', 'secret', false, 60);
    try {
      await expect(slowSession.getText(`${url}/slow`)).rejects.toThrow(/timed out|abort/i);
    } finally {
      await slowSession.close();
    }
  });
});

describe('server/healthcheck', () => {
  it('sets exitCode 0 on HTTP 200 and 1 on failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"status":"ok"}', { status: 200 }))
    );
    vi.resetModules();
    await import('../src/server/healthcheck.ts');
    expect(process.exitCode).toBe(0);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('fail', { status: 503 }))
    );
    vi.resetModules();
    await import('../src/server/healthcheck.ts');
    expect(process.exitCode).toBe(1);

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      })
    );
    vi.resetModules();
    await import('../src/server/healthcheck.ts');
    expect(process.exitCode).toBe(1);
    expect(stderrSpy).toHaveBeenCalled();
    stderrSpy.mockRestore();
    process.exitCode = 0;
  });
});
