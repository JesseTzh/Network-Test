import express from 'express';
import type { Response } from 'express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { config, updateConfig, type ConfigUpdate } from './config.js';
import { checkTypes } from './types.js';
import { getAvailabilityBuckets, getErrorById, getErrors, getLatest, getMeasurements, getSavedConfig, getSuccessRate, saveConfig, saveResult, TREND_SAMPLE_LIMIT } from './database.js';
import { runChecks } from './checks.js';

const app = express();
app.use(express.json());

let isRunning = false;
let intervalTimer: NodeJS.Timeout | undefined;
let nextCheckAt: string | null = null;
const eventClients = new Set<Response>();

function sendEvent(response: Response, event: string, payload: unknown): void {
  response.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function broadcast(event: string, payload: unknown): void {
  eventClients.forEach((response) => {
    if (!response.writableEnded) sendEvent(response, event, payload);
  });
}

function scheduleNextCheck(): void {
  if (intervalTimer) clearTimeout(intervalTimer);
  nextCheckAt = new Date(Date.now() + config.intervalMs).toISOString();
  intervalTimer = setTimeout(() => {
    intervalTimer = undefined;
    void executeRound(true);
  }, config.intervalMs);
}

async function executeRound(scheduleNext = false) {
  if (isRunning) return;
  isRunning = true;
  nextCheckAt = null;
  broadcast('checking', { checking: true, intervalMs: config.intervalMs });
  try {
    const results = await runChecks();
    const errorLogIds = results.map(saveResult);
    if (scheduleNext) scheduleNextCheck();
    broadcast('checks', {
      results: results.map(({ checkType, success, latencyMs, detail, checkedAt }, index) => ({ checkType, success, latencyMs, detail, checkedAt, errorLogId: errorLogIds[index] })),
      completedAt: new Date().toISOString(), nextCheckAt, intervalMs: config.intervalMs, checking: false,
    });
    return results;
  } catch (error) {
    console.error('Unexpected check round failure:', error);
  } finally {
    isRunning = false;
    if (scheduleNext && !intervalTimer) scheduleNextCheck();
  }
}

app.get('/api/health', (_request, response) => response.json({ ok: true }));
app.get('/api/events', (request, response) => {
  response.status(200).set({
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'Content-Type': 'text/event-stream',
  });
  response.flushHeaders();
  response.write('retry: 3000\n\n');
  eventClients.add(response);
  sendEvent(response, 'schedule', { checking: isRunning, nextCheckAt, intervalMs: config.intervalMs });
  request.on('close', () => eventClients.delete(response));
});
app.get('/api/config', (_request, response) => response.json({
  dnsServer: config.dnsServer, domain: config.domain, curlUrl: config.curlUrl,
  intervalSeconds: config.intervalMs / 1_000, timeoutSeconds: config.timeoutSeconds,
}));
app.put('/api/config', (request, response) => {
  try {
    const input = request.body as ConfigUpdate;
    updateConfig(input);
    saveConfig({
      dnsServer: config.dnsServer, domain: config.domain, curlUrl: config.curlUrl,
      intervalSeconds: config.intervalMs / 1_000,
    });
    scheduleChecks();
    response.json({
      dnsServer: config.dnsServer, domain: config.domain, curlUrl: config.curlUrl,
      intervalSeconds: config.intervalMs / 1_000, timeoutSeconds: config.timeoutSeconds,
    });
  } catch (error) {
    response.status(400).json({ error: error instanceof Error ? error.message : '设置无效' });
  }
});
app.get('/api/dashboard', (request, response) => {
  const hours = Math.min(Math.max(Number(request.query.hours) || 24, 5 / 60), 168);
  const generatedAt = new Date().toISOString();
  const since = new Date(Date.parse(generatedAt) - hours * 3_600_000).toISOString();
  response.json({
    generatedAt, hours, latest: getLatest(),
    measurements: getMeasurements(since, generatedAt, TREND_SAMPLE_LIMIT),
    successRate: getSuccessRate(since, generatedAt),
    availabilityBuckets: getAvailabilityBuckets(since, generatedAt, 100),
  });
});
app.get('/api/errors', (request, response) => {
  const limit = Math.min(Math.max(Number(request.query.limit) || 100, 1), 500);
  const type = typeof request.query.type === 'string' && checkTypes.includes(request.query.type as typeof checkTypes[number])
    ? request.query.type as typeof checkTypes[number]
    : undefined;
  const focusId = Number(request.query.focus);
  const errors = getErrors(limit, type);
  const focusedError = Number.isInteger(focusId) && focusId > 0 ? getErrorById(focusId) : undefined;
  response.json({ errors: focusedError && !errors.some((entry) => entry.id === focusedError.id) ? [focusedError, ...errors] : errors });
});
app.post('/api/checks/run', async (_request, response) => {
  if (isRunning) return response.status(409).json({ error: 'A check round is already running' });
  if (intervalTimer) clearTimeout(intervalTimer);
  intervalTimer = undefined;
  await executeRound(true);
  return response.status(202).json({ accepted: true });
});

const clientPath = join(process.cwd(), 'dist');
if (existsSync(clientPath)) {
  app.use(express.static(clientPath));
  app.get('{*splat}', (_request, response) => response.sendFile(join(clientPath, 'index.html')));
}

function scheduleChecks(): void {
  if (intervalTimer) clearTimeout(intervalTimer);
  intervalTimer = undefined;
  nextCheckAt = null;
  if (!isRunning) void executeRound(true);
}

const heartbeatTimer = setInterval(() => broadcast('heartbeat', { at: new Date().toISOString() }), 25_000);
heartbeatTimer.unref();

const savedConfig = getSavedConfig();
if (Object.keys(savedConfig).length) {
  updateConfig({
    dnsServer: savedConfig.dnsServer ?? config.dnsServer,
    domain: savedConfig.domain ?? config.domain,
    curlUrl: savedConfig.curlUrl ?? config.curlUrl,
    intervalSeconds: savedConfig.intervalSeconds ?? config.intervalMs / 1_000,
  });
}

app.listen(config.port, () => {
  console.log(`Network monitor listening on http://0.0.0.0:${config.port}`);
  scheduleChecks();
});
