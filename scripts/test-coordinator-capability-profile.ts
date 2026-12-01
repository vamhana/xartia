// Фаза 1, этап 7 — Smoke: CoordinatorCapabilityProfile (загрузчик + ядро).
//
// Прямой DB-скрипт (без API). Выполняет НАСТОЯЩИЙ код загрузчика внутри одной
// транзакции и в конце откатывает её: записи паспорта и crosswalk неизменяемы,
// поэтому иначе тест оставил бы следы навсегда. Фикстуры (участники, атомы
// CYB.ATOM.9001..9004, permit) создаются тут же и исчезают при откате.
// Проверяет на реальном Postgres:
//   * ready достижим только когда все три набора объявлены и покрыты, Permit
//     действует и указана ссылка на решение о направлении/ЗПО;
//   * пустой набор, кандидат-атом, stale-подтверждение, отозванный Permit и
//     отсутствие решения о направлении не дают покрытия;
//   * факты профиля (уровни, даты оценок) совпадают с независимой выборкой
//     сырым SQL (а не теми же загрузчиками);
//   * действующая утверждённая связь XSK попадает в sources.xskLinks, но не
//     меняет статус и gaps; кандидат связи в профиль не попадает;
//   * профиль ничего не пишет в БД;
//   * после отката фикстур в БД не осталось.
//
// Запуск: pnpm tsx scripts/test-coordinator-capability-profile.ts
// Требует применённые миграции и импортированный каталог XSK (pnpm xsk:import).

import 'dotenv/config';
import type { PoolClient } from 'pg';

import { NotFoundError } from '../src/core/errors.js';
import { buildCoordinatorCapabilityProfile } from '../src/core/passport/coordinator-capability-profile-loader.js';
import type { CapabilityScope, CoordinatorCapabilityProfile } from '../src/core/passport/coordinator-capability-profile.js';
import { createCandidateLink, transitionLink, type CrosswalkCtx } from '../src/core/passport/xsk-crosswalk.js';
import { query, transaction } from '../src/lib/db.js';
import { gracefulShutdown } from '../src/lib/shutdown.js';

import { refuseProduction } from './lib/refuse-production.js';

let failed = 0;
function pass(label: string): void {
  console.log(`PASS  ${label}`);
}
function fail(label: string, detail: unknown): void {
  failed++;
  console.log(`FAIL  ${label}  ${JSON.stringify(detail)}`);
}
function eq(label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) {
    pass(label);
  } else {
    fail(label, { actual, expected });
  }
}

class Rollback extends Error {}

const A_SUBJECT = 'CYB.ATOM.9001';
const A_COORD = 'CYB.ATOM.9002';
const A_OTK = 'CYB.ATOM.9003';
const A_CANDIDATE = 'CYB.ATOM.9004';
const PERMIT = 'PERMIT.SMOKE.0001';

const req = (atomId: string, minP = 5): { atom_id: string; role: 'executor'; min: { P: number } } => (
  { atom_id: atomId, role: 'executor', min: { P: minP } }
);

const FULL: CapabilityScope = {
  zoneId: 'smoke-zone',
  requirements: { subject: [req(A_SUBJECT)], coordination: [req(A_COORD)], otk: [req(A_OTK)] },
  permitIds: [PERMIT],
  directionDecisionRefs: ['DEC-SMOKE-1'],
};

const WATCHED = [
  'person_atom_states', 'passport_assessments', 'participant_permits', 'permits', 'competency_atoms',
  'xsk_atom_crosswalk_links', 'xsk_atom_crosswalk_decisions',
];

async function rowCounts(c: PoolClient): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of WATCHED) {
    out[t] = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`)).rows[0]?.n ?? -1;
  }
  return out;
}

async function scenario(c: PoolClient): Promise<void> {
  const ctx = { client: c };
  const xctx: CrosswalkCtx = { client: c };
  const one = async <T extends object>(sql: string, p: unknown[] = []): Promise<T | undefined> =>
    (await c.query(sql, p)).rows[0] as T | undefined;
  const build = (scope: CapabilityScope, pid: string): Promise<CoordinatorCapabilityProfile> =>
    buildCoordinatorCapabilityProfile(scope, pid, ctx);

  // ── Подготовка ────────────────────────────────────────────────────────
  const clash = (await c.query(
    `SELECT atom_id FROM competency_atoms WHERE atom_id = ANY($1::text[])`,
    [[A_SUBJECT, A_COORD, A_OTK, A_CANDIDATE]],
  )).rowCount;
  if (clash) {
    fail('0. тестовые атомы 9001–9004 свободны', { clash });
    return;
  }
  const latest = (await one<{ catalog_version: string }>(
    'SELECT catalog_version FROM xsk_catalog_versions ORDER BY imported_at DESC, catalog_version DESC LIMIT 1',
  ))?.catalog_version;
  if (!latest) {
    fail('0. каталог XSK импортирован (pnpm xsk:import)', { latest });
    return;
  }
  const skills = (await c.query<{ skill_id: string }>(
    'SELECT skill_id FROM xsk_skills WHERE catalog_version = $1 ORDER BY skill_id LIMIT 2', [latest],
  )).rows;
  const [s1, s2] = skills;
  const free = await one<{ n: number }>(
    `SELECT n FROM generate_series(99, 50, -1) n
      WHERE NOT EXISTS (SELECT 1 FROM directions WHERE number = n) LIMIT 1`,
  );
  if (!s1 || !s2 || !free) {
    fail('0. есть 2 навыка XSK и свободный номер направления', { s1, s2, free });
    return;
  }

  const dir = (await c.query<{ id: string }>(
    `INSERT INTO directions (number, name, type) VALUES ($1, 'smoke-direction', 'permanent') RETURNING id`, [free.n],
  )).rows[0]?.id as string;
  const mkPerson = async (n: number): Promise<string> => (await c.query<{ id: string }>(
    `INSERT INTO participants (external_id, direction_id, name, phone, phone_hash, password_hash)
     VALUES ($1, $2, $3, $4, $5, 'x') RETURNING id`,
    [`9001${n}-1`, dir, `smoke-${n}`, `+7000099900${n}`, `smoke-hash-${n}`],
  )).rows[0]?.id as string;
  const [person, assessor, council1, council2] = [await mkPerson(1), await mkPerson(2), await mkPerson(3), await mkPerson(4)] as [string, string, string, string];
  for (const id of [council1, council2]) {
    await c.query(
      `INSERT INTO participant_roles (participant_id, role_id)
       SELECT $1, id FROM roles WHERE name = 'COUNCIL_MEMBER' LIMIT 1`, [id],
    );
  }

  const freshness = JSON.stringify({ content_change_rate: 'medium', practice_review_policy: 'P12M' });
  const criteria = JSON.stringify({ status: 'approved', P: 'критерий P' });
  const applic = JSON.stringify({ P: { state: 'applicable' } });
  const mkAtom = (id: string, status: string): Promise<unknown> => c.query(
    `INSERT INTO competency_atoms (atom_id, cluster, name, definition, assessment_criteria,
                                   dimension_applicability, freshness_policy, status, version)
     VALUES ($1, 'software_development', $2, 'определение', $3, $4, $5, $6, '0.1.0')`,
    [id, `smoke ${id}`, criteria, applic, freshness, status],
  );
  await mkAtom(A_SUBJECT, 'approved');
  await mkAtom(A_COORD, 'approved');
  await mkAtom(A_OTK, 'approved');
  await mkAtom(A_CANDIDATE, 'candidate');

  const mkState = async (atom: string, level: number): Promise<void> => {
    await c.query(
      `INSERT INTO person_atom_states (participant_id, atom_id, dimension, level, status)
       VALUES ($1, $2, 'P', $3, 'confirmed')`, [person, atom, level],
    );
    await c.query(
      `INSERT INTO passport_assessments (participant_id, atom_id, dimension, level, method, assessor_id, status)
       VALUES ($1, $2, 'P', $3, 'smoke', $4, 'active')`, [person, atom, level, assessor],
    );
  };
  await mkState(A_SUBJECT, 7);
  await mkState(A_COORD, 7);
  await mkState(A_OTK, 3); // ниже минимума 5
  await mkState(A_CANDIDATE, 9);
  await c.query(
    `INSERT INTO permits (permit_id, name, issued_by, verification_method, created_by)
     VALUES ($1, 'smoke permit', 'smoke', 'smoke', $2)`, [PERMIT, assessor],
  );
  await c.query(`INSERT INTO participant_permits (participant_id, permit_id, issued_by) VALUES ($1, $2, $3)`, [person, PERMIT, assessor]);
  pass('0. подготовка: 4 участника, 4 атома, оценки, permit, каталог XSK ' + latest);

  // ── 1. Профиль с пробелом: у OTK-атома уровень 3 < 5 ──────────────────
  const before = await rowCounts(c);
  const p1 = await build(FULL, person);
  eq('1a. approved-источники, но у участника не хватает уровня: has_gaps', p1.status, 'has_gaps');
  eq('1b. покрытие по наборам', p1.coverage, {
    subject: { declared: true, required: 1, covered: 1 },
    coordination: { declared: true, required: 1, covered: 1 },
    otk: { declared: true, required: 1, covered: 0 },
  });
  eq('1c. единственный gap: otk, below_minimum по P', p1.gaps.map((g) => [g.group, g.gap.atomId, g.gap.dimensionReasons]), [['otk', A_OTK, { P: 'below_minimum' }]]);
  eq('1d. review-элементов нет, автоназначение выключено', [p1.reviewItems, p1.assignmentEnabled], [[], false]);
  eq('1e. версии атомов записаны', p1.sources.atoms.map((a) => [a.atomId, a.version, a.atomStatus, a.criteriaStatus]),
    [A_SUBJECT, A_COORD, A_OTK].map((a) => [a, '0.1.0', 'approved', 'approved']));
  eq('1f. профиль ничего не записал в БД', await rowCounts(c), before);

  // ── 2. Независимая сверка фактов сырым SQL (не загрузчиками) ──────────
  const raw = (await c.query<{ atom_id: string; level: number; status: string; assessed_at: Date }>(
    `SELECT s.atom_id, s.level, s.status,
            (SELECT max(a.created_at) FROM passport_assessments a
              WHERE a.participant_id = s.participant_id AND a.atom_id = s.atom_id
                AND a.dimension = s.dimension AND a.status = 'active') AS assessed_at
       FROM person_atom_states s
      WHERE s.participant_id = $1 AND s.atom_id = ANY($2::text[]) AND s.dimension = 'P'
      ORDER BY s.atom_id`, [person, [A_SUBJECT, A_COORD, A_OTK]],
  )).rows.map((r) => ({ atomId: r.atom_id, dimension: 'P', level: r.level, status: r.status, assessedAt: r.assessed_at.toISOString() }));
  eq('2. факты профиля совпадают с независимой выборкой из БД', p1.sources.passportFacts, raw);

  // ── 3. ready: поднимаем уровень до минимума ───────────────────────────
  await c.query(`UPDATE person_atom_states SET level = 6 WHERE participant_id = $1 AND atom_id = $2`, [person, A_OTK]);
  const p3 = await build(FULL, person);
  eq('3a. все три набора объявлены и покрыты, Permit действует, решение указано: ready', [p3.status, p3.gaps, p3.reviewItems], ['ready', [], []]);
  eq('3b. permit в источниках', p3.sources.permitIds, [PERMIT]);

  // ── 4. Неизвестное не равно покрытому ─────────────────────────────────
  const onlySubject: CapabilityScope = { ...FULL, requirements: { subject: [req(A_SUBJECT)] } };
  const p4 = await build(onlySubject, person);
  eq('4a. заданы только предметные атомы (как в реальном каталоге): needs_review, не ready',
    [p4.status, p4.reviewItems.map((r) => `${r.code}:${r.group}`)],
    ['needs_review', ['missing_atom_requirement:coordination', 'missing_atom_requirement:otk']]);

  const p4b = await build({ ...FULL, directionDecisionRefs: [] }, person);
  eq('4b. нет ссылки на решение о направлении/ЗПО: needs_review', [p4b.status, p4b.reviewItems], ['needs_review', [{ code: 'direction_decision_not_recorded' }]]);

  const p4c = await build({ ...FULL, requirements: { ...FULL.requirements, subject: [req(A_CANDIDATE)] } }, person);
  eq('4c. атом-кандидат с уровнем 9 не даёт покрытия: needs_review, atom_not_approved',
    [p4c.status, p4c.reviewItems[0]?.code, p4c.reviewItems[0]?.gap?.reason, p4c.coverage.subject.covered],
    ['needs_review', 'requirement_not_ready', 'atom_not_approved', 0]);

  const p4d = await build({ ...FULL, requirements: { ...FULL.requirements, subject: [req('CYB.ATOM.9999')] } }, person);
  eq('4d. атома нет в каталоге: needs_review, atom_not_found', [p4d.status, p4d.reviewItems[0]?.gap?.reason], ['needs_review', 'atom_not_found']);

  // ── 5. Свежесть: подтверждение старше политики P12M ───────────────────
  await c.query(
    `UPDATE passport_assessments SET created_at = '2024-01-15T00:00:00Z'
      WHERE participant_id = $1 AND atom_id = $2`, [person, A_SUBJECT],
  );
  const p5 = await build(FULL, person);
  eq('5. устаревшее подтверждение не покрывает: has_gaps, stale_or_unverified',
    [p5.status, p5.gaps.map((g) => [g.group, g.gap.reason])], ['has_gaps', [['subject', 'stale_or_unverified']]]);
  await c.query(`UPDATE passport_assessments SET created_at = now() WHERE participant_id = $1 AND atom_id = $2`, [person, A_SUBJECT]);

  // ── 6. Permit ─────────────────────────────────────────────────────────
  const p6a = await build({ ...FULL, permitIds: ['PERMIT.SMOKE.0002'] }, person);
  eq('6a. нет записи о Permit: has_gaps, absent', [p6a.status, p6a.gaps[0]?.group, p6a.gaps[0]?.gap.permitStatus], ['has_gaps', 'permit', 'absent']);
  await c.query(`UPDATE participant_permits SET status = 'revoked' WHERE participant_id = $1 AND permit_id = $2`, [person, PERMIT]);
  const p6b = await build(FULL, person);
  eq('6b. отозванный Permit: has_gaps, revoked', [p6b.status, p6b.gaps[0]?.gap.permitStatus], ['has_gaps', 'revoked']);
  await c.query(`UPDATE participant_permits SET status = 'active' WHERE participant_id = $1 AND permit_id = $2`, [person, PERMIT]);
  eq('6c. после восстановления снова ready', (await build(FULL, person)).status, 'ready');

  // ── 7. Происхождение: связь XSK только записывается ───────────────────
  const baseline = await build(FULL, person);
  const cand = await createCandidateLink(council1, { xskSkillId: s2.skill_id, atomId: A_COORD, relationType: 'overlaps', basis: 'кандидат смоука' }, xctx);
  const eff = await createCandidateLink(council1, { xskSkillId: s1.skill_id, atomId: A_SUBJECT, relationType: 'overlaps', basis: 'действующая связь смоука' }, xctx);
  await transitionLink(council1, eff.id, 'in_review', 'на рассмотрение', xctx);
  const approved = await transitionLink(council2, eff.id, 'approved', 'проверено', xctx);
  eq('7a. подготовка: одна связь approved и действует, вторая кандидат', [approved.isEffective, cand.isEffective], [true, false]);

  const p7 = await build(FULL, person);
  eq('7b. действующая связь в sources.xskLinks, кандидат не попал',
    p7.sources.xskLinks.map((l) => [l.linkId, l.atomId, l.atomVersion, l.xskSkillId, l.xskCatalogVersion, l.relationType]),
    [[eff.id, A_SUBJECT, '0.1.0', s1.skill_id, latest, 'overlaps']]);
  // computedAt у двух расчётов естественно разный, xskLinks различаются по условию проверки.
  const strip = (p: CoordinatorCapabilityProfile): unknown => ({ ...p, computedAt: '', sources: { ...p.sources, xskLinks: [] } });
  eq('7c. связь не меняет ни статус, ни gaps, ни review-элементы (остальное профиля идентично)', strip(p7), strip(baseline));
  const p7b = await build({ ...FULL, requirements: { subject: [req(A_SUBJECT)] } }, person);
  eq('7d. даже со связью набор требований не объявляется сам: needs_review', p7b.status, 'needs_review');

  // ── 8. Ошибки и неизменность ──────────────────────────────────────────
  try {
    await build(FULL, '00000000-0000-0000-0000-000000000000');
    fail('8a. неизвестный участник → NotFound', 'no error thrown');
  } catch (e) {
    if (e instanceof NotFoundError) { pass('8a. неизвестный участник → NotFound'); } else { fail('8a. неизвестный участник → NotFound', String(e)); }
  }
  const stable = await rowCounts(c);
  for (let i = 0; i < 3; i++) { await build(FULL, person); }
  eq('8b. повторные расчёты ничего не записывают', await rowCounts(c), stable);
}

async function leftovers(): Promise<Record<string, number>> {
  const n = async (sql: string): Promise<number> => (await query<{ n: number }>(sql))[0]?.n ?? -1;
  return {
    atoms: await n(`SELECT count(*)::int AS n FROM competency_atoms WHERE atom_id LIKE 'CYB.ATOM.900_'`),
    participants: await n(`SELECT count(*)::int AS n FROM participants WHERE external_id LIKE '9001_-1'`),
    permits: await n(`SELECT count(*)::int AS n FROM permits WHERE permit_id LIKE 'PERMIT.SMOKE.%'`),
  };
}

async function main(): Promise<void> {
  refuseProduction('test-coordinator-capability-profile.ts');
  try {
    await transaction(async (client) => {
      await scenario(client);
      throw new Rollback();
    });
  } catch (e) {
    if (!(e instanceof Rollback)) {
      fail('непредвиденная ошибка', String(e));
    }
  }
  eq('Z. после отката фикстур в БД не осталось', await leftovers(), { atoms: 0, participants: 0, permits: 0 });
}

main()
  .catch((error: unknown) => {
    failed++;
    console.error(error);
  })
  .finally(async () => {
    await gracefulShutdown();
    if (failed > 0) {
      console.error(`FAILED: ${failed}`);
      process.exit(1);
    }
    console.log('OK: 0 failed');
  });
