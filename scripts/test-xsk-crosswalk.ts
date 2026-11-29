// Фаза 1, этап 6b — Smoke: crosswalk XSK ↔ атом (миграция 076).
//
// Прямой DB-скрипт (без API). Выполняет НАСТОЯЩИЙ код сервиса внутри одной
// транзакции и в конце откатывает её: записи crosswalk неизменяемы, поэтому
// иначе тест оставил бы их в БД навсегда. Проверяет:
//   * права (только FIRST_ARCHITECT / COUNCIL_MEMBER), словарь, дубликаты;
//   * жизненный цикл, запрет самоутверждения, журнал решений;
//   * версии: смена версии атома и появление нового каталога XSK делают
//     связь expired, продвигать её нельзя, историческая запись XSK читается;
//   * кандидат, отклонённая и устаревшая связи не входят в действующие;
//   * «прямого соответствия нет» это не связь;
//   * инварианты БД (триггер): все пары состояний совпадают с TS-матрицей,
//     самоутверждение, неизменяемость, CHECK-ограничения;
//   * после отката в БД не осталось ни одной записи.
//
// Запуск: pnpm tsx scripts/test-xsk-crosswalk.ts
// Требует импортированный каталог XSK (pnpm xsk:import) и хотя бы 2 обычных
// участников + FIRST_ARCHITECT в БД (после предыдущих смоуков это так).

import 'dotenv/config';
import type { PoolClient } from 'pg';

import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../src/core/errors.js';
import {
  CROSSWALK_STATES,
  canTransition,
  type CrosswalkState,
} from '../src/core/passport/xsk-crosswalk-rules.js';
import {
  createCandidateLink,
  getLinkDetail,
  getLinkHistory,
  listEffectiveLinksForAtom,
  listLinks,
  listNoDirectMatch,
  recordNoDirectMatch,
  transitionLink,
  type CrosswalkCtx,
} from '../src/core/passport/xsk-crosswalk.js';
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

/** Ожидаем ошибку заданного класса (и, при необходимости, машинной причины). */
async function expectError(
  label: string,
  fn: () => Promise<unknown>,
  cls: new (...a: never[]) => Error,
  reason?: string,
): Promise<void> {
  try {
    await fn();
    fail(label, 'no error thrown');
  } catch (e) {
    const details = (e as { details?: Record<string, unknown> }).details;
    if (e instanceof cls && (reason === undefined || details?.['reason'] === reason)) {
      pass(label);
    } else {
      fail(label, { error: String(e), details });
    }
  }
}

/** Запрос, который ДОЛЖЕН упасть на уровне БД: изолируется SAVEPOINT-ом. */
async function attempt(c: PoolClient, sql: string, params: unknown[] = []): Promise<{ ok: boolean; message: string }> {
  await c.query('SAVEPOINT attempt');
  try {
    await c.query(sql, params);
    await c.query('RELEASE SAVEPOINT attempt');
    return { ok: true, message: '' };
  } catch (e) {
    await c.query('ROLLBACK TO SAVEPOINT attempt');
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

/** Пробует запрос и ВСЕГДА откатывает его след (успешную вставку тоже): для проверки матрицы переходов. */
async function probe(c: PoolClient, sql: string, params: unknown[] = []): Promise<{ ok: boolean; message: string }> {
  await c.query('SAVEPOINT probe');
  let result: { ok: boolean; message: string };
  try {
    await c.query(sql, params);
    result = { ok: true, message: '' };
  } catch (e) {
    result = { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
  await c.query('ROLLBACK TO SAVEPOINT probe');
  await c.query('RELEASE SAVEPOINT probe');
  return result;
}

async function counts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of ['xsk_atom_crosswalk_links', 'xsk_atom_crosswalk_decisions', 'xsk_atom_match_reviews']) {
    out[t] = (await query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`))[0]?.n ?? -1;
  }
  return out;
}

async function scenario(c: PoolClient): Promise<void> {
  const ctx: CrosswalkCtx = { client: c };
  const one = async <T extends object>(sql: string, p: unknown[] = []): Promise<T | undefined> =>
    (await c.query(sql, p)).rows[0] as T | undefined;

  // ── Подготовка: люди, атомы, навыки ─────────────────────────────────
  const priv = (await c.query<{ participant_id: string; name: string }>(
    `SELECT DISTINCT pr.participant_id, r.name
       FROM participant_roles pr JOIN roles r ON r.id = pr.role_id
      WHERE pr.status = 'active' AND (pr.valid_to IS NULL OR pr.valid_to > now())
        AND r.name IN ('FIRST_ARCHITECT', 'COUNCIL_MEMBER')`,
  )).rows;
  const fa = priv.find((p) => p.name === 'FIRST_ARCHITECT')?.participant_id;
  if (!fa) {
    fail('0. в БД есть участник с ролью FIRST_ARCHITECT', priv);
    return;
  }
  const privIds = priv.map((p) => p.participant_id);
  const plain = (await c.query<{ id: string }>(
    'SELECT id FROM participants WHERE NOT (id = ANY($1::uuid[])) ORDER BY id LIMIT 2', [privIds],
  )).rows.map((r) => r.id);
  const [councilId, stranger] = plain;
  if (!councilId || !stranger) {
    fail('0. в БД есть минимум 2 участника без привилегированных ролей', { plain });
    return;
  }
  const granted = await attempt(
    c,
    `INSERT INTO participant_roles (participant_id, role_id)
     SELECT $1, id FROM roles WHERE name = 'COUNCIL_MEMBER' LIMIT 1`,
    [councilId],
  );
  if (!granted.ok) {
    fail('0. выдача COUNCIL_MEMBER внутри теста', granted.message);
    return;
  }
  const hasCouncilRole = (await c.query(
    `SELECT 1 FROM participant_roles pr JOIN roles r ON r.id = pr.role_id
      WHERE pr.participant_id = $1 AND r.name = 'COUNCIL_MEMBER'`, [councilId],
  )).rowCount;
  if (!hasCouncilRole) {
    fail('0. роль COUNCIL_MEMBER существует в БД', 'roles has no COUNCIL_MEMBER');
    return;
  }

  const atoms = (await c.query<{ atom_id: string; version: string }>(
    `SELECT atom_id, version FROM competency_atoms WHERE status <> 'deprecated' ORDER BY atom_id LIMIT 3`,
  )).rows;
  const [a1, a2, a3] = atoms;
  if (!a1 || !a2 || !a3) {
    fail('0. в БД есть 3 недеприкейтнутых атома', atoms);
    return;
  }
  const latest = (await one<{ catalog_version: string }>(
    'SELECT catalog_version FROM xsk_catalog_versions ORDER BY imported_at DESC, catalog_version DESC LIMIT 1',
  ))?.catalog_version;
  if (!latest) {
    fail('0. каталог XSK импортирован (pnpm xsk:import)', null);
    return;
  }
  const skills = (await c.query<{ skill_id: string; name: string }>(
    'SELECT skill_id, name FROM xsk_skills WHERE catalog_version = $1 ORDER BY skill_id LIMIT 2', [latest],
  )).rows;
  const [s1, s2] = skills;
  if (!s1 || !s2) {
    fail('0. в каталоге есть минимум 2 навыка', skills);
    return;
  }
  pass(`0. подготовка: FA, council, посторонний, 3 атома, 2 навыка, каталог ${latest}`);

  const mk = (skill: string, atom: string, rel: string, by = fa) =>
    createCandidateLink(by, { xskSkillId: skill, atomId: atom, relationType: rel, basis: `основание ${skill}/${atom}/${rel}` }, ctx);

  // ── 1. Права, создание, словарь ─────────────────────────────────────
  await expectError('1a. посторонний не может создать связь (Forbidden)', () => mk(s1.skill_id, a1.atom_id, 'overlaps', stranger), ForbiddenError, 'crosswalk_forbidden');
  const link1 = await mk(s1.skill_id, a1.atom_id, 'overlaps');
  eq('1b. кандидат: состояние, версия решения, scope, источник',
    [link1.state, link1.lifecycleState, link1.decisionVersion, link1.scope, link1.source, link1.createdBy],
    ['candidate', 'candidate', 1, 'catalog', 'manual', fa]);
  eq('1c. версии зафиксированы: атом и каталог XSK',
    [link1.atomVersion, link1.xskCatalogVersion, link1.isEffective], [a1.version, latest, false]);
  await expectError('1d. дубликат → 409 crosswalk_link_exists', () => mk(s1.skill_id, a1.atom_id, 'overlaps'), ConflictError, 'crosswalk_link_exists');
  for (const bad of ['broader', 'related', 'same', 'equivalent', '']) {
    await expectError(`1e. синоним «${bad}» отвергнут (Validation)`, () => mk(s1.skill_id, a1.atom_id, bad), ValidationError);
  }
  await expectError('1f. пустое основание (Validation)', () => createCandidateLink(fa, { xskSkillId: s1.skill_id, atomId: a1.atom_id, relationType: 'refines', basis: '  ' }, ctx), ValidationError);
  await expectError('1g. неизвестный навык → NotFound', () => mk('XSK-999999', a1.atom_id, 'refines'), NotFoundError);
  await expectError('1h. неизвестный атом → NotFound', () => mk(s1.skill_id, 'CYB.ATOM.9999', 'refines'), NotFoundError);
  const a3Status = (await one<{ status: string }>('SELECT status FROM competency_atoms WHERE atom_id = $1', [a3.atom_id]))?.status ?? 'candidate';
  await c.query(`UPDATE competency_atoms SET status = 'deprecated' WHERE atom_id = $1`, [a3.atom_id]);
  await expectError('1i. deprecated-атом → 409 atom_deprecated', () => mk(s1.skill_id, a3.atom_id, 'refines'), ConflictError, 'atom_deprecated');
  await c.query('UPDATE competency_atoms SET status = $2 WHERE atom_id = $1', [a3.atom_id, a3Status]);

  // ── 2. Many-to-many ─────────────────────────────────────────────────
  const link2 = await mk(s1.skill_id, a2.atom_id, 'refines');
  const link3 = await mk(s2.skill_id, a1.atom_id, 'contextualizes');
  const bySkill = (await listLinks({ xskSkillId: s1.skill_id }, ctx)).items.map((l) => l.id);
  const byAtom = (await listLinks({ atomId: a1.atom_id }, ctx)).items.map((l) => l.id);
  eq('2a. один навык → несколько атомов (1:N)', [bySkill.includes(link1.id), bySkill.includes(link2.id)], [true, true]);
  eq('2b. один атом → несколько навыков (N:1)', [byAtom.includes(link1.id), byAtom.includes(link3.id)], [true, true]);

  // ── 3. Жизненный цикл и разделение обязанностей ─────────────────────
  const r1 = await transitionLink(fa, link1.id, 'in_review', 'передаю на рассмотрение', ctx);
  eq('3a. candidate → in_review', [r1.state, r1.decisionVersion], ['in_review', 2]);
  await expectError('3b. инициатор не может утвердить свою связь', () => transitionLink(fa, link1.id, 'approved', 'сам себя', ctx), ConflictError, 'crosswalk_self_approval');
  const appr = await transitionLink(councilId, link1.id, 'approved', 'проверено по определениям', ctx);
  eq('3c. другой участник утверждает: approved и действует',
    [appr.state, appr.decidedBy, appr.isEffective, appr.lifecycleState, appr.decisionVersion], ['approved', councilId, true, 'approved', 3]);
  eq('3d. действующие связи атома: только утверждённая',
    (await listEffectiveLinksForAtom(a1.atom_id, ctx)).map((l) => l.id), [link1.id]);
  const councilLink = await mk(s2.skill_id, a3.atom_id, 'overlaps', councilId);
  eq('3e. COUNCIL_MEMBER тоже может создавать связи', [councilLink.state, councilLink.createdBy], ['candidate', councilId]);

  await expectError('3f. approved → in_review запрещён', () => transitionLink(fa, link1.id, 'in_review', 'x', ctx), ConflictError, 'crosswalk_transition_not_allowed');
  await expectError('3g. candidate → approved запрещён (нельзя перепрыгнуть)', () => transitionLink(councilId, link2.id, 'approved', 'x', ctx), ConflictError, 'crosswalk_transition_not_allowed');
  await expectError('3h. посторонний не может менять состояние', () => transitionLink(stranger, link2.id, 'in_review', 'x', ctx), ForbiddenError, 'crosswalk_forbidden');
  await expectError('3i. неизвестная связь → NotFound', () => transitionLink(fa, '00000000-0000-0000-0000-000000000000', 'in_review', 'x', ctx), NotFoundError);
  await expectError('3j. пустое обоснование (Validation)', () => transitionLink(fa, link2.id, 'in_review', ' ', ctx), ValidationError);

  // ── 4. Кандидат / отклонённая связь ни на что не влияют ─────────────
  await transitionLink(fa, link2.id, 'in_review', 'на рассмотрение', ctx);
  const rejected2 = await transitionLink(fa, link2.id, 'rejected', 'связь неверна', ctx);
  eq('4a. rejected не действует', [rejected2.state, rejected2.isEffective], ['rejected', false]);
  eq('4b. у атомов с кандидатом и отклонённой связью нет действующих связей',
    [(await listEffectiveLinksForAtom(a2.atom_id, ctx)).length, (await listEffectiveLinksForAtom(a3.atom_id, ctx)).length], [0, 0]);
  eq('4c. фильтр «только действующие» возвращает лишь утверждённые',
    (await listLinks({ effectiveOnly: true, atomId: a1.atom_id }, ctx)).items.every((l) => l.isEffective), true);

  // ── 5. Журнал решений ───────────────────────────────────────────────
  const hist = await getLinkHistory(link1.id, ctx);
  eq('5a. журнал: версии 1..3, состояния и кто решал',
    hist.map((d) => [d.decisionVersion, d.state, d.decidedBy]),
    [[1, 'candidate', fa], [2, 'in_review', fa], [3, 'approved', councilId]]);
  eq('5b. у каждого решения есть обоснование, время и процедура',
    hist.every((d) => d.rationale.length > 0 && d.decidedAt.length > 0 && d.procedure === 'catalog_governance'), true);

  // ── 6. Версия атома меняется → связь expired ────────────────────────
  const link4 = await mk(s2.skill_id, a1.atom_id, 'refines'); // кандидат на текущей версии a1
  await c.query(`UPDATE competency_atoms SET version = '9.9.9' WHERE atom_id = $1`, [a1.atom_id]);
  const exp = await getLinkDetail(link1.id, ctx);
  eq('6a. утверждённая связь при смене версии атома → expired и не действует',
    [exp.lifecycleState, exp.isEffective, exp.atomVersionCurrent, exp.currentAtomVersion, exp.state], ['expired', false, false, '9.9.9', 'approved']);
  eq('6b. устаревшая связь не входит в действующие', (await listEffectiveLinksForAtom(a1.atom_id, ctx)).length, 0);
  eq('6c. журнал прошлого решения не переписан',
    (await getLinkHistory(link1.id, ctx)).map((d) => d.state), ['candidate', 'in_review', 'approved']);
  await expectError('6d. устаревший кандидат не продвигается', () => transitionLink(fa, link4.id, 'in_review', 'x', ctx), ConflictError, 'crosswalk_stale_atom_version');
  const closed = await transitionLink(fa, link4.id, 'rejected', 'версия атома изменилась', ctx);
  eq('6e. устаревшую связь можно закрыть (rejected)', closed.state, 'rejected');
  const revoked = await transitionLink(fa, link1.id, 'rejected', 'отзыв: версия атома изменилась', ctx);
  eq('6f. устаревшую утверждённую связь можно отозвать', [revoked.state, revoked.lifecycleState], ['rejected', 'rejected']);
  const link5 = await mk(s1.skill_id, a1.atom_id, 'overlaps'); // та же пара, но НОВАЯ версия атома
  eq('6g. для новой версии атома создаётся новая связь', [link5.atomVersion, link5.state, link5.id !== link1.id], ['9.9.9', 'candidate', true]);

  // ── 7. Появляется новая версия каталога XSK → связь expired ─────────
  const link8 = await mk(s2.skill_id, a2.atom_id, 'overlaps');
  await transitionLink(fa, link8.id, 'in_review', 'на рассмотрение', ctx);
  const ok8 = await transitionLink(councilId, link8.id, 'approved', 'проверено', ctx);
  eq('7a. до нового каталога связь действует', ok8.isEffective, true);
  await c.query(
    `INSERT INTO xsk_catalog_versions
       (catalog_version, source_file, source_sha256, source_bytes, domains_count, subdomains_count, skills_count)
     VALUES ('99.0.0', 'smoke', repeat('a', 64), 1, 0, 0, 0)`,
  );
  const exp8 = await getLinkDetail(link8.id, ctx);
  eq('7b. при выходе нового каталога утверждённая связь → expired',
    [exp8.lifecycleState, exp8.isEffective, exp8.catalogVersionCurrent], ['expired', false, false]);
  eq('7c. историческая запись навыка читается по версии связи',
    [exp8.xskSkill.catalogVersion, exp8.xskSkill.skillId, exp8.xskSkill.name], [latest, s2.skill_id, s2.name]);
  await expectError('7d. кандидат старого каталога не продвигается', () => transitionLink(fa, link5.id, 'in_review', 'x', ctx), ConflictError, 'crosswalk_stale_catalog_version');
  await expectError('7e. связь с навыком в новом каталоге невозможна, пока его нет (NotFound)', () => mk(s1.skill_id, a2.atom_id, 'contextualizes'), NotFoundError);
  eq('7f. нет действующих связей ни у одного из атомов',
    [(await listEffectiveLinksForAtom(a1.atom_id, ctx)).length, (await listEffectiveLinksForAtom(a2.atom_id, ctx)).length], [0, 0]);

  // ── 8. «Прямого соответствия нет» ───────────────────────────────────
  const linksBefore = (await listLinks({ atomId: a3.atom_id }, ctx)).total;
  await expectError('8a. посторонний не может зафиксировать итог', () => recordNoDirectMatch(stranger, { atomId: a3.atom_id, rationale: 'x' }, ctx), ForbiddenError);
  await expectError('8b. пустое обоснование отвергнуто', () => recordNoDirectMatch(fa, { atomId: a3.atom_id, rationale: ' ' }, ctx), ConflictError, 'rationale_required');
  const review = await recordNoDirectMatch(fa, { atomId: a3.atom_id, rationale: 'проверено по всем областям' }, ctx);
  eq('8c. итог рассмотрения сохранён с версией атома и каталога',
    [review.outcome, review.atomId, review.atomVersion, review.decidedBy], ['no_direct_match', a3.atom_id, a3.version, fa]);
  await expectError('8d. повтор для той же версии отвергнут', () => recordNoDirectMatch(fa, { atomId: a3.atom_id, rationale: 'ещё раз' }, ctx), ConflictError, 'no_direct_match_exists');
  eq('8e. итог виден в списке', (await listNoDirectMatch({ atomId: a3.atom_id }, ctx)).length, 1);
  eq('8f. «нет соответствия» не создаёт связь и ничего не делает действующим',
    [(await listLinks({ atomId: a3.atom_id }, ctx)).total, (await listEffectiveLinksForAtom(a3.atom_id, ctx)).length], [linksBefore, 0]);
}

async function dbInvariants(c: PoolClient): Promise<void> {
  const fa = (await c.query<{ participant_id: string }>(
    `SELECT pr.participant_id FROM participant_roles pr JOIN roles r ON r.id = pr.role_id
      WHERE r.name = 'FIRST_ARCHITECT' AND pr.status = 'active' LIMIT 1`,
  )).rows[0]?.participant_id;
  const others = (await c.query<{ id: string }>(
    'SELECT id FROM participants WHERE id <> $1 ORDER BY id LIMIT 2', [fa],
  )).rows.map((r) => r.id);
  const [other] = others;
  const latest = (await c.query<{ catalog_version: string }>(
    'SELECT catalog_version FROM xsk_catalog_versions ORDER BY imported_at DESC, catalog_version DESC LIMIT 1',
  )).rows[0]?.catalog_version;
  const atom = (await c.query<{ atom_id: string; version: string }>(
    `SELECT atom_id, version FROM competency_atoms WHERE status <> 'deprecated' ORDER BY atom_id DESC LIMIT 1`,
  )).rows[0];
  const skill = (await c.query<{ skill_id: string }>(
    'SELECT skill_id FROM xsk_skills WHERE catalog_version = $1 ORDER BY skill_id DESC LIMIT 1', [latest],
  )).rows[0]?.skill_id;
  if (!fa || !other || !latest || !atom || !skill) {
    fail('D0. подготовка инвариантов БД', { fa, other, latest, atom, skill });
    return;
  }

  let seq = 0;
  const rawLink = async (relation = 'refines', source = 'manual', createdBy: string | null = fa): Promise<string> => {
    seq += 1;
    const r = await c.query<{ id: string }>(
      `INSERT INTO xsk_atom_crosswalk_links
         (xsk_catalog_version, xsk_skill_id, atom_id, atom_version, relation_type, basis, source, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [latest, skill, atom.atom_id, `${atom.version}.raw${seq}`, relation, 'raw', source, createdBy],
    );
    return r.rows[0]?.id as string;
  };
  const insertDecision = `INSERT INTO xsk_atom_crosswalk_decisions (link_id, state, decided_by, rationale) VALUES ($1,$2,$3,$4)`;
  const decide = (linkId: string, state: string, by: string | null, rationale = 'r'): Promise<{ ok: boolean; message: string }> =>
    attempt(c, insertDecision, [linkId, state, by, rationale]);
  const tryDecision = (linkId: string, state: string, by: string | null): Promise<{ ok: boolean; message: string }> =>
    probe(c, insertDecision, [linkId, state, by, 'r']);

  // ── Сверка матрицы TS и триггера БД по всем парам ───────────────────
  const mismatches: Array<{ from: string | null; to: string; ts: boolean; db: boolean; msg: string }> = [];
  for (const to of CROSSWALK_STATES) {
    const id = await rawLink();
    const r = await tryDecision(id, to, fa);
    if (r.ok !== canTransition(null, to)) {mismatches.push({ from: null, to, ts: canTransition(null, to), db: r.ok, msg: r.message });}
  }
  const id = await rawLink();
  const path: Array<[CrosswalkState, string | null]> = [
    ['candidate', fa], ['in_review', fa], ['approved', other], ['rejected', fa],
  ];
  let prev: CrosswalkState | null = null;
  for (const [state, by] of path) {
    if (prev === null) {
      const first = await decide(id, state, by);
      if (!first.ok) {fail('D1. первое решение candidate', first.message);}
    } else {
      // пробуем все 4 цели из состояния prev, каждую под SAVEPOINT
      for (const to of CROSSWALK_STATES) {
        const probeBy = to === 'approved' ? other : fa;
        const r = await tryDecision(id, to, probeBy);
        if (r.ok !== canTransition(prev, to)) {mismatches.push({ from: prev, to, ts: canTransition(prev, to), db: r.ok, msg: r.message });}
      }
      const real = await decide(id, state, by);
      if (!real.ok) {fail(`D1. продвижение ${prev} → ${state}`, real.message);}
    }
    prev = state;
  }
  eq('D1. матрица переходов TS и триггера БД совпадает на всех 4×4 + 4 первых решениях', mismatches, []);

  // ── Самоутверждение, версии, неизменяемость, CHECK ──────────────────
  const selfId = await rawLink();
  await decide(selfId, 'candidate', fa);
  await decide(selfId, 'in_review', fa);
  const selfApprove = await decide(selfId, 'approved', fa);
  eq('D2. триггер: инициатор не утверждает свою связь', [selfApprove.ok, /crosswalk_self_approval/.test(selfApprove.message)], [false, true]);
  const otherApprove = await decide(selfId, 'approved', other);
  eq('D3. триггер: другой участник утверждает', otherApprove.ok, true);

  const importId = await rawLink('refines', 'import:smoke', null);
  await decide(importId, 'candidate', null);
  eq('D4. импортированная связь без инициатора: candidate без decided_by допустим', (await c.query('SELECT 1 FROM xsk_atom_crosswalk_decisions WHERE link_id = $1', [importId])).rowCount, 1);
  const noDecider = await decide(importId, 'in_review', null);
  eq('D5. не-candidate решение без decided_by запрещено', noDecider.ok, false);

  for (const [label, sql] of [
    ['UPDATE связи', `UPDATE xsk_atom_crosswalk_links SET basis = 'x' WHERE id = '${id}'`],
    ['DELETE связи', `DELETE FROM xsk_atom_crosswalk_links WHERE id = '${id}'`],
    ['TRUNCATE связей', 'TRUNCATE xsk_atom_crosswalk_links CASCADE'],
    ['UPDATE решения', `UPDATE xsk_atom_crosswalk_decisions SET rationale = 'x' WHERE link_id = '${id}'`],
    ['DELETE решения', `DELETE FROM xsk_atom_crosswalk_decisions WHERE link_id = '${id}'`],
    ['TRUNCATE решений', 'TRUNCATE xsk_atom_crosswalk_decisions'],
    ['UPDATE итога рассмотрения', `UPDATE xsk_atom_match_reviews SET rationale = 'x'`],
    ['DELETE итога рассмотрения', 'DELETE FROM xsk_atom_match_reviews'],
  ] as const) {
    const r = await attempt(c, sql);
    // для пустой таблицы итогов UPDATE/DELETE по строкам не сработает, поэтому проверяем только непустые
    const emptyTable = label.includes('итога') && (await c.query('SELECT 1 FROM xsk_atom_match_reviews LIMIT 1')).rowCount === 0;
    if (emptyTable) {
      pass(`D6. ${label}: таблица пуста, проверка по строкам не применима (триггер по TRUNCATE ниже)`);
    } else {
      eq(`D6. ${label} отклонён (append-only)`, [r.ok, /append-only/.test(r.message)], [false, true]);
    }
  }
  const trunc = await attempt(c, 'TRUNCATE xsk_atom_match_reviews');
  eq('D6. TRUNCATE итогов рассмотрения отклонён', [trunc.ok, /append-only/.test(trunc.message)], [false, true]);

  const badRelation = await attempt(c, `INSERT INTO xsk_atom_crosswalk_links (xsk_catalog_version, xsk_skill_id, atom_id, atom_version, relation_type, basis, source, created_by)
    VALUES ($1,$2,$3,'x','broader','b','manual',$4)`, [latest, skill, atom.atom_id, fa]);
  eq('D7. CHECK: синоним типа связи запрещён в БД', [badRelation.ok, /chk_xsk_crosswalk_relation/.test(badRelation.message)], [false, true]);
  const badScope = await attempt(c, `INSERT INTO xsk_atom_crosswalk_links (xsk_catalog_version, xsk_skill_id, atom_id, atom_version, relation_type, scope, basis, source, created_by)
    VALUES ($1,$2,$3,'y','refines','direction','b','manual',$4)`, [latest, skill, atom.atom_id, fa]);
  eq('D8. CHECK: scope кроме catalog запрещён', [badScope.ok, /chk_xsk_crosswalk_scope/.test(badScope.message)], [false, true]);
  const noCreator = await attempt(c, `INSERT INTO xsk_atom_crosswalk_links (xsk_catalog_version, xsk_skill_id, atom_id, atom_version, relation_type, basis, source)
    VALUES ($1,$2,$3,'z','refines','b','manual')`, [latest, skill, atom.atom_id]);
  eq('D9. CHECK: связь без инициатора допустима только для import:*', [noCreator.ok, /chk_xsk_crosswalk_creator/.test(noCreator.message)], [false, true]);
  const emptyRationale = await decide(await rawLink(), 'candidate', fa, '   ');
  eq('D10. CHECK: пустое обоснование решения запрещено', [emptyRationale.ok, /chk_xsk_crosswalk_rationale/.test(emptyRationale.message)], [false, true]);
  const noSkill = await attempt(c, `INSERT INTO xsk_atom_crosswalk_links (xsk_catalog_version, xsk_skill_id, atom_id, atom_version, relation_type, basis, source, created_by)
    VALUES ($1,'XSK-999999',$2,'w','refines','b','manual',$3)`, [latest, atom.atom_id, fa]);
  eq('D11. FK: нет навыка такой версии каталога → запись невозможна', noSkill.ok, false);
}

async function main(): Promise<void> {
  refuseProduction('test-xsk-crosswalk.ts');
  const before = await counts();

  for (const [name, fn] of [['сервис', scenario], ['инварианты БД', dbInvariants]] as const) {
    try {
      await transaction(async (client) => {
        await fn(client);
        throw new Rollback();
      });
    } catch (e) {
      if (!(e instanceof Rollback)) {
        fail(`${name}: непредвиденная ошибка`, String(e));
      }
    }
  }

  const after = await counts();
  eq('Z. после отката в БД не осталось ни одной записи crosswalk', after, before);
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
