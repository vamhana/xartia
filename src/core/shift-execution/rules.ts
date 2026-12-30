// Фаза 5, этап 2 — чистые правила готовности смены (§19.1, решение владельца: строгий gate). Без БД.
// Кандидат ID: C.0.48.01.

export interface Blocker {
  code: string;
  participantId?: string;
  taskId?: string;
  detail?: string;
}

export interface ReadinessFacts {
  shiftStatus: string;
  endsAt: Date;
  now: Date;
  rosterConfirmed: boolean;
  coordinator: {
    participantId: string | null;
    hasMandate: boolean;
    eligibility: string | null;
    hasAssignment: boolean;
  };
  workOrderState: string | null;
  items: Array<{
    taskId: string;
    participantId: string | null;
    /** Позиция исполнителя в ростере; null, если его там нет. */
    inRoster: boolean;
    matching: 'match' | 'partial' | 'no_match' | 'unknown';
    openDependencies: number;
    planConfirmed: boolean;
    planStale: boolean;
  }>;
}

/** Соответствие квалификации: если проверять было нечего, оно не доказано. */
export function matchingVerdict(checkedCount: number, status: 'match' | 'partial' | 'no_match'): 'match' | 'partial' | 'no_match' | 'unknown' {
  return checkedCount === 0 ? 'unknown' : status;
}

/** Неизвестное не считается выполненным: любой пробел это блокер. */
export function readinessBlockers(f: ReadinessFacts): Blocker[] {
  const out: Blocker[] = [];
  if (f.shiftStatus !== 'planned' && f.shiftStatus !== 'paused') { out.push({ code: 'shift_state' }); }
  if (f.now.getTime() >= f.endsAt.getTime()) { out.push({ code: 'shift_interval_over' }); }
  if (!f.rosterConfirmed) { out.push({ code: 'roster_not_confirmed' }); }

  const c = f.coordinator;
  if (c.participantId === null) {
    out.push({ code: 'coordinator_missing' });
  } else {
    const participantId = c.participantId;
    if (!c.hasMandate) { out.push({ code: 'coordinator_mandate_missing', participantId }); }
    else if (c.eligibility !== 'eligible') {
      out.push({ code: 'coordinator_not_eligible', participantId, detail: c.eligibility ?? 'unknown' });
    }
    if (!c.hasAssignment) { out.push({ code: 'coordinator_assignment_missing', participantId }); }
  }

  if (f.workOrderState !== 'accepted') { out.push({ code: 'work_order_not_accepted' }); }
  else if (f.items.length === 0) { out.push({ code: 'work_order_empty' }); }

  for (const i of f.items) {
    const ref = { taskId: i.taskId, ...(i.participantId ? { participantId: i.participantId } : {}) };
    if (i.openDependencies > 0) { out.push({ code: 'dependency_open', ...ref }); }
    if (i.participantId === null) { out.push({ code: 'performer_missing', ...ref }); continue; }
    if (!i.inRoster) { out.push({ code: 'performer_not_in_roster', ...ref }); }
    if (i.matching !== 'match') { out.push({ code: 'matching_not_passed', ...ref, detail: i.matching }); }
    if (!i.planConfirmed) { out.push({ code: 'day_plan_not_confirmed', ...ref }); }
    else if (i.planStale) { out.push({ code: 'day_plan_stale', ...ref }); }
  }
  return out;
}
