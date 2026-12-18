// Шесть позиций ростера: кто стоит, пустая позиция с причиной, подтверждение версии.
import type { ReactElement } from 'react';

import { POSITION_LABELS, formatUtc, type RosterVersion } from '../../lib/work-cells';
import { colors } from '../../theme';
import { Badge } from '../ui/Badge';

import { s } from './styles';

export function RosterTable(props: { roster: RosterVersion; label: (id: string | null) => string }): ReactElement {
  const { roster } = props;
  return (
    <div style={s.list}>
      {roster.positions.map((p) => (
        <div key={p.id} style={s.row}>
          <div style={{ width: 120, color: colors.textMuted }}>{POSITION_LABELS[p.positionKey]}</div>
          <div style={s.grow}>
            {p.participantId === null ? (
              <span style={{ color: colors.textDim }}>
                свободно{p.vacancyReason ? ` — ${p.vacancyReason}` : ''}
              </span>
            ) : (
              <span style={{ color: colors.text }}>{props.label(p.participantId)}</span>
            )}
          </div>
        </div>
      ))}
      <div style={{ ...s.muted, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <span>Версия {roster.version}{roster.isCurrent ? ' (текущая)' : ''}</span>
        {roster.confirmation
          ? <Badge tone="success">{`Подтверждена ${formatUtc(roster.confirmation.confirmedAt)}`}</Badge>
          : <Badge tone="warning">Не подтверждена координатором</Badge>}
        {!roster.summary.coordinatorFilled && <Badge tone="danger">Нет координатора</Badge>}
        {roster.summary.vacantWorkers > 0 && <Badge tone="default">{`Свободно рабочих мест: ${roster.summary.vacantWorkers}`}</Badge>}
      </div>
    </div>
  );
}
