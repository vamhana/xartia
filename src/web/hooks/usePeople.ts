// Фаза 2, этап 6′-б — список участников для выбора замены в составе смены.
// Берётся из существующего GET /collective (право participant:V). У ролей без этого права запрос
// отклоняется: тогда unavailable = true и интерфейс предлагает ввести ID участника вручную.

import { useMemo } from 'react';

import { useApiQuery } from './useApi';

export interface PersonLite {
  id: string;
  externalId: string;
  name: string;
  pseudonym: string | null;
  status: string;
}

export interface PeopleResult {
  people: PersonLite[];
  /** Подпись участника по ID; для неизвестных короткий ID. */
  label: (id: string | null) => string;
  /** Список недоступен или пуст (нет права, ошибка): нужен ручной ввод ID. */
  unavailable: boolean;
  isLoading: boolean;
}

export function usePeople(): PeopleResult {
  const q = useApiQuery<{ people: PersonLite[] }>(['collective', 'people'], '/collective?activity_limit=1', { staleTime: 60_000 });
  const people = useMemo(
    () => [...(q.data?.people ?? [])].sort((a, b) => a.name.localeCompare(b.name, 'ru')),
    [q.data],
  );
  const byId = useMemo(() => new Map(people.map((p) => [p.id, p])), [people]);
  const label = (id: string | null): string => {
    if (id === null) { return '—'; }
    const p = byId.get(id);
    return p ? p.name : `${id.slice(0, 8)}…`;
  };
  return { people, label, unavailable: q.isError || (!q.isLoading && people.length === 0), isLoading: q.isLoading };
}
