// Кандидат ID: C.0.04.20 (закрепить в реестре на этапе 7 плана фазы 2).
//
// Сервис ростера смены (Фаза 2, этап 3; миграция 078).
//
// Ростер это временный состав одной смены: шесть позиций (coordinator и worker_1..5),
// каждое изменение состава создаёт НОВУЮ неизменяемую версию, в которой все шесть
// позиций присутствуют явно (незаполненная позиция это строка без участника).
// Версию подтверждает координатор этой версии; после любого изменения нужна новая
// подтверждённая версия.
//
// Гарантии на уровне БД (см. миграцию 078): версии идут подряд; в версии ровно шесть
// позиций; участник не занимает две позиции версии и не состоит в текущих ростерах
// двух пересекающихся смен (с блокировкой по участнику против гонок); подтвердить
// можно только текущую версию и только участнику на позиции координатора; версии,
// позиции и подтверждения append-only.
//
// ТРЕБОВАНИЯ К ЛЮДЯМ здесь не хранятся и не проверяются при постановке на позицию:
// их задаёт план задачи (профиль задачи), проверяет паспорт. Для справки и для
// будущих потребителей есть evaluateRosterAgainstTaskPlan: он только описывает
// покрытие требований плана текущим составом общим контрактом паспорта
// (evaluateRequiredAtom, evaluatePermitGap) и НЕ принимает решения о допуске.
//
// Сервис НЕ проверяет права на изменение ростера (у него нет точки входа; модель
// прав это Фаза 3): автор и причина записываются как факты. Исключение, заданное
// ТЗ: подтверждает версию только участник на позиции координатора.
//
// Все функции принимают необязательный ctx.client (см. tx.ts).

import type { QueryResultRow } from 'pg';

import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../errors.js';
import {
  loadEvaluatorAtoms,
  loadParticipantPermitRows,
  loadParticipantStates,
} from '../passport/eligibility-data.js';
import { evaluatePermitGap } from '../passport/permit-gap.js';
import { evaluateRequiredAtom } from '../passport/requirement-evaluator.js';
import type { MatchGap, RequiredAtom } from '../passport/types.js';

import {
  applyRosterChanges,
  hasEffectiveChange,
  parseRosterChanges,
  POSITION_KEYS,
  rosterDiff,
  summarizeRoster,
  type PositionKey,
  type PositionState,
  type RosterChange,
  type RosterSummary,
} from './roster-rules.js';
import { requireText, requireUuid } from './shift-rules.js';
import { inTransaction, requireParticipant, runner, type Run, type WorkCellCtx } from './tx.js';

export interface RosterPosition {
  id: string;
  positionKey: PositionKey;
  participantId: string | null;
  vacancyReason: string | null;
}

export interface RosterConfirmation {
  id: string;
  confirmedBy: string;
  confirmedAt: string;
}

export interface RosterVersion {
  id: string;
  shiftId: string;
  version: number;
  createdBy: string;
  reason: string;
  createdAt: string;
  /** Все шесть позиций в каноническом порядке (coordinator, worker_1..worker_5). */
  positions: RosterPosition[];
  /** Точный состав и дефицит версии. */
  summary: RosterSummary;
  confirmation: RosterConfirmation | null;
  /** Это последняя версия ростера смены. */
  isCurrent: boolean;
}

export interface RosterHistoryEntry {
  version: number;
  createdBy: string;
  reason: string;
  createdAt: string;
  /** Изменения относительно предыдущей версии (для версии 1 относительно пустого ростера). */
  changes: RosterChange[];
  confirmation: RosterConfirmation | null;
}

interface VersionRow extends QueryResultRow {
  id: string; shift_id: string; version: number; created_by: string; reason: string; created_at: Date;
}
interface PositionRow extends QueryResultRow {
  id: string; roster_version_id: string; position_key: PositionKey;
  participant_id: string | null; vacancy_reason: string | null;
}
interface ConfirmationRow extends QueryResultRow {
  id: string; roster_version_id: string; confirmed_by: string; confirmed_at: Date;
}

const toState = (p: RosterPosition): PositionState => ({
  positionKey: p.positionKey, participantId: p.participantId, vacancyReason: p.vacancyReason,
});

async function lockShiftRoster(run: Run, shiftId: string): Promise<void> {
  // Тот же ключ, что и в триггерах миграции 078: изменения и подтверждения одной смены выстраиваются в очередь.
  await run("SELECT pg_advisory_xact_lock(hashtextextended('roster_shift:' || $1::uuid::text, 0))", [shiftId]);
}

async function loadRoster(run: Run, shiftId: string, version?: number): Promise<RosterVersion> {
  const rows = version === undefined
    ? await run<VersionRow>('SELECT * FROM roster_versions WHERE shift_id = $1 ORDER BY version DESC LIMIT 1', [shiftId])
    : await run<VersionRow>('SELECT * FROM roster_versions WHERE shift_id = $1 AND version = $2', [shiftId, version]);
  const v = rows[0];
  if (!v) {
    throw new NotFoundError(version === undefined ? 'Roster' : `Roster version ${version}`, shiftId);
  }
  const posRows = await run<PositionRow>('SELECT * FROM roster_positions WHERE roster_version_id = $1', [v.id]);
  const order = new Map(POSITION_KEYS.map((k, i) => [k, i]));
  const positions: RosterPosition[] = posRows
    .map((p) => ({
      id: p.id, positionKey: p.position_key, participantId: p.participant_id, vacancyReason: p.vacancy_reason,
    }))
    .sort((a, b) => (order.get(a.positionKey) ?? 0) - (order.get(b.positionKey) ?? 0));
  const conf = (await run<ConfirmationRow>(
    'SELECT * FROM roster_confirmations WHERE roster_version_id = $1', [v.id],
  ))[0];
  const cur = (await run<{ n: number }>(
    'SELECT max(version)::int AS n FROM roster_versions WHERE shift_id = $1', [shiftId],
  ))[0]?.n;
  return {
    id: v.id,
    shiftId: v.shift_id,
    version: v.version,
    createdBy: v.created_by,
    reason: v.reason,
    createdAt: v.created_at.toISOString(),
    positions,
    summary: summarizeRoster(positions.map(toState)),
    confirmation: conf
      ? { id: conf.id, confirmedBy: conf.confirmed_by, confirmedAt: conf.confirmed_at.toISOString() }
      : null,
    isCurrent: v.version === cur,
  };
}

/** Версия 1 новой смены: все шесть позиций явно пусты. Вызывается из createShift в той же транзакции. */
export async function createInitialRoster(run: Run, shiftId: string, actorId: string, reason: string): Promise<void> {
  const v = await run<{ id: string }>(
    'INSERT INTO roster_versions (shift_id, version, created_by, reason) VALUES ($1, 1, $2, $3) RETURNING id',
    [shiftId, actorId, reason],
  );
  const versionId = (v[0] as { id: string }).id;
  for (const key of POSITION_KEYS) {
    await run('INSERT INTO roster_positions (roster_version_id, position_key) VALUES ($1, $2)', [versionId, key]);
  }
}

export async function getCurrentRoster(shiftId: string, ctx?: WorkCellCtx): Promise<RosterVersion> {
  return loadRoster(runner(ctx?.client), requireUuid(shiftId, 'shiftId'));
}

export async function getRosterVersion(shiftId: string, version: number, ctx?: WorkCellCtx): Promise<RosterVersion> {
  if (!Number.isInteger(version) || version < 1) {
    throw new ValidationError('version must be a positive integer');
  }
  return loadRoster(runner(ctx?.client), requireUuid(shiftId, 'shiftId'), version);
}

/** Все версии ростера от первой к последней, с изменениями относительно предыдущей. */
export async function getRosterHistory(shiftId: string, ctx?: WorkCellCtx): Promise<RosterHistoryEntry[]> {
  const id = requireUuid(shiftId, 'shiftId');
  const run = runner(ctx?.client);
  const versions = await run<{ version: number }>(
    'SELECT version FROM roster_versions WHERE shift_id = $1 ORDER BY version', [id],
  );
  const out: RosterHistoryEntry[] = [];
  let prev: PositionState[] = POSITION_KEYS.map((positionKey) => ({ positionKey, participantId: null, vacancyReason: null }));
  for (const { version } of versions) {
    const r = await loadRoster(run, id, version);
    const state = r.positions.map(toState);
    out.push({
      version: r.version, createdBy: r.createdBy, reason: r.reason, createdAt: r.createdAt,
      changes: rosterDiff(prev, state), confirmation: r.confirmation,
    });
    prev = state;
  }
  return out;
}

export interface ChangeRosterInput {
  /** Версия, на основе которой вы вносите изменения: защита от потерянных обновлений. */
  expectedVersion: number;
  /** Причина изменения состава (обязательна, хранится в версии). */
  reason: string;
  /** Что изменить: позиция и участник (null снимает участника). Неперечисленные позиции не меняются. */
  changes: unknown;
}

/**
 * Создаёт новую версию ростера. Если состав фактически не меняется, возвращает текущую версию и
 * новой не создаёт. Новая версия всегда неподтверждена. Неотменённая смена обязательна.
 */
export async function changeRoster(
  actorId: string,
  shiftId: string,
  input: ChangeRosterInput,
  ctx?: WorkCellCtx,
): Promise<RosterVersion> {
  const actor = requireUuid(actorId, 'actorId');
  const id = requireUuid(shiftId, 'shiftId');
  if (!Number.isInteger(input?.expectedVersion) || input.expectedVersion < 1) {
    throw new ValidationError('expectedVersion must be a positive integer');
  }
  const reason = requireText(input?.reason, 'reason');
  const changes = parseRosterChanges(input?.changes);
  return inTransaction(ctx, async (run) => {
    await requireParticipant(run, actor, 'actor');
    await lockShiftRoster(run, id);
    const shift = await run<{ status: string }>('SELECT status FROM shifts WHERE id = $1', [id]);
    if (shift.length === 0) {
      throw new NotFoundError('Shift', id);
    }
    if (shift[0]?.status !== 'planned') {
      throw new ConflictError('roster_shift_not_planned: a roster can only be changed for a planned shift', {
        reason: 'roster_shift_not_planned',
      });
    }
    const current = await loadRoster(run, id);
    if (current.version !== input.expectedVersion) {
      throw new ConflictError(
        `roster_version_conflict: current version is ${current.version}, not ${input.expectedVersion}`,
        { reason: 'roster_version_conflict', currentVersion: current.version },
      );
    }
    const before = current.positions.map(toState);
    const next = applyRosterChanges(before, changes);
    if (!hasEffectiveChange(before, next)) {
      return current;
    }
    const ids = [...new Set(next.map((p) => p.participantId).filter((p): p is string => p !== null))];
    if (ids.length > 0) {
      const found = await run<{ id: string }>(
        'SELECT id FROM participants WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL', [ids],
      );
      const have = new Set(found.map((r) => r.id));
      const missing = ids.find((p) => !have.has(p));
      if (missing) {
        throw new NotFoundError('Participant', missing);
      }
    }
    await run('SELECT roster_lock_participants($1::uuid[])', [ids]);
    const v = await run<{ id: string }>(
      `INSERT INTO roster_versions (shift_id, version, created_by, reason)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [id, current.version + 1, actor, reason],
    );
    const versionId = (v[0] as { id: string }).id;
    for (const p of next) {
      await run(
        `INSERT INTO roster_positions (roster_version_id, position_key, participant_id, vacancy_reason)
         VALUES ($1, $2, $3, $4)`,
        [versionId, p.positionKey, p.participantId, p.vacancyReason],
      );
    }
    return loadRoster(run, id, current.version + 1);
  });
}

/**
 * Подтверждает версию ростера. Только участник на позиции координатора этой версии и
 * только текущая версия; повторное подтверждение возвращает уже подтверждённую версию.
 */
export async function confirmRoster(
  actorId: string,
  shiftId: string,
  version: number,
  ctx?: WorkCellCtx,
): Promise<RosterVersion> {
  const actor = requireUuid(actorId, 'actorId');
  const id = requireUuid(shiftId, 'shiftId');
  if (!Number.isInteger(version) || version < 1) {
    throw new ValidationError('version must be a positive integer');
  }
  return inTransaction(ctx, async (run) => {
    await requireParticipant(run, actor, 'actor');
    await lockShiftRoster(run, id);
    const roster = await loadRoster(run, id, version);
    if (roster.confirmation) {
      return roster;
    }
    const shift = await run<{ status: string }>('SELECT status FROM shifts WHERE id = $1', [id]);
    if (shift[0]?.status !== 'planned') {
      throw new ConflictError('roster_confirmation_invalid: a roster of a cancelled shift cannot be confirmed', {
        reason: 'roster_confirmation_invalid',
      });
    }
    if (!roster.isCurrent) {
      throw new ConflictError('roster_confirmation_invalid: only the current version of a roster can be confirmed', {
        reason: 'roster_confirmation_invalid',
      });
    }
    const coordinator = roster.positions.find((p) => p.positionKey === 'coordinator')?.participantId ?? null;
    if (coordinator === null || coordinator !== actor) {
      throw new ForbiddenError('only the participant on the coordinator position of this version may confirm it', {
        reason: 'roster_confirmation_invalid',
      });
    }
    await run(
      'INSERT INTO roster_confirmations (roster_version_id, confirmed_by) VALUES ($1, $2)',
      [roster.id, actor],
    );
    return loadRoster(run, id, version);
  });
}

// ─────────────────────────────────────────────────────────────────────
// Справка: покрытие требований плана задачи текущим составом (Фаза 1 → Фаза 2)
// ─────────────────────────────────────────────────────────────────────

export interface RosterPlanCoverage {
  shiftId: string;
  rosterVersion: number;
  evaluatedAt: string;
  /** Профиль задачи смены; null, если у задачи профиля нет. */
  profile: {
    taskId: string;
    version: number;
    status: string;
    requiredAtomIds: string[];
    permitIds: string[];
  } | null;
  /** По каждой позиции: участник и отсутствие/наличие пробела по каждому требованию плана. */
  positions: Array<{
    positionKey: PositionKey;
    participantId: string | null;
    atoms: Array<{ atomId: string; role: string; gap: MatchGap | null }>;
    permitGap: MatchGap | null;
  }>;
  /** Только описание: это не решение о допуске и не проверка постановки на позицию. */
  advisory: true;
}

/**
 * Описывает, как текущий состав покрывает требования плана задачи (профиль задачи), тем же контрактом,
 * что matchTask: evaluateRequiredAtom и evaluatePermitGap. Ничего не пишет и ничего не запрещает:
 * решение, кого куда ставить и кого допускать к работе, принимают Фазы 3–5 по плану конкретного наряда.
 */
export async function evaluateRosterAgainstTaskPlan(shiftId: string, ctx?: WorkCellCtx): Promise<RosterPlanCoverage> {
  const id = requireUuid(shiftId, 'shiftId');
  const run = runner(ctx?.client);
  const roster = await loadRoster(run, id);
  const task = await run<{ task_id: string }>(
    `SELECT wc.task_id FROM shifts s JOIN work_cells wc ON wc.id = s.work_cell_id WHERE s.id = $1`, [id],
  );
  const taskId = (task[0] as { task_id: string }).task_id;
  const prof = (await run<{
    required_atoms: RequiredAtom[]; permit_ids: string[]; version: number; status: string;
  }>('SELECT required_atoms, permit_ids, version, status FROM task_profiles WHERE task_id = $1', [taskId]))[0];
  const now = new Date();
  const base = { shiftId: id, rosterVersion: roster.version, evaluatedAt: now.toISOString(), advisory: true as const };
  if (!prof) {
    return {
      ...base,
      profile: null,
      positions: roster.positions.map((p) => ({
        positionKey: p.positionKey, participantId: p.participantId, atoms: [], permitGap: null,
      })),
    };
  }
  const required = prof.required_atoms ?? [];
  const permitIds = prof.permit_ids ?? [];
  const atomIds = required.map((r) => r.atom_id);
  const atoms = atomIds.length > 0 ? await loadEvaluatorAtoms(atomIds, ctx) : [];
  const atomsById = new Map(atoms.map((a) => [a.atom_id, a]));
  const positions: RosterPlanCoverage['positions'] = [];
  for (const p of roster.positions) {
    if (p.participantId === null) {
      positions.push({ positionKey: p.positionKey, participantId: null, atoms: [], permitGap: null });
      continue;
    }
    const states = atomIds.length > 0 ? await loadParticipantStates(p.participantId, atomIds, ctx) : new Map();
    const permitRows = permitIds.length > 0 ? await loadParticipantPermitRows(p.participantId, permitIds, ctx) : [];
    positions.push({
      positionKey: p.positionKey,
      participantId: p.participantId,
      atoms: required.map((r) => ({
        atomId: r.atom_id,
        role: r.role,
        gap: evaluateRequiredAtom(r, atomsById.get(r.atom_id), states.get(r.atom_id), now),
      })),
      permitGap: permitIds.length > 0 ? evaluatePermitGap(permitIds, permitRows, now.getTime()) : null,
    });
  }
  return {
    ...base,
    profile: { taskId, version: prof.version, status: prof.status, requiredAtomIds: atomIds, permitIds },
    positions,
  };
}
