// Фаза 3, этап 4б — Smoke по HTTP: API предложений и решений по зонам, боевой gate по умолчанию,
// теневая проверка ростера. Следы остаются (мандаты, решения, смены неизменяемы); перезапускаем.
// Запуск: pnpm tsx scripts/test-coordinator-api.ts "$ARCHITECT_PHONE" "$ARCHITECT_PASSWORD" (нужен API).
// Кандидат ID: I.9.09.65 (закрепить в реестре на этапе 7 плана Фазы 3).

import 'dotenv/config';

import { flush } from '../src/core/audit.js';
import { isCellCoordinatorOrArchitect } from '../src/core/cells/service.js';
import { createCoordinatorAssignment } from '../src/core/mandates/coordinator-assignments.js';
import { acceptCoordinatorMandate, proposeCoordinatorMandate } from '../src/core/mandates/coordinator-mandate.js';
import { Role } from '../src/core/roles.js';
import { changeRoster, getCurrentRoster } from '../src/core/work-cells/roster.js';
import { createShift, createWorkCell } from '../src/core/work-cells/service.js';
import { query } from '../src/lib/db.js';
import { newUUID } from '../src/lib/id.js';
import { gracefulShutdown } from '../src/lib/shutdown.js';
import { issueTokens } from '../src/security/jwt.js';

import { refuseProduction } from './lib/refuse-production.js';
import { insertSmokeParticipant } from './lib/smoke-participant.js';

const BASE = process.env['API_URL'] ?? 'http://localhost:3000';
const RUN = Date.now().toString(36);
let failed = 0;
function eq(label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { console.log(`PASS  ${label}`); return; }
  failed++;
  console.log(`FAIL  ${label}  ${JSON.stringify({ actual, expected })}`);
}
interface Res { status: number; data: any }
async function api(token: string | null, path: string, body?: unknown): Promise<Res> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) { headers['Authorization'] = `Bearer ${token}`; }
  const res = await fetch(`${BASE}${path}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
  const text = await res.text();
  try { return { status: res.status, data: JSON.parse(text) }; } catch { return { status: res.status, data: text }; }
}
const q = async (sql: string, p: unknown[] = []): Promise<any[]> => query(sql, p);

async function participant(label: string, direction: string): Promise<{ id: string; token: string }> {
  const { id, externalId: ext } = await insertSmokeParticipant(direction, `smoke-capi-${RUN}-${label}`);
  const { accessToken } = await issueTokens({ sub: id, externalId: ext, role: Role.ASSOCIATED, directionId: direction, sessionId: newUUID() });
  return { id, token: accessToken };
}

async function scenario(phone: string, password: string): Promise<void> {
  const login = await fetch(`${BASE}/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone, password }),
  });
  const session = (await login.json()) as { access_token: string; participant: { id: string } };
  const arch = { id: session.participant.id, token: session.access_token };
  const dir = (await q(`SELECT id, zone_exclusive FROM directions WHERE status = 'active' AND jsonb_array_length(zone_exclusive) > 0 ORDER BY number LIMIT 1`))[0];
  const direction = dir.id as string;
  const holder = await participant('holder', direction);
  const outsider = await participant('outsider', direction);
  const plain = await participant('plain', direction);

  const taskId = (await q(
    `INSERT INTO tasks (external_id, direction_id, description, priority)
     VALUES ($1, $2, 'smoke-capi', (enum_range(NULL::priority_enum))[1]) RETURNING id`,
    [`СМР-2097-${String(1 + Math.floor(Math.random() * 12)).padStart(2, '0')}-${String(1 + Math.floor(Math.random() * 28)).padStart(2, '0')}-${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`, direction],
  ))[0].id as string;
  const cell = await createWorkCell(arch.id, { taskId });

  const zoneId = `smoke-capi-${RUN}`;
  const decision = {
    direction_id: direction, zone_id: zoneId, competence_kind: 'exclusive', zone_topics: [dir.zone_exclusive[0]],
    title: 'Смоук', document_ref: 'smoke', requirements: {},
  };
  eq('1a. решение без токена: 401', (await api(null, '/direction-decisions', decision)).status, 401);
  eq('1b. решение постороннего: 403', (await api(outsider.token, '/direction-decisions', decision)).status, 403);
  eq('1c. смежная компетенция: 422', (await api(arch.token, '/direction-decisions', { ...decision, competence_kind: 'adjacent' })).status, 422);
  eq('1d. решение архитектора: 201', (await api(arch.token, '/direction-decisions', decision)).status, 201);

  const listed = await fetch(`${BASE}/direction-decisions?direction_id=${direction}`, { headers: { Authorization: `Bearer ${outsider.token}` } });
  const zones = ((await listed.json()) as { data: Array<{ zoneId: string }> }).data.filter((d) => d.zoneId === zoneId);
  eq('1e. чтение зон направления: 200, одна запись на зону', [listed.status, zones.length], [200, 1]);

  const scope = { version: 1, directionId: direction, zoneId, cells: { legacyCellIds: [], workCellIds: [cell.id] } };
  const offer = { holder_id: holder.id, scope, offer_expires_at: new Date(Date.now() + 86_400_000).toISOString() };
  eq('2a. предложение без токена: 401', (await api(null, '/coordinator-offers', offer)).status, 401);
  eq('2b. предложение постороннего: 403', (await api(outsider.token, '/coordinator-offers', offer)).status, 403);
  const refused = await api(arch.token, '/coordinator-offers', offer);
  eq('2c. боевой gate по умолчанию: 409, needs_review', [refused.status, refused.data?.details?.eligibility?.status], [409, 'needs_review']);
  eq('2d. доступ к паспорту записан и при отказе', (await q(
    `SELECT count(*)::int AS n FROM passport_access_log WHERE participant_id = $1 AND viewer_id = $2 AND reason = 'coordinator_eligibility'`,
    [holder.id, arch.id]))[0].n, 1);

  // Открытое предложение для HTTP-принятия и отказа создаётся ядром с подменённой проверкой.
  const open = await proposeCoordinatorMandate(
    { holderId: holder.id, scope, offerExpiresAt: offer.offer_expires_at }, arch.id,
    { gate: { evaluate: (r) => Promise.resolve({ status: 'eligible', reasons: [], evaluatedAt: r.at.toISOString(), snapshot: { gate: 'smoke' } }) } },
  );
  eq('3a. принять чужое предложение: 403', (await api(outsider.token, `/coordinator-offers/${open.id}/accept`)).status, 403);
  const accept = await api(holder.token, `/coordinator-offers/${open.id}/accept`);
  eq('3b. принятие заново проверяется боевым gate: 409', [accept.status, accept.data?.details?.reason], [409, 'coordinator_not_eligible']);
  const declined = await api(holder.token, `/coordinator-offers/${open.id}/decline`, { reason: 'smoke' });
  eq('3c. отказ адресата: 200, revoked', [declined.status, declined.data?.status], [200, 'revoked']);

  // Назначения по HTTP: права и боевая проверка.
  const gate = { evaluate: (r: { at: Date }) => Promise.resolve({ status: 'eligible' as const, reasons: [], evaluatedAt: r.at.toISOString(), snapshot: { gate: 'smoke' } }) };
  const cellId = newUUID();
  await q('INSERT INTO cells (id, level, number, direction_id) VALUES ($1, 0, $2, $3)', [cellId, `c${RUN}`.slice(0, 16), direction]);
  const offered = await proposeCoordinatorMandate(
    { holderId: holder.id, scope: { ...scope, cells: { legacyCellIds: [cellId], workCellIds: [cell.id] } }, offerExpiresAt: offer.offer_expires_at }, arch.id, { gate });
  const mandate = await acceptCoordinatorMandate(offered.id, holder.id, { gate });
  // Часы от начала следующих суток UTC: смены занимают только фиксированные слоты.
  const soon = (h: number): string => new Date(Date.parse(new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)) + h * 3_600_000).toISOString();
  const near = await createShift(arch.id, { workCellId: cell.id, startsAt: soon(54), endsAt: soon(58), basis: 'smoke' });
  const duty = { mandate_id: mandate.id, shift_id: near.id, kind: 'shift_preparation', starts_at: soon(46), ends_at: soon(47), reason: 'smoke' };
  eq('5a. назначение посторонним: 403', (await api(outsider.token, '/coordinator-assignments', duty)).status, 403);
  const own = await api(holder.token, '/coordinator-assignments', duty);
  eq('5b. держатель, боевая проверка: 409', [own.status, own.data?.details?.reason], [409, 'coordinator_not_eligible']);
  const made = await createCoordinatorAssignment({
    mandateId: mandate.id, shiftId: near.id, kind: 'shift_preparation', startsAt: duty.starts_at, endsAt: duty.ends_at, reason: 'smoke',
  }, arch.id, { gate });
  const range = `from=${encodeURIComponent(soon(40))}&to=${encodeURIComponent(soon(60))}`;
  const read = async (token: string, extra = ''): Promise<Res> => {
    const res = await fetch(`${BASE}/coordinator-obligations?${range}${extra}`, { headers: { Authorization: `Bearer ${token}` } });
    return { status: res.status, data: await res.json() };
  };
  eq('5c. свои обязанности видны', (await read(holder.token)).data?.data?.map((d: { kind: string }) => d.kind), ['shift_preparation']);
  eq('5d. чужие постороннему: 403', (await read(outsider.token, `&participant_id=${holder.id}`)).status, 403);
  eq('5e. отмена посторонним: 403', (await api(outsider.token, `/coordinator-assignments/${made.id}/cancel`, { reason: 'x' })).status, 403);
  eq('5f. отмена держателем: 200', (await api(holder.token, `/coordinator-assignments/${made.id}/cancel`, { reason: 'x' })).status, 200);

  // Старая метка role_in_cell: решение прежнее, расхождение пишется в журнал.
  const mismatches = async (who: string): Promise<number> => {
    await flush();
    return (await q(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'cells.coordinator.shadow_mismatch' AND entity_id = $1 AND actor_id = $2`, [cellId, who]))[0].n;
  };
  eq('6a. мандат без метки: прав по-прежнему нет', await isCellCoordinatorOrArchitect(cellId, holder.id), false);
  eq('6b. расхождение записано', await mismatches(holder.id), 1);
  eq('6c. ни метки, ни мандата: записи нет', [await isCellCoordinatorOrArchitect(cellId, outsider.id), await mismatches(outsider.id)], [false, 0]);

  // Теневой режим: назначение проходит, результат в журнале.
  const day = new Date(Date.parse('2097-01-01T00:00:00Z') + (Date.now() % 20000) * 86_400_000).toISOString().slice(0, 10);
  const shift = await createShift(arch.id, { workCellId: cell.id, startsAt: `${day}T06:00:00Z`, endsAt: `${day}T10:00:00Z`, basis: 'smoke' });
  const before = await getCurrentRoster(shift.id);
  const after = await changeRoster(arch.id, shift.id, {
    expectedVersion: before.version, reason: 'smoke',
    changes: [{ position: 'coordinator', participantId: plain.id }],
  });
  eq('4a. назначение координатора не блокируется', after.positions.find((p) => p.positionKey === 'coordinator')?.participantId, plain.id);
  await flush();
  const log = await q(`SELECT new_value FROM audit_log WHERE action = 'rosters.coordinator.shadow_check' AND entity_id = $1`, [after.id]);
  eq('4b. в журнале: запрет сработал бы', [log.length, log[0]?.new_value?.would_allow, log[0]?.new_value?.reasons], [1, false, ['no_active_coordinator_mandate']]);
  const again = await changeRoster(arch.id, shift.id, {
    expectedVersion: after.version, reason: 'smoke worker',
    changes: [{ position: 'worker_1', participantId: outsider.id }],
  });
  await flush();
  eq('4c. без смены координатора записи нет', (await q(
    `SELECT count(*)::int AS n FROM audit_log WHERE action = 'rosters.coordinator.shadow_check' AND entity_id = $1`, [again.id]))[0].n, 0);
}

async function main(): Promise<void> {
  refuseProduction('test-coordinator-api.ts');
  const [phone, password] = process.argv.slice(2);
  if (!phone || !password) { throw new Error('нужны телефон и пароль архитектора'); }
  await scenario(phone, password);
}

main()
  .then(() => { console.log(failed === 0 ? '\nOK: 0 failed' : `\n${failed} failed`); })
  .catch((e) => { failed++; console.error(e); })
  .finally(async () => { await gracefulShutdown(); process.exit(failed === 0 ? 0 : 1); });
