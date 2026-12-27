// Фаза 3, этап 4а — решения о требованиях к координатору в зонах ЗПО (phase-3-domain-decisions.md §3.5).
// Только дополнение: изменение это новая версия зоны. Вносит архитектор или действующий член
// активного совета этого направления.
// Кандидат ID: C.0.05.10 (закрепить в реестре на этапе 7 плана Фазы 3).

import type { PoolClient } from 'pg';

import { query, transaction } from '../../lib/db.js';
import { getEffectiveRoles } from '../../security/rbac.js';
import { logAction } from '../audit.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../errors.js';
import {
  CAPABILITY_GROUPS,
  computeCoordinatorCapabilityProfile,
  type CapabilityScope,
} from '../passport/coordinator-capability-profile.js';
import { Role } from '../roles.js';
import type { UUID } from '../types.js';

const PERMIT_RE = /^PERMIT\.[A-Z][A-Z0-9_]*\.[0-9]{4}$/;

export type CompetenceKind = 'exclusive' | 'shared';

export interface DirectionDecisionInput {
  directionId: UUID;
  zoneId: string;
  competenceKind: CompetenceKind;
  zoneTopics: string[];
  title: string;
  documentRef: string;
  requirements: CapabilityScope['requirements'];
  permitIds?: string[];
}

export interface DirectionDecision extends Required<DirectionDecisionInput> {
  id: UUID;
  version: number;
  supersedesId: UUID | null;
  decidedBy: UUID;
  decidedAt: string;
}

interface Row {
  id: string; direction_id: string; zone_id: string; version: number; supersedes_id: string | null;
  competence_kind: CompetenceKind; zone_topics: string[]; title: string; document_ref: string;
  requirements: CapabilityScope['requirements']; permit_ids: string[]; decided_by: string; decided_at: Date;
}

function toDecision(r: Row): DirectionDecision {
  return {
    id: r.id, directionId: r.direction_id, zoneId: r.zone_id, version: r.version, supersedesId: r.supersedes_id,
    competenceKind: r.competence_kind, zoneTopics: r.zone_topics, title: r.title, documentRef: r.document_ref,
    requirements: r.requirements, permitIds: r.permit_ids, decidedBy: r.decided_by,
    decidedAt: r.decided_at.toISOString(),
  };
}

function text(value: unknown, field: string, max: number): string {
  const v = typeof value === 'string' ? value.trim() : '';
  if (v === '' || v.length > max) { throw new ValidationError(`${field}: обязательная строка не длиннее ${max} знаков`); }
  return v;
}

/** Проверка формы ввода. Требования разбираются теми же правилами, что и в профиле Фазы 1. */
export function parseDirectionDecision(input: DirectionDecisionInput): Required<DirectionDecisionInput> {
  const zoneId = text(input.zoneId, 'zoneId', 200);
  if (input.competenceKind !== 'exclusive' && input.competenceKind !== 'shared') {
    throw new ValidationError('competenceKind: только exclusive или shared (смежная компетенция не допускается)');
  }
  if (!Array.isArray(input.zoneTopics) || input.zoneTopics.length === 0) {
    throw new ValidationError('zoneTopics: нужен хотя бы один пункт ЗПО');
  }
  const zoneTopics = input.zoneTopics.map((t) => text(t, 'zoneTopics[*]', 512));
  const requirements = input.requirements;
  if (typeof requirements !== 'object' || requirements === null || Array.isArray(requirements)
    || Object.keys(requirements).some((k) => !(CAPABILITY_GROUPS as readonly string[]).includes(k))
    || Object.values(requirements).some((v) => v !== null && !Array.isArray(v))) {
    throw new ValidationError(`requirements: объект со списками ${CAPABILITY_GROUPS.join(', ')}`);
  }
  const permitIds = input.permitIds ?? [];
  if (!Array.isArray(permitIds) || permitIds.some((p) => typeof p !== 'string' || !PERMIT_RE.test(p))) {
    throw new ValidationError('permitIds: идентификаторы вида PERMIT.NAME.0001');
  }
  // Пустые данные участника: вызов нужен только ради проверки формы требований.
  computeCoordinatorCapabilityProfile({
    scope: { zoneId, requirements }, participantId: '', atoms: new Map(), states: new Map(), permitRows: [], now: new Date(),
  });
  return {
    directionId: input.directionId, zoneId, competenceKind: input.competenceKind, zoneTopics,
    title: text(input.title, 'title', 256), documentRef: text(input.documentRef, 'documentRef', 512),
    requirements, permitIds,
  };
}

async function assertMayDecide(client: PoolClient, directionId: UUID, actorId: UUID): Promise<void> {
  if ((await getEffectiveRoles(actorId)).includes(Role.FIRST_ARCHITECT)) { return; }
  const member = await client.query(
    `SELECT 1 FROM council_members cm JOIN councils c ON c.id = cm.council_id
      WHERE c.direction_id = $1 AND c.status = 'active' AND cm.participant_id = $2 AND cm.status = 'active'
        AND cm.valid_from <= now() AND (cm.valid_to IS NULL OR cm.valid_to > now())
      LIMIT 1`,
    [directionId, actorId],
  );
  if (member.rows.length === 0) {
    throw new ForbiddenError('Решения о требованиях вносят архитектор и совет этого направления', {
      reason: 'direction_decision_forbidden',
    });
  }
}

/** Новая версия решения по зоне направления. Прежние версии не меняются. */
export async function recordDirectionDecision(input: DirectionDecisionInput, actorId: UUID): Promise<DirectionDecision> {
  const d = parseDirectionDecision(input);
  const decision = await transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`direction-zone:${d.directionId}:${d.zoneId}`]);
    const direction = (await client.query<{ zone_exclusive: string[]; zone_shared: string[]; status: string }>(
      'SELECT zone_exclusive, zone_shared, status FROM directions WHERE id = $1', [d.directionId],
    )).rows[0];
    if (!direction) { throw new NotFoundError('Направление', d.directionId); }
    await assertMayDecide(client, d.directionId, actorId);
    const zone = d.competenceKind === 'exclusive' ? direction.zone_exclusive : direction.zone_shared;
    const outside = d.zoneTopics.filter((t) => !zone.includes(t));
    if (direction.status !== 'active' || outside.length > 0) {
      throw new ValidationError('Темы зоны должны входить в ЗПО действующего направления', [
        { path: 'zoneTopics', message: outside.join('; ') || 'направление не действует' },
      ]);
    }
    const prev = await latestDirectionDecision(client, d.directionId, d.zoneId);
    const row = (await client.query<Row>(
      `INSERT INTO direction_decisions
         (direction_id, zone_id, version, supersedes_id, competence_kind, zone_topics, title, document_ref,
          requirements, permit_ids, decided_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [d.directionId, d.zoneId, (prev?.version ?? 0) + 1, prev?.id ?? null, d.competenceKind,
        JSON.stringify(d.zoneTopics), d.title, d.documentRef, JSON.stringify(d.requirements),
        JSON.stringify(d.permitIds), actorId],
    )).rows[0];
    if (!row) { throw new Error('direction decision row missing after insert'); }
    return toDecision(row);
  });
  await logAction({
    actorId, actorType: 'participant', action: 'directions.decision.record',
    entityType: 'direction_decision', entityId: decision.id,
    newValue: { direction_id: decision.directionId, zone_id: decision.zoneId, version: decision.version },
  });
  return decision;
}

/** Действующее решение: последняя версия зоны направления. */
export async function latestDirectionDecision(
  client: PoolClient, directionId: UUID, zoneId: string,
): Promise<DirectionDecision | null> {
  const row = (await client.query<Row>(
    `SELECT * FROM direction_decisions WHERE direction_id = $1 AND zone_id = $2 ORDER BY version DESC LIMIT 1`,
    [directionId, zoneId],
  )).rows[0];
  return row ? toDecision(row) : null;
}

/** Действующие решения направления (последняя версия каждой зоны): выбор зоны при предложении мандата. */
export async function listDirectionDecisions(directionId: UUID): Promise<DirectionDecision[]> {
  const rows = await query<Row>(
    `SELECT DISTINCT ON (zone_id) * FROM direction_decisions WHERE direction_id = $1 ORDER BY zone_id, version DESC`,
    [directionId],
  );
  return rows.map(toDecision);
}
