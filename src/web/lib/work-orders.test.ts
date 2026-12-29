// Фаза 4, этап 5б — unit: подписи причин и отказов.
// Кандидат ID: F.4.99.41.

import { describe, expect, it } from 'vitest';

import { issueText, workOrderError } from './work-orders';

describe('наряд и план в интерфейсе', () => {
  it('называет причины по-русски, неизвестную оставляет как есть', () => {
    expect(issueText(['roster_changed', 'x'])).toBe('изменился состав смены; x');
  });
  it('объясняет отказ по причине, иначе показывает сообщение сервера', () => {
    expect(workOrderError({ message: 'm', details: { reason: 'task_not_assigned' } })).toBe('Задача не назначена этому участнику в наряде');
    expect(workOrderError({ message: 'сервер' })).toBe('сервер');
  });
});
