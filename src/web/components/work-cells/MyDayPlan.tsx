// Фаза 4, этап 5б — «Мой план на день»: блоки, причины повторного подтверждения, подтверждение самим
// участником и сигнал о противоречии.
// Кандидат ID: F.4.11.06.

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';

import { apiPost } from '../../api/client';
import { useApiQuery } from '../../hooks/useApi';
import { issueText, workOrderError } from '../../lib/work-orders';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';

import { s } from './styles';

export interface DayPlanView {
  status: 'draft' | 'confirmed' | 'closed';
  availableMinutes: number;
  blocks: Array<{ id: string; kind: string; plannedMinutes: number; shiftId: string | null; taskId: string | null }>;
}
interface Issue { shiftId: string; reasons: string[] }

const KINDS: Record<string, string> = {
  production: 'Работа', learning: 'Обучение', coordination: 'Координация', quality: 'Контроль качества',
};
const STATUS: Record<DayPlanView['status'], string> = { draft: 'Не подтверждён', confirmed: 'Подтверждён', closed: 'Закрыт' };

export function localDate(now: Date = new Date()): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

export function MyDayPlan({ initialDate }: { initialDate?: string }): ReactElement {
  const qc = useQueryClient();
  const [date, setDate] = useState(initialDate ?? localDate());
  const [text, setText] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const planQ = useApiQuery<DayPlanView>(['day-plan', date], `/learning/day-plans/me/${date}`);
  const issuesQ = useApiQuery<{ data: Issue[] }>(['day-plan', date, 'issues'], `/day-plan-issues?date=${date}`);
  const missing = (planQ.error as { status?: number } | null)?.status === 404;
  const plan = planQ.data;
  const issues = issuesQ.data?.data ?? [];

  const act = useMutation<unknown, Error, { run: () => Promise<unknown>; ok: string }>({
    mutationFn: (a) => a.run(),
    onSuccess: (_d, a) => { setErr(null); setMsg(a.ok); setText(''); void qc.invalidateQueries({ queryKey: ['day-plan', date] }); },
    onError: (e) => { setMsg(null); setErr(workOrderError(e)); },
  });

  return (
    <Card title="Мой план на день" subtitle="Подтверждаете только вы.">
      <label style={s.label}>Дата
        <input style={s.input} type="date" value={date}
          onChange={(e) => { setDate(e.target.value); setMsg(null); setErr(null); }} />
      </label>

      {missing && <div style={s.empty}>На эту дату плана нет</div>}
      {planQ.isError && !missing && <div style={s.error}>{workOrderError(planQ.error)}</div>}
      {plan && (
        <>
          <div style={{ margin: '10px 0' }}>
            <Badge tone={plan.status === 'confirmed' ? 'success' : 'warning'}>{STATUS[plan.status]}</Badge>
          </div>
          <div style={s.list}>
            {plan.blocks.map((b) => (
              <div key={b.id} style={s.row}>
                <div style={s.grow}>{KINDS[b.kind] ?? b.kind}{b.shiftId ? ', из наряда смены' : ''}</div>
                <span style={s.muted}>{b.plannedMinutes} мин</span>
              </div>
            ))}
          </div>
          {issues.map((i) => (
            <div key={i.shiftId} style={s.error}>Нужна новая подготовка плана: {issueText(i.reasons)}.</div>
          ))}
          {plan.status === 'draft' && issues.length === 0 && plan.blocks.length > 0 && (
            <div style={{ marginTop: 10 }}>
              <Button loading={act.isPending}
                onClick={() => act.mutate({ ok: 'План подтверждён', run: () => apiPost(`/learning/day-plans/me/${date}/confirm`) })}>
                Подтвердить план
              </Button>
            </div>
          )}
          <div style={{ ...s.controls, marginTop: 12 }}>
            <label style={{ ...s.label, ...s.grow }}>Что мешает выполнить план
              <input style={s.input} value={text} maxLength={4000} onChange={(e) => setText(e.target.value)} />
            </label>
            <Button variant="secondary" loading={act.isPending} disabled={text.trim() === ''}
              onClick={() => {
                const shiftId = plan.blocks.find((b) => b.shiftId)?.shiftId;
                act.mutate({
                  ok: 'Сигнал отправлен. План не изменён.',
                  run: () => apiPost('/day-plan-signals', {
                    date, ...(shiftId ? { shift_id: shiftId } : {}),
                    description: text.trim(), justification: text.trim(), priority: 'standard',
                  }),
                });
              }}>
              Отправить сигнал
            </Button>
          </div>
        </>
      )}
      {msg && <div style={s.success}>{msg}</div>}
      {err && <div style={s.error}>{err}</div>}
    </Card>
  );
}
