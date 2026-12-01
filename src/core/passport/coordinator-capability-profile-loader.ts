// Кандидат ID: C.1.17.02 (загрузчик профиля; закрепить в реестре на этапе 8).
//
// Загрузка данных для CoordinatorCapabilityProfile. Только чтение: ни одного
// INSERT/UPDATE/DELETE, профиль нигде не сохраняется и допуска не даёт.
//
// Это ЕДИНСТВЕННЫЙ файл вне crosswalk-модулей, которому разрешено обращаться
// к crosswalk XSK↔атом, и только через listEffectiveLinksForAtom (действующие
// утверждённые связи). Связи идут исключительно в sources.xskLinks как запись
// происхождения и на статус и gaps не влияют (закреплено тестами). Правила
// допуска остаются в coordinator-capability-profile.ts, requirement-evaluator.ts
// и permit-gap.ts.
//
// Профиль считается на момент вызова и не является постоянным: новая оценка,
// смена применимости, freshness, критериев или Permit требует пересчёта.
//
// Журнал доступа к чужому паспорту здесь НЕ ведётся: у сервиса пока нет
// точки входа. Будущий потребитель (API Фазы 3) обязан фиксировать доступ
// так же, как matchTask (recordAccess).

import { NotFoundError } from '../errors.js';

import {
  computeCoordinatorCapabilityProfile,
  collectScopeAtomIds,
  type CapabilityAtomSource,
  type CapabilityScope,
  type CoordinatorCapabilityProfile,
  type XskLinkProvenance,
} from './coordinator-capability-profile.js';
import {
  loadAtomVersions,
  loadEvaluatorAtoms,
  loadParticipantPermitRows,
  loadParticipantStates,
  participantExists,
  type EligibilityDataCtx,
} from './eligibility-data.js';
import { listEffectiveLinksForAtom } from './xsk-crosswalk.js';

export type CapabilityProfileCtx = EligibilityDataCtx;

export async function buildCoordinatorCapabilityProfile(
  scope: CapabilityScope,
  participantId: string,
  ctx?: CapabilityProfileCtx,
): Promise<CoordinatorCapabilityProfile> {
  if (!(await participantExists(participantId, ctx))) {
    throw new NotFoundError('Participant', participantId);
  }

  const atomIds = collectScopeAtomIds(scope);
  const permitIds = [...(scope.permitIds ?? [])];

  const atomRows = atomIds.length > 0 ? await loadEvaluatorAtoms(atomIds, ctx) : [];
  const versions = atomIds.length > 0 ? await loadAtomVersions(atomIds, ctx) : new Map<string, string>();
  const atoms = new Map<string, CapabilityAtomSource>();
  for (const a of atomRows) {
    atoms.set(a.atom_id, { ...a, version: versions.get(a.atom_id) ?? '' });
  }

  const states = atomIds.length > 0
    ? await loadParticipantStates(participantId, atomIds, ctx)
    : new Map();
  const permitRows = permitIds.length > 0
    ? await loadParticipantPermitRows(participantId, permitIds, ctx)
    : [];

  // Только происхождение: на статус профиля связи не влияют.
  const xskLinks = new Map<string, XskLinkProvenance[]>();
  for (const atomId of atomIds) {
    const links = await listEffectiveLinksForAtom(atomId, ctx);
    xskLinks.set(atomId, links.map((l) => ({
      linkId: l.id,
      atomId: l.atomId,
      atomVersion: l.atomVersion,
      xskSkillId: l.xskSkillId,
      xskCatalogVersion: l.xskCatalogVersion,
      relationType: l.relationType,
    })));
  }

  return computeCoordinatorCapabilityProfile({
    scope,
    participantId,
    atoms,
    states,
    permitRows,
    xskLinks,
    now: new Date(),
  });
}
