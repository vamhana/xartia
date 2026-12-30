// Фаза 5, этап 5 — чистая сводка отчётов дочерних смен (§9). Без БД.
// Кандидат ID: C.0.48.06.

export interface ReportedTask { taskId: string; done: boolean; actualMinutes: number | null }

export interface AggregateNode {
  shiftId: string;
  parentShiftId: string | null;
  required: boolean;
  report: { id: string; version: number; status: string; tasks: ReportedTask[]; signalIds: string[] } | null;
}

export interface AggregateSummary {
  state: 'partial' | 'complete';
  missing: string[];
  nodes: Array<{ shiftId: string; parentShiftId: string | null; required: boolean; reportId: string | null; reportVersion: number | null; status: string | null }>;
  tasks: Array<{ taskId: string; done: boolean; actualMinutes: number | null; shiftIds: string[] }>;
  signalIds: string[];
}

/**
 * Обязательна ветвь, все звенья которой обязательны; сама родительская смена обязательна всегда.
 * Отсутствующий отчёт не равен нулевой работе. Задача считается один раз, записанные минуты разных
 * смен складываются; если не записаны нигде, остаются неизвестными.
 */
export function summarize(rootId: string, nodes: readonly AggregateNode[]): AggregateSummary {
  const byId = new Map(nodes.map((n) => [n.shiftId, n]));
  const needed = (n: AggregateNode): boolean => {
    if (n.shiftId === rootId) { return true; }
    const parent = n.parentShiftId ? byId.get(n.parentShiftId) : undefined;
    return n.required && parent !== undefined && needed(parent);
  };
  const ordered = [...nodes].sort((a, b) => a.shiftId.localeCompare(b.shiftId));
  const missing = ordered.filter((n) => n.report === null && needed(n)).map((n) => n.shiftId);
  const tasks = new Map<string, AggregateSummary['tasks'][number]>();
  const signals = new Set<string>();
  for (const n of ordered) {
    for (const id of n.report?.signalIds ?? []) { signals.add(id); }
    for (const t of n.report?.tasks ?? []) {
      const sum = tasks.get(t.taskId) ?? { taskId: t.taskId, done: false, actualMinutes: null, shiftIds: [] };
      sum.done = sum.done || t.done;
      if (t.actualMinutes !== null) { sum.actualMinutes = (sum.actualMinutes ?? 0) + t.actualMinutes; }
      sum.shiftIds.push(n.shiftId);
      tasks.set(t.taskId, sum);
    }
  }
  return {
    state: missing.length === 0 ? 'complete' : 'partial',
    missing,
    nodes: ordered.map((n) => ({
      shiftId: n.shiftId, parentShiftId: n.parentShiftId, required: n.required,
      reportId: n.report?.id ?? null, reportVersion: n.report?.version ?? null, status: n.report?.status ?? null,
    })),
    tasks: [...tasks.values()].sort((a, b) => a.taskId.localeCompare(b.taskId)),
    signalIds: [...signals].sort(),
  };
}
