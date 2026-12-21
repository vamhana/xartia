// Фаза 2, этап 6′-б — «Рабочие ячейки» для архитектора и совета: ячейки задачи, создание ячейки,
// добавление смен. Состав смены и её перенос и отмена на странице смены (/shifts/:id).
// Только показ и вызовы API; права и правила (пересечения, лимит четырёх смен за сутки UTC) проверяет сервер.

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Link } from 'react-router-dom';

import { apiPost } from '../api/client';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Card } from '../components/ui/Card';
import { Spinner } from '../components/ui/Spinner';
import { s } from '../components/work-cells/styles';
import { useApiQuery } from '../hooks/useApi';
import { errorText, formatUtc, shiftText, slotLabel, slotToInterval, SLOT_NUMBERS, type Shift, type SlotNumber, type WorkCell } from '../lib/work-cells';
import { useUser } from '../store';
import type { Task } from '../types';

function CellCard({ cell }: { cell: WorkCell }): ReactElement {
  const qc = useQueryClient();
  const [date, setDate] = useState('');
  const [slot, setSlot] = useState<SlotNumber>(1);
  const [basis, setBasis] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const shiftsQ = useApiQuery<{ data: Shift[] }>(
    ['work-cell', cell.id, 'shifts'],
    `/work-cells/${cell.id}/shifts?include_cancelled=true`,
  );
  const add = useMutation<unknown, Error, { starts_at: string; ends_at: string; basis: string }>({
    mutationFn: (body) => apiPost(`/work-cells/${cell.id}/shifts`, body),
    onSuccess: () => {
      setErr(null);
      setMsg('Смена добавлена');
      setTimeout(() => setMsg(null), 2500);
      setDate(''); setBasis('');
      void qc.invalidateQueries({ queryKey: ['work-cell', cell.id] });
    },
    onError: (e) => { setMsg(null); setErr(errorText(e)); },
  });

  function submit(): void {
    const target = slotToInterval(date, slot);
    if (!target) { setMsg(null); setErr('Выберите дату и слот смены (время UTC)'); return; }
    if (basis.trim() === '') { setMsg(null); setErr('Укажите основание смены'); return; }
    add.mutate({ starts_at: target.startsAt, ends_at: target.endsAt, basis: basis.trim() });
  }

  const shifts = shiftsQ.data?.data ?? [];
  return (
    <Card title={`Ячейка ${cell.id.slice(0, 8)}…`} subtitle={`Создана ${formatUtc(cell.createdAt)}`}>
      {shiftsQ.isLoading ? <Spinner /> : shifts.length === 0 ? (
        <div style={s.empty}>Смен пока нет</div>
      ) : (
        <div style={s.list}>
          {shifts.map((sh) => (
            <div key={sh.id} style={{ ...s.row, opacity: sh.status === 'cancelled' ? 0.6 : 1 }}>
              <div style={s.grow}>
                <Link to={`/shifts/${sh.id}`} style={s.link}>{shiftText(sh.startsAt, sh.endsAt)}</Link>
                <div style={s.muted}>{sh.basis}</div>
              </div>
              {sh.status === 'cancelled' ? <Badge tone="danger">Отменена</Badge> : <Badge tone="info">Запланирована</Badge>}
            </div>
          ))}
        </div>
      )}
      <div style={{ ...s.controls, marginTop: 12 }}>
        <label style={s.label}>Дата (UTC)
          <input style={s.input} type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
        <label style={s.label}>Слот
          <select style={s.input} value={slot} onChange={(e) => setSlot(Number(e.target.value) as SlotNumber)}>
            {SLOT_NUMBERS.map((n) => <option key={n} value={n}>{slotLabel(n)}</option>)}
          </select>
        </label>
        <label style={{ ...s.label, flex: 1, minWidth: 200 }}>Основание
          <input style={s.input} value={basis} onChange={(e) => setBasis(e.target.value)} placeholder="зачем нужна смена" />
        </label>
        <Button loading={add.isPending} onClick={submit}>Добавить смену</Button>
      </div>
      {msg && <div style={s.success}>{msg}</div>}
      {err && <div style={s.error}>{err}</div>}
    </Card>
  );
}

export function WorkCellsPage(): ReactElement {
  const user = useUser();
  const directionId = user?.participant.directionId ?? '';
  const qc = useQueryClient();
  const [taskId, setTaskId] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const tasksQ = useApiQuery<{ data: Task[] }>(
    ['tasks', 'direction', directionId],
    `/tasks?direction_id=${directionId}&per_page=200`,
    { enabled: directionId !== '' },
  );
  const cellsQ = useApiQuery<{ data: WorkCell[] }>(
    ['work-cells', 'task', taskId],
    `/work-cells?task_id=${taskId}`,
    { enabled: taskId !== '' },
  );
  const create = useMutation<unknown, Error, string>({
    mutationFn: (id) => apiPost('/work-cells', { task_id: id }),
    onSuccess: () => {
      setErr(null);
      setMsg('Ячейка создана');
      setTimeout(() => setMsg(null), 2500);
      void qc.invalidateQueries({ queryKey: ['work-cells', 'task', taskId] });
    },
    onError: (e) => { setMsg(null); setErr(errorText(e)); },
  });

  const tasks = tasksQ.data?.data ?? [];
  const cells = cellsQ.data?.data ?? [];

  return (
    <div style={s.page}>
      <div style={s.headerRow}><h1 style={s.h1}>Рабочие ячейки</h1></div>
      <div style={s.stack}>
        <Card title="Задача" subtitle="Ячейки создаются под задачу; смены и состав задаются внутри.">
          <div style={s.controls}>
            <label style={{ ...s.label, flex: 1, minWidth: 260 }}>Выберите задачу
              <select style={s.input} value={taskId} onChange={(e) => { setTaskId(e.target.value); setMsg(null); setErr(null); }}>
                <option value="">— задача —</option>
                {tasks.map((t) => (
                  <option key={t.id} value={t.id}>{t.externalId} · {t.description.slice(0, 60)}</option>
                ))}
              </select>
            </label>
            <Button disabled={taskId === ''} loading={create.isPending} onClick={() => create.mutate(taskId)}>
              Создать ячейку
            </Button>
          </div>
          {tasksQ.isError && <div style={s.error}>{errorText(tasksQ.error)}</div>}
          {msg && <div style={s.success}>{msg}</div>}
          {err && <div style={s.error}>{err}</div>}
        </Card>

        {taskId !== '' && (cellsQ.isLoading ? <Spinner /> : cellsQ.isError ? (
          <div style={s.error}>{errorText(cellsQ.error)}</div>
        ) : cells.length === 0 ? (
          <div style={s.empty}>У задачи пока нет рабочих ячеек</div>
        ) : cells.map((c) => <CellCard key={c.id} cell={c} />))}
      </div>
    </div>
  );
}
