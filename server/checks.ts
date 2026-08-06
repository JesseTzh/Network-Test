import { execFile } from 'node:child_process';
import { Resolver } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import { config } from './config.js';
import type { CheckResult, ErrorTrace, PathDiagnostic } from './types.js';

const execFileAsync = promisify(execFile);
const diagnosticCooldownMs = 60_000;
const lastDiagnosticAt = new Map<CheckResult['checkType'], number>();

function now(): string {
  return new Date().toISOString();
}

function clip(value: string): string {
  return value.length > 12_000 ? `${value.slice(0, 12_000)}\n[truncated]` : value;
}

function commandLine(executable: string, args: string[]): string {
  return [executable, ...args].map((part) => /\s/.test(part) ? JSON.stringify(part) : part).join(' ');
}

async function pathDiagnostic(
  checkType: CheckResult['checkType'], target: string, protocol: 'dns' | 'tcp' | 'icmp', port?: number,
): Promise<PathDiagnostic> {
  const previousRun = lastDiagnosticAt.get(checkType) ?? 0;
  const nextAllowedAt = previousRun + diagnosticCooldownMs;
  if (Date.now() < nextAllowedAt) {
    return {
      label: '路径诊断（冷却中）', command: '', durationMs: 0, exitCode: null, output: '', systemError: '',
      skippedUntil: new Date(nextAllowedAt).toISOString(),
    };
  }
  lastDiagnosticAt.set(checkType, Date.now());
  let ipv4Target: string;
  try {
    const resolver = new Resolver();
    resolver.setServers([config.dnsServer]);
    ipv4Target = isIP(target) === 4 ? target : (await resolver.resolve4(target))[0] ?? '';
    if (!ipv4Target) throw new Error('No IPv4 address returned');
  } catch (error) {
    return {
      label: 'IPv4 路径诊断', command: `resolve4 ${target}`, durationMs: 0, exitCode: null, output: '',
      systemError: error instanceof Error ? error.message : String(error),
    };
  }
  const args = process.platform === 'darwin'
    ? ['-n', '-m', '12', '-q', '1', '-w', '1', '-P', protocol, ...(port ? ['-p', String(port)] : []), ipv4Target]
    : ['-4', '-n', '-m', '12', '-q', '1', '-w', '1', ...(protocol === 'tcp' ? ['-T'] : protocol === 'dns' ? ['-U'] : ['-I']), ...(port ? ['-p', String(port)] : []), ipv4Target];
  const startedAt = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync('traceroute', args, { timeout: 15_000, maxBuffer: 128 * 1024 });
    return { label: `IPv4 路径诊断（${target} -> ${ipv4Target}）`, command: commandLine('traceroute', args), durationMs: Date.now() - startedAt, exitCode: 0, output: clip(`${stdout}${stderr ? `\n${stderr}` : ''}`.trim()), systemError: '' };
  } catch (error) {
    const details = error && typeof error === 'object' ? error : {};
    const stdout = `${'stdout' in details ? details.stdout : ''}`.trim();
    const stderr = `${'stderr' in details ? details.stderr : ''}`.trim();
    return {
      label: `IPv4 路径诊断（${target} -> ${ipv4Target}）`, command: commandLine('traceroute', args), durationMs: Date.now() - startedAt,
      exitCode: 'code' in details && typeof details.code === 'number' ? details.code : null,
      output: clip(`${stdout}${stderr ? `\n${stderr}` : ''}`.trim()),
      systemError: `${'message' in details ? details.message : String(error)}`,
    };
  }
}

async function failure(
  checkType: CheckResult['checkType'], executable: string, args: string[], target: string, startedAt: number, error: unknown,
  protocol: 'dns' | 'tcp' | 'icmp', port?: number, diagnosticTarget = target,
): Promise<CheckResult> {
  const details = error && typeof error === 'object' ? error : {};
  const stderr = clip(`${'stderr' in details ? details.stderr : ''}`.trim());
  const stdout = clip(`${'stdout' in details ? details.stdout : ''}`.trim());
  const systemError = `${'message' in details ? details.message : String(error)}`;
  const exitCode = 'code' in details && typeof details.code === 'number' ? details.code : null;
  const trace: ErrorTrace = {
    command: commandLine(executable, args), target, durationMs: Date.now() - startedAt, exitCode, stdout, stderr, systemError,
    pathDiagnostic: await pathDiagnostic(checkType, diagnosticTarget, protocol, port),
  };
  return result(checkType, false, null, stderr || stdout || systemError, trace);
}

function result(checkType: CheckResult['checkType'], success: boolean, latencyMs: number | null, detail: string, trace?: ErrorTrace): CheckResult {
  return { checkType, success, latencyMs, detail, checkedAt: now(), trace };
}

export async function dns4Check(): Promise<CheckResult> {
  const args = ['resolve4', config.domain, `server=${config.dnsServer}`];
  const startedAt = Date.now();
  const resolver = new Resolver();
  resolver.setServers([config.dnsServer]);
  try {
    const addresses = await Promise.race([
      resolver.resolve4(config.domain),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('DNS timeout')), config.timeoutSeconds * 1_000)),
    ]);
    return result('dns4', true, Date.now() - startedAt, addresses.join(', ') || 'NOERROR');
  } catch (error) {
    return failure('dns4', 'node:dns', args, `${config.dnsServer} -> ${config.domain}`, startedAt, error, 'dns', 53, config.dnsServer);
  }
}

function httpCheck(urlString: string, timeoutMs: number): Promise<{ status: number; latencyMs: number; remoteIp: string }> {
  const url = new URL(urlString);
  const requestFn = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const request = requestFn(url, {
      family: 4,
      method: 'GET',
      rejectUnauthorized: false,
      timeout: timeoutMs,
      headers: { 'User-Agent': 'network-monitor/1.0' },
    }, (response) => {
      response.resume();
      response.once('end', () => resolve({ status: response.statusCode ?? 0, latencyMs: Date.now() - startedAt, remoteIp: request.socket?.remoteAddress ?? '' }));
    });
    request.once('timeout', () => request.destroy(new Error(`HTTP timeout after ${timeoutMs}ms`)));
    request.once('error', reject);
    request.end();
  });
}

export async function curl4Check(): Promise<CheckResult> {
  const args = ['GET', '--ipv4', '--insecure', config.curlUrl];
  const startedAt = Date.now();
  try {
    const response = await httpCheck(config.curlUrl, config.timeoutSeconds * 1_000);
    return result('curl4', response.status >= 200 && response.status < 500, response.latencyMs, `HTTP ${response.status || 'unknown'}, remote ${response.remoteIp || 'unknown'}`);
  } catch (error) {
    const url = new URL(config.curlUrl);
    return failure('curl4', 'node:http', args, config.curlUrl, startedAt, error, 'tcp', Number(url.port) || (url.protocol === 'https:' ? 443 : 80), url.hostname);
  }
}

export async function ping4Check(): Promise<CheckResult> {
  const args = process.platform === 'darwin'
    ? ['-n', '-c', '1', '-W', String(Math.ceil(config.timeoutSeconds * 1_000)), config.domain]
    : ['-4', '-n', '-c', '1', '-W', String(Math.ceil(config.timeoutSeconds)), config.domain];
  const startedAt = Date.now();
  try {
    const { stdout } = await execFileAsync('ping', args, {
      timeout: config.timeoutSeconds * 1_000 + 1_000,
      maxBuffer: 64 * 1024,
    });
    const latencyMs = Number(stdout.match(/time=([\d.]+)\s*ms/)?.[1]);
    return result('ping4', true, Number.isFinite(latencyMs) ? latencyMs : null, `Host ${config.domain}`);
  } catch (error) {
    return failure('ping4', 'ping', args, config.domain, startedAt, error, 'icmp');
  }
}

export function runChecks(): Promise<CheckResult[]> {
  return Promise.all([dns4Check(), curl4Check(), ping4Check()]);
}
