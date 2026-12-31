// Фаза 5, этап 6б — исполнение смены на странице смены: готовность, действия, отчёт и сводка.
// Показывается координатору смены, архитектору и совету. Права проверяет API.
// Кандидат ID: F.4.11.07.

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';

import { apiPost } from '../../api/client';
import { useApiQuery } from '../../hooks/useApi';
import {
  ACTION_LABELS,
  availableActions,
  blockerText,
  executionError,
  type Blocker,
} from '../../lib/shift-execution';
import type { Shift } from '../../lib/work-cells';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';

import { s } from './styles';

interface Report {
  version: number;
  snapshot: { tasks: Array<{ done: boolean; actualMinutes: number | null }> };
}
interface Aggregate { version: number; state: 'partial' | 'complete'; snapshot: { missing: string[] } }

export function ShiftExecution(props: {
  shiftId: string;
  status: Shift['status'];
  isCoordinator: boolean;
  isAdmin: boolean;
  label: (id: string | null) => string;
}): ReactElement {
  const qc = useQueryClient();
  const base = `/shifts/${props.shiftId}`;
  const finished = ['closed', 'stopped', 'cancelled'].includes(props.status);
  const [reason, setReason] = useState('');
  const [child, setChild] = useState('');
  const [blockers, setBlockers] = useState<Blocker[] | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const reportsQ = useApiQuery<{ data: Report[] }>(['shift', props.shiftId, 'reports'], `${base}/reports`, { enabled: finished });
  const aggQ = useApiQuery<{ data: Aggregate[] }>(['shift', props.shiftId, 'aggregate'], `${base}/aggregate-reports`, { enabled: finished });

  const act = useMutation<unknown, Error, { run: () => Promise<unknown>; ok: string }>({
    mutationFn: (a) => a.run(),
    onSuccess: (_d, a) => {
      setErr(null); setMsg(a.ok); setReason(''); setChild('');
      void qc.invalidateQueries({ queryKey: ['shift', props.shiftId] });
    },
    onError: (e) => { setMsg(null); setErr(executionError(e)); },
  });
  const check = useMutation<{ data: { verdict: string; blockers: Blocker[] } }, Error, void>({
    mutationFn: () => apiPost(`${base}/readiness-checks`),
    onSuccess: (r) => { setErr(null); setBlockers(r.data.blockers); setMsg(r.data.verdict === 'ready' ? 'Смена готова к старту' : null); },
    onError: (e) => { setMsg(null); setErr(executionError(e)); },
  });

  const actions = availableActions(props.status, props.isCoordinator, props.isAdmin);
  const report = reportsQ.data?.data[0];
  const agg = aggQ.data?.data[0];
  const body = report ? { reason: reason.trim() } : {};

  return (
    <Card title="Исполнение смены" subtitle="Старт и возобновление возможны только при полной готовности.">
      {(props.status === 'planned' || props.status === 'paused') && (
        <div>
          <Button size="sm" variant="secondary" loading={check.isPending} onClick={() => check.mutate()}>Проверить готовность</Button>
          {blockers && blockers.length > 0 && (
            <ul style={s.error}>
              {blockers.map((b, n) => <li key={n}>{blockerText(b, props.label)}</li>)}
            </ul>
          )}
        </div>
      )}

      {(actions.length > 0 || (finished && report)) && (
        <label style={{ ...s.label, marginTop: 10 }}>Причина или пояснение
          <input style={s.input} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
        </label>
      )}
      {actions.length > 0 && (
        <div style={{ ...s.controls, marginTop: 8 }}>
          {actions.map((a) => (
            <Button key={a} size="sm" variant={a === 'stop' ? 'secondary' : 'primary'} loading={act.isPending} disabled={reason.trim() === ''}
              onClick={() => act.mutate({ ok: `Выполнено: ${ACTION_LABELS[a].toLowerCase()}`, run: () => apiPost(`${base}/${a}`, { reason: reason.trim() }) })}>
              {ACTION_LABELS[a]}
            </Button>
          ))}
        </div>
      )}

      {props.status === 'planned' && (
        <div style={{ ...s.controls, marginTop: 12 }}>
          <label style={{ ...s.label, ...s.grow }}>ID дочерней смены
            <input style={s.input} value={child} onChange={(e) => setChild(e.target.value)} />
          </label>
          <Button size="sm" variant="secondary" loading={act.isPending} disabled={child.trim() === ''}
            onClick={() => act.mutate({ ok: 'Дочерняя смена добавлена', run: () => apiPost(`${base}/children`, { child_shift_id: child.trim() }) })}>
            Добавить дочернюю смену
          </Button>
        </div>
      )}

      {finished && (
        <div style={{ marginTop: 12 }}>
          <div>
            {report
              ? `Отчёт, версия ${report.version}: выполнено задач ${report.snapshot.tasks.filter((t) => t.done).length} из ${report.snapshot.tasks.length}`
              : 'Отчёт ещё не сформирован'}
          </div>
          {agg && (
            <div style={s.muted}>
              {`Сводка, версия ${agg.version}: ${agg.state === 'complete' ? 'полная' : `неполная, нет отчётов смен: ${agg.snapshot.missing.length}`}`}
            </div>
          )}
          <div style={{ ...s.controls, marginTop: 8 }}>
            <Button size="sm" loading={act.isPending} disabled={report !== undefined && reason.trim() === ''}
              onClick={() => act.mutate({ ok: 'Отчёт сформирован', run: () => apiPost(`${base}/reports`, body) })}>
              {report ? 'Обновить отчёт' : 'Сформировать отчёт'}
            </Button>
            <Button size="sm" variant="secondary" loading={act.isPending}
              onClick={() => act.mutate({ ok: 'Сводка сформирована', run: () => apiPost(`${base}/aggregate-reports`, agg ? { reason: reason.trim() } : {}) })}>
              Сводный отчёт
            </Button>
          </div>
        </div>
      )}
      {msg && <div style={s.success}>{msg}</div>}
      {err && <div style={s.error}>{err}</div>}
    </Card>
  );
}
