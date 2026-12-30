// Фаза 5, этап 5 — unit: сводка отчётов дочерних смен.
// Кандидат ID: C.0.48.08.

import { describe, expect, it } from 'vitest';

import { summarize, type AggregateNode } from './aggregate-rules.js';

const node = (shiftId: string, parentShiftId: string | null, over: Partial<AggregateNode> = {}): AggregateNode => ({
  shiftId, parentShiftId, required: true,
  report: { id: `r-${shiftId}`, version: 1, status: 'closed', tasks: [], signalIds: [] }, ...over,
});

describe('сводный отчёт', () => {
  it('отсутствующий обязательный отчёт на любом уровне делает сводку неполной', () => {
    const s = summarize('a', [node('a', null), node('b', 'a'), node('c', 'b', { report: null })]);
    expect([s.state, s.missing]).toEqual(['partial', ['c']]);
    expect(s.nodes).toHaveLength(3);
  });
  it('необязательная ветвь не мешает полноте, но остаётся видна', () => {
    const s = summarize('a', [node('a', null), node('b', 'a', { required: false, report: null }), node('c', 'b', { report: null })]);
    expect([s.state, s.nodes.length]).toEqual(['complete', 3]);
  });
  it('задача двух уровней считается один раз; незаписанное время неизвестно', () => {
    const report = (tasks: NonNullable<AggregateNode['report']>['tasks']) => ({ id: 'r', version: 1, status: 'closed', tasks, signalIds: ['s'] });
    const s = summarize('a', [
      node('a', null, { report: report([{ taskId: 't', done: false, actualMinutes: 30 }, { taskId: 'u', done: false, actualMinutes: null }]) }),
      node('b', 'a', { report: report([{ taskId: 't', done: true, actualMinutes: 15 }]) }),
    ]);
    expect(s.tasks).toEqual([
      { taskId: 't', done: true, actualMinutes: 45, shiftIds: ['a', 'b'] },
      { taskId: 'u', done: false, actualMinutes: null, shiftIds: ['a'] },
    ]);
    expect(s.signalIds).toEqual(['s']);
  });
});
