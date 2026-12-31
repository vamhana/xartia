// Фаза 2, этап 6′-б — страница смены: интервал, текущий состав, подтверждение, замена людей
// (координатор, архитектор, совет), перенос и отмена (архитектор и совет), история, покрытие плана.
// Только показ и вызовы API. Права и правила проверяет сервер; элементы управления скрыты по editRights().

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Link, useParams } from 'react-router-dom';

import { apiPatch, apiPost } from '../api/client';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Card } from '../components/ui/Card';
import { Spinner } from '../components/ui/Spinner';
import { CellCoordinatorMandates } from '../components/work-cells/CoordinatorMandates';
import { ParticipantPicker } from '../components/work-cells/ParticipantPicker';
import { RosterTable } from '../components/work-cells/RosterTable';
import { ShiftExecution } from '../components/work-cells/ShiftExecution';
import { ShiftWorkOrder } from '../components/work-cells/ShiftWorkOrder';
import { s } from '../components/work-cells/styles';
import { useApiQuery } from '../hooks/useApi';
import { usePeople } from '../hooks/usePeople';
import { useRights } from '../hooks/useRights';
import {
  POSITION_KEYS,
  POSITION_LABELS,
  WORK_CELL_ADMIN_ROLES,
  buildRosterChange,
  editRights,
  errorText,
  formatUtc,
  intervalToSlot,
  shiftText,
  slotLabel,
  slotToInterval,
  SLOT_NUMBERS,
  type PlanCoverage,
  type PositionKey,
  type RosterHistoryEntry,
  type RosterVersion,
  type Shift,
  type ShiftEvent,
  type SlotNumber,
} from '../lib/work-cells';
import { useUser } from '../store';

const EVENT_LABEL: Record<ShiftEvent['eventType'], string> = {
  created: 'Создана', rescheduled: 'Перенесена', cancelled: 'Отменена',
  started: 'Начата', paused: 'Приостановлена', resumed: 'Возобновлена', stopped: 'Остановлена', closed: 'Закрыта',
};

const STATUS_LABEL: Record<Shift['status'], string> = {
  planned: 'Запланирована', cancelled: 'Отменена', in_progress: 'Идёт',
  paused: 'Приостановлена', stopped: 'Остановлена', closed: 'Закрыта',
};

export function ShiftPage(): ReactElement {
  const { id = '' } = useParams();
  const user = useUser();
  const rights = useRights();
  const people = usePeople();
  const qc = useQueryClient();
  const isAdmin = rights.hasAnyRole([...WORK_CELL_ADMIN_ROLES]);

  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showCoverage, setShowCoverage] = useState(false);

  const shiftQ = useApiQuery<Shift>(['shift', id], `/shifts/${id}`);
  const rosterQ = useApiQuery<RosterVersion>(['shift', id, 'roster'], `/shifts/${id}/roster`);
  const historyQ = useApiQuery<{ data: RosterHistoryEntry[] }>(['shift', id, 'roster-history'], `/shifts/${id}/roster/history`);
  const eventsQ = useApiQuery<{ data: ShiftEvent[] }>(['shift', id, 'events'], `/shifts/${id}/history`);
  const coverageQ = useApiQuery<PlanCoverage>(['shift', id, 'coverage'], `/shifts/${id}/roster/plan-coverage`, { enabled: showCoverage });

  const done = (text: string): void => {
    setErr(null);
    setMsg(text);
    setTimeout(() => setMsg(null), 2500);
    void qc.invalidateQueries({ queryKey: ['shift', id] });
    void qc.invalidateQueries({ queryKey: ['me', 'assignments'] });
  };
  const fail = (e: unknown): void => { setMsg(null); setErr(errorText(e)); };

  const confirmM = useMutation<unknown, Error, number>({
    mutationFn: (version) => apiPost(`/shifts/${id}/roster/versions/${version}/confirm`),
    onSuccess: () => done('Состав подтверждён'),
    onError: fail,
  });
  const changeM = useMutation<unknown, Error, Record<string, unknown>>({
    mutationFn: (body) => apiPost(`/shifts/${id}/roster/changes`, body),
    onSuccess: () => { done('Состав изменён: новая версия ждёт подтверждения координатора'); resetForm(); },
    onError: fail,
  });
  const rescheduleM = useMutation<unknown, Error, { starts_at: string; ends_at: string; reason: string }>({
    mutationFn: (body) => apiPatch(`/shifts/${id}`, body),
    onSuccess: () => done('Смена перенесена'),
    onError: fail,
  });
  const cancelM = useMutation<unknown, Error, string>({
    mutationFn: (reason) => apiPost(`/shifts/${id}/cancel`, { reason }),
    onSuccess: () => done('Смена отменена'),
    onError: fail,
  });

  // Форма изменения состава.
  const [position, setPosition] = useState<PositionKey>('worker_1');
  const [participantId, setParticipantId] = useState('');
  const [vacancyReason, setVacancyReason] = useState('');
  const [reason, setReason] = useState('');
  function resetForm(): void { setParticipantId(''); setVacancyReason(''); setReason(''); }

  // Формы переноса и отмены.
  const [newDate, setNewDate] = useState('');
  const [newSlot, setNewSlot] = useState<SlotNumber>(1);
  const [rescheduleReason, setRescheduleReason] = useState('');
  const [cancelReason, setCancelReason] = useState('');

  if (shiftQ.isLoading || rosterQ.isLoading) { return <div style={s.page}><Spinner /></div>; }
  if (shiftQ.isError || !shiftQ.data) {
    return <div style={s.page}><div style={s.error}>{errorText(shiftQ.error)}</div></div>;
  }
  const shift = shiftQ.data;
  const roster = rosterQ.data;
  const can = roster
    ? editRights({ isAdmin, userId: user?.participant.id ?? null, shiftStatus: shift.status, roster })
    : null;
  const editable = POSITION_KEYS.filter((k) => k !== 'coordinator' || can?.canEditCoordinator === true);

  function submitChange(participant: string | null): void {
    if (!roster) { return; }
    const built = buildRosterChange(
      roster,
      { position, participantId: participant, ...(participant === null ? { vacancyReason } : {}) },
      reason,
    );
    if (!built.ok) { setMsg(null); setErr(built.error); return; }
    changeM.mutate(built.body);
  }

  function submitReschedule(): void {
    const target = slotToInterval(newDate, newSlot);
    if (!target) { setMsg(null); setErr('Выберите дату и слот смены (время UTC)'); return; }
    if (rescheduleReason.trim() === '') { setMsg(null); setErr('Укажите причину переноса'); return; }
    rescheduleM.mutate({ starts_at: target.startsAt, ends_at: target.endsAt, reason: rescheduleReason.trim() });
  }

  return (
    <div style={s.page}>
      <div style={s.headerRow}>
        <h1 style={s.h1}>Смена</h1>
        <Badge tone={shift.status === 'cancelled' || shift.status === 'stopped' ? 'danger' : 'info'}>{STATUS_LABEL[shift.status]}</Badge>
        <Link to="/work-cells/mine" style={s.link}>Мои смены</Link>
      </div>
      <div style={s.stack}>
        <Card title={shiftText(shift.startsAt, shift.endsAt)} subtitle={`Основание: ${shift.basis}`}>
          {msg && <div style={s.success}>{msg}</div>}
          {err && <div style={s.error}>{err}</div>}
        </Card>

        <Card
          title="Состав"
          actions={can?.canConfirm && roster ? (
            <Button size="sm" loading={confirmM.isPending} onClick={() => confirmM.mutate(roster.version)}>
              Подтвердить состав
            </Button>
          ) : undefined}
        >
          {rosterQ.isError || !roster ? <div style={s.error}>{errorText(rosterQ.error)}</div>
            : <RosterTable roster={roster} label={people.label} />}
        </Card>

        {can?.canEdit && roster && (
          <Card title="Изменить состав" subtitle="Новая версия появится сразу; подтверждает её координатор. Замена болезни, ЧП и т. п.">
            <div style={s.controls}>
              <label style={s.label}>Позиция
                <select style={s.input} value={position} onChange={(e) => setPosition(e.target.value as PositionKey)}>
                  {editable.map((k) => <option key={k} value={k}>{POSITION_LABELS[k]}</option>)}
                </select>
              </label>
              <label style={s.label}>Кто встанет на позицию
                <ParticipantPicker value={participantId} onChange={setParticipantId} people={people.people} unavailable={people.unavailable} />
              </label>
            </div>
            <div style={{ ...s.controls, marginTop: 10 }}>
              <label style={{ ...s.label, flex: 1, minWidth: 220 }}>Причина изменения (обязательно)
                <input style={s.input} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="например, болезнь работника" />
              </label>
              <label style={{ ...s.label, flex: 1, minWidth: 220 }}>Причина вакансии (при освобождении)
                <input style={s.input} value={vacancyReason} onChange={(e) => setVacancyReason(e.target.value)} placeholder="например, болен" />
              </label>
            </div>
            <div style={{ ...s.controls, marginTop: 10 }}>
              <Button loading={changeM.isPending} disabled={participantId.trim() === ''} onClick={() => submitChange(participantId.trim())}>
                Назначить
              </Button>
              <Button variant="secondary" loading={changeM.isPending} onClick={() => submitChange(null)}>
                Освободить позицию
              </Button>
            </div>
            {can.canEditCoordinator ? null : (
              <div style={{ ...s.muted, marginTop: 8 }}>Позицию координатора меняют только архитектор и совет.</div>
            )}
          </Card>
        )}

        {user && (isAdmin || (rosterQ.data?.positions ?? []).some((p) => p.positionKey === 'coordinator' && p.participantId === user.participant.id)) && (
          <ShiftExecution
            shiftId={id}
            status={shift.status}
            isAdmin={isAdmin}
            isCoordinator={(rosterQ.data?.positions ?? []).some((p) => p.positionKey === 'coordinator' && p.participantId === user.participant.id)}
            label={people.label}
          />
        )}

        {shift.status !== 'cancelled' && user && (isAdmin || (rosterQ.data?.positions ?? []).some((p) => p.participantId === user.participant.id)) && (
          <ShiftWorkOrder
            shiftId={id}
            workCellId={shift.workCellId}
            members={(rosterQ.data?.positions ?? []).map((p) => p.participantId).filter((p): p is string => p !== null)}
            canManage={shift.status === 'planned' && (isAdmin
              || (rosterQ.data?.positions ?? []).some((p) => p.positionKey === 'coordinator' && p.participantId === user.participant.id))}
            label={people.label}
          />
        )}

        {isAdmin && shift.status !== 'cancelled' && (
          <CellCoordinatorMandates workCellId={shift.workCellId} people={people.people} unavailable={people.unavailable} label={people.label} />
        )}

        {can?.canManageShift && (
          <Card title="Перенос и отмена смены" subtitle="Только архитектор и совет. Смена занимает один из четырёх слотов суток UTC; перенос возможен только в свободный слот.">
            <div style={s.controls}>
              <label style={s.label}>Новая дата (UTC)
                <input style={s.input} type="date" value={newDate} onChange={(e) => setNewDate(e.target.value)} />
              </label>
              <label style={s.label}>Слот
                <select style={s.input} value={newSlot} onChange={(e) => setNewSlot(Number(e.target.value) as SlotNumber)}>
                  {SLOT_NUMBERS.map((n) => <option key={n} value={n}>{slotLabel(n)}</option>)}
                </select>
              </label>
              <label style={{ ...s.label, flex: 1, minWidth: 200 }}>Причина переноса
                <input style={s.input} value={rescheduleReason} onChange={(e) => setRescheduleReason(e.target.value)} />
              </label>
              <Button loading={rescheduleM.isPending} onClick={submitReschedule}>Перенести</Button>
              <Button variant="ghost" size="sm" onClick={() => { const cur = intervalToSlot(shift.startsAt, shift.endsAt); if (cur) { setNewDate(cur.date); setNewSlot(cur.slot); } }}>
                Подставить текущие
              </Button>
            </div>
            <div style={{ ...s.controls, marginTop: 12 }}>
              <label style={{ ...s.label, flex: 1, minWidth: 220 }}>Причина отмены (отмена окончательна)
                <input style={s.input} value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} />
              </label>
              <Button
                variant="danger"
                loading={cancelM.isPending}
                disabled={cancelReason.trim() === ''}
                onClick={() => { if (window.confirm('Отменить смену? Это окончательно.')) { cancelM.mutate(cancelReason.trim()); } }}
              >
                Отменить смену
              </Button>
            </div>
          </Card>
        )}

        <Card title="История состава">
          {(historyQ.data?.data ?? []).length === 0 ? <div style={s.empty}>Версий нет</div> : (
            <div style={s.list}>
              {[...(historyQ.data?.data ?? [])].reverse().map((h) => (
                <div key={h.version} style={s.row}>
                  <div style={s.grow}>
                    <div>Версия {h.version}: {h.reason}</div>
                    <div style={s.muted}>
                      {formatUtc(h.createdAt)} · {people.label(h.createdBy)}
                      {h.changes.map((c) => ` · ${POSITION_LABELS[c.positionKey]}: ${people.label(c.fromParticipantId)} → ${people.label(c.toParticipantId)}${c.vacancyReason ? ` (${c.vacancyReason})` : ''}`).join('')}
                    </div>
                  </div>
                  {h.confirmation ? <Badge tone="success">Подтверждена</Badge> : <Badge tone="default">Без подтверждения</Badge>}
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card title="История смены">
          {(eventsQ.data?.data ?? []).length === 0 ? <div style={s.empty}>Событий нет</div> : (
            <div style={s.list}>
              {(eventsQ.data?.data ?? []).map((ev) => (
                <div key={ev.id} style={s.row}>
                  <div style={s.grow}>
                    <div>{EVENT_LABEL[ev.eventType]}: {ev.reason}</div>
                    <div style={s.muted}>
                      {formatUtc(ev.createdAt)} · {people.label(ev.actorId)}
                      {ev.eventType === 'rescheduled' && ev.oldStartsAt && ev.oldEndsAt && ev.newStartsAt && ev.newEndsAt
                        ? ` · было ${shiftText(ev.oldStartsAt, ev.oldEndsAt)}, стало ${shiftText(ev.newStartsAt, ev.newEndsAt)}`
                        : ''}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card title="Покрытие плана задачи" subtitle="Справка, а не решение о допуске: показывает пробелы паспорта по позициям.">
          {!showCoverage ? (
            <Button variant="secondary" size="sm" onClick={() => setShowCoverage(true)}>Показать</Button>
          ) : coverageQ.isLoading ? <Spinner /> : coverageQ.isError || !coverageQ.data ? (
            <div style={s.error}>{errorText(coverageQ.error)}</div>
          ) : coverageQ.data.profile === null ? (
            <div style={s.empty}>У задачи нет профиля, покрытие описать нечем</div>
          ) : (
            <div style={s.list}>
              {coverageQ.data.positions.map((p) => {
                const gaps = p.atoms.filter((a) => a.gap !== null).length + (p.permitGap ? 1 : 0);
                const critical = p.atoms.some((a) => a.gap?.critical === true) || p.permitGap?.critical === true;
                return (
                  <div key={p.positionKey} style={s.row}>
                    <div style={{ width: 120 }}>{POSITION_LABELS[p.positionKey]}</div>
                    <div style={s.grow}>{people.label(p.participantId)}</div>
                    {p.participantId === null ? <Badge tone="default">Свободно</Badge>
                      : gaps === 0 ? <Badge tone="success">Пробелов нет</Badge>
                      : <Badge tone={critical ? 'danger' : 'warning'}>{`Пробелов: ${gaps}${critical ? ', есть критичные' : ''}`}</Badge>}
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
