// Фаза 2, этап 6′-а — Smoke: API рабочих ячеек, смен и ростеров (src/api/work-cells/).
//
// Работает по HTTP с настоящим сервером и Postgres. Логин архитектора: аргументы телефон и пароль
// (как у прочих API-смоуков). Токены остальных участников выдаются тем же issueTokens, что и логин.
//
// Проверяет:
//   * без токена 401; вход валидируется (время только со смещением, лишние поля, не-UUID);
//   * запись (ячейка, смены, перенос, отмена) только у архитектора и совета; посторонний получает 403 и
//     запись в access_log; отозванная роль совета перестаёт действовать сразу, не дожидаясь токена;
//   * сетка слотов: интервал вне слотов (в том числе «пятая смена») отвергается как 422;
//   * ошибки ядра доходят как 409: занятый слот, устаревшая версия ростера, один участник в двух
//     сменах одного слота, изменение ростера отменённой смены;
//   * чтение: архитектор, совет и участник ростера (в том числе прежних версий); посторонний 403;
//     участник видит в ячейке только смены своих ростеров;
//   * подтверждение: только координатор версии; повтор безопасен;
//   * состав смены: координатор меняет рабочие позиции и снимает человека с причиной (болезнь), но не
//     позицию координатора; бывший координатор не может менять состав; права проверяются по версии, на
//     основе которой идёт изменение (expected_version), а не по «текущей»;
//   * личные назначения /me/assignments, состав на момент времени, справка о покрытии плана;
//   * прежние cells, cell_members и participants.cell_id не затронуты.
//
// Следы остаются (смены неизменяемы триггерами; удаление требует суперпользователя): задача-маркер
// 'smoke-wcapi', рабочие ячейки, смены, версии ростера и участники «smoke-wcapi-N». Смоук
// ПЕРЕЗАПУСКАЕМ без очистки: участники переиспользуются по имени, окно дат подбирается там, где у
// них смен ещё нет. Роль совета выдаётся и в конце снимается (best-effort). Разовая уборка смен,
// ростеров и задач: scripts/cleanup-work-cells-smoke.sql (участники smoke-wcapi-N остаются).
//
// Запуск: pnpm tsx scripts/test-work-cell-api.ts <телефон> <пароль>
// Требует запущенный API (API_URL, по умолчанию http://localhost:3000), миграции до 079 и seed-base.

import 'dotenv/config';

import { Role } from '../src/core/roles.js';
import { query } from '../src/lib/db.js';
import { newUUID } from '../src/lib/id.js';
import { gracefulShutdown } from '../src/lib/shutdown.js';
import { issueTokens } from '../src/security/jwt.js';
import { assignRole, revokeRole } from '../src/security/rbac.js';

import { refuseProduction } from './lib/refuse-production.js';

const BASE = process.env['API_URL'] ?? 'http://localhost:3000';
const MARKER = 'smoke-wcapi';

let failed = 0;
function pass(label: string): void { console.log(`PASS  ${label}`); }
function fail(label: string, detail: unknown): void {
  failed++;
  console.log(`FAIL  ${label}  ${JSON.stringify(detail)}`);
}
function eq(label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { pass(label); } else { fail(label, { actual, expected }); }
}

type Json = any;
interface Res { status: number; data: Json }

async function api(token: string | null, method: string, path: string, body?: unknown): Promise<Res> {
  const headers: Record<string, string> = {};
  if (token) { headers['Authorization'] = `Bearer ${token}`; }
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; }
  const res = await fetch(`${BASE}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  let data: Json;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

/** Проверка статуса (и, если задан, кода/причины ошибки). */
function expectStatus(label: string, r: Res, status: number, reason?: string): void {
  if (r.status !== status) { fail(label, { status: r.status, expected: status, body: r.data }); return; }
  if (reason !== undefined) {
    const got = (r.data?.details?.reason as string | undefined) ?? (r.data?.message as string | undefined) ?? '';
    if (!String(got).includes(reason)) { fail(label, { reason: got, expected: reason }); return; }
  }
  pass(label);
}

const q = async (sql: string, p: unknown[] = []): Promise<Json[]> => query(sql, p);

let BASE_DAYS = 0;
/** Роль совета, выданная смоуком: снимается в конце, даже если сценарий упал. */
let grantedCouncil: { participantId: string; by: string } | null = null;
const dayN = (n: number): string => new Date(Date.parse('2098-04-01T00:00:00Z') + (BASE_DAYS + n) * 86_400_000).toISOString().slice(0, 10);
const at = (day: string, hhmm: string): string => `${day}T${hhmm}:00Z`;

async function counts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [k, sql] of [
    ['cells', 'SELECT count(*)::int AS n FROM cells'],
    ['cell_members', 'SELECT count(*)::int AS n FROM cell_members'],
    ['participants_with_cell', 'SELECT count(*)::int AS n FROM participants WHERE cell_id IS NOT NULL'],
  ] as const) { out[k] = ((await q(sql))[0] as { n: number }).n; }
  return out;
}

async function scenario(archPhone: string, archPassword: string): Promise<void> {
  const direction = (await q('SELECT id FROM directions ORDER BY created_at LIMIT 1'))[0]?.id as string | undefined;
  if (!direction) { fail('0. есть направление (seed-base)', null); return; }

  // ── Подготовка ───────────────────────────────────────────────────────
  const login = await api(null, 'POST', '/auth/login', { phone: archPhone, password: archPassword });
  if (login.status !== 200) { fail('0. вход архитектора', login); return; }
  const archToken = login.data.access_token as string;
  const archId = login.data.participant.id as string;

  let taskId = '';
  for (let i = 0; i < 40 && !taskId; i++) {
    const ext = `СМР-2098-${String(1 + (Math.random() * 12 | 0)).padStart(2, '0')}-${String(1 + (Math.random() * 28 | 0)).padStart(2, '0')}-${String(Math.random() * 1000 | 0).padStart(3, '0')}`;
    try {
      taskId = (await q(`INSERT INTO tasks (external_id, direction_id, description, priority)
        VALUES ($1, $2, $3, (enum_range(NULL::priority_enum))[1]) RETURNING id`, [ext, direction, MARKER]))[0].id as string;
    } catch { /* занятый external_id */ }
  }
  if (!taskId) { fail('0. тестовая задача создана', 'не удалось подобрать external_id'); return; }

  const names = ['council', 'coord', 'w1', 'w2', 'w3', 'outsider', 'coord2'] as const;
  const P: Record<string, { id: string; externalId: string }> = {};
  for (let i = 0; i < names.length; i++) {
    const name = `${MARKER}-${i}`;
    const existing = (await q('SELECT id, external_id FROM participants WHERE name = $1 AND deleted_at IS NULL ORDER BY created_at LIMIT 1', [name]))[0];
    if (existing) { P[names[i]!] = { id: existing.id as string, externalId: existing.external_id as string }; continue; }
    for (let t = 0; t < 40; t++) {
      try {
        const salt = `${Date.now().toString(36)}${t}${i}`;
        const ext = `98${String(Math.random() * 1000 | 0).padStart(3, '0')}-1`;
        const row = (await q(
          `INSERT INTO participants (external_id, direction_id, name, phone, phone_hash, password_hash)
           VALUES ($1, $2, $3, $4, $5, 'x') RETURNING id`,
          [ext, direction, name, `+7000055${String(Math.random() * 10000 | 0).padStart(4, '0')}`, `smk-wcapi-${salt}`],
        ))[0];
        P[names[i]!] = { id: row.id as string, externalId: ext };
        break;
      } catch { /* коллизия external_id/phone */ }
    }
  }
  if (Object.keys(P).length < names.length) { fail('0. созданы участники смоука', Object.keys(P)); return; }
  const ids = Object.values(P).map((p) => p.id);

  let windowFound = false;
  for (let k = 0; k < 2000 && !windowFound; k++) {
    BASE_DAYS = 20 * (1 + (Math.random() * 2000 | 0));
    const clash = ((await q(
      `SELECT count(*)::int AS n FROM roster_positions rp
         JOIN roster_versions rv ON rv.id = rp.roster_version_id JOIN shifts s ON s.id = rv.shift_id
        WHERE rp.participant_id = ANY($1::uuid[]) AND s.starts_at >= $2 AND s.starts_at < $3`,
      [ids, `${dayN(-1)}T00:00:00Z`, `${dayN(16)}T00:00:00Z`],
    ))[0] as { n: number }).n;
    windowFound = clash === 0;
  }
  if (!windowFound) { fail('0. найдено свободное окно дат', 'заняты все окна'); return; }

  const tok: Record<string, string> = {};
  for (const [name, p] of Object.entries(P)) {
    tok[name] = (await issueTokens({ sub: p.id, externalId: p.externalId, role: Role.ASSOCIATED, directionId: direction, sessionId: newUUID() })).accessToken;
  }
  // Член совета: роль выдаётся сервисом ролей и снимается в конце.
  try { await assignRole({ participantId: P['council']!.id, role: Role.COUNCIL_MEMBER, directionId: direction, grantedBy: archId }); } catch (e) {
    if (!String(e).includes('уже активна')) { fail('0. роль совета выдана', String(e)); return; }
  }
  grantedCouncil = { participantId: P['council']!.id, by: archId };
  const legacyBefore = await counts();
  pass('0. подготовка: задача, 7 участников, токены, роль совета, свободное окно дат');

  // ── 1. Аутентификация и валидация ────────────────────────────────────
  expectStatus('1a. без токена: чтение смены 401', await api(null, 'GET', `/shifts/${newUUID()}`), 401);
  expectStatus('1b. без токена: создание ячейки 401', await api(null, 'POST', '/work-cells', { task_id: taskId }), 401);
  expectStatus('1c. не-UUID в пути 422', await api(archToken, 'GET', '/shifts/not-a-uuid'), 422);
  expectStatus('1d. лишнее поле в теле 422', await api(archToken, 'POST', '/work-cells', { task_id: taskId, extra: 1 }), 422);

  // ── 2. Запись архитектором ───────────────────────────────────────────
  const cellRes = await api(archToken, 'POST', '/work-cells', { task_id: taskId });
  expectStatus('2a. архитектор создаёт рабочую ячейку 201', cellRes, 201);
  const cell: string = cellRes.data.id;
  const mkShift = (token: string, c: string, day: string, a: string, b: string): Promise<Res> =>
    api(token, 'POST', `/work-cells/${c}/shifts`, { starts_at: at(day, a), ends_at: at(day, b), basis: 'смоук API' });
  expectStatus('2b. время без смещения отвергается 422',
    await api(archToken, 'POST', `/work-cells/${cell}/shifts`, { starts_at: `${dayN(0)}T00:00:00`, ends_at: at(dayN(0), '04:00'), basis: 'x' }), 422);
  const sA = await mkShift(archToken, cell, dayN(0), '00:00', '04:00');
  expectStatus('2c. смена A (00:00–04:00) создана 201', sA, 201);
  const shiftA: string = sA.data.id;
  expectStatus('2d. интервал вне сетки слотов отвергнут 422 (смена обязана занимать слот 00–04, 06–10, 12–16 или 18–22 UTC)', await mkShift(archToken, cell, dayN(0), '03:00', '05:00'), 422);
  expectStatus('2d2. занятый слот той же ячейки 409', await mkShift(archToken, cell, dayN(0), '00:00', '04:00'), 409);
  const sB = await mkShift(archToken, cell, dayN(0), '06:00', '10:00');
  expectStatus('2e. соседний слот B (06:00–10:00) создан 201', sB, 201);
  const shiftB: string = sB.data.id;
  expectStatus('2f. смена C создана 201', await mkShift(archToken, cell, dayN(0), '12:00', '16:00'), 201);
  expectStatus('2g. смена D создана 201 (четвёртая за сутки)', await mkShift(archToken, cell, dayN(0), '18:00', '22:00'), 201);
  expectStatus('2h. пятой смены в сутках нет: интервал вне сетки отвергнут 422', await mkShift(archToken, cell, dayN(0), '22:00', '23:00'), 422);
  expectStatus('2h2. все слоты суток заняты: повтор слота 409 (лимит суток)', await mkShift(archToken, cell, dayN(0), '18:00', '22:00'), 409);
  const sGet = await api(archToken, 'GET', `/shifts/${shiftA}`);
  eq('2i. чтение смены: интервал и статус', [sGet.status, sGet.data.startsAt, sGet.data.status], [200, `${dayN(0)}T00:00:00.000Z`, 'planned']);
  const r1 = await api(archToken, 'GET', `/shifts/${shiftA}/roster`);
  eq('2j. у новой смены версия 1, шесть пустых позиций', [r1.status, r1.data.version, r1.data.positions?.length, r1.data.positions?.every((p: Json) => p.participantId === null)], [200, 1, 6, true]);

  // ── 3. Посторонний: запись и чтение запрещены, отказ пишется в access_log ──
  const deniedBefore = ((await q("SELECT count(*)::int AS n FROM access_log WHERE participant_id = $1 AND resource = 'work_cell' AND granted = false", [P['outsider']!.id]))[0] as { n: number }).n;
  expectStatus('3a. посторонний не создаёт ячейку 403', await api(tok['outsider']!, 'POST', '/work-cells', { task_id: taskId }), 403);
  expectStatus('3b. посторонний не создаёт смену 403', await mkShift(tok['outsider']!, cell, dayN(1), '00:00', '04:00'), 403);
  expectStatus('3c. посторонний не переносит смену 403',
    await api(tok['outsider']!, 'PATCH', `/shifts/${shiftB}`, { starts_at: at(dayN(0), '12:00'), ends_at: at(dayN(0), '16:00'), reason: 'x' }), 403);
  expectStatus('3d. посторонний не отменяет смену 403', await api(tok['outsider']!, 'POST', `/shifts/${shiftB}/cancel`, { reason: 'x' }), 403);
  expectStatus('3e. посторонний не читает смену 403', await api(tok['outsider']!, 'GET', `/shifts/${shiftA}`), 403);
  expectStatus('3f. посторонний не читает ростер 403', await api(tok['outsider']!, 'GET', `/shifts/${shiftA}/roster`), 403);
  expectStatus('3g. посторонний не читает ячейку 403', await api(tok['outsider']!, 'GET', `/work-cells/${cell}`), 403);
  expectStatus('3h. посторонний не меняет состав 403',
    await api(tok['outsider']!, 'POST', `/shifts/${shiftA}/roster/changes`, { expected_version: 1, reason: 'x', changes: [{ position: 'worker_1', participant_id: P['outsider']!.id }] }), 403);
  const deniedAfter = ((await q("SELECT count(*)::int AS n FROM access_log WHERE participant_id = $1 AND resource = 'work_cell' AND granted = false", [P['outsider']!.id]))[0] as { n: number }).n;
  eq('3i. каждый из восьми отказов записан в access_log', deniedAfter - deniedBefore, 8);
  const noChange = await api(archToken, 'GET', `/shifts/${shiftA}/roster`);
  eq('3j. отказы ничего не изменили: ростер по-прежнему версия 1', noChange.data.version, 1);

  // ── 4. Член совета: те же права записи, что у архитектора ───────────────
  const sCouncil = await mkShift(tok['council']!, cell, dayN(1), '00:00', '04:00');
  expectStatus('4a. член совета создаёт смену 201', sCouncil, 201);
  const shiftC: string = sCouncil.data.id;
  expectStatus('4a2. перенос вне сетки отвергнут 422: сдвиг на час невозможен', await api(tok['council']!, 'PATCH', `/shifts/${shiftC}`, { starts_at: at(dayN(1), '01:00'), ends_at: at(dayN(1), '05:00'), reason: 'сдвиг' }), 422);
  const resch = await api(tok['council']!, 'PATCH', `/shifts/${shiftC}`, { starts_at: at(dayN(1), '06:00'), ends_at: at(dayN(1), '10:00'), reason: 'перенос' });
  eq('4b. член совета переносит смену в соседний слот', [resch.status, resch.data.startsAt], [200, `${dayN(1)}T06:00:00.000Z`]);
  const hist = await api(archToken, 'GET', `/shifts/${shiftC}/history`);
  eq('4c. история смены: создана, перенесена', [hist.status, hist.data.data?.map((e: Json) => e.type ?? e.eventType)], [200, ['created', 'rescheduled']]);

  // ── 5. Состав смены: архитектор задаёт первичный состав ────────────────
  const set1 = await api(archToken, 'POST', `/shifts/${shiftA}/roster/changes`, {
    expected_version: 1, reason: 'первичный состав',
    changes: [
      { position: 'coordinator', participant_id: P['coord']!.id },
      { position: 'worker_1', participant_id: P['w1']!.id },
      { position: 'worker_2', participant_id: P['w2']!.id },
    ],
  });
  eq('5a. архитектор задаёт состав: версия 2, не подтверждена', [set1.status, set1.data.version, set1.data.confirmation], [200, 2, null]);
  const v1 = await api(archToken, 'GET', `/shifts/${shiftA}/roster/versions/1`);
  eq('5b. версия 1 неизменна: позиции по-прежнему пусты', [v1.status, v1.data.positions?.every((p: Json) => p.participantId === null)], [200, true]);
  expectStatus('5c. несуществующая версия 404', await api(archToken, 'GET', `/shifts/${shiftA}/roster/versions/9`), 404);
  const h = await api(archToken, 'GET', `/shifts/${shiftA}/roster/history`);
  eq('5d. история ростера: две версии', [h.status, h.data.data?.map((e: Json) => e.version)], [200, [1, 2]]);
  expectStatus('5e. устаревшая expected_version 409',
    await api(archToken, 'POST', `/shifts/${shiftA}/roster/changes`, { expected_version: 1, reason: 'x', changes: [{ position: 'worker_3', participant_id: P['w3']!.id }] }), 409);
  const v2At = h.data.data[1].createdAt as string;
  const asOfOld = await api(archToken, 'GET', `/shifts/${shiftA}/roster/at?at=${encodeURIComponent(new Date(Date.parse(v2At) - 1).toISOString())}`);
  eq('5f. состав на момент до версии 2 это версия 1', [asOfOld.status, asOfOld.data.version, asOfOld.data.asOf?.validUntil !== null], [200, 1, true]);
  const asOfNow = await api(archToken, 'GET', `/shifts/${shiftA}/roster/at?at=${encodeURIComponent(new Date().toISOString())}`);
  eq('5g. состав на сейчас это версия 2', [asOfNow.status, asOfNow.data.version, asOfNow.data.asOf?.validUntil], [200, 2, null]);
  expectStatus('5h. состав до создания смены 404',
    await api(archToken, 'GET', `/shifts/${shiftA}/roster/at?at=${encodeURIComponent('2000-01-01T00:00:00Z')}`), 404);
  const cov = await api(archToken, 'GET', `/shifts/${shiftA}/roster/plan-coverage`);
  eq('5i. справка о покрытии плана доступна (только описание)', cov.status, 200);

  // ── 6. Чтение участниками ростера ────────────────────────────────────
  expectStatus('6a. координатор читает смену 200', await api(tok['coord']!, 'GET', `/shifts/${shiftA}`), 200);
  expectStatus('6b. рабочий читает ростер 200', await api(tok['w1']!, 'GET', `/shifts/${shiftA}/roster`), 200);
  expectStatus('6c. участник читает свою ячейку 200', await api(tok['w1']!, 'GET', `/work-cells/${cell}`), 200);
  expectStatus('6d. не входящий в ростер (w3) не читает смену 403', await api(tok['w3']!, 'GET', `/shifts/${shiftA}`), 403);
  const mine = await api(tok['w1']!, 'GET', `/work-cells/${cell}/shifts`);
  eq('6e. участник видит в ячейке только смены своих ростеров', [mine.status, mine.data.data?.map((s: Json) => s.id)], [200, [shiftA]]);
  const all = await api(archToken, 'GET', `/work-cells/${cell}/shifts`);
  eq('6f. архитектор видит все пять смен ячейки', [all.status, all.data.data?.length], [200, 5]);

  // ── 7. Подтверждение: только координатор версии ──────────────────────
  expectStatus('7a. рабочий не подтверждает 403', await api(tok['w1']!, 'POST', `/shifts/${shiftA}/roster/versions/2/confirm`), 403);
  expectStatus('7b. посторонний не подтверждает 403', await api(tok['outsider']!, 'POST', `/shifts/${shiftA}/roster/versions/2/confirm`), 403);
  expectStatus('7c. даже архитектор не подтверждает за координатора 403', await api(archToken, 'POST', `/shifts/${shiftA}/roster/versions/2/confirm`), 403);
  const conf = await api(tok['coord']!, 'POST', `/shifts/${shiftA}/roster/versions/2/confirm`);
  eq('7d. координатор подтверждает версию 2', [conf.status, conf.data.confirmation?.confirmedBy], [200, P['coord']!.id]);
  const conf2 = await api(tok['coord']!, 'POST', `/shifts/${shiftA}/roster/versions/2/confirm`);
  eq('7e. повторное подтверждение безопасно: то же подтверждение', [conf2.status, conf2.data.confirmation?.id], [200, conf.data.confirmation?.id]);

  // ── 8. Координатор: замена и поиск состава (болезнь, ЧП) ────────────────
  const c3 = await api(tok['coord']!, 'POST', `/shifts/${shiftA}/roster/changes`, {
    expected_version: 2, reason: 'нужен третий рабочий', changes: [{ position: 'worker_3', participant_id: P['w3']!.id }] });
  eq('8a. координатор вводит рабочего: версия 3, снова не подтверждена', [c3.status, c3.data.version, c3.data.confirmation], [200, 3, null]);
  const sick = await api(tok['coord']!, 'POST', `/shifts/${shiftA}/roster/changes`, {
    expected_version: 3, reason: 'болезнь', changes: [{ position: 'worker_1', participant_id: null, vacancy_reason: 'болен' }] });
  eq('8b. координатор снимает заболевшего с причиной: версия 4, место свободно',
    [sick.status, sick.data.version, sick.data.positions?.find((p: Json) => p.positionKey === 'worker_1')?.vacancyReason, sick.data.summary?.vacantPositions?.includes('worker_1')],
    [200, 4, 'болен', true]);
  expectStatus('8c. координатор не меняет позицию координатора 403',
    await api(tok['coord']!, 'POST', `/shifts/${shiftA}/roster/changes`, { expected_version: 4, reason: 'x', changes: [{ position: 'coordinator', participant_id: P['coord2']!.id }] }), 403, 'coordinator_position_requires_admin');
  expectStatus('8d. координатор не передаёт позицию координатора вместе с рабочими 403',
    await api(tok['coord']!, 'POST', `/shifts/${shiftA}/roster/changes`, { expected_version: 4, reason: 'x', changes: [{ position: 'worker_4', participant_id: P['w1']!.id }, { position: 'coordinator', participant_id: null }] }), 403);
  expectStatus('8e. рабочий не меняет состав 403',
    await api(tok['w2']!, 'POST', `/shifts/${shiftA}/roster/changes`, { expected_version: 4, reason: 'x', changes: [{ position: 'worker_4', participant_id: P['w1']!.id }] }), 403, 'not_authorized');
  expectStatus('8f. координатор с устаревшей expected_version 409',
    await api(tok['coord']!, 'POST', `/shifts/${shiftA}/roster/changes`, { expected_version: 2, reason: 'x', changes: [{ position: 'worker_4', participant_id: P['w1']!.id }] }), 409);
  const noop = await api(tok['coord']!, 'POST', `/shifts/${shiftA}/roster/changes`, {
    expected_version: 4, reason: 'повтор', changes: [{ position: 'worker_3', participant_id: P['w3']!.id }] });
  eq('8g. изменение без эффекта версию не создаёт (повтор безопасен)', [noop.status, noop.data.version], [200, 4]);

  // Архитектор заменяет координатора; бывший координатор теряет право менять состав.
  const swap = await api(archToken, 'POST', `/shifts/${shiftA}/roster/changes`, {
    expected_version: 4, reason: 'замена координатора', changes: [{ position: 'coordinator', participant_id: P['coord2']!.id }] });
  eq('8h. архитектор заменяет координатора: версия 5', [swap.status, swap.data.version], [200, 5]);
  expectStatus('8i. бывший координатор не меняет состав (не координатор версии 5) 403',
    await api(tok['coord']!, 'POST', `/shifts/${shiftA}/roster/changes`, { expected_version: 5, reason: 'x', changes: [{ position: 'worker_4', participant_id: P['w1']!.id }] }), 403);
  expectStatus('8j. бывший координатор с версией 4, где он ещё координатор: право есть, ядро отвергает устаревшую версию 409',
    await api(tok['coord']!, 'POST', `/shifts/${shiftA}/roster/changes`, { expected_version: 4, reason: 'x', changes: [{ position: 'worker_4', participant_id: P['w1']!.id }] }), 409);
  expectStatus('8k. бывший координатор по-прежнему читает смену (стоял в прежних версиях) 200', await api(tok['coord']!, 'GET', `/shifts/${shiftA}`), 200);
  const c6 = await api(tok['coord2']!, 'POST', `/shifts/${shiftA}/roster/changes`, {
    expected_version: 5, reason: 'новый координатор вернул w1', changes: [{ position: 'worker_1', participant_id: P['w1']!.id }] });
  eq('8l. новый координатор меняет состав: версия 6', [c6.status, c6.data.version], [200, 6]);
  const confOld = await api(tok['coord']!, 'POST', `/shifts/${shiftA}/roster/versions/6/confirm`);
  expectStatus('8m. бывший координатор не подтверждает версию 6 403', confOld, 403);

  // ── 9. Один участник в двух пересекающихся сменах ────────────────────
  const cell2Res = await api(archToken, 'POST', '/work-cells', { task_id: taskId });
  const cell2: string = cell2Res.data.id;
  const sOverlap = await mkShift(archToken, cell2, dayN(0), '00:00', '04:00');
  expectStatus('9a. смена другой ячейки в том же слоте, что и A, создана 201', sOverlap, 201);
  expectStatus('9b. участник смены A не ставится в пересекающуюся смену 409',
    await api(archToken, 'POST', `/shifts/${sOverlap.data.id}/roster/changes`, { expected_version: 1, reason: 'x', changes: [{ position: 'worker_1', participant_id: P['w2']!.id }] }), 409);

  // ── 9c. Список ячеек задачи ──────────────────────────────────────────
  const listAdmin = await api(archToken, 'GET', `/work-cells?task_id=${taskId}`);
  eq('9c-1. архитектор видит обе ячейки задачи по порядку создания', [listAdmin.status, listAdmin.data.data?.map((c: Json) => c.id)], [200, [cell, cell2]]);
  const listMember = await api(tok['w2']!, 'GET', `/work-cells?task_id=${taskId}`);
  eq('9c-2. участник видит только ячейку, где стоял в ростере', [listMember.status, listMember.data.data?.map((c: Json) => c.id)], [200, [cell]]);
  const listOutsider = await api(tok['outsider']!, 'GET', `/work-cells?task_id=${taskId}`);
  eq('9c-3. посторонний получает пустой список', [listOutsider.status, listOutsider.data.data], [200, []]);
  expectStatus('9c-4. без токена 401', await api(null, 'GET', `/work-cells?task_id=${taskId}`), 401);
  expectStatus('9c-5. без task_id 422', await api(archToken, 'GET', '/work-cells'), 422);
  expectStatus('9c-6. task_id не UUID 422', await api(archToken, 'GET', '/work-cells?task_id=zzz'), 422);
  const listNone = await api(archToken, 'GET', `/work-cells?task_id=${newUUID()}`);
  eq('9c-7. у неизвестной задачи пустой список', [listNone.status, listNone.data.data], [200, []]);

  // ── 10. Личные назначения ────────────────────────────────────────────
  const win = `from=${encodeURIComponent(at(dayN(-1), '00:00'))}&to=${encodeURIComponent(at(dayN(3), '00:00'))}`;
  const as1 = await api(tok['coord2']!, 'GET', `/me/assignments?${win}`);
  eq('10a. назначения нового координатора: смена A, позиция coordinator', [as1.status, as1.data.data?.map((a: Json) => [a.shiftId, a.positionKey])], [200, [[shiftA, 'coordinator']]]);
  const as2 = await api(tok['coord']!, 'GET', `/me/assignments?${win}`);
  eq('10b. у снятого координатора назначений нет (учитывается только текущая версия)', [as2.status, as2.data.data], [200, []]);
  const as3 = await api(tok['outsider']!, 'GET', `/me/assignments?${win}`);
  eq('10c. у постороннего назначений нет', [as3.status, as3.data.data], [200, []]);
  expectStatus('10d. без токена назначения 401', await api(null, 'GET', '/me/assignments'), 401);

  // ── 11. Отмена смены и её последствия ────────────────────────────────
  const canc = await api(tok['council']!, 'POST', `/shifts/${shiftB}/cancel`, { reason: 'смена не нужна' });
  eq('11a. член совета отменяет смену B', [canc.status, canc.data.status], [200, 'cancelled']);
  const canc2 = await api(tok['council']!, 'POST', `/shifts/${shiftB}/cancel`, { reason: 'повтор' });
  eq('11b. повторная отмена безопасна', [canc2.status, canc2.data.status], [200, 'cancelled']);
  expectStatus('11c. отменённую смену не переносят 409',
    await api(archToken, 'PATCH', `/shifts/${shiftB}`, { starts_at: at(dayN(0), '12:00'), ends_at: at(dayN(0), '16:00'), reason: 'x' }), 409);
  expectStatus('11d. состав отменённой смены не меняют (даже архитектор) 409',
    await api(archToken, 'POST', `/shifts/${shiftB}/roster/changes`, { expected_version: 1, reason: 'x', changes: [{ position: 'worker_1', participant_id: P['w1']!.id }] }), 409);
  const listNoCancelled = await api(archToken, 'GET', `/work-cells/${cell}/shifts`);
  const listCancelled = await api(archToken, 'GET', `/work-cells/${cell}/shifts?include_cancelled=true`);
  eq('11e. список по умолчанию без отменённых, с include_cancelled — со всеми', [listNoCancelled.data.data?.length, listCancelled.data.data?.length], [4, 5]);

  // ── 12. Отзыв роли действует сразу, без ожидания истечения токена ─────────
  await revokeRole(P['council']!.id, Role.COUNCIL_MEMBER, 'смоук: проверка отзыва', archId);
  expectStatus('12a. после отзыва роли совета запись 403 (токен ещё действителен)', await mkShift(tok['council']!, cell, dayN(2), '00:00', '04:00'), 403);
  expectStatus('12b. после отзыва роли совета чтение чужой смены 403', await api(tok['council']!, 'GET', `/shifts/${shiftA}`), 403);

  // ── 13. Прежняя модель ячеек не тронута ──────────────────────────────
  eq('13. прежние cells, cell_members, participants.cell_id не изменились', await counts(), legacyBefore);

}

async function main(): Promise<void> {
  refuseProduction('test-work-cell-api.ts');
  const phone = process.argv[2] ?? process.env['TEST_ARCHITECT_PHONE'];
  const password = process.argv[3] ?? process.env['TEST_ARCHITECT_PASS'];
  if (!phone || !password) { console.error('Usage: pnpm tsx scripts/test-work-cell-api.ts <phone> <password>'); process.exit(1); }
  try {
    await scenario(phone, password);
  } catch (e) {
    fail('сценарий завершился исключением', String(e instanceof Error ? e.stack : e));
  } finally {
    // Best-effort: если роль совета ещё активна (сценарий упал раньше), снимаем её.
    if (grantedCouncil) {
      try { await revokeRole(grantedCouncil.participantId, Role.COUNCIL_MEMBER, 'смоук: уборка', grantedCouncil.by); } catch { /* роль уже снята */ }
    }
    console.log(`\nOK: ${failed} failed`);
    await gracefulShutdown();
  }
  process.exit(failed === 0 ? 0 : 1);
}

void main();
