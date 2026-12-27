// Кандидат ID: I.9.09.67 (закрепить в реестре на этапе 7 плана Фазы 3).
// Тестовый участник для смоуков: внешний номер и телефон случайны, при совпадении берутся другие.

import { query } from '../../src/lib/db.js';

export async function insertSmokeParticipant(directionId: string, name: string): Promise<{ id: string; externalId: string }> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const externalId = `9${String(Math.floor(Math.random() * 10000)).padStart(4, '0')}-1`;
    const phone = `+7000${String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0')}`;
    try {
      const rows = await query<{ id: string }>(
        `INSERT INTO participants (external_id, direction_id, name, phone, phone_hash, password_hash)
         VALUES ($1, $2, $3, $4, $5, 'x') RETURNING id`,
        [externalId, directionId, name, phone, `smk-${name}-${attempt}`],
      );
      return { id: rows[0]?.id as string, externalId };
    } catch (e) {
      if (!(e instanceof Error) || !e.message.includes('duplicate key')) { throw e; }
    }
  }
  throw new Error('не удалось подобрать свободный номер тестового участника');
}
