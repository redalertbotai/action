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

/** Port used by the orchestrator to read and publish review state. */
export interface GitProviderAdapter {
  /** Reads bot threads (GraphQL first, REST fallback) and maps them to `ExistingThread[]`. */
  readThreads(pr: PrRef): Promise<readonly ExistingThread[]>;
  /** Publishes the plan as a single consolidated review. Never throws on a 403. */
  publishReview(pr: PrRef, plan: ReviewPlan): Promise<PublishOutcome>;
  /** Resolves a thread natively, or replies with a resolution marker as fallback. */
  resolveThread(pr: PrRef, thread: ExistingThread, headSha: string): Promise<ResolveOutcome>;
  /** Creates or updates the PR summary comment (`<!-- rca-summary -->`). */
  upsertSummary(pr: PrRef, body: string): Promise<void>;
  /** `false` once a write has been refused with 403 (e.g. read-only fork token). */
  readonly canWrite: boolean;
}
