/**
 * Every numeric limit in one place (prompt 02 §4), so apps, docs and validation read the same
 * numbers. Internal safety limits only: there are no user-facing item quotas (decision A13).
 *
 * Values marked "proposed" were not fixed by the prompts; they are recorded in the decision log
 * as PROPOSED and can be tuned here.
 */
export const limits = {
  // ---- items --------------------------------------------------------------------------------------
  /** Title length, after trimming. */
  titleMaxLength: 500,
  descriptionMaxLength: 20_000,
  /** proposed */
  locationMaxLength: 1_000,
  /** proposed */
  urlMaxLength: 2_048,
  maxTags: 50,
  tagMaxLength: 64,
  /** Serialised UTF-8 size of one metadata namespace (`{ visibility, data }`). */
  metadataMaxBytesPerNamespace: 16 * 1024,
  /** proposed */
  metadataMaxNamespaces: 32,
  /** proposed */
  outcomeMaxLength: 2_000,
  /** proposed: alerts on one item. */
  maxAlertsPerItem: 20,

  // ---- directories ----------------------------------------------------------------------------------
  directoryNameMaxLength: 255,
  /** Maximum directory depth (root children are depth 1). */
  maxDepth: 32,
  /** proposed */
  iconMaxLength: 64,

  // ---- what an extension saves for the person (`storage.synced`, kept with the account) ------------
  /** One saved value, with its key. */
  extDataValueMaxBytes: 256 * 1024,
  /** Everything one extension may keep for one person. */
  extDataPerExtensionMaxBytes: 512 * 1024,
  /** Everything all extensions may keep for one person (the server's own guard). */
  extDataPerAccountMaxBytes: 8 * 1024 * 1024,

  // ---- trackers / overlays --------------------------------------------------------------------------
  trackerRoleMaxLength: 64,
  /** proposed */
  personalNotesMaxLength: 20_000,

  // ---- recurrence -----------------------------------------------------------------------------------
  /** Iteration cap for one expansion; hitting it sets `truncated: true`. */
  maxExpansionIterations: 50_000,
  /** Smallest `every` for interval recurrence, in ms (15 minutes). */
  minIntervalRecurrenceMs: 15 * 60 * 1000,
  /** proposed */
  rruleMaxLength: 1_000,
  /** proposed */
  maxRDates: 1_000,
  /** proposed: largest COUNT accepted. */
  maxRecurrenceCount: 10_000,

  // ---- alerts ---------------------------------------------------------------------------------------
  /** Alerts for the same occurrence within this window collapse into one (ms). */
  alertMergeWindowMs: 2 * 60 * 1000,

  // ---- views / query --------------------------------------------------------------------------------
  savedViewMinDays: 2,
  savedViewMaxDays: 14,
  /** proposed */
  queryMaxLength: 1_000,
  /** proposed */
  nameMaxLength: 255,

  // ---- dedupe ---------------------------------------------------------------------------------------
  /** Normalised title similarity for a probable duplicate. */
  dedupeTitleSimilarity: 0.9,
  /** Start times within this distance (ms) count as "the same start". */
  dedupeStartToleranceMs: 5 * 60 * 1000,

  // ---- grants ---------------------------------------------------------------------------------------
  /** proposed */
  grantReasonMaxLength: 500,
} as const;

export type Limits = typeof limits;
