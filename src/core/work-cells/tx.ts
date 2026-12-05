// Кандидат ID: C.0.04.18 (закрепить в реестре на этапе 7 плана фазы 2).
//
// Общие помощники транзакций и чтения для сервисов рабочих ячеек (смены, ростер).
// Все операции принимают необязательный ctx.client: тогда они работают внутри уже
// открытой транзакции вызывающего (смоуки откатывают её); иначе каждая операция
// выполняется в собственной транзакции. Ошибки БД миграций 077 и 078 переводятся
// в ConflictError с машинной причиной.

import type { PoolClient, QueryResultRow } from 'pg';

import { query, transaction } from '../../lib/db.js';
import { NotFoundError } from '../errors.js';

import { mapShiftDbError } from './shift-rules.js';

export interface WorkCellCtx {
  client?: PoolClient;
}

export type Run = <T extends QueryResultRow>(sql: string, params?: unknown[]) => Promise<T[]>;

export function runner(client?: PoolClient): Run {
  if (client) {
    return async <T extends QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> =>
      (await client.query<T>(sql, params)).rows;
  }
  return async <T extends QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> =>
    query<T>(sql, params);
}

/** Выполняет операцию в транзакции вызывающего (ctx.client) либо в своей. Ошибки БД переводятся в ConflictError. */
export async function inTransaction<T>(ctx: WorkCellCtx | undefined, fn: (run: Run) => Promise<T>): Promise<T> {
  try {
    if (ctx?.client) {
      return await fn(runner(ctx.client));
    }
    return await transaction(async (client) => fn(runner(client)));
  } catch (e) {
    throw mapShiftDbError(e);
  }
}

export async function requireParticipant(run: Run, id: string, field: string): Promise<void> {
  const rows = await run<{ id: string }>(
    'SELECT id FROM participants WHERE id = $1 AND deleted_at IS NULL', [id],
  );
  if (rows.length === 0) {
    throw new NotFoundError(`Participant (${field})`, id);
  }
}
