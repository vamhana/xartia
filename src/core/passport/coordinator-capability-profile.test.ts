import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ValidationError } from '../errors.js';

import {
  CAPABILITY_GROUPS,
  collectScopeAtomIds,
  computeCoordinatorCapabilityProfile,
  type CapabilityAtomSource,
  type CapabilityProfileInput,
  type CapabilityScope,
  type XskLinkProvenance,
} from './coordinator-capability-profile.js';
import { evaluatePermitGap, type PermitGapRow } from './permit-gap.js';
import { evaluateRequiredAtom, type EvaluatorState } from './requirement-evaluator.js';
import type { Dimension, DimensionApplicability, FreshnessPolicy, RequiredAtom } from './types.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const FRESH_AT = new Date('2026-01-15T00:00:00.000Z'); // P12M → до 2027-01-15
const STALE_AT = new Date('2024-01-15T00:00:00.000Z'); // P12M → истекло 2025-01-15

const P12M = { content_change_rate: 'medium', practice_review_policy: 'P12M' } as FreshnessPolicy;
const ALL_APPLICABLE: DimensionApplicability = {
  U: { state: 'applicable' },
  X: { state: 'applicable' },
  D: { state: 'applicable' },
  P: { state: 'applicable' },
  E: { state: 'applicable' },
};

const A_SUBJECT = 'CYB.ATOM.0001';
const A_COORD = 'CYB.ATOM.0002';
const A_OTK = 'CYB.ATOM.0003';

function atom(atomId: string, over: Partial<CapabilityAtomSource> = {}): CapabilityAtomSource {
  return {
    atom_id: atomId,
    status: 'approved',
    version: '0.1.0',
    assessment_criteria: { status: 'approved', U: 'u', X: 'x', D: 'd', P: 'p', E: 'e' },
    dimension_applicability: ALL_APPLICABLE,
    freshness_policy: P12M,
    ...over,
  };
}

type StateRow = [string, Dimension, number | null, string, (Date | null)?];
function states(rows: StateRow[]): Map<string, Map<Dimension, EvaluatorState>> {
  const out = new Map<string, Map<Dimension, EvaluatorState>>();
  for (const [atomId, dimension, level, status, at] of rows) {
    const m = out.get(atomId) ?? new Map<Dimension, EvaluatorState>();
    m.set(dimension, { dimension, level, status, assessedAt: at === undefined ? FRESH_AT : at });
    out.set(atomId, m);
  }
  return out;
}

const req = (atomId: string, minP = 5): RequiredAtom => ({ atom_id: atomId, role: 'executor', min: { P: minP } });
const active = (permit_id: string): PermitGapRow => ({ permit_id, status: 'active', valid_until: null, permit_valid_until: null });

const FULL_SCOPE: CapabilityScope = {
  zoneId: 'zone-1',
  requirements: { subject: [req(A_SUBJECT)], coordination: [req(A_COORD)], otk: [req(A_OTK)] },
  permitIds: ['PERMIT-1'],
  directionDecisionRefs: ['DEC-1'],
};

/** Профиль, который должен быть ready: всё утверждено, покрыто, свежо. */
function readyInput(over: Partial<CapabilityProfileInput> = {}): CapabilityProfileInput {
  return {
    scope: FULL_SCOPE,
    participantId: 'p-1',
    atoms: new Map([A_SUBJECT, A_COORD, A_OTK].map((id) => [id, atom(id)])),
    states: states([
      [A_SUBJECT, 'P', 7, 'confirmed'],
      [A_COORD, 'P', 7, 'confirmed'],
      [A_OTK, 'P', 7, 'confirmed'],
    ]),
    permitRows: [{ ...active('PERMIT-1') }],
    now: NOW,
    ...over,
  };
}

describe('computeCoordinatorCapabilityProfile: ready', () => {
  it('is ready only when all three sets are declared and covered, permits are valid and a direction decision is recorded', () => {
    const p = computeCoordinatorCapabilityProfile(readyInput());
    expect(p.status).toBe('ready');
    expect(p.gaps).toEqual([]);
    expect(p.reviewItems).toEqual([]);
    for (const g of CAPABILITY_GROUPS) {
      expect(p.coverage[g]).toEqual({ declared: true, required: 1, covered: 1 });
    }
    expect(p.zoneId).toBe('zone-1');
    expect(p.participantId).toBe('p-1');
    expect(p.computedAt).toBe(NOW.toISOString());
  });

  it('never enables automatic assignment', () => {
    expect(computeCoordinatorCapabilityProfile(readyInput()).assignmentEnabled).toBe(false);
  });
});

describe('unknown is never coverage: an undeclared requirement set', () => {
  it.each([
    ['absent', undefined],
    ['null', null],
    ['empty', []],
  ])('reports a %s coordination set as missing_atom_requirement, not as covered', (_name, value) => {
    const scope: CapabilityScope = { ...FULL_SCOPE, requirements: { ...FULL_SCOPE.requirements, coordination: value } };
    const p = computeCoordinatorCapabilityProfile(readyInput({ scope }));
    expect(p.status).toBe('needs_review');
    expect(p.reviewItems).toEqual([{ code: 'missing_atom_requirement', group: 'coordination' }]);
    expect(p.coverage.coordination).toEqual({ declared: false, required: 0, covered: 0 });
    // остальные наборы по-прежнему считаются
    expect(p.coverage.subject.covered).toBe(1);
    expect(p.coverage.otk.covered).toBe(1);
  });

  it('is needs_review, never ready, when only subject atoms are declared (the real pilot catalog)', () => {
    const scope: CapabilityScope = { ...FULL_SCOPE, requirements: { subject: [req(A_SUBJECT)] } };
    const p = computeCoordinatorCapabilityProfile(readyInput({ scope }));
    expect(p.status).toBe('needs_review');
    expect(p.reviewItems.map((r) => `${r.code}:${r.group}`)).toEqual([
      'missing_atom_requirement:coordination',
      'missing_atom_requirement:otk',
    ]);
  });

  it('reports every undeclared set when nothing is declared', () => {
    const scope: CapabilityScope = { zoneId: 'z', requirements: {}, directionDecisionRefs: ['DEC-1'] };
    const p = computeCoordinatorCapabilityProfile(readyInput({ scope }));
    expect(p.status).toBe('needs_review');
    expect(p.reviewItems.filter((r) => r.code === 'missing_atom_requirement')).toHaveLength(3);
  });
});

describe('unknown is never coverage: the direction decision', () => {
  it.each([
    ['absent', undefined],
    ['empty', []],
  ])('is needs_review when the direction decision refs are %s', (_name, refs) => {
    const scope: CapabilityScope = { ...FULL_SCOPE, directionDecisionRefs: refs };
    const p = computeCoordinatorCapabilityProfile(readyInput({ scope }));
    expect(p.status).toBe('needs_review');
    expect(p.reviewItems).toEqual([{ code: 'direction_decision_not_recorded' }]);
  });

  it('records the given decision refs (sorted) in the sources', () => {
    const scope: CapabilityScope = { ...FULL_SCOPE, directionDecisionRefs: ['DEC-9', 'DEC-2'] };
    expect(computeCoordinatorCapabilityProfile(readyInput({ scope })).sources.directionDecisionRefs)
      .toEqual(['DEC-2', 'DEC-9']);
  });
});

describe('requirement-side problems are needs_review (humans decide), with the evaluator gap attached', () => {
  const cases: Array<[string, Partial<CapabilityAtomSource>, string]> = [
    ['candidate atom', { status: 'candidate' }, 'atom_not_approved'],
    ['draft atom', { status: 'draft' }, 'atom_not_approved'],
    ['atom under review', { status: 'in_review' }, 'atom_not_approved'],
    ['unapproved criteria', { assessment_criteria: { status: 'draft', P: 'p' } as never }, 'criteria_not_approved'],
    ['undetermined applicability', { dimension_applicability: {} }, 'applicability_undetermined'],
  ];

  it.each(cases)('treats %s as requirement_not_ready/%s', (_name, over, reason) => {
    const atoms = new Map([[A_SUBJECT, atom(A_SUBJECT, over)], [A_COORD, atom(A_COORD)], [A_OTK, atom(A_OTK)]]);
    const p = computeCoordinatorCapabilityProfile(readyInput({ atoms }));
    expect(p.status).toBe('needs_review');
    expect(p.reviewItems).toHaveLength(1);
    expect(p.reviewItems[0]).toMatchObject({ code: 'requirement_not_ready', group: 'subject', atomId: A_SUBJECT });
    expect(p.reviewItems[0]?.gap?.reason).toBe(reason);
    expect(p.gaps).toEqual([]);
    expect(p.coverage.subject).toEqual({ declared: true, required: 1, covered: 0 });
  });

  it('treats an atom missing from the catalog as requirement_not_ready/atom_not_found', () => {
    const atoms = new Map([[A_COORD, atom(A_COORD)], [A_OTK, atom(A_OTK)]]);
    const p = computeCoordinatorCapabilityProfile(readyInput({ atoms }));
    expect(p.status).toBe('needs_review');
    expect(p.reviewItems[0]?.gap?.reason).toBe('atom_not_found');
    expect(p.sources.atoms.find((a) => a.atomId === A_SUBJECT))
      .toEqual({ atomId: A_SUBJECT, version: null, atomStatus: null, criteriaStatus: null });
  });
});

describe('participant coverage gaps are has_gaps (approved sources, not enough evidence)', () => {
  it('reports a level below the minimum', () => {
    const p = computeCoordinatorCapabilityProfile(readyInput({
      states: states([[A_SUBJECT, 'P', 3, 'confirmed'], [A_COORD, 'P', 7, 'confirmed'], [A_OTK, 'P', 7, 'confirmed']]),
    }));
    expect(p.status).toBe('has_gaps');
    expect(p.gaps).toHaveLength(1);
    expect(p.gaps[0]).toMatchObject({ group: 'subject' });
    expect(p.gaps[0]?.gap.dimensionReasons).toEqual({ P: 'below_minimum' });
    expect(p.coverage.subject.covered).toBe(0);
  });

  it('reports a dimension that was never assessed', () => {
    const p = computeCoordinatorCapabilityProfile(readyInput({
      states: states([[A_COORD, 'P', 7, 'confirmed'], [A_OTK, 'P', 7, 'confirmed']]),
    }));
    expect(p.status).toBe('has_gaps');
    expect(p.gaps[0]?.gap.dimensionReasons).toEqual({ P: 'not_assessed' });
  });

  it.each(['disputed', 'expired', 'pending'])('does not accept a level in status "%s" as coverage', (status) => {
    const p = computeCoordinatorCapabilityProfile(readyInput({
      states: states([[A_OTK, 'P', 9, status], [A_SUBJECT, 'P', 7, 'confirmed'], [A_COORD, 'P', 7, 'confirmed']]),
    }));
    expect(p.status).toBe('has_gaps');
    expect(p.gaps[0]).toMatchObject({ group: 'otk' });
  });

  it('does not count stale or unverified evidence as coverage', () => {
    for (const at of [STALE_AT, null]) {
      const p = computeCoordinatorCapabilityProfile(readyInput({
        states: states([[A_SUBJECT, 'P', 9, 'confirmed', at], [A_COORD, 'P', 7, 'confirmed'], [A_OTK, 'P', 7, 'confirmed']]),
      }));
      expect(p.status).toBe('has_gaps');
      expect(p.gaps[0]?.gap.reason).toBe('stale_or_unverified');
    }
  });

  it('reports an absent, expired or revoked Permit under the permit group', () => {
    const missing = computeCoordinatorCapabilityProfile(readyInput({ permitRows: [] }));
    expect(missing.status).toBe('has_gaps');
    expect(missing.gaps).toEqual([{ group: 'permit', gap: expect.objectContaining({ permitId: 'PERMIT-1', permitStatus: 'absent' }) }]);

    const expired = computeCoordinatorCapabilityProfile(readyInput({
      permitRows: [{ ...active('PERMIT-1'), valid_until: new Date('2026-05-31T00:00:00.000Z') }],
    }));
    expect(expired.gaps[0]?.gap.permitStatus).toBe('expired');

    const revoked = computeCoordinatorCapabilityProfile(readyInput({
      permitRows: [{ ...active('PERMIT-1'), status: 'revoked' }],
    }));
    expect(revoked.gaps[0]?.gap.permitStatus).toBe('revoked');
  });

  it('does not require permits when none are listed', () => {
    const scope: CapabilityScope = { ...FULL_SCOPE, permitIds: [] };
    expect(computeCoordinatorCapabilityProfile(readyInput({ scope, permitRows: [] })).status).toBe('ready');
  });
});

describe('precedence: needs_review over has_gaps, gaps are still listed', () => {
  it('keeps participant gaps visible next to a review item', () => {
    const scope: CapabilityScope = { ...FULL_SCOPE, directionDecisionRefs: [] };
    const p = computeCoordinatorCapabilityProfile(readyInput({
      scope,
      states: states([[A_SUBJECT, 'P', 1, 'confirmed'], [A_COORD, 'P', 7, 'confirmed'], [A_OTK, 'P', 7, 'confirmed']]),
    }));
    expect(p.status).toBe('needs_review');
    expect(p.reviewItems.map((r) => r.code)).toEqual(['direction_decision_not_recorded']);
    expect(p.gaps).toHaveLength(1);
  });
});

describe('one eligibility contract (§16.2): the profile adds no passport rules of its own', () => {
  it('returns exactly the evaluator gap for every coverage gap, per group', () => {
    const atoms = new Map([A_SUBJECT, A_COORD, A_OTK].map((id) => [id, atom(id)]));
    const st = states([[A_SUBJECT, 'P', 2, 'confirmed'], [A_COORD, 'P', 6, 'provisional', STALE_AT]]);
    const p = computeCoordinatorCapabilityProfile(readyInput({ atoms, states: st }));
    const expected = [
      { group: 'subject', gap: evaluateRequiredAtom(req(A_SUBJECT), atoms.get(A_SUBJECT), st.get(A_SUBJECT), NOW) },
      { group: 'coordination', gap: evaluateRequiredAtom(req(A_COORD), atoms.get(A_COORD), st.get(A_COORD), NOW) },
      { group: 'otk', gap: evaluateRequiredAtom(req(A_OTK), atoms.get(A_OTK), st.get(A_OTK), NOW) },
    ];
    expect(p.gaps).toEqual(expected);
  });

  it('returns exactly the permit gap of evaluatePermitGap', () => {
    const rows: PermitGapRow[] = [{ ...active('PERMIT-1'), status: 'revoked' }];
    const p = computeCoordinatorCapabilityProfile(readyInput({ permitRows: rows }));
    expect(p.gaps).toEqual([{ group: 'permit', gap: evaluatePermitGap(['PERMIT-1'], rows, NOW.getTime()) }]);
  });

  it('evaluates the same atom separately in each set', () => {
    const scope: CapabilityScope = {
      ...FULL_SCOPE,
      requirements: { subject: [req(A_SUBJECT, 5)], coordination: [req(A_SUBJECT, 8)], otk: [req(A_OTK)] },
    };
    const p = computeCoordinatorCapabilityProfile(readyInput({ scope }));
    expect(p.status).toBe('has_gaps');
    expect(p.coverage.subject.covered).toBe(1);
    expect(p.coverage.coordination.covered).toBe(0);
    expect(p.gaps).toHaveLength(1);
    expect(p.gaps[0]).toMatchObject({ group: 'coordination' });
  });
});

describe('sources record provenance without influencing the result', () => {
  const link = (linkId: string, atomId: string): XskLinkProvenance => ({
    linkId, atomId, atomVersion: '0.1.0', xskSkillId: 'XSK-000001', xskCatalogVersion: '0.9.1', relationType: 'overlaps',
  });

  it('records atom versions, passport facts and permit ids deterministically', () => {
    const p = computeCoordinatorCapabilityProfile(readyInput());
    expect(p.sources.atoms).toEqual([A_SUBJECT, A_COORD, A_OTK].map((atomId) => (
      { atomId, version: '0.1.0', atomStatus: 'approved', criteriaStatus: 'approved' }
    )));
    expect(p.sources.passportFacts).toEqual([A_SUBJECT, A_COORD, A_OTK].map((atomId) => (
      { atomId, dimension: 'P', level: 7, status: 'confirmed', assessedAt: FRESH_AT.toISOString() }
    )));
    expect(p.sources.permitIds).toEqual(['PERMIT-1']);
  });

  it('records only the dimensions that a requirement asks for', () => {
    const scope: CapabilityScope = {
      ...FULL_SCOPE,
      requirements: { ...FULL_SCOPE.requirements, subject: [{ atom_id: A_SUBJECT, role: 'executor', min: { P: 5, E: 3 } }] },
    };
    const st = states([
      [A_SUBJECT, 'P', 7, 'confirmed'], [A_SUBJECT, 'E', 4, 'confirmed'], [A_SUBJECT, 'U', 9, 'confirmed'],
      [A_COORD, 'P', 7, 'confirmed'], [A_OTK, 'P', 7, 'confirmed'],
    ]);
    const facts = computeCoordinatorCapabilityProfile(readyInput({ scope, states: st })).sources.passportFacts;
    expect(facts.filter((f) => f.atomId === A_SUBJECT).map((f) => f.dimension)).toEqual(['P', 'E']);
  });

  it('records an unassessed dimension as an explicit null fact', () => {
    const p = computeCoordinatorCapabilityProfile(readyInput({ states: new Map() }));
    expect(p.sources.passportFacts[0]).toEqual({ atomId: A_SUBJECT, dimension: 'P', level: null, status: null, assessedAt: null });
  });

  it('lists XSK link provenance sorted by link id', () => {
    const xskLinks = new Map([[A_SUBJECT, [link('b', A_SUBJECT), link('a', A_SUBJECT)]], [A_OTK, [link('c', A_OTK)]]]);
    const p = computeCoordinatorCapabilityProfile(readyInput({ xskLinks }));
    expect(p.sources.xskLinks.map((l) => l.linkId)).toEqual(['a', 'b', 'c']);
  });

  it('is not influenced by XSK links: status, gaps and review items are identical with and without them', () => {
    const everyLink = new Map([A_SUBJECT, A_COORD, A_OTK].map((id) => [id, [link(`l-${id}`, id)]] as const));
    const scenarios: Array<Partial<CapabilityProfileInput>> = [
      {},
      { states: new Map() },
      { permitRows: [] },
      { atoms: new Map([[A_SUBJECT, atom(A_SUBJECT, { status: 'candidate' })], [A_COORD, atom(A_COORD)], [A_OTK, atom(A_OTK)]]) },
      { scope: { ...FULL_SCOPE, requirements: { subject: [req(A_SUBJECT)] }, directionDecisionRefs: [] } },
    ];
    for (const over of scenarios) {
      const without = computeCoordinatorCapabilityProfile(readyInput(over));
      const withLinks = computeCoordinatorCapabilityProfile(readyInput({ ...over, xskLinks: everyLink }));
      const strip = (p: typeof without): unknown => ({ ...p, sources: { ...p.sources, xskLinks: [] } });
      expect(strip(withLinks)).toEqual(strip(without));
      expect(withLinks.sources.xskLinks.length).toBeGreaterThan(0);
    }
  });

  it('does not mutate its input', () => {
    const input = readyInput();
    const before = JSON.stringify({ scope: input.scope, atoms: [...input.atoms], permitRows: input.permitRows });
    computeCoordinatorCapabilityProfile(input);
    expect(JSON.stringify({ scope: input.scope, atoms: [...input.atoms], permitRows: input.permitRows })).toBe(before);
  });
});

describe('collectScopeAtomIds', () => {
  it('returns each atom once, sorted, across all sets', () => {
    const scope: CapabilityScope = {
      zoneId: 'z',
      requirements: { subject: [req(A_OTK), req(A_SUBJECT)], coordination: [req(A_SUBJECT)], otk: null },
    };
    expect(collectScopeAtomIds(scope)).toEqual([A_SUBJECT, A_OTK]);
  });
});

describe('input validation (a malformed scope is an error, never silently "covered")', () => {
  const run = (scope: CapabilityScope): unknown => computeCoordinatorCapabilityProfile(readyInput({ scope }));
  const withSubject = (r: unknown): CapabilityScope => ({
    ...FULL_SCOPE,
    requirements: { ...FULL_SCOPE.requirements, subject: [r as RequiredAtom] },
  });

  it('rejects an empty zone id', () => {
    expect(() => run({ ...FULL_SCOPE, zoneId: '  ' })).toThrowError(ValidationError);
  });

  it.each([
    ['null item', null],
    ['bad atom id', { atom_id: 'ATOM-1', role: 'executor', min: { P: 5 } }],
    ['unknown role', { atom_id: A_SUBJECT, role: 'boss', min: { P: 5 } }],
    ['inherited role name', { atom_id: A_SUBJECT, role: 'constructor', min: { P: 5 } }],
    ['missing min', { atom_id: A_SUBJECT, role: 'executor' }],
    ['array min', { atom_id: A_SUBJECT, role: 'executor', min: [5] }],
    ['empty min', { atom_id: A_SUBJECT, role: 'executor', min: {} }],
    ['unknown dimension', { atom_id: A_SUBJECT, role: 'executor', min: { Z: 5 } }],
    ['level above 9', { atom_id: A_SUBJECT, role: 'executor', min: { P: 10 } }],
    ['negative level', { atom_id: A_SUBJECT, role: 'executor', min: { P: -1 } }],
    ['fractional level', { atom_id: A_SUBJECT, role: 'executor', min: { P: 4.5 } }],
    ['string level', { atom_id: A_SUBJECT, role: 'executor', min: { P: '5' } }],
  ])('rejects a requirement with %s', (_name, bad) => {
    expect(() => run(withSubject(bad))).toThrowError(ValidationError);
  });

  it('rejects a duplicate atom inside one set', () => {
    const scope: CapabilityScope = { ...FULL_SCOPE, requirements: { ...FULL_SCOPE.requirements, subject: [req(A_SUBJECT), req(A_SUBJECT, 6)] } };
    expect(() => run(scope)).toThrowError(ValidationError);
  });

  it('rejects blank permit ids and blank decision refs', () => {
    expect(() => run({ ...FULL_SCOPE, permitIds: [' '] })).toThrowError(ValidationError);
    expect(() => run({ ...FULL_SCOPE, directionDecisionRefs: [''] })).toThrowError(ValidationError);
  });
});

describe('one eligibility contract and one data path (§16.2): matchTask and the profile share the code', () => {
  const read = (name: string): string => readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), 'utf8');
  const code = (name: string): string => read(name).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

  it('evaluates requirements and permits with the same functions as matching.ts', () => {
    for (const file of ['matching.ts', 'coordinator-capability-profile.ts']) {
      expect(code(file), file).toContain('evaluateRequiredAtom(');
      expect(code(file), file).toContain('evaluatePermitGap(');
    }
  });

  it('loads atoms, states and permits through eligibility-data.ts in both matching.ts and the loader', () => {
    for (const file of ['matching.ts', 'coordinator-capability-profile-loader.ts']) {
      const c = code(file);
      expect(c, file).toContain("from './eligibility-data.js'");
      for (const fn of ['loadEvaluatorAtoms', 'loadParticipantStates']) {
        expect(c, `${file}: ${fn}`).toContain(fn);
      }
    }
    expect(code('matching.ts')).toContain('loadParticipantPermitRows');
    expect(code('coordinator-capability-profile-loader.ts')).toContain('loadParticipantPermitRows');
  });

  it('keeps the pure core free of the database and of its own SQL', () => {
    const c = code('coordinator-capability-profile.ts');
    expect(c).not.toMatch(/lib\/db|from 'pg'|\bSELECT\b|\bINSERT\b|\bUPDATE\b|\bDELETE\b/);
  });

  it('has no SQL of its own in the loader (all reads go through the shared readers)', () => {
    expect(code('coordinator-capability-profile-loader.ts')).not.toMatch(/\bSELECT\b|\bFROM\s+[a-z_]+\s+(WHERE|JOIN)\b|lib\/db/);
  });
});
