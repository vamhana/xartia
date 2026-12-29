// Фаза 2, этап 6′-б — «Мои смены»: назначения участника на смены и подтверждение версии ростера
// координатором. Только показ и вызовы API; права и правила проверяет сервер.

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type ReactElement } from 'react';
import { Link } from 'react-router-dom';

import { apiPost } from '../api/client';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Card } from '../components/ui/Card';
import { Spinner } from '../components/ui/Spinner';
import { MyCoordinatorMandates } from '../components/work-cells/CoordinatorMandates';
import { MyDayPlan } from '../components/work-cells/MyDayPlan';
import { s } from '../components/work-cells/styles';
import { useApiQuery } from '../hooks/useApi';
import { POSITION_LABELS, errorText, shiftText, type Assignment } from '../lib/work-cells';
import { useUser } from '../store';

export function MyShiftsPage(): ReactElement {
  const [showPast, setShowPast] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const qc = useQueryClient();
  const user = useUser();

  // Окно считается один раз за показ страницы: иначе ключ запроса менялся бы при каждой перерисовке.
  const from = useMemo(
    () => (showPast ? new Date(Date.now() - 30 * 86_400_000) : new Date(Date.now() - 12 * 3_600_000)).toISOString(),
    [showPast],
  );
  const q = useApiQuery<{ data: Assignment[] }>(
    ['me', 'assignments', from],
    `/me/assignments?from=${encodeURIComponent(from)}`,
  );

  const confirm = useMutation<unknown, Error, Assignment>({
    mutationFn: (a) => apiPost(`/shifts/${a.shiftId}/roster/versions/${a.rosterVersion}/confirm`),
    onSuccess: () => {
      setErr(null);
      setMsg('Состав подтверждён');
      setTimeout(() => setMsg(null), 2500);
      void qc.invalidateQueries({ queryKey: ['me', 'assignments'] });
      void qc.invalidateQueries({ queryKey: ['shift'] });
    },
    onError: (e) => { setMsg(null); setErr(errorText(e)); },
  });

  const rows = q.data?.data ?? [];

  return (
    <div style={s.page}>
      <div style={s.headerRow}>
        <h1 style={s.h1}>Мои смены</h1>
        <Button variant="ghost" size="sm" onClick={() => setShowPast((v) => !v)}>
          {showPast ? 'Только ближайшие' : 'Показать прошедшие (30 дней)'}
        </Button>
      </div>
      {user && (
        <div style={{ marginBottom: 12 }}><MyCoordinatorMandates userId={user.participant.id} /></div>
      )}
      <div style={{ marginBottom: 12 }}><MyDayPlan /></div>
      <Card title="Назначения" subtitle="Время в UTC. У отменённой смены назначение недействительно.">
        {q.isLoading ? <Spinner /> : q.isError ? (
          <div style={s.error}>{errorText(q.error)}</div>
        ) : rows.length === 0 ? (
          <div style={s.empty}>Назначений на смены нет</div>
        ) : (
          <div style={s.list}>
            {rows.map((a) => {
              const cancelled = a.shiftStatus === 'cancelled';
              const needsConfirm = a.positionKey === 'coordinator' && !a.rosterConfirmed && !cancelled;
              return (
                <div key={`${a.shiftId}:${a.rosterVersion}`} style={{ ...s.row, opacity: cancelled ? 0.6 : 1 }}>
                  <div style={s.grow}>
                    <Link to={`/shifts/${a.shiftId}`} style={s.link}>{shiftText(a.shiftStartsAt, a.shiftEndsAt)}</Link>
                    <div style={s.muted}>{POSITION_LABELS[a.positionKey]}, версия состава {a.rosterVersion}</div>
                  </div>
                  {cancelled ? <Badge tone="danger">Отменена</Badge>
                    : a.rosterConfirmed ? <Badge tone="success">Состав подтверждён</Badge>
                    : <Badge tone="warning">Состав не подтверждён</Badge>}
                  {needsConfirm && (
                    <Button size="sm" loading={confirm.isPending} onClick={() => confirm.mutate(a)}>
                      Подтвердить состав
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {msg && <div style={s.success}>{msg}</div>}
        {err && <div style={s.error}>{err}</div>}
      </Card>
    </div>
  );
}
