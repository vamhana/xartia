// Кандидат ID: C.1.08.02 (закрепить в реестре на этапе 8 плана фазы 1).
//
// Загрузка данных, на которых считается атомный допуск одного участника:
// строки каталога атомов, состояния участника и его permit-ы. Правила допуска
// живут в requirement-evaluator.ts и permit-gap.ts; здесь только чтение.
// Раньше эти запросы были приватными в matching.ts; теперь их используют
// matchTask и CoordinatorCapabilityProfile, чтобы не плодить копии SQL.
//
// Все функции только читают (SELECT). Необязательный ctx.client выполняет
// запросы внутри уже открытой транзакции (смоуки откатывают её: записи
// паспорта неизменяемы).

import type { PoolClient, QueryResultRow } from 'pg';

import { query } from '../../lib/db.js';

import type { PermitGapRow } from './permit-gap.js';
import type { EvaluatorAtom, EvaluatorState } from './requirement-evaluator.js';
import type { Dimension } from './types.js';

export interface EligibilityDataCtx {
  client?: PoolClient;
}

async function rowsOf<T extends QueryResultRow>(
  sql: string,
  params: unknown[],
  ctx?: EligibilityDataCtx,
): Promise<T[]> {
  if (ctx?.client) {
    return (await ctx.client.query<T>(sql, params)).rows;
  }
  return query<T>(sql, params);
}

/** Строка person_atom_states + дата активной оценки (подзапрос assessed_at). */
export interface StateWithDateRow {
  atom_id: string;
  dimension: Dimension;
  level: number | null;
  status: string;
  assessed_at: Date | null;
}

export function toEvaluatorState(r: StateWithDateRow): EvaluatorState {
  return {
    dimension: r.dimension,
    level: r.level,
    status: r.status,
    assessedAt: r.assessed_at,
  };
}

/** Строки каталога атомов, нужные evaluator-у. */
export async function loadEvaluatorAtoms(
  atomIds: string[],
  ctx?: EligibilityDataCtx,
): Promise<EvaluatorAtom[]> {
  return rowsOf<EvaluatorAtom>(
    `SELECT atom_id, status, assessment_criteria, dimension_applicability,
            freshness_policy
       FROM competency_atoms WHERE atom_id = ANY($1::text[])`,
    [atomIds],
    ctx,
  );
}

/** Состояния одного участника по атомам: atom_id → dimension → состояние. */
export async function loadParticipantStates(
  participantId: string,
  atomIds: string[],
  ctx?: EligibilityDataCtx,
): Promise<Map<string, Map<Dimension, EvaluatorState>>> {
  const stateRows = await rowsOf<StateWithDateRow>(
    `SELECT s.atom_id, s.dimension, s.level, s.status,
            (SELECT max(a.created_at) FROM passport_assessments a
              WHERE a.participant_id = s.participant_id
                AND a.atom_id = s.atom_id
                AND a.dimension = s.dimension
                AND a.status = 'active') AS assessed_at
       FROM person_atom_states s
      WHERE s.participant_id = $1 AND s.atom_id = ANY($2::text[])`,
    [participantId, atomIds],
    ctx,
  );
  const statesByAtom = new Map<string, Map<Dimension, EvaluatorState>>();
  for (const r of stateRows) {
    let m = statesByAtom.get(r.atom_id);
    if (!m) { m = new Map(); statesByAtom.set(r.atom_id, m); }
    m.set(r.dimension, toEvaluatorState(r));
  }
  return statesByAtom;
}

/** Permit-ы одного участника (от новых к старым). */
export async function loadParticipantPermitRows(
  participantId: string,
  permitIds: string[],
  ctx?: EligibilityDataCtx,
): Promise<PermitGapRow[]> {
  return rowsOf<PermitGapRow>(
    `SELECT pp.permit_id, pp.status, pp.valid_until,
            p.valid_until AS permit_valid_until
       FROM participant_permits pp
       JOIN permits p ON p.permit_id = pp.permit_id
      WHERE pp.participant_id = $1 AND pp.permit_id = ANY($2::text[])
      ORDER BY pp.created_at DESC`,
    [participantId, permitIds],
    ctx,
  );
}

/** Версии атомов каталога (для записи происхождения профиля). */
export async function loadAtomVersions(
  atomIds: string[],
  ctx?: EligibilityDataCtx,
): Promise<Map<string, string>> {
  const rows = await rowsOf<{ atom_id: string; version: string }>(
    `SELECT atom_id, version FROM competency_atoms WHERE atom_id = ANY($1::text[])`,
    [atomIds],
    ctx,
  );
  return new Map(rows.map((r) => [r.atom_id, r.version]));
}

/** Существует ли неудалённый участник (так же, как проверяет matchTask). */
export async function participantExists(
  participantId: string,
  ctx?: EligibilityDataCtx,
): Promise<boolean> {
  const rows = await rowsOf<{ id: string }>(
    `SELECT id FROM participants WHERE id = $1 AND deleted_at IS NULL`,
    [participantId],
    ctx,
  );
  return rows.length > 0;
}
