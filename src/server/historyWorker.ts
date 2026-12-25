/**
 * Dedicated read-only SQLite worker thread for history aggregation, JSON serialization,
 * gzip compression, and ETag hashing without blocking the main HTTP event loop.
 */
import { Database } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { gzipSync } from 'node:zlib';

import {
  buildFormattedHistoryPayload,
  computeHistoryEtag,
  type HistoryFormatInput
} from './historyQueries.ts';

const BUSY_TIMEOUT_MS = 5_000;
const GZIP_LEVEL = 6;

export interface HistoryWorkerInitData {
  readonly dbPath: string;
}

export interface HistoryWorkerQueryMessage extends HistoryFormatInput {
  readonly type: 'query';
  readonly id: number;
}

export interface HistoryWorkerCloseMessage {
  readonly type: 'close';
}

export type HistoryWorkerRequest = HistoryWorkerQueryMessage | HistoryWorkerCloseMessage;

export type HistoryWorkerResponse =
  | {
      readonly id: number;
      readonly status: 'ok';
      readonly raw: Uint8Array;
      readonly gzip: Uint8Array;
      readonly etag: string;
    }
  | {
      readonly id: number;
      readonly status: 'error';
      readonly error: string;
    };

export function executeHistoryWorkerQuery(
  db: Database,
  msg: HistoryWorkerQueryMessage
): HistoryWorkerResponse {
  try {
    const payload = buildFormattedHistoryPayload(db, msg);
    const rawBuf = Buffer.from(JSON.stringify(payload), 'utf8');
    const gzipBuf = gzipSync(rawBuf, { level: GZIP_LEVEL });
    const etag = computeHistoryEtag(rawBuf);
    const raw = new Uint8Array(rawBuf);
    const gzip = new Uint8Array(gzipBuf);
    return { id: msg.id, status: 'ok', raw, gzip, etag };
  } catch (err) {
    return {
      id: msg.id,
      status: 'error',
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

const port = parentPort;
if (port) {
  const init = workerData as HistoryWorkerInitData;
  let db: Database | null = new Database(init.dbPath, {
    readOnly: true,
    timeout: BUSY_TIMEOUT_MS
  });
  db.exec('PRAGMA query_only = ON;');

  port.on('message', (msg: HistoryWorkerRequest) => {
    if (msg.type === 'close') {
      if (db) {
        db.close();
        db = null;
      }
      port.close();
      return;
    }
    if (!db) {
      const closedResp: HistoryWorkerResponse = {
        id: msg.id,
        status: 'error',
        error: 'History worker DB is closed'
      };
      port.postMessage(closedResp);
      return;
    }
    const response = executeHistoryWorkerQuery(db, msg);
    if (response.status === 'ok') {
      const transfer: ArrayBuffer[] = [];
      if (response.raw.buffer instanceof ArrayBuffer) transfer.push(response.raw.buffer);
      if (response.gzip.buffer instanceof ArrayBuffer) transfer.push(response.gzip.buffer);
      port.postMessage(response, transfer);
    } else {
      port.postMessage(response);
    }
  });
}
