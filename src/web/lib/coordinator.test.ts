// Фаза 3, этап 6б — unit: остаток срока, открытые предложения, тексты отказов.
// Кандидат ID: F.4.99.39 (закрепить в реестре на этапе 7 плана Фазы 3).

import { describe, expect, it } from 'vitest';

import { coordinatorError, coversCell, currentMandates, timeLeft, type CoordinatorMandate } from './coordinator';

const now = new Date('2099-01-01T00:00:00Z');
const later = (min: number): string => new Date(now.getTime() + min * 60_000).toISOString();
const m = (over: Partial<CoordinatorMandate>): CoordinatorMandate => ({
  id: 'm', function: 'COORDINATOR', holderId: 'h', status: 'active', expiresAt: later(60), offerExpiresAt: null,
  scope: { cells: { workCellIds: ['c1'] } }, ...over,
});

describe('мандат координатора в интерфейсе', () => {
  it('остаток срока', () => {
    expect(timeLeft(later(5 * 1440 + 3 * 60), now)).toBe('осталось 5 дн 3 ч');
    expect(timeLeft(later(150), now)).toBe('осталось 2 ч 30 мин');
    expect(timeLeft(later(7), now)).toBe('осталось 7 мин');
    expect(timeLeft(later(0), now)).toBe('срок истёк');
  });
  it('показывает только действующее и ещё открытое', () => {
    const list = [
      m({ id: 'active' }), m({ id: 'old', expiresAt: later(-1) }),
      m({ id: 'offer', status: 'proposed', offerExpiresAt: later(10) }),
      m({ id: 'late', status: 'proposed', offerExpiresAt: later(-10) }),
      m({ id: 'revoked', status: 'revoked' }), m({ id: 'other', function: 'KEEPER' }),
    ];
    expect(currentMandates(list, now).map((x) => x.id)).toEqual(['active', 'offer']);
    expect(coversCell(m({}), 'c1')).toBe(true);
    expect(coversCell(m({ scope: null }), 'c1')).toBe(false);
  });
  it('объясняет отказ без повторов', () => {
    const text = coordinatorError({ details: { eligibility: { reasons: [
      { code: 'missing_atom_requirement', group: 'otk' }, { code: 'availability_unknown' }, { code: 'availability_unknown' },
    ] } } });
    expect(text).toBe('Проверка пригодности не пройдена: не заданы требования (ОТК); нет личного плана на ближайшие семь дней.');
    expect(coordinatorError({ message: 'x' })).toBe('x');
    expect(coordinatorError(null)).toBe('Не удалось выполнить запрос');
  });
});
