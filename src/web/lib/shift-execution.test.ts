// Фаза 5, этап 6б — unit: доступные действия и подписи блокеров.
// Кандидат ID: F.4.99.43.

import { describe, expect, it } from 'vitest';

import { availableActions, blockerText } from './shift-execution';

describe('исполнение смены в интерфейсе', () => {
  it('координатор начинает и закрывает, архитектор только приостанавливает и останавливает', () => {
    expect(availableActions('planned', true, false)).toEqual(['start']);
    expect(availableActions('planned', false, true)).toEqual([]);
    expect(availableActions('in_progress', false, true)).toEqual(['pause', 'stop']);
    expect(availableActions('paused', true, false)).toEqual(['resume', 'stop', 'close']);
    expect(availableActions('closed', true, true)).toEqual([]);
    expect(availableActions('in_progress', false, false)).toEqual([]);
  });
  it('называет участника в блокере', () => {
    expect(blockerText({ code: 'day_plan_not_confirmed', participantId: 'w' }, () => 'Анна')).toBe('личный план не подтверждён: Анна');
    expect(blockerText({ code: 'x' }, () => '')).toBe('x');
  });
});
