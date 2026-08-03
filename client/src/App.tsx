import { useCallback, useEffect, useMemo, useState } from 'react';
import { Settings, X } from 'lucide-react';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

type CheckType = 'dns4' | 'curl4' | 'ping4';
type Measurement = { id: number; checkType: CheckType; success: boolean; latencyMs: number | null; detail: string; checkedAt: string; errorLogId?: number };
type CheckResult = Omit<Measurement, 'id'>;
type SessionResult = CheckResult & { batchId: string };
type AvailabilityBucket = { startAt: string; endAt: string; total: number; successful: number };
type PathDiagnostic = { label: string; command: string; durationMs: number; exitCode: number | null; output: string; systemError: string; skippedUntil?: string };
type Trace = { command: string; target: string; durationMs: number; exitCode: number | null; stdout: string; stderr: string; systemError?: string; pathDiagnostic?: PathDiagnostic };
type ErrorLog = { id: number; checkType: CheckType; message: string; occurredAt: string; trace: Trace };
type Dashboard = {
  latest: CheckResult[];
  measurements: Measurement[];
  successRate: Partial<Record<CheckType, { total: number; successful: number }>>;
  availabilityBuckets: Partial<Record<CheckType, AvailabilityBucket[]>>;
};
type Config = { dnsServer: string; domain: string; curlUrl: string; intervalSeconds: number; timeoutSeconds: number };

const types: CheckType[] = ['dns4', 'curl4', 'ping4'];
const labels: Record<CheckType, string> = { dns4: 'DNS4', curl4: 'CURL4', ping4: 'PING4' };
const colors: Record<CheckType, string> = { dns4: '#3b82f6', curl4: '#14b8a6', ping4: '#f59e0b' };
const ranges = [{ label: '5m', hours: 5 / 60 }, { label: '15m', hours: 15 / 60 }, { label: '1h', hours: 1 }, { label: '6h', hours: 6 }, { label: '24h', hours: 24 }, { label: '3d', hours: 72 }, { label: '7d', hours: 168 }];
const formatTime = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false });
const formatLatency = (value: number | null) => value === null ? '--' : `${value.toFixed(value >= 100 ? 0 : 1)} ms`;

function AvailabilityBar({ type, buckets, rate }: { type: CheckType; buckets: AvailabilityBucket[]; rate?: { total: number; successful: number } }) {
  const percent = rate?.total ? (rate.successful / rate.total) * 100 : null;
  return <div className="availability-row">
    <div className="availability-name"><span style={{ color: colors[type] }}>{labels[type]}</span><strong>{percent === null ? '--' : `${percent.toFixed(2)}%`}</strong></div>
    <div className="availability-bar" aria-label={`${labels[type]} 可用性`}>{buckets.length ? buckets.map((bucket) => {
      const status = bucket.total === 0 ? 'unknown' : bucket.successful === bucket.total ? 'available' : bucket.successful === 0 ? 'unavailable' : 'degraded';
      const summary = bucket.total ? `${bucket.successful}/${bucket.total} 成功 (${((bucket.successful / bucket.total) * 100).toFixed(2)}%)` : '无采样数据';
      return <i key={bucket.startAt} className={status} title={`${formatTime(bucket.startAt)} - ${formatTime(bucket.endAt)}: ${summary}`} />;
    }) : <span>等待采样数据</span>}</div>
    <small>{rate?.total ?? 0} 次检测</small>
  </div>;
}

function TraceDetail({ trace }: { trace: Trace }) {
  const diagnostic = trace.pathDiagnostic;
  return <details className="trace"><summary>查看 trace</summary><div className="trace-grid"><span>目标</span><code>{trace.target}</code><span>命令</span><code>{trace.command}</code><span>退出码</span><code>{trace.exitCode ?? 'signal / timeout'}</code><span>耗时</span><code>{trace.durationMs} ms</code>{trace.systemError && <><span>系统错误</span><code>{trace.systemError}</code></>}</div>{trace.stderr && <><b>stderr</b><pre>{trace.stderr}</pre></>}{trace.stdout && <><b>stdout</b><pre>{trace.stdout}</pre></>}{diagnostic && <div className="path-trace"><b>{diagnostic.label}</b>{diagnostic.skippedUntil ? <p>下次可运行：{formatTime(diagnostic.skippedUntil)}</p> : <><div className="trace-grid"><span>命令</span><code>{diagnostic.command}</code><span>退出码</span><code>{diagnostic.exitCode ?? 'signal / timeout'}</code><span>耗时</span><code>{diagnostic.durationMs} ms</code>{diagnostic.systemError && <><span>系统错误</span><code>{diagnostic.systemError}</code></>}</div>{diagnostic.output && <pre>{diagnostic.output}</pre>}</>}</div>}</details>
}

export default function App() {
  const [page, setPage] = useState<'dashboard' | 'logs'>('dashboard');
  const [hours, setHours] = useState(24);
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [config, setConfig] = useState<Config | null>(null);
  const [draft, setDraft] = useState<Config | null>(null);
  const [errors, setErrors] = useState<ErrorLog[]>([]);
  const [logType, setLogType] = useState<'all' | CheckType>('all');
  const [focusedErrorId, setFocusedErrorId] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const [sessionResults, setSessionResults] = useState<SessionResult[]>([]);
  const [checking, setChecking] = useState(false);

  const loadDashboard = useCallback(async () => {
    try {
      const response = await fetch(`/api/dashboard?hours=${hours}`);
      if (!response.ok) throw new Error('无法读取监控数据');
      setDashboard(await response.json()); setFailure('');
    } catch (error) { setFailure(error instanceof Error ? error.message : '请求失败'); }
    finally { setLoading(false); }
  }, [hours]);
  const loadErrors = useCallback(async () => {
    try {
      const query = `${logType === 'all' ? '' : `&type=${logType}`}${focusedErrorId ? `&focus=${focusedErrorId}` : ''}`;
      const response = await fetch(`/api/errors?limit=200${query}`);
      if (!response.ok) throw new Error('无法读取错误日志');
      setErrors((await response.json()).errors); setFailure('');
    } catch (error) { setFailure(error instanceof Error ? error.message : '请求失败'); }
    finally { setLoading(false); }
  }, [focusedErrorId, logType]);
  const loadConfig = useCallback(async () => {
    const response = await fetch('/api/config');
    if (response.ok) setConfig(await response.json());
  }, []);

  useEffect(() => { void loadConfig(); }, [loadConfig]);
  useEffect(() => {
    const events = new EventSource('/api/events');
    const readPayload = (event: Event) => JSON.parse((event as MessageEvent<string>).data) as {
      results?: CheckResult[]; completedAt?: string; checking?: boolean;
    };
    const applySchedule = (event: Event) => {
      const payload = readPayload(event);
      setChecking(Boolean(payload.checking));
    };
    const applyChecks = (event: Event) => {
      const payload = readPayload(event);
      const results = payload.results;
      if (results) {
        const batchId = payload.completedAt ?? results.map((result) => result.checkedAt).join('|');
        setSessionResults((entries) => [...results.map((result) => ({ ...result, batchId })), ...entries]);
      }
      setChecking(false);
    };
    const markChecking = (event: Event) => {
      const payload = readPayload(event);
      setChecking(true);
    };
    events.addEventListener('schedule', applySchedule);
    events.addEventListener('checks', applyChecks);
    events.addEventListener('checking', markChecking);
    return () => events.close();
  }, []);
  useEffect(() => {
    setLoading(true); void (page === 'dashboard' ? loadDashboard() : loadErrors());
    const timer = window.setInterval(() => void (page === 'dashboard' ? loadDashboard() : loadErrors()), 10_000);
    return () => window.clearInterval(timer);
  }, [page, loadDashboard, loadErrors]);
  useEffect(() => {
    if (page !== 'logs' || !focusedErrorId) return;
    const timer = window.setTimeout(() => document.getElementById(`error-${focusedErrorId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 0);
    return () => window.clearTimeout(timer);
  }, [errors, focusedErrorId, page]);

  const chartData = useMemo(() => {
    const points = new Map<string, Record<string, string | number | null>>();
    dashboard?.measurements.forEach((item) => {
      const row = points.get(item.checkedAt) ?? { timestamp: item.checkedAt, label: new Date(item.checkedAt).toLocaleTimeString('zh-CN', { hour12: false }) };
      row[item.checkType] = item.success ? item.latencyMs : null; points.set(item.checkedAt, row);
    });
    return [...points.values()];
  }, [dashboard]);
  const orderedSessionResults = useMemo(
    () => [...sessionResults].sort((left, right) => Date.parse(right.checkedAt) - Date.parse(left.checkedAt)),
    [sessionResults],
  );
  const latestBatchId = orderedSessionResults[0]?.batchId;

  async function saveSettings(event: React.FormEvent) {
    event.preventDefault();
    if (!draft) return;
    setSaving(true);
    try {
      const response = await fetch('/api/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...draft, intervalSeconds: Number(draft.intervalSeconds) }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? '保存设置失败');
      setConfig(body); setDraft(null); setFailure(''); void loadDashboard();
    } catch (error) { setFailure(error instanceof Error ? error.message : '请求失败'); }
    finally { setSaving(false); }
  }

  return <main className="shell">
    <header className="topbar"><div><p className="eyebrow">IPv4 CONNECTIVITY</p><h1>Network Monitor</h1></div><div className="monitor-target">{config ? <><span>DNS {config.dnsServer}</span><span>{config.domain}</span></> : '加载配置中...'}</div><button className="settings-button" aria-label="监控设置" title="监控设置" onClick={() => config && setDraft({ ...config })}><Settings size={19} /></button></header>
    <nav className="tabs" aria-label="页面导航"><button className={page === 'dashboard' ? 'active' : ''} onClick={() => setPage('dashboard')}>概览</button><button className={page === 'logs' ? 'active' : ''} onClick={() => { setFocusedErrorId(null); setPage('logs'); }}>错误日志</button></nav>
    {failure && <div className="alert">{failure}</div>}
    {page === 'dashboard' ? <section>
      <div className="section-head"><div><h2>连通性概览</h2><p>仅记录本次打开页面后完成的检测请求。</p></div><div className="range" role="group" aria-label="时间范围">{ranges.map((range) => <button key={range.label} className={hours === range.hours ? 'selected' : ''} onClick={() => setHours(range.hours)}>{range.label}</button>)}</div></div>
      <div className="request-log-wrap" aria-live="polite"><table className="request-log-table"><thead><tr><th>请求时间</th><th>状态</th><th>检查</th><th>延迟</th><th>请求结果</th></tr></thead><tbody>{orderedSessionResults.length ? orderedSessionResults.map((result, index) => { const isLatest = latestBatchId !== undefined && result.batchId === latestBatchId; return <tr key={`${result.batchId}-${result.checkType}-${index}`} className={isLatest ? 'latest-request' : ''}><td><span>{formatTime(result.checkedAt)}</span>{isLatest && <b className="latest-indicator">最新</b>}</td><td><span className={`request-status ${result.success ? 'success' : 'failure'}`}>{result.success ? '成功' : '失败'}</span></td><td><span className={`request-type ${result.checkType}`}><i aria-hidden="true" />{labels[result.checkType]}</span></td><td>{formatLatency(result.latencyMs)}</td><td className="request-detail">{result.detail}</td></tr>; }) : <tr><td colSpan={5} className="empty">{checking ? '正在发起检测请求...' : '等待本次页面会话中的检测请求'}</td></tr>}</tbody></table></div>
      <article className="availability-panel"><div className="chart-title"><div><h2>可用性统计</h2></div></div>{types.map((type) => <AvailabilityBar key={type} type={type} buckets={dashboard?.availabilityBuckets[type] ?? []} rate={dashboard?.successRate[type]} />)}</article>
      <article className="chart-panel"><div className="chart-title"><div><h2>延迟趋势</h2><p>{dashboard?.measurements.length ?? 0} 条采样记录</p></div><span>单位：毫秒</span></div><div className="chart-area">{loading ? <div className="empty">正在加载...</div> : chartData.length ? <ResponsiveContainer width="100%" height="100%"><LineChart data={chartData} margin={{ top: 8, right: 18, bottom: 4, left: 0 }}><CartesianGrid stroke="#e6eaf0" strokeDasharray="3 3"/><XAxis dataKey="label" minTickGap={46} tick={{ fill: '#697586', fontSize: 12 }} tickLine={false}/><YAxis tick={{ fill: '#697586', fontSize: 12 }} tickLine={false} axisLine={false} width={48}/><Tooltip labelFormatter={(_, payload) => payload?.[0]?.payload?.timestamp ? formatTime(payload[0].payload.timestamp) : ''} formatter={(value) => [formatLatency(typeof value === 'number' ? value : null), '延迟']}/>{types.map((type) => <Line key={type} type="monotone" dataKey={type} name={labels[type]} stroke={colors[type]} strokeWidth={2} dot={false} connectNulls />)}</LineChart></ResponsiveContainer> : <div className="empty">尚无检测记录</div>}</div><div className="legend">{types.map((type) => <span key={type}><i style={{ background: colors[type] }}/>{labels[type]}</span>)}</div></article>
    </section> : <section className="logs"><div className="section-head"><div><h2>错误日志</h2><p>只记录失败请求，可按检查类型筛选并展开查看命令 trace。</p></div><button className="icon-button" onClick={() => void loadErrors()}>刷新</button></div><div className="log-filter" role="group" aria-label="日志类型">{(['all', ...types] as const).map((type) => <button key={type} className={logType === type ? 'selected' : ''} onClick={() => setLogType(type)}>{type === 'all' ? '全部' : labels[type]}</button>)}</div><div className="table-wrap"><table><thead><tr><th>发生时间</th><th>检查</th><th>错误摘要</th><th>详细 trace</th></tr></thead><tbody>{loading ? <tr><td colSpan={4} className="empty">正在加载...</td></tr> : errors.length ? errors.map((entry) => <tr key={entry.id} id={`error-${entry.id}`} className={entry.id === focusedErrorId ? 'focused' : ''}><td>{formatTime(entry.occurredAt)}</td><td><span className={`type-tag ${entry.checkType}`}>{labels[entry.checkType]}</span></td><td className="message">{entry.message}</td><td><TraceDetail trace={entry.trace} /></td></tr>) : <tr><td colSpan={4} className="empty">暂无错误记录</td></tr>}</tbody></table></div></section>}
    {draft && <div className="modal-backdrop" role="presentation" onMouseDown={() => !saving && setDraft(null)}><form className="settings-dialog" onSubmit={saveSettings} onMouseDown={(event) => event.stopPropagation()}><div className="dialog-head"><div><h2>监控设置</h2><p>保存后立即应用，并持久化到 SQLite。</p></div><button type="button" className="close-button" aria-label="关闭设置" title="关闭" onClick={() => setDraft(null)} disabled={saving}><X size={19}/></button></div><label>DNS 服务器（IPv4）<input required value={draft.dnsServer} onChange={(event) => setDraft({ ...draft, dnsServer: event.target.value })}/></label><label>目标域名（DNS4 与 PING4）<input required value={draft.domain} onChange={(event) => setDraft({ ...draft, domain: event.target.value })}/></label><label>HTTP 目标地址（CURL4）<input required type="url" value={draft.curlUrl} onChange={(event) => setDraft({ ...draft, curlUrl: event.target.value })}/></label><label>采样频率（秒）<input required type="number" min="1" max="3600" step="1" value={draft.intervalSeconds} onChange={(event) => setDraft({ ...draft, intervalSeconds: Number(event.target.value) })}/></label><div className="dialog-actions"><button type="button" className="secondary-button" onClick={() => setDraft(null)} disabled={saving}>取消</button><button className="save-button" disabled={saving}>{saving ? '保存中...' : '保存设置'}</button></div></form></div>}
  </main>;
}
