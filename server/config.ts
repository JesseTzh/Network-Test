import { isIP } from 'node:net';

function positiveNumber(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number`);
  }
  return value;
}

function requireDomain(value: string): string {
  const domain = value.trim();
  if (!domain || domain.length > 253 || /[\s/]/.test(domain)) {
    throw new Error('TARGET_DOMAIN must be a valid hostname');
  }
  return domain;
}

export const config = {
  port: Math.floor(positiveNumber('PORT', 3000)),
  dnsServer: process.env.DNS_SERVER ?? '211.137.191.26',
  domain: requireDomain(process.env.TARGET_DOMAIN ?? 'baidu.com'),
  curlUrl: process.env.CURL_URL || `https://${process.env.TARGET_DOMAIN ?? 'baidu.com'}/`,
  intervalMs: positiveNumber('INTERVAL_SECONDS', 2) * 1_000,
  timeoutSeconds: positiveNumber('TIMEOUT_SECONDS', 5),
  databasePath: process.env.DATABASE_PATH ?? './data/monitor.db',
};

if (isIP(config.dnsServer) !== 4) {
  throw new Error('DNS_SERVER must be an IPv4 address');
}

export interface ConfigUpdate {
  dnsServer: string;
  domain: string;
  curlUrl: string;
  intervalSeconds: number;
}

export function updateConfig(input: ConfigUpdate): void {
  const dnsServer = input.dnsServer.trim();
  if (isIP(dnsServer) !== 4) throw new Error('DNS 服务器必须是 IPv4 地址');
  const domain = requireDomain(input.domain);
  const curlUrl = input.curlUrl.trim();
  try {
    const url = new URL(curlUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
  } catch {
    throw new Error('HTTP 目标地址必须是有效的 http:// 或 https:// URL');
  }
  if (!Number.isFinite(input.intervalSeconds) || input.intervalSeconds < 1 || input.intervalSeconds > 3_600) {
    throw new Error('采样频率必须介于 1 和 3600 秒之间');
  }
  config.dnsServer = dnsServer;
  config.domain = domain;
  config.curlUrl = curlUrl;
  config.intervalMs = input.intervalSeconds * 1_000;
}
