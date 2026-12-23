/**
 * Neutral contract for git hosting providers (GitHub, GitLab).
 * Pure types only: no `@actions/*`, no HTTP, no provider SDK imports.
 */
import type { ExistingThread, PublishOutcome, ReviewPlan } from '../domain/models';

/** Identifies a pull / merge request on the provider. */
export interface PrRef {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

/** Result of resolving a thread: closed natively, answered with a marker reply, or nothing possible. */
export type ResolveOutcome = 'resolved' | 'replied' | 'skipped';

/** Active bot review that currently blocks the pull request with `CHANGES_REQUESTED`. */
export interface ActiveBlockingReview {
  readonly reviewId: number;
}

/** Options for a review publication. */
export interface PublishOptions {
  /** Allow a review with no findings when `post-clean-review` is enabled. */
  readonly cleanReview?: boolean;
  /** Head commit SHA, required to attach new inline comments to an existing review. */
  readonly commitId?: string;
  /** Explicitly authorizes clearing active bot `CHANGES_REQUESTED` reviews when APPROVE fails. */
  readonly unlockAuthorized?: boolean;
}

/** Port used by the orchestrator to read and publish review state. */
export interface GitProviderAdapter {
  /** Reads bot threads (GraphQL first, REST fallback) and maps them to `ExistingThread[]`. */
  readThreads(pr: PrRef): Promise<readonly ExistingThread[]>;
  /** Publishes the plan as a single consolidated review. Never throws on a 403. */
  publishReview(pr: PrRef, plan: ReviewPlan, options?: PublishOptions): Promise<PublishOutcome>;
  /** Resolves a thread natively, or replies with a resolution marker as fallback. */
  resolveThread(pr: PrRef, thread: ExistingThread, headSha: string): Promise<ResolveOutcome>;
  /** Updates the provider summary block (review body on GitHub, note on GitLab). */
  upsertSummary(pr: PrRef, body: string): Promise<void>;
  /** Returns the bot review currently in `CHANGES_REQUESTED`, when the provider supports it. */
  readActiveChangesRequestedReview?(pr: PrRef): Promise<ActiveBlockingReview | undefined>;
  /** Dismisses a previous bot review with a message, when the provider supports it. */
  dismissReview?(pr: PrRef, reviewId: number, message: string): Promise<PublishOutcome>;
  /** `true` when the summary is rendered inside the main review instead of a separate comment. */
  readonly summaryInReview?: boolean;
  /** `false` once a write has been refused with 403 (e.g. read-only fork token). */
  readonly canWrite: boolean;
}
