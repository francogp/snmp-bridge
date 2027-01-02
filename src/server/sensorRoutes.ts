/**
 * HTTP route handlers for passive multi-network sensor ingestion
 * (`POST /api/sensor/events`) and heartbeat status (`GET /topology/sensors`).
 */
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';

import {
  MAX_SENSOR_BODY_BYTES,
  validateSensorBatch,
  type SensorBatchPayload,
  type SensorHeartbeatInfo
} from '../shared/sensor.ts';
import { isIpAllowed, type Settings } from './config.ts';
import { hashSensorToken } from './sensorConfig.ts';

const RATE_WINDOW_MS = 10_000;
const RATE_MAX_REQUESTS_PER_IP = 60;
const RATE_MAX_REQUESTS_PER_SENSOR = 30;
const MAX_RATE_KEYS = 256;

const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_TOO_MANY_REQUESTS = 429;

export interface SensorRouteState {
  ingestSensorBatch(batch: SensorBatchPayload): {
    readonly accepted: number;
    readonly anomalies_triggered: number;
  };
  listSensorHeartbeats(): readonly SensorHeartbeatInfo[];
}

type SendJsonFn = (
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: OutgoingHttpHeaders
) => void;

type ReadRawJsonFn = (req: IncomingMessage, maxBytes?: number) => Promise<unknown>;

interface RateBucket {
  windowStartMs: number;
  count: number;
}

const ipRateBuckets = new Map<string, RateBucket>();
const sensorRateBuckets = new Map<string, RateBucket>();

function consumeRateBucket(
  buckets: Map<string, RateBucket>,
  key: string,
  maxRequests: number,
  nowMs: number
): boolean {
  const existing = buckets.get(key);
  if (!existing || nowMs - existing.windowStartMs >= RATE_WINDOW_MS) {
    if (buckets.size >= MAX_RATE_KEYS) {
      const oldest = buckets.keys().next().value;
      if (oldest !== undefined) buckets.delete(oldest);
    }
    buckets.set(key, { windowStartMs: nowMs, count: 1 });
    return true;
  }
  if (existing.count >= maxRequests) {
    return false;
  }
  existing.count += 1;
  return true;
}

export async function handleSensorEventsPost(
  req: IncomingMessage,
  res: ServerResponse,
  settings: Settings,
  state: SensorRouteState,
  readRawJsonBody: ReadRawJsonFn,
  sendJson: SendJsonFn,
  verifyToken?: (sensorId: string, presentedToken: string) => boolean
): Promise<void> {
  const remoteIp = req.socket.remoteAddress ?? '';
  if (!isIpAllowed(remoteIp, settings.allowedCidrs)) {
    sendJson(res, HTTP_FORBIDDEN, { detail: 'Forbidden' });
    return;
  }
  if (!verifyToken && !settings.sensor.enabled) {
    sendJson(res, HTTP_UNAUTHORIZED, { detail: 'Sensor ingestion disabled' });
    return;
  }
  const nowMs = Temporal.Now.instant().epochMilliseconds;
  if (!consumeRateBucket(ipRateBuckets, remoteIp, RATE_MAX_REQUESTS_PER_IP, nowMs)) {
    sendJson(res, HTTP_TOO_MANY_REQUESTS, { detail: 'Rate limit exceeded' });
    return;
  }
  const rawTokenHeader = req.headers['x-sensor-token'];
  const providedToken = typeof rawTokenHeader === 'string' ? rawTokenHeader.trim() : '';
  if (providedToken.length === 0) {
    sendJson(res, HTTP_UNAUTHORIZED, { detail: 'Missing X-Sensor-Token' });
    return;
  }

  let body: unknown;
  try {
    body = await readRawJsonBody(req, MAX_SENSOR_BODY_BYTES);
  } catch (err: unknown) {
    if (err instanceof Error && err.message === 'Request body too large') {
      sendJson(res, HTTP_PAYLOAD_TOO_LARGE, { detail: 'Request body too large' });
      return;
    }
    sendJson(res, HTTP_BAD_REQUEST, { detail: 'Invalid JSON body' });
    return;
  }

  const validated = validateSensorBatch(body);
  if (validated.status !== 'ok') {
    sendJson(res, HTTP_BAD_REQUEST, { detail: validated.error });
    return;
  }

  if (verifyToken) {
    if (!verifyToken(validated.value.sensor_id, providedToken)) {
      sendJson(res, HTTP_UNAUTHORIZED, { detail: 'Invalid sensor credentials' });
      return;
    }
  } else {
    const expectedHash = settings.sensor.tokenHashes.get(validated.value.sensor_id);
    if (!expectedHash) {
      sendJson(res, HTTP_UNAUTHORIZED, { detail: 'Invalid sensor credentials' });
      return;
    }
    const providedHash = hashSensorToken(providedToken);
    if (!timingSafeEqual(providedHash, expectedHash)) {
      sendJson(res, HTTP_UNAUTHORIZED, { detail: 'Invalid sensor credentials' });
      return;
    }
  }

  if (
    !consumeRateBucket(
      sensorRateBuckets,
      validated.value.sensor_id,
      RATE_MAX_REQUESTS_PER_SENSOR,
      nowMs
    )
  ) {
    sendJson(res, HTTP_TOO_MANY_REQUESTS, { detail: 'Rate limit exceeded' });
    return;
  }

  const result = state.ingestSensorBatch(validated.value);
  sendJson(res, HTTP_ACCEPTED, result);
}

export function handleTopologySensorsGet(
  res: ServerResponse,
  state: SensorRouteState,
  sendJson: SendJsonFn
): void {
  sendJson(res, HTTP_OK, { sensors: state.listSensorHeartbeats() });
}
