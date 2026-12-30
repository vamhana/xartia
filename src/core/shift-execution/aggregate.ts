// Фаза 5, этап 5 — связи дочерних смен и сводный отчёт родительской смены. Связываются конкретные
// смены; совпадение даты или дерева ячеек ничего не значит. Статусы задач не меняются.
// Кандидат ID: C.0.48.07.

import { getEffectiveRoles } from '../../security/rbac.js';
import { logAction } from '../audit.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../errors.js';
import { Role, ROLE_HIERARCHY } from '../roles.js';
import type { UUID } from '../types.js';
import { getCurrentRoster } from '../work-cells/roster.js';
import { requireUuid } from '../work-cells/shift-rules.js';
import type { Run } from '../work-cells/tx.js';
import { tx, type Client } from '../work-orders/service.js';

import { summarize, type AggregateNode, type AggregateSummary, type ReportedTask } from './aggregate-rules.js';

export interface AggregateReport {
  id: UUID;
  shiftId: UUID;
  version: number;
  state: 'partial' | 'complete';
  reason: string;
  snapshot: AggregateSummary;
}

async function assertMay(client: Client, shiftId: string, actorId: string): Promise<void> {
  const roster = await getCurrentRoster(shiftId, { client });
  if (roster.positions.find((p) => p.positionKey === 'coordinator')?.participantId === actorId) { return; }
  const roles = await getEffectiveRoles(actorId);
  if (roles.some((r) => ROLE_HIERARCHY[r]?.includes(Role.COORDINATOR))) { return; }
  throw new ForbiddenError('Связями и сводным отчётом управляют координатор родительской смены, архитектор и совет', {
    reason: 'shift_report_forbidden',
  });
}

async function requireShift(run: Run, shiftId: string): Promise<void> {
  if ((await run('SELECT 1 FROM shifts WHERE id = $1', [shiftId])).length === 0) { throw new NotFoundError('Shift', shiftId); }
}

const LINK_ERRORS: Record<string, string> = {
  shift_children_fixed: 'Дочерние смены задаются до старта родительской',
  shift_children_cycle: 'Связь образует цикл',
  shift_children_pkey: 'У смены уже есть родительская',
};

export async function addChildShift(parentId: UUID, childId: UUID, required: boolean, actorId: UUID): Promise<void> {
  const parent = requireUuid(parentId, 'parentShiftId');
  const child = requireUuid(childId, 'childShiftId');
  if (parent === child) { throw new ValidationError('Смена не может быть дочерней самой себе'); }
  await tx(async (run, client) => {
    await requireShift(run, parent);
    await requireShift(run, child);
    await assertMay(client, parent, actorId);
    await run('INSERT INTO shift_children (child_shift_id, parent_shift_id, required, added_by) VALUES ($1, $2, $3, $4)',
      [child, parent, required, actorId]);
  }).catch((e: unknown) => {
    const message = e instanceof Error ? e.message : '';
    const key = Object.keys(LINK_ERRORS).find((k) => message.includes(k));
    if (key) { throw new ConflictError(LINK_ERRORS[key] as string, { reason: key }); }
    throw e;
  });
  await logAction({
    actorId, actorType: 'participant', action: 'shifts.child.add', entityType: 'shift', entityId: parent as UUID,
    newValue: { child_shift_id: child, required },
  });
}

interface NodeRow {
  shift_id: string; parent_shift_id: string | null; required: boolean;
  report_id: string | null; version: number | null; snapshot: {
    outcome: { status: string }; tasks: ReportedTask[]; signals: Array<{ signalId: string }>;
  } | null;
}

async function collectNodes(run: Run, rootId: string): Promise<AggregateNode[]> {
  const rows = await run<NodeRow>(
    `WITH RECURSIVE tree(shift_id, parent_shift_id, required) AS (
       SELECT $1::uuid, NULL::uuid, true
       UNION ALL
       SELECT c.child_shift_id, c.parent_shift_id, c.required FROM shift_children c JOIN tree t ON c.parent_shift_id = t.shift_id
     )
     SELECT t.shift_id, t.parent_shift_id, t.required, r.id AS report_id, r.version, r.snapshot
       FROM tree t
       LEFT JOIN LATERAL (SELECT id, version, snapshot FROM shift_reports s
                           WHERE s.shift_id = t.shift_id ORDER BY s.version DESC LIMIT 1) r ON true`,
    [rootId],
  );
  return rows.map((r) => ({
    shiftId: r.shift_id, parentShiftId: r.parent_shift_id, required: r.required,
    report: r.report_id && r.snapshot ? {
      id: r.report_id, version: r.version as number, status: r.snapshot.outcome.status, tasks: r.snapshot.tasks,
      signalIds: r.snapshot.signals.map((s) => s.signalId),
    } : null,
  }));
}

interface Row { id: string; shift_id: string; version: number; state: 'partial' | 'complete'; reason: string; snapshot: AggregateSummary }

const toAggregate = (r: Row): AggregateReport => ({
  id: r.id as UUID, shiftId: r.shift_id as UUID, version: r.version, state: r.state, reason: r.reason, snapshot: r.snapshot,
});

/** Снять связь можно только до старта родительской смены (проверяет БД). */
export async function removeChildShift(parentId: UUID, childId: UUID, actorId: UUID): Promise<void> {
  const parent = requireUuid(parentId, 'parentShiftId');
  const child = requireUuid(childId, 'childShiftId');
  await tx(async (run, client) => {
    await requireShift(run, parent);
    await assertMay(client, parent, actorId);
    const removed = await run(
      'DELETE FROM shift_children WHERE child_shift_id = $1 AND parent_shift_id = $2 RETURNING 1', [child, parent],
    );
    if (removed.length === 0) { throw new NotFoundError('Связь смен', child); }
  }).catch((e: unknown) => {
    if (e instanceof Error && e.message.includes('shift_children_fixed')) {
      throw new ConflictError(LINK_ERRORS['shift_children_fixed'] as string, { reason: 'shift_children_fixed' });
    }
    throw e;
  });
  await logAction({
    actorId, actorType: 'participant', action: 'shifts.child.remove', entityType: 'shift', entityId: parent as UUID,
    newValue: { child_shift_id: child },
  });
}

export async function listAggregateReports(shiftId: UUID, actorId: UUID): Promise<AggregateReport[]> {
  const id = requireUuid(shiftId, 'shiftId');
  return tx(async (run, client) => {
    await requireShift(run, id);
    await assertMay(client, id, actorId);
    return (await run<Row>('SELECT * FROM shift_aggregate_reports WHERE shift_id = $1 ORDER BY version DESC', [id])).map(toAggregate);
  });
}

/** Тот же набор версий дочерних отчётов возвращает прежнюю сводку; новый требует причину. */
export async function buildAggregateReport(shiftId: UUID, actorId: UUID, reason?: string): Promise<AggregateReport> {
  const id = requireUuid(shiftId, 'shiftId');
  return tx(async (run, client) => {
    await run("SELECT pg_advisory_xact_lock(hashtextextended('shift_aggregate:' || $1, 0))", [id]);
    await requireShift(run, id);
    await assertMay(client, id, actorId);
    const summary = summarize(id, await collectNodes(run, id));
    const snapshot = JSON.stringify(summary);
    const prev = (await run<Row>('SELECT * FROM shift_aggregate_reports WHERE shift_id = $1 ORDER BY version DESC LIMIT 1', [id]))[0];
    if (prev && (await run('SELECT 1 FROM shift_aggregate_reports WHERE id = $1 AND snapshot = $2::jsonb', [prev.id, snapshot])).length > 0) {
      return toAggregate(prev);
    }
    const why = reason?.trim() ?? '';
    if (prev && why === '') { throw new ValidationError('Для новой версии сводного отчёта нужна причина'); }
    const row = (await run<Row>(
      `INSERT INTO shift_aggregate_reports (shift_id, version, state, reason, snapshot, built_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [id, (prev?.version ?? 0) + 1, summary.state, why === '' ? 'Первая сводка' : why, snapshot, actorId],
    ))[0] as Row;
    return toAggregate(row);
  });
}
