/**
 * Centralised model configuration — the SINGLE place model defaults and env-var
 * precedence live. No agent, tool, or workflow hardcodes a model string; every role
 * resolves through here. So `SHIPPIE_MODEL` alone configures the whole system, and
 * each role has exactly one documented override that falls back to the base.
 *
 * Precedence per role (first non-empty value wins):
 *   review + /shippie mention : override > SHIPPIE_MODEL > MONSTER_API_KEY (BYOK) → sonnet
 *   qa lead + healer          : SHIPPIE_QA_MODEL        → SHIPPIE_MODEL                 → opus
 *   qa per-flow drivers       : SHIPPIE_QA_DRIVER_MODEL → SHIPPIE_QA_MODEL → SHIPPIE_MODEL → sonnet
 *
 * The `override` argument is the workflow payload's `model` (highest precedence —
 * back-compat with `flue run <wf> --payload '{"model":"..."}'`).
 *
 * The Monster key (`MONSTER_API_KEY` + `MONSTER_BASE_URL`) opts the review role
 * into BYOK only when no explicit model is configured. `SHIPPIE_MODEL` wins over
 * it on purpose: the GitHub Action's MODEL input lands in `SHIPPIE_MODEL`, so a
 * key that also configures the Monster CLI must never silently override an
 * operator's explicit review model (or send review data to a different provider
 * than the one they chose). To review with Monster through the Action, set the
 * Action's MODEL input to a `monster/...` specifier instead — the provider is
 * registered up front (see below) so that specifier resolves.
 *
 * Resolving a Monster specifier registers the `monster` provider (see
 * `../monster/provider`) so the specifier resolves at call time. Registration
 * runs before the override check, so an explicit `monster/...` override works
 * even though the override itself is what gets returned.
 */
import { monsterModelSpecifier } from '../monster/provider.js'

type Env = Record<string, string | undefined>

/** General / cost-tier default: review, the QA per-flow drivers, and the mention agent. */
export const DEFAULT_MODEL = 'anthropic/claude-sonnet-4-6'
/** Judgment-tier default: the QA lead + healer (exploration, root-cause, source fixes). */
export const DEFAULT_QA_LEAD_MODEL = 'anthropic/claude-opus-4-8'

/** First value that is neither undefined nor empty (env vars are often set to ""). */
const firstSet = (...vals: (string | undefined)[]): string | undefined =>
  vals.find((v) => v !== undefined && v !== '')

/** Model for the review agent and the `/shippie` mention agent. */
export const resolveModel = (env: Env, override?: string): string => {
  // Register the Monster provider first so an explicit `monster/...` override
  // can resolve; the returned model still respects the precedence below.
  const monster = monsterModelSpecifier(env)
  const explicit = firstSet(override)
  if (explicit) return explicit
  return firstSet(env.SHIPPIE_MODEL) ?? monster ?? DEFAULT_MODEL
}

/** Model for the QA lead + healer — the judgment tier. Inherits `SHIPPIE_MODEL`. */
export const resolveQaLeadModel = (env: Env, override?: string): string =>
  firstSet(override, env.SHIPPIE_QA_MODEL, env.SHIPPIE_MODEL) ?? DEFAULT_QA_LEAD_MODEL

/**
 * Model for the QA per-flow drivers — the cheap "hands" tier. Inherits the QA lead
 * knobs so setting `SHIPPIE_MODEL`/`SHIPPIE_QA_MODEL` moves the drivers too; falls back
 * to the general default only when nothing is configured (keeps the opus-lead/
 * sonnet-driver split as the zero-config cost optimisation).
 */
export const resolveQaDriverModel = (env: Env, override?: string): string =>
  firstSet(
    override,
    env.SHIPPIE_QA_DRIVER_MODEL,
    env.SHIPPIE_QA_MODEL,
    env.SHIPPIE_MODEL
  ) ?? DEFAULT_MODEL
