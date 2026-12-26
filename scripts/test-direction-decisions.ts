// Фаза 3, этап 4а — Smoke: решения о требованиях в ЗПО (миграция 083) и настоящая проверка пригодности.
// Прямой DB-скрипт. Все записи делаются внутри одной транзакции там, где это возможно; записи решений
// неизменяемы и остаются в БД (зоны «smoke-dd-<запуск>»), поэтому скрипт перезапускаем без очистки.
// Запуск: pnpm tsx scripts/test-direction-decisions.ts (миграции до 083, seed-base, Redis).
// Кандидат ID: I.9.09.64 (закрепить в реестре на этапе 7 плана Фазы 3).

import 'dotenv/config';

import { ForbiddenError, ValidationError } from '../src/core/errors.js';
import { coordinatorEligibilityGate } from '../src/core/mandates/coordinator-eligibility.js';
import { recordDirectionDecision, type DirectionDecisionInput } from '../src/core/mandates/direction-decisions.js';
import { query, transaction } from '../src/lib/db.js';
import { newUUID } from '../src/lib/id.js';
import { gracefulShutdown } from '../src/lib/shutdown.js';

import { refuseProduction } from './lib/refuse-production.js';

const RUN = Date.now().toString(36);
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown): void {
  if (ok) { console.log(`PASS  ${label}`); return; }
  failed++;
  console.log(`FAIL  ${label}  ${JSON.stringify(detail)}`);
}
async function errorOf(p: Promise<unknown>): Promise<unknown> {
  try { await p; return null; } catch (e) { return e; }
}
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function main(): Promise<void> {
  refuseProduction('test-direction-decisions.ts');
  const architect = (await query<{ id: string }>(
    `SELECT id FROM participants WHERE external_id = 'А00001-1'`,
  ))[0]?.id;
  const direction = (await query<{ id: string; zone_exclusive: string[] }>(
    `SELECT id, zone_exclusive FROM directions WHERE status = 'active' AND jsonb_array_length(zone_exclusive) > 0 ORDER BY number LIMIT 1`,
  ))[0];
  if (!architect || !direction) { throw new Error('нужны архитектор и направление с ЗПО (seed-base)'); }
  // Свежий участник без ролей и мандатов (остаётся в БД, как и в прочих смоуках).
  const outsider = (await query<{ id: string }>(
    `INSERT INTO participants (external_id, direction_id, name, phone, phone_hash, password_hash)
     VALUES ($1, $2, $3, $4, $5, 'x') RETURNING id`,
    [`97${String(Date.now() % 1000).padStart(3, '0')}-1`, direction.id, `smoke-dd-${RUN}`,
      `+700055${String(Date.now() % 100000).padStart(5, '0')}`, `smk-dd-${RUN}`],
  ))[0]?.id as string;
  const topic = direction.zone_exclusive[0] as string;
  const zoneId = `smoke-dd-${RUN}`;
  const input: DirectionDecisionInput = {
    directionId: direction.id, zoneId, competenceKind: 'exclusive', zoneTopics: [topic],
    title: 'Смоук: требования зоны', documentRef: 'smoke', requirements: {},
  };

  const denied = await errorOf(recordDirectionDecision(input, outsider));
  check('посторонний не вносит решение', denied instanceof ForbiddenError, message(denied));
  const foreign = await errorOf(recordDirectionDecision({ ...input, zoneTopics: ['чужая тема'] }, architect));
  check('тема вне ЗПО отклонена', foreign instanceof ValidationError, message(foreign));

  // Временный совет этого направления: его действующий член вправе внести решение.
  const council = (await query<{ id: string }>(
    `INSERT INTO councils (direction_id, type)
     VALUES ($1, (enum_range(NULL::council_type_enum))[1]) RETURNING id`,
    [direction.id],
  ))[0]?.id as string;
  try {
    await query('INSERT INTO council_members (council_id, participant_id) VALUES ($1, $2)', [council, outsider]);
    const byCouncil = await errorOf(recordDirectionDecision({ ...input, zoneId: `${zoneId}-council` }, outsider));
    check('член совета направления вносит решение', byCouncil === null, message(byCouncil));
    await query(`UPDATE council_members SET valid_from = now() - interval '2 days', valid_to = now() - interval '1 day' WHERE council_id = $1`, [council]);
    const expired = await errorOf(recordDirectionDecision({ ...input, zoneId: `${zoneId}-council` }, outsider));
    check('после окончания срока в совете запись запрещена', expired instanceof ForbiddenError, message(expired));
  } finally {
    await query('DELETE FROM councils WHERE id = $1', [council]);
  }

  const v1 = await recordDirectionDecision(input, architect);
  const v2 = await recordDirectionDecision({ ...input, title: 'Смоук: версия 2' }, architect);
  check('первая версия', v1.version === 1 && v1.supersedesId === null, v1);
  check('вторая версия ссылается на первую', v2.version === 2 && v2.supersedesId === v1.id, v2);

  const parallel = await Promise.allSettled([1, 2, 3, 4].map(() => recordDirectionDecision(input, architect)));
  const versions = parallel.flatMap((r) => (r.status === 'fulfilled' ? [r.value.version] : [])).sort();
  check('параллельные записи получают версии подряд', JSON.stringify(versions) === '[3,4,5,6]', versions);

  for (const [label, sql] of [
    ['UPDATE запрещён', `UPDATE direction_decisions SET title = 'x' WHERE id = '${v1.id}'`],
    ['DELETE запрещён', `DELETE FROM direction_decisions WHERE id = '${v1.id}'`],
    ['TRUNCATE запрещён', 'TRUNCATE direction_decisions'],
  ] as const) {
    const e = await errorOf(query(sql));
    check(label, message(e).includes('direction_decisions_append_only'), message(e));
  }
  const raw = await errorOf(query(
    `INSERT INTO direction_decisions (direction_id, zone_id, version, competence_kind, zone_topics, title, document_ref, requirements, decided_by)
     VALUES ($1, $2, 1, 'exclusive', '["чужая тема"]', 't', 'd', '{}', $3)`,
    [direction.id, `${zoneId}-raw`, architect],
  ));
  check('прямой SQL не присваивает чужую ЗПО', message(raw).includes('direction_decision_outside_zpo'), message(raw));

  const cellId = newUUID();
  await transaction(async (client) => {
    // Откатываемая часть: ячейка и план дня не остаются в БД.
    await client.query('SAVEPOINT smoke');
    await client.query(
      `INSERT INTO cells (id, level, number, direction_id) VALUES ($1, 0, $2, $3)`, [cellId, `s${RUN}`.slice(0, 16), direction.id],
    );
    const request = {
      participantId: outsider, at: new Date(), client,
      scope: { version: 1 as const, directionId: direction.id, zoneId, cells: { legacyCellIds: [cellId], workCellIds: [] } },
    };
    const bare = await coordinatorEligibilityGate.evaluate(request);
    const codes = bare.reasons.map((r) => r.code);
    check('пустые требования и нет плана: needs_review', bare.status === 'needs_review'
      && codes.includes('missing_atom_requirement') && codes.includes('availability_unknown'), bare);
    check('снимок ссылается на последнюю версию', (bare.snapshot['decision'] as { version: number }).version === 6, bare.snapshot);

    await client.query(
      `INSERT INTO participant_day_plans (id, participant_id, date, timezone, available_minutes)
       VALUES ($1, $2, $3::date, 'UTC', 60) ON CONFLICT DO NOTHING`,
      [newUUID(), outsider, new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)],
    );
    const planned = await coordinatorEligibilityGate.evaluate(request);
    check('план дня делает доступность известной', !planned.reasons.some((r) => r.code === 'availability_unknown'), planned.reasons);

    const wrong = await coordinatorEligibilityGate.evaluate({
      ...request, scope: { ...request.scope, zoneId: `${zoneId}-none`, cells: { legacyCellIds: [newUUID()], workCellIds: [newUUID()] } },
    });
    const wrongCodes = wrong.reasons.map((r) => r.code);
    check('неизвестные зона и ячейки: scope_mismatch', wrong.status === 'scope_mismatch'
      && ['zone_decision_not_found', 'legacy_cell_outside_scope', 'work_cell_outside_scope'].every((c) => wrongCodes.includes(c)), wrong);
    await client.query('ROLLBACK TO SAVEPOINT smoke');
  });
}

main()
  .then(() => { console.log(failed === 0 ? '\nOK: 0 failed' : `\n${failed} failed`); })
  .catch((e) => { failed++; console.error(e); })
  .finally(async () => { await gracefulShutdown(); process.exit(failed === 0 ? 0 : 1); });
