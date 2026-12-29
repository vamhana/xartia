// Фаза 4, этап 5б — наряд смены на странице смены: состав задач, передача, принятие и подготовка
// плана участнику. Права проверяет API.
// Кандидат ID: F.4.11.05.

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';

import { apiPost, apiPut } from '../../api/client';
import { useApiQuery } from '../../hooks/useApi';
import { STATE_LABELS, workOrderError, type WorkOrder } from '../../lib/work-orders';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';

import { s } from './styles';

interface TaskLite { id: string; externalId: string; description: string; kind: string }
interface Row { taskId: string; participantId: string }

export function ShiftWorkOrder(props: {
  shiftId: string;
  workCellId: string;
  members: string[];
  canManage: boolean;
  label: (id: string | null) => string;
}): ReactElement {
  const qc = useQueryClient();
  const base = `/shifts/${props.shiftId}/work-order`;
  const [draft, setDraft] = useState<Row[] | null>(null);
  const [minutes, setMinutes] = useState(60);
  const [available, setAvailable] = useState(240);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const q = useApiQuery<{ data: WorkOrder | null }>(['work-order', props.shiftId], base);
  const cellQ = useApiQuery<{ directionId: string }>(['work-cell', props.workCellId], `/work-cells/${props.workCellId}`);
  const directionId = cellQ.data?.directionId ?? '';
  const tasksQ = useApiQuery<{ data: TaskLite[] }>(
    ['tasks', 'direction', directionId], `/tasks?direction_id=${directionId}&per_page=200`, { enabled: directionId !== '' },
  );
  const order = q.data?.data ?? null;
  const tasks = (tasksQ.data?.data ?? []).filter((t) => t.kind !== 'package');
  const taskText = (id: string): string => {
    const t = tasks.find((x) => x.id === id);
    return t ? `${t.externalId}: ${t.description}` : `Задача ${id.slice(0, 8)}…`;
  };

  const act = useMutation<unknown, Error, { run: () => Promise<unknown>; ok: string }>({
    mutationFn: (a) => a.run(),
    onSuccess: (_d, a) => {
      setErr(null); setMsg(a.ok); setDraft(null);
      void qc.invalidateQueries({ queryKey: ['work-order', props.shiftId] });
    },
    onError: (e) => { setMsg(null); setErr(workOrderError(e)); },
  });

  const rows = draft ?? order?.items.map((i) => ({ taskId: i.taskId, participantId: i.participantId ?? '' })) ?? [];
  const edit = (n: number, patch: Partial<Row>): void => setDraft(rows.map((r, i) => (i === n ? { ...r, ...patch } : r)));
  const complete = rows.length > 0 && rows.every((r) => r.taskId !== '') && new Set(rows.map((r) => r.taskId)).size === rows.length;
  const people = [...new Set((order?.items ?? []).map((i) => i.participantId).filter((p): p is string => p !== null))];

  const save = (): void => act.mutate({
    ok: 'Черновик наряда сохранён',
    run: () => apiPut(base, {
      expected_version: order?.version ?? 0,
      reason: order ? 'Изменение наряда' : 'Составление наряда',
      items: rows.map((r) => ({ task_id: r.taskId, participant_id: r.participantId === '' ? null : r.participantId })),
    }),
  });
  const prepare = (participantId: string): void => act.mutate({
    ok: 'План подготовлен. Участник увидит его в «Моих сменах» и подтвердит сам.',
    run: () => apiPost(`/shifts/${props.shiftId}/participant-plans`, {
      participant_id: participantId,
      // Действует только для нового плана: у существующего пояс и доступное время задал участник.
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      available_minutes: available,
      blocks: (order?.items ?? []).filter((i) => i.participantId === participantId)
        .map((i) => ({ task_id: i.taskId, planned_minutes: minutes })),
    }),
  });

  return (
    <Card title="Наряд смены" subtitle="Задачи смены и исполнители. Принимается конкретная версия на конкретном составе.">
      {q.isError && <div style={s.error}>{workOrderError(q.error)}</div>}
      {order ? (
        <div style={{ marginBottom: 10 }}>
          <Badge tone={order.state === 'accepted' ? 'success' : 'warning'}>{`Версия ${order.version}. ${STATE_LABELS[order.state]}`}</Badge>
        </div>
      ) : <div style={s.empty}>Наряд ещё не составлен</div>}

      <div style={s.list}>
        {rows.map((r, n) => (props.canManage ? (
          <div key={n} style={s.controls}>
            <label style={s.label}>Задача
              <select style={s.input} value={r.taskId} onChange={(e) => edit(n, { taskId: e.target.value })}>
                <option value="">— выберите задачу —</option>
                {r.taskId !== '' && !tasks.some((t) => t.id === r.taskId) && <option value={r.taskId}>{taskText(r.taskId)}</option>}
                {tasks.map((t) => <option key={t.id} value={t.id}>{taskText(t.id)}</option>)}
              </select>
            </label>
            <label style={s.label}>Исполнитель
              <select style={s.input} value={r.participantId} onChange={(e) => edit(n, { participantId: e.target.value })}>
                <option value="">— не назначен —</option>
                {props.members.map((m) => <option key={m} value={m}>{props.label(m)}</option>)}
              </select>
            </label>
            <Button size="sm" variant="secondary" onClick={() => setDraft(rows.filter((_x, i) => i !== n))}>Убрать</Button>
          </div>
        ) : (
          <div key={n} style={s.row}>
            <div style={s.grow}>{taskText(r.taskId)}</div>
            <span style={s.muted}>{r.participantId === '' ? 'не назначен' : props.label(r.participantId)}</span>
          </div>
        )))}
      </div>

      {props.canManage && (
        <div style={{ ...s.controls, marginTop: 10 }}>
          <Button size="sm" variant="secondary" onClick={() => setDraft([...rows, { taskId: '', participantId: '' }])}>Добавить задачу</Button>
          {draft !== null && <Button size="sm" loading={act.isPending} disabled={!complete} onClick={save}>Сохранить черновик</Button>}
          {draft === null && order?.state === 'draft' && (
            <Button size="sm" loading={act.isPending}
              onClick={() => act.mutate({ ok: 'Наряд передан на принятие', run: () => apiPost(`${base}/${order.versionId}/submit`) })}>
              Передать на принятие
            </Button>
          )}
          {draft === null && order?.state === 'submitted' && (
            <Button size="sm" loading={act.isPending}
              onClick={() => act.mutate({ ok: 'Наряд принят', run: () => apiPost(`${base}/${order.versionId}/accept`) })}>
              Принять наряд
            </Button>
          )}
        </div>
      )}

      {props.canManage && draft === null && order?.state === 'accepted' && people.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={s.controls}>
            <label style={s.label}>Минут на задачу
              <input style={s.input} type="number" min={1} max={1440} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} />
            </label>
            <label style={s.label}>Доступно минут (для нового плана)
              <input style={s.input} type="number" min={1} max={1440} value={available} onChange={(e) => setAvailable(Number(e.target.value))} />
            </label>
          </div>
          <div style={{ ...s.controls, marginTop: 8 }}>
            {people.map((p) => (
              <Button key={p} size="sm" variant="secondary" loading={act.isPending} onClick={() => prepare(p)}>
                {`Подготовить план: ${props.label(p)}`}
              </Button>
            ))}
          </div>
        </div>
      )}
      {msg && <div style={s.success}>{msg}</div>}
      {err && <div style={s.error}>{err}</div>}
    </Card>
  );
}
