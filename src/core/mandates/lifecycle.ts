// Фаза 3, этап 3 — общие помощники жизненного цикла мандата: блокировка держателя, единые проверки
// допуска, запись неизменяемой истории (mandate_events, миграция 082).
// Используются сервисом мандатов (service.ts) и предложением мандата Coordinator (coordinator-mandate.ts).
// Кандидат ID: C.0.05.03 (закрепить в реестре на этапе 7 плана Фазы 3).

import type { PoolClient } from 'pg';

import { ConflictError, CooldownError } from '../errors.js';
import type { UUID } from '../types.js';

import { hasConflict, validateTerm } from './entity.js';

/** Типы событий истории мандата (совпадают с CHECK в миграции 082; тест сверяет списки). */
export const MANDATE_EVENT_TYPES = [
  'created', 'proposed', 'accepted', 'declined', 'lapsed', 'expired', 'revoked', 'rotated',
] as const;
export type MandateEventType = (typeof MANDATE_EVENT_TYPES)[number];

/** Функция мандата Coordinator, независимо от регистра и пробелов. */
export function isCoordinatorFunction(fn: string): boolean {
  return fn.trim().toUpperCase() === 'COORDINATOR';
}

/**
 * Блокировка на время транзакции: все выдачи, принятия и ротации одного держателя выполняются
 * строго по очереди. Проверки (конфликты, лимит сроков, cooldown) и вставка без неё гонялись:
 * воспроизведено в preflight Фазы 3, 5–8 активных мандатов при maxTerms = 1.
 * Ключ берётся по держателю, а не по паре (держатель, функция), потому что конфликты ролей
 * связывают разные функции одного держателя.
 */
export async function lockMandateHolder(client: PoolClient, holderId: UUID): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`mandate-holder:${holderId}`]);
}

/**
 * Допуск держателя к функции по общим правилам: конфликты ролей, лимит одновременно активных
 * сроков, cooldown ротации. Вызывается под блокировкой держателя (lockMandateHolder).
 */
export async function assertCanHold(client: PoolClient, holderId: UUID, fn: string): Promise<void> {
  const active = (await client.query<{ function: string }>(
    `SELECT function FROM mandates WHERE holder_id = $1 AND status = 'active'`,
    [holderId],
  )).rows;
  for (const m of active) {
    if (hasConflict(m.function, fn)) {
      throw new ConflictError(`Конфликт ролей: ${m.function} ↔ ${fn}`, { current_function: m.function });
    }
  }

  const termNumber = active.filter((m) => m.function === fn).length + 1;
  const termCheck = validateTerm(fn, termNumber);
  if (!termCheck.valid) { throw new ConflictError(termCheck.reason ?? 'Неверный срок'); }

  const cooldown = (await client.query<{ valid_to: Date; reason: string }>(
    `SELECT valid_to, reason FROM cooldowns
      WHERE participant_id = $1 AND reason LIKE $2 AND valid_to > now()
      LIMIT 1`,
    [holderId, `rotation:${fn}%`],
  )).rows[0];
  if (cooldown) {
    throw new CooldownError(`Участник в cooldown до ${cooldown.valid_to.toISOString()}`, { reason: cooldown.reason });
  }
}

/** Запись события в историю мандата. Вызывается в той же транзакции, что и изменение статуса. */
export async function recordMandateEvent(
  client: PoolClient,
  event: {
    mandateId: UUID;
    type: MandateEventType;
    /** null: системное действие (например, фоновое истечение). */
    actorId: UUID | null;
    reason?: string | null;
    payload?: Record<string, unknown>;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO mandate_events (mandate_id, event_type, actor_id, reason, payload)
     VALUES ($1, $2, $3, $4, $5)`,
    [event.mandateId, event.type, event.actorId, event.reason ?? null, JSON.stringify(event.payload ?? {})],
  );
}
