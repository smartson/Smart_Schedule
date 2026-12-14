import { z } from 'zod';
import { Ctx, Actor, AppError, audit, newId, publish } from './context.ts';
import { all, get, json, run } from './db.ts';

/**
 * Booking policy (BR-30 to BR-35, FR-90). Every default here is a placeholder
 * suggestion from the functional design, not a sourced figure. Managers change them
 * per site and modality by publishing a new policy version with an effective date.
 */
export const PolicyRules = z.object({
  targetsHours: z.object({ '1': z.number().positive(), '2': z.number().positive(), '3': z.number().positive(), '4': z.number().positive() }),
  reserves: z.array(z.object({
    allocation: z.enum(['p12_reserve', 'hub_reserve']),
    share: z.number().min(0).max(0.9),
    releaseHoursBefore: z.number().min(0),
  })),
  contrastBlockReleaseHoursBefore: z.number().min(0),
  bookingHorizonDays: z.number().int().positive(),
  minNoticeHours: z.number().min(0),
  holdMinutes: z.number().positive(),
  offerHoldMinutes: z.number().positive(),
  autoBook: z.object({
    '1': z.literal('always'),
    '2': z.enum(['always', 'never']),
    '3': z.enum(['always', 'after_validation', 'never']),
    '4': z.enum(['always', 'after_validation', 'never']),
  }),
  ordering: z.enum(['days_to_target', 'referral_date']),
  p3Guard: z.object({ enabled: z.boolean(), p4ThresholdDays: z.number().positive() }),
  escalation: z.array(z.enum(['open_reserve', 'request_overtime', 'return_to_hub'])),
  notice: z.object({ backfillCutoffHours: z.number().min(0), patientChangeHours: z.number().min(0) }),
  rescheduleLimit: z.number().int().min(0),
  noShow: z.object({ returnToListTimes: z.number().int().min(0) }),
  weights: z.object({
    waitDay: z.number().min(0),
    breachDay: z.number().min(0),
    travelPerKm: z.number().min(0),
    preferredMiss: z.number().min(0),
    fragmentation: z.number().min(0),
    blockMismatch: z.number().min(0),
  }),
  minUsefulGapMinutes: z.number().int().min(0),
  travelTiersKm: z.object({ A: z.number().positive(), B: z.number().positive(), C: z.number().positive() }),
  validation: z.object({ leadDays: z.number().int().min(0), maxAttempts: z.number().int().min(1) }),
  backfill: z.object({ waveSize: z.number().int().min(1), offerWindowMinutes: z.number().positive() }),
  expectedWeekNotifyDays: z.number().min(0),
  reminderDays: z.array(z.number().min(0)),
  duplicateWindowDays: z.number().min(0),
});
export type PolicyRules = z.infer<typeof PolicyRules>;

export const DEFAULT_RULES: PolicyRules = {
  targetsHours: { '1': 24, '2': 48, '3': 240, '4': 672 },
  reserves: [
    { allocation: 'p12_reserve', share: 0.15, releaseHoursBefore: 24 },
    { allocation: 'hub_reserve', share: 0.05, releaseHoursBefore: 72 },
  ],
  contrastBlockReleaseHoursBefore: 48,
  bookingHorizonDays: 56,
  minNoticeHours: 24,
  holdMinutes: 10,
  offerHoldMinutes: 120,
  autoBook: { '1': 'always', '2': 'always', '3': 'after_validation', '4': 'after_validation' },
  ordering: 'days_to_target',
  p3Guard: { enabled: true, p4ThresholdDays: 28 },
  escalation: ['open_reserve', 'request_overtime', 'return_to_hub'],
  notice: { backfillCutoffHours: 2, patientChangeHours: 24 },
  rescheduleLimit: 2,
  noShow: { returnToListTimes: 1 },
  weights: { waitDay: 1, breachDay: 10, travelPerKm: 0.2, preferredMiss: 3, fragmentation: 0.5, blockMismatch: 4 },
  minUsefulGapMinutes: 30,
  travelTiersKm: { A: 60, B: 120, C: 250 },
  validation: { leadDays: 14, maxAttempts: 3 },
  backfill: { waveSize: 3, offerWindowMinutes: 120 },
  expectedWeekNotifyDays: 7,
  reminderDays: [7, 2],
  duplicateWindowDays: 30,
};

export interface ActivePolicy {
  id: string;
  label: string; // e.g. "S01/MRI v3" or "region v1"
  rules: PolicyRules;
}

/**
 * The policy in force for a site and modality at a time: the most specific match
 * (site+modality, then site, then regional default) with the latest effective date
 * that is not in the future.
 */
export function activePolicy(ctx: Ctx, siteId: string | null, modality: string | null, at = ctx.now()): ActivePolicy {
  const rows = all<any>(ctx.db,
    `SELECT * FROM policies WHERE effective_at <= ?
       AND (site_id IS NULL OR site_id = ?) AND (modality IS NULL OR modality = ?)
     ORDER BY (site_id IS NOT NULL) + (modality IS NOT NULL) DESC, effective_at DESC, version DESC LIMIT 1`,
    at, siteId, modality);
  const row = rows[0];
  if (!row) return { id: 'builtin', label: 'built-in defaults', rules: DEFAULT_RULES };
  return { id: row.id, label: policyLabel(row), rules: PolicyRules.parse({ ...DEFAULT_RULES, ...json(row.rules, {}) }) };
}

export function policyLabel(row: { site_id: string | null; modality: string | null; version: number }) {
  return `${row.site_id ?? 'region'}${row.modality ? '/' + row.modality : ''} v${row.version}`;
}

export function listPolicies(ctx: Ctx) {
  return all<any>(ctx.db, `SELECT * FROM policies ORDER BY site_id IS NOT NULL, site_id, modality, version DESC`)
    .map(r => ({ ...r, rules: json(r.rules, {}), label: policyLabel(r) }));
}

export function publishPolicy(ctx: Ctx, actor: Actor, input: {
  siteId: string | null; modality: string | null; effectiveAt: number; rules: unknown; note?: string;
}) {
  const parsed = PolicyRules.safeParse(input.rules);
  if (!parsed.success) throw new AppError(400, 'invalid_policy', 'Policy rules are not valid', parsed.error.flatten());
  if (input.effectiveAt < ctx.now() - 60_000 && actor.id !== 'seed') {
    throw new AppError(400, 'effective_in_past', 'A new policy version must take effect now or later');
  }
  const prev = get<{ v: number }>(ctx.db, `SELECT MAX(version) v FROM policies WHERE site_id IS ? AND modality IS ?`,
    input.siteId, input.modality);
  const version = (prev?.v ?? 0) + 1;
  const id = newId('pol');
  run(ctx.db, `INSERT INTO policies(id,site_id,modality,version,effective_at,rules,note,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?)`,
    id, input.siteId, input.modality, version, input.effectiveAt, JSON.stringify(parsed.data), input.note ?? null, actor.id, ctx.now());
  audit(ctx, actor, 'policy.publish', 'policy', id, { siteId: input.siteId, modality: input.modality, version, effectiveAt: input.effectiveAt });
  publish(ctx, actor, 'policy.published', 'policy', id, { siteId: input.siteId, modality: input.modality, version, effectiveAt: input.effectiveAt }, { siteId: input.siteId });
  return { id, version, label: policyLabel({ site_id: input.siteId, modality: input.modality, version }) };
}

export const targetDays = (rules: PolicyRules, priority: number) =>
  rules.targetsHours[String(priority) as '1' | '2' | '3' | '4'] / 24;
