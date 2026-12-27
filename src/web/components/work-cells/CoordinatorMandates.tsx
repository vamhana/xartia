// Фаза 3, этап 6б — мандат Coordinator в существующих экранах: «Мои смены» (принять, отказаться,
// остаток срока) и страница смены (кто координирует ячейку, предложить мандат). Правила проверяет API.
// Кандидат ID: F.4.11.04 (закрепить в реестре на этапе 7 плана Фазы 3).

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';

import { apiPost } from '../../api/client';
import { useApiQuery } from '../../hooks/useApi';
import type { PersonLite } from '../../hooks/usePeople';
import {
  coordinatorError,
  coversCell,
  currentMandates,
  timeLeft,
  type CoordinatorMandate,
} from '../../lib/coordinator';
import { formatUtc } from '../../lib/work-cells';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';

import { ParticipantPicker } from './ParticipantPicker';
import { s } from './styles';

interface MandateList { data: CoordinatorMandate[] }
interface ZoneDecision { zoneId: string; title: string }

const LIST = '/mandates?function=COORDINATOR&per_page=200';

function MandateState({ m }: { m: CoordinatorMandate }): ReactElement {
  return m.status === 'active'
    ? <Badge tone="success">{`Действует, ${timeLeft(m.expiresAt)}`}</Badge>
    : <Badge tone="warning">{`Ждёт ответа, ${timeLeft(m.offerExpiresAt ?? m.expiresAt)}`}</Badge>;
}

export function MyCoordinatorMandates({ userId }: { userId: string }): ReactElement | null {
  const qc = useQueryClient();
  const [err, setErr] = useState<string | null>(null);
  const q = useApiQuery<MandateList>(['mandates', 'mine', userId], `${LIST}&holder_id=${userId}`);
  const answer = useMutation<unknown, Error, { id: string; verb: 'accept' | 'decline' }>({
    mutationFn: (a) => apiPost(`/coordinator-offers/${a.id}/${a.verb}`, {}),
    onSuccess: () => { setErr(null); void qc.invalidateQueries({ queryKey: ['mandates'] }); },
    onError: (e) => setErr(coordinatorError(e)),
  });

  const rows = currentMandates(q.data?.data ?? []);
  // Без мандата и предложений карточка не занимает место на экране.
  if (rows.length === 0 && !q.isError) { return null; }

  return (
    <Card title="Мандат координатора" subtitle="Выдаётся на семь дней и начинает действовать после вашего согласия.">
      {q.isError && <div style={s.error}>{coordinatorError(q.error)}</div>}
      <div style={s.list}>
        {rows.map((m) => (
          <div key={m.id} style={s.row}>
            <div style={s.grow}>
              <div>Зона {m.scope?.zoneId ?? 'не указана'}</div>
              <div style={s.muted}>
                {m.status === 'active' ? `До ${formatUtc(m.expiresAt)}` : `Ответить до ${formatUtc(m.offerExpiresAt ?? m.expiresAt)}`}
              </div>
            </div>
            <MandateState m={m} />
            {m.status === 'proposed' && (
              <>
                <Button size="sm" loading={answer.isPending} onClick={() => answer.mutate({ id: m.id, verb: 'accept' })}>
                  Принять мандат
                </Button>
                <Button size="sm" variant="secondary" loading={answer.isPending} onClick={() => answer.mutate({ id: m.id, verb: 'decline' })}>
                  Отказаться
                </Button>
              </>
            )}
          </div>
        ))}
      </div>
      {err && <div style={s.error}>{err}</div>}
    </Card>
  );
}

export function CellCoordinatorMandates(props: {
  workCellId: string;
  people: PersonLite[];
  unavailable: boolean;
  label: (id: string | null) => string;
}): ReactElement {
  const qc = useQueryClient();
  const [holderId, setHolderId] = useState('');
  const [zoneId, setZoneId] = useState('');
  const [hours, setHours] = useState(24);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const cellQ = useApiQuery<{ directionId: string }>(['work-cell', props.workCellId], `/work-cells/${props.workCellId}`);
  const directionId = cellQ.data?.directionId ?? '';
  const zonesQ = useApiQuery<{ data: ZoneDecision[] }>(
    ['direction-decisions', directionId], `/direction-decisions?direction_id=${directionId}`,
    { enabled: directionId !== '' },
  );
  const listQ = useApiQuery<MandateList>(['mandates', 'cells'], LIST);
  const offer = useMutation<unknown, Error, void>({
    mutationFn: () => apiPost('/coordinator-offers', {
      holder_id: holderId.trim(),
      scope: { version: 1, directionId, zoneId, cells: { legacyCellIds: [], workCellIds: [props.workCellId] } },
      offer_expires_at: new Date(Date.now() + hours * 3_600_000).toISOString(),
    }),
    onSuccess: () => {
      setErr(null);
      setMsg('Мандат предложен. Он начнёт действовать после согласия участника.');
      setHolderId('');
      void qc.invalidateQueries({ queryKey: ['mandates'] });
    },
    onError: (e) => { setMsg(null); setErr(coordinatorError(e)); },
  });

  const rows = currentMandates(listQ.data?.data ?? []).filter((m) => coversCell(m, props.workCellId));
  const zones = zonesQ.data?.data ?? [];

  return (
    <Card title="Мандат координатора ячейки" subtitle="Мандат даёт полномочия на неделю; место в составе смены назначается отдельно.">
      {rows.length === 0 ? <div style={s.empty}>Действующих мандатов и открытых предложений нет</div> : (
        <div style={s.list}>
          {rows.map((m) => (
            <div key={m.id} style={s.row}>
              <div style={s.grow}>
                <div>{props.label(m.holderId)}</div>
                <div style={s.muted}>Зона {m.scope?.zoneId ?? 'не указана'}</div>
              </div>
              <MandateState m={m} />
            </div>
          ))}
        </div>
      )}
      {zonesQ.isSuccess && zones.length === 0 ? (
        <div style={{ ...s.muted, marginTop: 10 }}>
          Предложить мандат пока нельзя: по направлению нет ни одного решения о требованиях в зонах.
        </div>
      ) : (
        <div style={{ ...s.controls, marginTop: 10 }}>
          <label style={s.label}>Кому предложить
            <ParticipantPicker value={holderId} onChange={setHolderId} people={props.people} unavailable={props.unavailable} />
          </label>
          <label style={s.label}>Зона ответственности
            <select style={s.input} value={zoneId} onChange={(e) => setZoneId(e.target.value)}>
              <option value="">— выберите зону —</option>
              {zones.map((z) => <option key={z.zoneId} value={z.zoneId}>{z.title}</option>)}
            </select>
          </label>
          <label style={s.label}>Срок ответа
            <select style={s.input} value={hours} onChange={(e) => setHours(Number(e.target.value))}>
              <option value={4}>4 часа</option>
              <option value={24}>сутки</option>
              <option value={72}>трое суток</option>
            </select>
          </label>
          <Button loading={offer.isPending} disabled={holderId.trim() === '' || zoneId === ''} onClick={() => offer.mutate()}>
            Предложить мандат
          </Button>
        </div>
      )}
      {(cellQ.isError || zonesQ.isError) && <div style={s.error}>{coordinatorError(cellQ.error ?? zonesQ.error)}</div>}
      {msg && <div style={s.success}>{msg}</div>}
      {err && <div style={s.error}>{err}</div>}
    </Card>
  );
}
