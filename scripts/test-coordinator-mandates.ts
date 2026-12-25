// Фаза 3, этап 3 — Smoke: роль COORDINATOR, предложение и принятие мандата, история мандата,
// транзакционная выдача (миграции 081 и 082, src/core/mandates/).
//
// Прямой DB-скрипт на настоящем Postgres и Redis (роли читаются через RBAC), без HTTP.
//
// Проверяет:
//   * общий путь выдачи закрыт для Coordinator (в любом регистре), ротация и делегирование тоже;
//   * предложение: без пригодности (закрытая проверка и каждый из шести нерешающих статусов) мандат не
//     создаётся; пригодный получает предложение, прав оно не даёт; второе открытое предложение отвергнуто;
//   * принятие: только адресат; повторная проверка пригодности; мандат активен ровно 168 часов от принятия,
//     valid_from равно accepted_at, роль COORDINATOR появляется только теперь; повтор отвергнут;
//   * отказ и отзыв предложения: cooldown не создаётся, событие истории; после отказа можно предложить снова;
//   * непринятое предложение истекает (lapsed), действующий мандат истекает (expired), cooldown нет;
//   * ограничения БД без сервиса: форма мандата Coordinator, один открытый мандат на участника,
//     неизменяемость истории (UPDATE, DELETE, TRUNCATE);
//   * ротация обычной роли: преемник проходит проверку конфликтов, scope и conditions переносятся,
//     выдающим становится ротирующий, история записана;
//   * гонки (регрессия дефекта preflight Фазы 3): 8 параллельных выдач роли с лимитом одного срока дают ровно
//     один мандат, конфликтующие роли одного участника тоже, параллельные предложения и принятия, повторная
//     обработка истечения не дублирует события.
//
// Следы остаются (мандаты и история неизменяемы; удаление только под суперпользователем скриптом
// scripts/cleanup-work-cells-smoke.sql): участники «smoke-cm-<запуск>-…», их мандаты и события. Смоук
// ПЕРЕЗАПУСКАЕМ без очистки: каждый запуск создаёт свежих участников.
//
// Запуск: pnpm tsx scripts/test-coordinator-mandates.ts
// Требует миграции до 082, seed-base (направление и участник) и Redis.

import 'dotenv/config';

import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../src/core/errors.js';
import type { CoordinatorEligibilityGate, EligibilityStatus } from '../src/core/mandates/coordinator-eligibility-contract.js';
import {
  acceptCoordinatorMandate,
  declineCoordinatorMandate,
  proposeCoordinatorMandate,
} from '../src/core/mandates/coordinator-mandate.js';
import { getTermPolicy } from '../src/core/mandates/entity.js';
import {
  createMandateService,
  delegateService,
  getById,
  processExpired,
  revokeMandateService,
  rotateMandateService,
} from '../src/core/mandates/service.js';
import { Role } from '../src/core/roles.js';
import { query, transaction } from '../src/lib/db.js';
import { newUUID } from '../src/lib/id.js';
import { gracefulShutdown } from '../src/lib/shutdown.js';
import { getEffectiveRoles, invalidateCache } from '../src/security/rbac.js';

import { refuseProduction } from './lib/refuse-production.js';

const RUN = Date.now().toString(36);

let failed = 0;
function pass(label: string): void { console.log(`PASS  ${label}`); }
function fail(label: string, detail: unknown): void {
  failed++;
  console.log(`FAIL  ${label}  ${JSON.stringify(detail)}`);
}
function eq(label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { pass(label); } else { fail(label, { actual, expected }); }
}

async function outcome<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try { return { ok: true, value: await p }; } catch (error) { return { ok: false, error }; }
}
function reasonOf(e: unknown): string {
  if (e instanceof ConflictError || e instanceof ForbiddenError) { return String((e.details as { reason?: string } | undefined)?.reason ?? e.message); }
  return String(e);
}
async function expectConflict(label: string, p: Promise<unknown>, reason: string): Promise<void> {
  const r = await outcome(p);
  if (r.ok) { fail(label, 'no error thrown'); return; }
  eq(label, r.error instanceof ConflictError ? reasonOf(r.error) : String(r.error), reason);
}
async function expectError(label: string, p: Promise<unknown>, cls: new (...a: never[]) => Error): Promise<void> {
  const r = await outcome(p);
  if (r.ok) { fail(label, 'no error thrown'); return; }
  if (r.error instanceof cls) { pass(label); } else { fail(label, String(r.error)); }
}
/** Прямой SQL в отдельной транзакции; возвращает сообщение ошибки или null. */
async function rawError(sql: string, params: unknown[] = []): Promise<string | null> {
  try {
    await transaction(async (c) => { await c.query(sql, params); });
    return null;
  } catch (e) { return e instanceof Error ? e.message : String(e); }
}
 
const q = async (sql: string, p: unknown[] = []): Promise<any[]> => query(sql, p);

const gateReturning = (status: EligibilityStatus): CoordinatorEligibilityGate => ({
  evaluate: (r) => Promise.resolve({
    status, reasons: status === 'eligible' ? [] : [{ code: `fake_${status}` }],
    evaluatedAt: r.at.toISOString(), snapshot: { gate: 'smoke', status },
  }),
});
const eligible = gateReturning('eligible');

const DAYS = 86_400_000;
const inDays = (n: number): string => new Date(Date.now() + n * DAYS).toISOString();

let direction = '';
let architect = '';
let seq = 0;
async function newHolder(label: string): Promise<string> {
  const name = `smoke-cm-${RUN}-${label}-${++seq}`;
  for (let t = 0; t < 40; t++) {
    try {
      const ext = `98${String(Math.random() * 1000 | 0).padStart(3, '0')}-1`;
      const row = (await q(
        `INSERT INTO participants (external_id, direction_id, name, phone, phone_hash, password_hash)
         VALUES ($1, $2, $3, $4, $5, 'x') RETURNING id`,
        [ext, direction, name, `+7000066${String(Math.random() * 10000 | 0).padStart(4, '0')}`, `smk-cm-${RUN}-${seq}-${t}`],
      ))[0];
      return row.id as string;
    } catch { /* коллизия external_id или телефона */ }
  }
  throw new Error('не удалось создать участника смоука');
}

const scope = (): Record<string, unknown> => ({
  version: 1, directionId: direction, zoneId: 'zone-smoke', cells: { legacyCellIds: [newUUID()], workCellIds: [newUUID()] },
});
const propose = (holder: string, gate: CoordinatorEligibilityGate = eligible, offerDays = 2): ReturnType<typeof proposeCoordinatorMandate> =>
  proposeCoordinatorMandate({ holderId: holder, scope: scope(), offerExpiresAt: inDays(offerDays) }, architect, { gate });
const events = async (mandateId: string): Promise<Array<{ event_type: string; actor_id: string | null; reason: string | null; payload: Record<string, any> }>> =>
  q('SELECT event_type, actor_id, reason, payload FROM mandate_events WHERE mandate_id = $1 ORDER BY seq', [mandateId]);
const roles = async (id: string): Promise<string[]> => { await invalidateCache(id); return (await getEffectiveRoles(id)).map(String).sort(); };
const cooldowns = async (id: string): Promise<number> => ((await q('SELECT count(*)::int AS n FROM cooldowns WHERE participant_id = $1', [id]))[0] as { n: number }).n;
/** Сдвигает мандат Coordinator в прошлое, сохраняя форму (valid_from = accepted_at, срок 168 часов). */
const ageAccepted = (id: string): Promise<unknown> => q(
  `UPDATE mandates SET granted_at = granted_at - INTERVAL '9 days', accepted_at = accepted_at - INTERVAL '8 days',
          valid_from = valid_from - INTERVAL '8 days', expires_at = expires_at - INTERVAL '8 days' WHERE id = $1`, [id]);

async function scenario(): Promise<void> {
  architect = ((await q('SELECT id FROM participants WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1'))[0]?.id as string | undefined) ?? '';
  direction = ((await q('SELECT id FROM directions LIMIT 1'))[0]?.id as string | undefined) ?? '';
  if (!architect || !direction) { fail('0. есть участник и направление (seed-base, ensure-architect)', { architect, direction }); return; }
  pass('0. подготовка: архитектор и направление найдены');

  // ── 1. Политика роли ────────────────────────────────────────────────
  eq('1a. политика Coordinator: 7 суток, без лимита сроков, без cooldown (null, а не подмена числом)',
    getTermPolicy('COORDINATOR'), { termDays: 7, maxTerms: null, cooldownDays: null });
  eq('1b. политика неизвестной функции остаётся безопасной', getTermPolicy('NO_SUCH_ROLE'), { termDays: 365, maxTerms: 1, cooldownDays: 365 });

  // ── 2. Общий путь закрыт ────────────────────────────────────────────
  const h1 = await newHolder('closed');
  for (const fn of ['COORDINATOR', 'coordinator', '  Coordinator  ']) {
    await expectConflict(`2a. общая выдача отклонена: «${fn}»`, createMandateService({ function: fn, holderId: h1, expiresAt: inDays(3) }, architect), 'coordinator_mandate_requires_offer');
  }
  eq('2b. отклонённые попытки ничего не создали', ((await q('SELECT count(*)::int AS n FROM mandates WHERE holder_id = $1', [h1]))[0] as { n: number }).n, 0);
  await expectConflict('2c. делегирование Coordinator запрещено', delegateService({ function: 'COORDINATOR', toId: h1 }, architect), 'coordinator_delegation_forbidden');

  // ── 3. Предложение: без пригодности мандат не создаётся ────────────────
  const h2 = await newHolder('gate');
  await expectConflict('3a. закрытая проверка по умолчанию: coordinator_not_eligible',
    proposeCoordinatorMandate({ holderId: h2, scope: scope(), offerExpiresAt: inDays(2) }, architect), 'coordinator_not_eligible');
  const refused = await Promise.all((['ineligible', 'needs_review', 'stale', 'scope_mismatch', 'conflict', 'load_exceeded'] as const).map(async (st) => {
    const r = await outcome(propose(h2, gateReturning(st)));
    return !r.ok && r.error instanceof ConflictError && reasonOf(r.error) === 'coordinator_not_eligible';
  }));
  eq('3b. любой статус кроме eligible отклоняет предложение (шесть статусов)', refused, [true, true, true, true, true, true]);
  eq('3c. отклонённые предложения ничего не создали', ((await q('SELECT count(*)::int AS n FROM mandates WHERE holder_id = $1', [h2]))[0] as { n: number }).n, 0);
  await expectError('3d. срок предложения в прошлом отвергнут (ValidationError)', proposeCoordinatorMandate({ holderId: h2, scope: scope(), offerExpiresAt: inDays(-1) }, architect, { gate: eligible }), ValidationError);
  await expectError('3e. область без ячеек отвергнута (ValidationError)', proposeCoordinatorMandate({ holderId: h2, scope: { ...scope(), cells: { legacyCellIds: [], workCellIds: [] } }, offerExpiresAt: inDays(2) }, architect, { gate: eligible }), ValidationError);
  await expectError('3f. срок предложения без смещения часового пояса отвергнут', proposeCoordinatorMandate({ holderId: h2, scope: scope(), offerExpiresAt: '2098-01-01T00:00:00' }, architect, { gate: eligible }), ValidationError);
  await expectError('3g. несуществующий участник: NotFoundError', propose(newUUID()), NotFoundError);

  // ── 4. Предложение и принятие ───────────────────────────────────────
  const offer = await propose(h2);
  eq('4a. предложение создано: proposed, срок ответа равен expires_at, принятия нет', [offer.status, offer.expiresAt === offer.offerExpiresAt, offer.acceptedAt, offer.validFrom], ['proposed', true, null, null]);
  eq('4b. непринятое предложение прав не даёт', await roles(h2), []);
  const ev1 = await events(offer.id);
  eq('4c. история: событие proposed с автором, областью и снимком пригодности', [ev1.map((e) => e.event_type), ev1[0]?.actor_id, ev1[0]?.payload?.eligibility?.snapshot?.gate, ev1[0]?.payload?.scope?.zoneId], [['proposed'], architect, 'smoke', 'zone-smoke']);
  await expectConflict('4d. второе открытое предложение тому же участнику отклонено', propose(h2), 'coordinator_mandate_already_open');
  const other = await newHolder('other');
  await expectError('4e. принять чужое предложение нельзя: ForbiddenError', acceptCoordinatorMandate(offer.id, other, { gate: eligible }), ForbiddenError);
  await expectConflict('4f. принятие при закрытой проверке отклонено, предложение осталось открытым', acceptCoordinatorMandate(offer.id, h2), 'coordinator_not_eligible');
  eq('4g. отклонённое принятие ничего не изменило', [(await getById(offer.id)).status, (await events(offer.id)).length], ['proposed', 1]);
  const accepted = await acceptCoordinatorMandate(offer.id, h2, { gate: eligible });
  eq('4h. после принятия мандат действует', accepted.status, 'active');
  const row = (await q(`SELECT accepted_at, valid_from, expires_at, extract(epoch from (expires_at - accepted_at))::int AS secs FROM mandates WHERE id = $1`, [offer.id]))[0];
  eq('4i. valid_from равно accepted_at, срок ровно 168 часов (604800 секунд) от принятия', [row.valid_from.getTime() === row.accepted_at.getTime(), row.secs], [true, 168 * 3600]);
  eq('4j. роль COORDINATOR появилась только после принятия', await roles(h2), [Role.COORDINATOR]);
  const ev2 = await events(offer.id);
  eq('4k. история: proposed, затем accepted (автор адресат, снимок пригодности)', [ev2.map((e) => e.event_type), ev2[1]?.actor_id, ev2[1]?.payload?.eligibility?.status], [['proposed', 'accepted'], h2, 'eligible']);
  await expectConflict('4l. повторное принятие отклонено: offer_not_open', acceptCoordinatorMandate(offer.id, h2, { gate: eligible }), 'offer_not_open');
  await expectConflict('4m. пока мандат действует, новое предложение отклонено', propose(h2), 'coordinator_mandate_already_open');
  await expectConflict('4n. действующий мандат не ротируется: coordinator_rotation_forbidden', rotateMandateService(offer.id, other, architect), 'coordinator_rotation_forbidden');

  // ── 5. Отказ и отзыв ────────────────────────────────────────────────
  const h3 = await newHolder('decline');
  const offer3 = await propose(h3);
  const declined = await declineCoordinatorMandate(offer3.id, h3, 'нет возможности');
  const ev3 = await events(offer3.id);
  eq('5a. отказ: revoked, событие declined с причиной, cooldown нет, роли нет', [declined.status, ev3.map((e) => e.event_type), ev3[1]?.reason, await cooldowns(h3), await roles(h3)], ['revoked', ['proposed', 'declined'], 'нет возможности', 0, []]);
  await expectConflict('5b. повторный отказ отклонён: offer_not_open', declineCoordinatorMandate(offer3.id, h3), 'offer_not_open');
  const again = await propose(h3);
  eq('5c. после отказа можно предложить снова (cooldown нет)', again.status, 'proposed');
  const withdrawn = await revokeMandateService(again.id, 'предложение отозвано', architect);
  const ev3b = await events(again.id);
  eq('5d. отзыв непринятого предложения: revoked, событие revoked с причиной, cooldown нет', [withdrawn.status, ev3b.map((e) => e.event_type), ev3b[1]?.reason, ev3b[1]?.payload?.was, await cooldowns(h3)], ['revoked', ['proposed', 'revoked'], 'предложение отозвано', 'proposed', 0]);
  const revokedActive = await revokeMandateService(offer.id, 'снят с полномочий', architect);
  eq('5e. отзыв действующего мандата: revoked, роль пропала сразу, cooldown нет (политика null)', [revokedActive.status, await roles(h2), await cooldowns(h2)], ['revoked', [], 0]);
  const ev2b = await events(offer.id);
  eq('5f. история отозванного мандата: proposed, accepted, revoked', ev2b.map((e) => e.event_type), ['proposed', 'accepted', 'revoked']);

  // ── 6. Истечение ────────────────────────────────────────────────────
  const h4 = await newHolder('lapse');
  const offer4 = await propose(h4);
  await q(`UPDATE mandates SET granted_at = now() - INTERVAL '2 hours', offer_expires_at = now() - INTERVAL '1 minute', expires_at = now() - INTERVAL '1 minute' WHERE id = $1`, [offer4.id]);
  await expectConflict('6a. просроченное предложение принять нельзя: offer_expired', acceptCoordinatorMandate(offer4.id, h4, { gate: eligible }), 'offer_expired');
  const pe1 = await processExpired();
  const ev4 = await events(offer4.id);
  eq('6b. фоновая обработка закрывает просроченное предложение: expired, событие lapsed без автора, cooldown нет',
    [(await getById(offer4.id)).status, ev4.map((e) => e.event_type), ev4[1]?.actor_id, await cooldowns(h4), pe1.lapsed >= 1], ['expired', ['proposed', 'lapsed'], null, 0, true]);
  const offer4b = await propose(h4);
  eq('6c. после непринятого предложения можно предложить снова', offer4b.status, 'proposed');

  const h5 = await newHolder('expire');
  const offer5 = await propose(h5);
  await acceptCoordinatorMandate(offer5.id, h5, { gate: eligible });
  eq('6d. перед сдвигом по времени роль есть', await roles(h5), [Role.COORDINATOR]);
  await ageAccepted(offer5.id);
  await Promise.all([processExpired(), processExpired()]);
  const ev5 = await events(offer5.id);
  eq('6e. истечение мандата: expired, роль пропала, cooldown нет', [(await getById(offer5.id)).status, await roles(h5), await cooldowns(h5)], ['expired', [], 0]);
  eq('6f. две параллельные обработки дают ровно одно событие expired (без автора)', [ev5.filter((e) => e.event_type === 'expired').length, ev5.at(-1)?.actor_id], [1, null]);
  const offer5b = await propose(h5);
  eq('6g. после истёкшего мандата можно получить новое предложение', offer5b.status, 'proposed');

  // ── 7. Ограничения БД без сервиса ───────────────────────────────────
  const h6 = await newHolder('sql');
  const ins = (cols: string, vals: string, extra: unknown[] = []): Promise<string | null> =>
    rawError(`INSERT INTO mandates (function, holder_id, granted_by, expires_at, ${cols}) VALUES ('COORDINATOR', $1, $2, ${vals})`, [h6, architect, ...extra]);
  const SHAPE = 'new row for relation "mandates" violates check constraint "mandates_coordinator_shape"';
  eq('7a. активный мандат Coordinator без принятия не вставляется', (await ins('status', `now() + INTERVAL '3 days', 'active'`))?.startsWith(SHAPE), true);
  eq('7b. принятый мандат срока не 168 часов не вставляется', (await ins('status, accepted_at, valid_from', `now() + INTERVAL '167 hours', 'active', now(), now()`))?.startsWith(SHAPE), true);
  eq('7c. valid_from, не равное accepted_at, не вставляется', (await ins('status, accepted_at, valid_from', `now() + INTERVAL '168 hours', 'active', now(), now() - INTERVAL '1 minute'`))?.startsWith(SHAPE), true);
  eq('7d. предложение без срока ответа не вставляется', (await ins('status', `now() + INTERVAL '3 days', 'proposed'`))?.startsWith(SHAPE), true);
  eq('7e. предложение, у которого срок ответа не совпадает с expires_at, не вставляется', (await ins('status, offer_expires_at', `now() + INTERVAL '3 days', 'proposed', now() + INTERVAL '2 days'`))?.startsWith(SHAPE), true);
  eq('7f. корректное предложение вставляется напрямую', await ins('status, offer_expires_at', `now() + INTERVAL '3 days', 'proposed', now() + INTERVAL '3 days'`), null);
  const dup = await ins('status, offer_expires_at', `now() + INTERVAL '3 days', 'proposed', now() + INTERVAL '3 days'`);
  eq('7g. второй открытый мандат Coordinator того же участника не вставляется (уникальный индекс)', dup?.includes('uq_mandates_coordinator_open'), true);
  eq('7h. то же правило не мешает другим ролям: ОТК и Coordinator у одного участника независимы', await rawError(`INSERT INTO mandates (function, holder_id, granted_by, expires_at, status) VALUES ('OTC', $1, $2, now() + INTERVAL '3 days', 'active')`, [h6, architect]), null);

  const anyEvent = (await q('SELECT id, mandate_id FROM mandate_events LIMIT 1'))[0] as { id: string; mandate_id: string };
  for (const [label, sql] of [
    ['7i. править историю нельзя: work_append_only', "UPDATE mandate_events SET reason = 'x' WHERE id = $1"],
    ['7j. удалять историю нельзя: work_append_only', 'DELETE FROM mandate_events WHERE id = $1'],
  ] as const) {
    eq(label, (await rawError(sql, [anyEvent.id]))?.startsWith('work_append_only'), true);
  }
  eq('7k. очищать историю нельзя: work_append_only', (await rawError('TRUNCATE mandate_events'))?.startsWith('work_append_only'), true);
  const tmpMandate = newUUID();
  await q(`INSERT INTO mandates (id, function, holder_id, granted_by, expires_at, status) VALUES ($1, 'OTC', $2, $3, now() + INTERVAL '5 days', 'revoked')`, [tmpMandate, h6, architect]);
  await q(`INSERT INTO mandate_events (mandate_id, event_type, reason) VALUES ($1, 'created', 'временный мандат')`, [tmpMandate]);
  eq('7l. отдельное событие существующего мандата удалить нельзя', (await rawError('DELETE FROM mandate_events WHERE mandate_id = $1', [tmpMandate]))?.startsWith('work_append_only'), true);
  eq('7m. мандат удаляется вместе со своей историей (каскад), на этом держатся прежние тесты с очисткой',
    [await rawError('DELETE FROM mandates WHERE id = $1', [tmpMandate]), ((await q('SELECT count(*)::int AS n FROM mandate_events WHERE mandate_id = $1', [tmpMandate]))[0] as { n: number }).n], [null, 0]);

  // ── 8. Ротация обычной роли ─────────────────────────────────────────
  const hA = await newHolder('rotA');
  const hS = await newHolder('rotS');
  const hC = await newHolder('rotC');
  const otc = await createMandateService({ function: 'OTC', holderId: hA, expiresAt: inDays(60), scope: { area: 'x' }, conditions: { note: 'y' } }, architect);
  eq('8a. обычная выдача пишет событие created с автором', (await events(otc.id)).map((e) => [e.event_type, e.actor_id]), [['created', architect]]);
  await createMandateService({ function: 'COUNCIL_MEMBER', holderId: hC, expiresAt: inDays(60) }, architect);
  const conflicted = await outcome(rotateMandateService(otc.id, hC, architect));
  eq('8b. преемник с конфликтующей ролью не получает мандат при ротации (раньше проверка отсутствовала)',
    !conflicted.ok && conflicted.error instanceof ConflictError && conflicted.error.message.startsWith('Конфликт ролей'), true);
  eq('8c. неудачная ротация ничего не изменила: старый мандат активен, нового нет', [(await getById(otc.id)).status, ((await q('SELECT count(*)::int AS n FROM mandates WHERE holder_id = $1', [hC]))[0] as { n: number }).n], ['active', 1]);
  const rot = await rotateMandateService(otc.id, hS, architect);
  const next = await getById(rot.next.id);
  eq('8d. успешная ротация: старый expired, преемник держит активный мандат', [(await getById(otc.id)).status, next.status, next.holderId], ['expired', 'active', hS]);
  eq('8e. scope и conditions переносятся (раньше терялись)', [next.scope, next.conditions], [{ area: 'x' }, { note: 'y' }]);
  eq('8f. выдающим нового мандата стал ротирующий', next.grantedBy, architect);
  eq('8g. история: старый rotated, новый created с ссылкой на прежний', [(await events(otc.id)).map((e) => e.event_type), (await events(next.id))[0]?.payload?.rotated_from], [['created', 'rotated'], otc.id]);
  eq('8h. cooldown создан старому держателю по политике роли', await cooldowns(hA), 1);

  // ── 9. Гонки ────────────────────────────────────────────────────────
  const rounds: number[] = [];
  for (let i = 0; i < 5; i++) {
    const h = await newHolder(`race${i}`);
    const res = await Promise.allSettled(Array.from({ length: 8 }, () => createMandateService({ function: 'OTC', holderId: h, expiresAt: inDays(30) }, architect)));
    rounds.push(res.filter((r) => r.status === 'fulfilled').length);
    if (((await q(`SELECT count(*)::int AS n FROM mandates WHERE holder_id = $1 AND function = 'OTC' AND status = 'active'`, [h]))[0] as { n: number }).n !== 1) { rounds.push(-1); }
  }
  eq('9a. 5 раундов по 8 параллельных выдач роли с лимитом одного срока: каждый раз ровно один мандат (до исправления было 5–8)', rounds, [1, 1, 1, 1, 1]);
  const hX = await newHolder('conflict');
  const mix = await Promise.allSettled([
    ...Array.from({ length: 4 }, () => createMandateService({ function: 'OTC', holderId: hX, expiresAt: inDays(30) }, architect)),
    ...Array.from({ length: 4 }, () => createMandateService({ function: 'COUNCIL_MEMBER', holderId: hX, expiresAt: inDays(30) }, architect)),
  ]);
  const activeRows = (await q(`SELECT function FROM mandates WHERE holder_id = $1 AND status = 'active'`, [hX])).map((r) => r.function as string);
  const funcs = [...new Set(activeRows)];
  const limit = funcs[0] === 'OTC' ? 1 : 2; // лимит сроков роли: ОТК один, совет два
  eq('9b. параллельная выдача конфликтующих ролей одному участнику: остаётся одна функция, число мандатов равно числу успешных и не выше лимита сроков',
    [funcs.length, mix.filter((r) => r.status === 'fulfilled').length === activeRows.length, activeRows.length <= limit], [1, true, true]);
  const hP = await newHolder('proposals');
  const props = await Promise.allSettled(Array.from({ length: 6 }, () => propose(hP)));
  eq('9c. 6 параллельных предложений Coordinator одному участнику: ровно одно', props.filter((r) => r.status === 'fulfilled').length, 1);
  const okOffer = props.find((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof propose>>> => r.status === 'fulfilled');
  const accs = await Promise.allSettled(Array.from({ length: 6 }, () => acceptCoordinatorMandate(okOffer!.value.id, hP, { gate: eligible })));
  eq('9d. 6 параллельных принятий одного предложения: ровно одно, событие accepted одно',
    [accs.filter((r) => r.status === 'fulfilled').length, (await events(okOffer!.value.id)).filter((e) => e.event_type === 'accepted').length], [1, 1]);
}

async function main(): Promise<void> {
  refuseProduction('test-coordinator-mandates.ts');
  try {
    await scenario();
  } catch (e) {
    fail('сценарий завершился исключением', String(e instanceof Error ? e.stack : e));
  } finally {
    console.log(`\nOK: ${failed} failed`);
    await gracefulShutdown();
  }
  process.exit(failed === 0 ? 0 : 1);
}

void main();
