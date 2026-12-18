// Выбор участника для позиции ростера: список из /collective или, если он недоступен, ввод ID.
import type { ReactElement } from 'react';

import type { PersonLite } from '../../hooks/usePeople';

import { s } from './styles';

export function ParticipantPicker(props: {
  value: string;
  onChange: (id: string) => void;
  people: PersonLite[];
  unavailable: boolean;
}): ReactElement {
  if (props.unavailable) {
    return (
      <input
        style={{ ...s.input, minWidth: 300 }}
        placeholder="ID участника (UUID)"
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
      />
    );
  }
  return (
    <select style={{ ...s.input, minWidth: 260 }} value={props.value} onChange={(e) => props.onChange(e.target.value)}>
      <option value="">— выберите участника —</option>
      {props.people.map((p) => (
        <option key={p.id} value={p.id}>{p.pseudonym ? `${p.name} (${p.pseudonym})` : p.name} · {p.externalId}</option>
      ))}
    </select>
  );
}
