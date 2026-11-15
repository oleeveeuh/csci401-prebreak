/**
 * PB-042 contract tests: the provisional release-review bundle that binds
 * the PB-041 audit boundary. These tests pin the fail-closed rules only —
 * identity and hash binding, reviewer slots, the derived escalation rule,
 * and the deterministic bundle identity. Whether the underlying claims,
 * sources, audit findings, and legal judgments are SOUND is PB-038's and
 * PB-041's job, tested there and in the release-gate suites; this file
 * never asserts that any verdict is correct, only that the contract holds.
 */
import { describe, expect, it } from 'vitest';
import {
  AUDIT_ARTIFACT_PATTERN,
  RELEASE_REVIEW_BUNDLE_FORMAT_VERSION,
  REVIEW_ARTIFACT_PATTERN,
  VERIFICATION_ARTIFACT_PATTERN,
  parseReleaseReviewBundle,
  releaseReviewBundleId,
  releaseVerdictFor,
  reviewBundlePasses,
  type ReleaseReviewBundle,
} from '../../src/schemas/release-review.js';

/** A deterministic fake sha256: mixes the WHOLE seed (test fixtures only). */
const sha = (seed: string) => {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) % 16 ** 4;
  }
  return hash.toString(16).padStart(4, '0') + '0'.repeat(60);
};

const hex = (seed: string) => `${sha(seed)}`;

const reference = (kind: 'verification' | 'audit' | 'review', seed: string) => {
  const hash = hex(seed);
  const path =
    kind === 'verification'
      ? `verification/claim-${hash}.json`
      : kind === 'audit'
        ? `audit/audit-${hash}.json`
        : `audit/review-${hash}.json`;
  return { path, sha256: hash };
};

/** A fully valid, passing bundle; every test mutates one thing at a time. */
function validBundle(
  overrides: Partial<ReleaseReviewBundle> & { bundleId?: string } = {},
): ReleaseReviewBundle {
  const base = {
    formatVersion: RELEASE_REVIEW_BUNDLE_FORMAT_VERSION as 'release-review-bundle-1',
    taskId: 'task-review-test',
    requestSha256: hex('request'),
    evidenceStateSha256: hex('state'),
    verificationId: 'claim-verify-0123456789abcdef',
    verification: reference('verification', 'verification'),
    evidenceVerifier: {
      reviewerKind: 'evidence-verifier' as const,
      reviewer: { name: 'fixture-verifier', version: '1' },
      verdict: 'pass' as const,
      budgetLimited: false,
      review: reference('review', 'ev-review'),
      audit: reference('audit', 'audit'),
      rationale: 'no findings',
    },
    legalJudge: {
      reviewerKind: 'legal-judge' as const,
      reviewer: { name: 'fixture-judge', version: '1' },
      verdict: 'pass' as const,
      budgetLimited: false,
      review: reference('review', 'lj-review'),
      audit: reference('audit', 'audit'),
      rationale: 'no findings',
    },
    correctionLoop: 'not-required' as const,
    limitations: [],
    escalation: { pending: false },
  };
  const candidate = { ...base, ...overrides } as ReleaseReviewBundle;
  const withId = {
    ...candidate,
    // Compute the identity unless the test explicitly asserts a wrong one.
    bundleId: overrides.bundleId ?? releaseReviewBundleId(candidate),
  };
  return withId as ReleaseReviewBundle;
}

describe('release review bundle (PB-042 provisional PB-041 boundary)', () => {
  it('accepts the supplied valid example and derives a passing release verdict', () => {
    const bundle = validBundle();
    const parsed = parseReleaseReviewBundle(JSON.parse(JSON.stringify(bundle)));
    expect(parsed).toEqual(bundle);
    expect(reviewBundlePasses(parsed)).toBe(true);
    expect(releaseVerdictFor(parsed)).toEqual({ verdict: 'pass', issues: [] });
  });

  it('rejects unknown properties and wrong format versions', () => {
    expect(() =>
      parseReleaseReviewBundle({ ...JSON.parse(JSON.stringify(validBundle())), extra: 1 }),
    ).toThrow();
    expect(() =>
      parseReleaseReviewBundle({
        ...JSON.parse(JSON.stringify(validBundle())),
        formatVersion: 'release-review-bundle-2',
      }),
    ).toThrow();
    expect(() =>
      parseReleaseReviewBundle({
        ...JSON.parse(JSON.stringify(validBundle())),
        overallVerdict: 'pass',
      }),
    ).toThrow();
  });

  it('rejects an asserted bundleId that is not the deterministic identity', () => {
    const bundle = validBundle({ bundleId: 'release-review-not-the-id' });
    expect(() => parseReleaseReviewBundle(bundle)).toThrow(/bundleId/);
  });

  it('binds the bundleId to every decision input: change one, change the id', () => {
    const base = validBundle();
    const mutations: Array<() => ReleaseReviewBundle> = [
      () => validBundle({ taskId: 'task-review-other' }),
      () => validBundle({ requestSha256: hex('other-request') }),
      () => validBundle({ evidenceStateSha256: hex('other-state') }),
      () => validBundle({ verificationId: 'claim-verify-fedcba9876543210' }),
      () =>
        validBundle({
          evidenceVerifier: {
            ...validBundle().evidenceVerifier,
            verdict: 'redo',
            rationale: 'a finding',
          },
          correctionLoop: 'open',
        }),
      () =>
        validBundle({
          legalJudge: { ...validBundle().legalJudge, budgetLimited: true, rationale: 'budget' },
          correctionLoop: 'complete',
        }),
      () => validBundle({ correctionLoop: 'complete' }),
      () => validBundle({ limitations: ['one limitation'] }),
    ];
    const ids = new Set<string>([base.bundleId]);
    for (const mutate of mutations) {
      const bundle = mutate();
      expect(bundle.bundleId).not.toBe(base.bundleId);
      expect(parseReleaseReviewBundle(bundle).bundleId).toBe(bundle.bundleId);
      ids.add(bundle.bundleId);
    }
    expect(ids.size).toBe(mutations.length + 1);
  });

  it('rejects a reference whose path hash differs from its recorded sha256', () => {
    const bundle = validBundle();
    bundle.evidenceVerifier.review = {
      path: `audit/review-${hex('other')}.json`,
      sha256: hex('ev-review'),
    };
    bundle.bundleId = releaseReviewBundleId(bundle);
    expect(() => parseReleaseReviewBundle(bundle)).toThrow(/path hash does not match/);
  });

  it('applies the same path/sha binding to the top-level verification reference', () => {
    // Regression: the binding table once resolved the verification entry
    // through a nested holder that does not exist, silently skipping this
    // reference's path/sha agreement check.
    const bundle = validBundle();
    bundle.verification = {
      path: `verification/claim-${hex('path-names-this')}.json`,
      sha256: hex('sha-records-that'),
    };
    bundle.bundleId = releaseReviewBundleId(bundle);
    expect(() => parseReleaseReviewBundle(bundle)).toThrow(/path hash does not match/);
  });

  it('checks every reference pair for path/sha agreement, not just one', () => {
    for (const mutate of [
      (bundle: ReleaseReviewBundle) => {
        bundle.evidenceVerifier.audit = {
          path: `audit/audit-${hex('audit-a')}.json`,
          sha256: hex('audit-b'),
        };
      },
      (bundle: ReleaseReviewBundle) => {
        bundle.legalJudge.review = {
          path: `audit/review-${hex('review-a')}.json`,
          sha256: hex('review-b'),
        };
      },
      (bundle: ReleaseReviewBundle) => {
        bundle.legalJudge.audit = {
          path: `audit/audit-${hex('audit-c')}.json`,
          sha256: hex('audit-d'),
        };
      },
    ]) {
      const bundle = validBundle();
      mutate(bundle);
      bundle.bundleId = releaseReviewBundleId(bundle);
      expect(() => parseReleaseReviewBundle(bundle)).toThrow(/path hash does not match/);
    }
  });

  it('rejects paths outside the verification/audit/review stage patterns', () => {
    const bundle = validBundle();
    bundle.verification = { path: `output/result-${hex('x')}.json`, sha256: hex('x') };
    bundle.bundleId = releaseReviewBundleId(bundle);
    expect(() => parseReleaseReviewBundle(bundle)).toThrow(/must match/);
  });

  it('rejects a legal-judge outcome in the evidence-verifier slot', () => {
    const bundle = validBundle();
    bundle.evidenceVerifier = { ...bundle.evidenceVerifier, reviewerKind: 'legal-judge' };
    bundle.bundleId = releaseReviewBundleId(bundle);
    expect(() => parseReleaseReviewBundle(bundle)).toThrow(/evidence-verifier/);
  });

  it('requires escalation.pending exactly when a reviewer escalated, with a detail', () => {
    const escalated = validBundle({
      legalJudge: {
        ...validBundle().legalJudge,
        verdict: 'escalate',
        rationale: 'needs a person',
      },
      escalation: { pending: true, detail: 'jurisdiction conflict needs a human' },
      correctionLoop: 'complete',
    });
    expect(parseReleaseReviewBundle(escalated).escalation.pending).toBe(true);
    expect(reviewBundlePasses(parseReleaseReviewBundle(escalated))).toBe(false);

    const unmarked = validBundle({
      legalJudge: { ...validBundle().legalJudge, verdict: 'escalate', rationale: 'needs a person' },
      correctionLoop: 'complete',
    });
    expect(() => parseReleaseReviewBundle(unmarked)).toThrow(/escalation.pending/);

    const unexplained = validBundle({
      legalJudge: {
        ...validBundle().legalJudge,
        verdict: 'escalate',
        rationale: 'needs a person',
      },
      escalation: { pending: true },
      correctionLoop: 'complete',
    });
    expect(() => parseReleaseReviewBundle(unexplained)).toThrow(/pending escalation must say/);
  });

  it('rejects correctionLoop not-required alongside non-passing or budget-limited reviews', () => {
    const redo = validBundle({
      evidenceVerifier: {
        ...validBundle().evidenceVerifier,
        verdict: 'redo',
        rationale: 'finding',
      },
    });
    expect(() => parseReleaseReviewBundle(redo)).toThrow(/not-required is inconsistent/);
    const budget = validBundle({
      legalJudge: { ...validBundle().legalJudge, budgetLimited: true, rationale: 'budget' },
    });
    expect(() => parseReleaseReviewBundle(budget)).toThrow(/correction loop not-required/);
  });

  it('classifies redo, escalate, and budget-limited bundles distinctly', () => {
    const redo = parseReleaseReviewBundle(
      validBundle({
        evidenceVerifier: {
          ...validBundle().evidenceVerifier,
          verdict: 'redo',
          rationale: 'finding',
        },
        correctionLoop: 'open',
      }),
    );
    expect(releaseVerdictFor(redo).verdict).toBe('redo');
    expect(reviewBundlePasses(redo)).toBe(false);

    const escalate = parseReleaseReviewBundle(
      validBundle({
        legalJudge: { ...validBundle().legalJudge, verdict: 'escalate', rationale: 'person' },
        escalation: { pending: true, detail: 'human' },
        correctionLoop: 'complete',
      }),
    );
    expect(releaseVerdictFor(escalate).verdict).toBe('escalate');

    const budget = parseReleaseReviewBundle(
      validBundle({
        legalJudge: { ...validBundle().legalJudge, budgetLimited: true, rationale: 'budget' },
        correctionLoop: 'complete',
      }),
    );
    expect(releaseVerdictFor(budget).verdict).toBe('budget-limited');
    expect(reviewBundlePasses(budget)).toBe(false);
    expect(releaseVerdictFor(budget).issues.join(' ')).toMatch(/review budget/);

    // Escalation outranks a budget limit: the human-facing verdict must not
    // be masked, and both facts stay in the issues.
    const escalatedAndBudget = parseReleaseReviewBundle(
      validBundle({
        legalJudge: {
          ...validBundle().legalJudge,
          verdict: 'escalate',
          budgetLimited: true,
          rationale: 'needs a person',
        },
        escalation: { pending: true, detail: 'human' },
        correctionLoop: 'complete',
      }),
    );
    expect(releaseVerdictFor(escalatedAndBudget).verdict).toBe('escalate');
    expect(releaseVerdictFor(escalatedAndBudget).issues.join(' ')).toMatch(/review budget/);
    expect(reviewBundlePasses(escalatedAndBudget)).toBe(false);
  });

  it('treats an open correction loop as blocking even with passing reviews', () => {
    const open = parseReleaseReviewBundle(validBundle({ correctionLoop: 'open' }));
    expect(reviewBundlePasses(open)).toBe(false);
    expect(releaseVerdictFor(open).verdict).toBe('redo');
    const budgetLoop = parseReleaseReviewBundle(validBundle({ correctionLoop: 'budget-limited' }));
    expect(releaseVerdictFor(budgetLoop).verdict).toBe('budget-limited');
  });

  it('accepts a completed correction loop with passing reviews', () => {
    const complete = parseReleaseReviewBundle(validBundle({ correctionLoop: 'complete' }));
    expect(reviewBundlePasses(complete)).toBe(true);
    expect(releaseVerdictFor(complete).verdict).toBe('pass');
  });

  it('pins the artifact stage patterns the real PB-041 adapter must match', () => {
    expect(VERIFICATION_ARTIFACT_PATTERN.test('verification/claim-abc.json')).toBe(false);
    expect(VERIFICATION_ARTIFACT_PATTERN.exec(`verification/claim-${hex('v')}.json`)?.[1]).toBe(
      hex('v'),
    );
    expect(AUDIT_ARTIFACT_PATTERN.exec(`audit/audit-${hex('a')}.json`)?.[1]).toBe(hex('a'));
    expect(REVIEW_ARTIFACT_PATTERN.exec(`audit/review-${hex('r')}.json`)?.[1]).toBe(hex('r'));
    expect(REVIEW_ARTIFACT_PATTERN.test(`audit/audit-${hex('a')}.json`)).toBe(false);
  });
});
