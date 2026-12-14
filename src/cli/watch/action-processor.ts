import type { IStateStore } from '../../pipeline/state-store.interface.ts';
import type { IActionStore } from '../../pipeline/action-store.interface.ts';
import type { IPRReviewStore } from '../../pipeline/pr-review-store.interface.ts';
import type { PipelineConfig, TestCaseFailure } from '../../types/pipeline.types.ts';
import type { PipelineAction } from '../../dashboard/actions.ts';
import { addWorkItemTags, fetchTestCaseFailures } from '../../sdk/azure-devops-client.ts';
import { likePRComment, fetchPRThread, closePRThread } from '../../sdk/ado/pull-requests.ts';
import { parseCommentKey } from '../../webhook-server/parse.ts';
import { findRepoByRepositoryId } from '../../config/repos.ts';
import {
  buildDockerArgs,
  spawnContainer,
  createVolume,
  removeVolume,
  removeContainer,
} from '../../sdk/docker.ts';
import { notifyDiscord } from '../../sdk/discord-notify.ts';
import { applyRerun, resolveFixTarget } from './work-detector.ts';
import { log, logError, logWI, logWIError, releaseColor } from './watch-logger.ts';
import {
  getPrReviewContainerEnv,
  executeContinue,
  type WatchConfig,
} from './container-dispatcher.ts';
import {
  executeEnvStart,
  executeEnvStop,
  executeEnvDelete,
  executeEnvShare,
  executeReprovisionEnvAction,
} from './env-actions.ts';

// ---------------------------------------------------------------------------
// Dashboard action queue
//
// Everything involved in draining the dashboard's action queue: claiming
// pending actions under the concurrency limit, running each one, and
// recording its terminal status. Extracted from watch.ts so this queue is
// testable independently of the poll loop and the container dispatcher.
// ---------------------------------------------------------------------------

/** The queued `review-pr` action's parsed JSON feedback — the fields
 *  `buildReviewPrExtraArgs` below reads to build the spawned container's argv. */
export interface ReviewPrActionPayload {
  prId: number;
  repoKey: string;
  repositoryId: string;
  sourceBranch?: string;
  targetBranch?: string;
  prUrl?: string;
  commentKey?: string;
  /** Set when the triggering comment was `/review-full` (see webhook-server/index.ts's
   *  `buildReviewPrActionFeedback`) — forwarded as `--full` below. */
  forceFull?: boolean;
}

/**
 * Build the review-pr container's extraArgs from the queued action's payload.
 *
 * Pulled out of `executeAction` so this hop of the webhook → action → argv bridge
 * is independently testable — this is the exact bridge that let `prTitle` go
 * missing before: threaded into the action payload correctly, but never read back
 * out here into an argv flag, so cherry-pick detection silently never saw it.
 */
export function buildReviewPrExtraArgs(
  payload: Pick<ReviewPrActionPayload, 'prId' | 'repositoryId' | 'sourceBranch' | 'targetBranch' | 'prUrl' | 'forceFull'>,
  actionId: number | undefined,
): string[] {
  return [
    '--pr-id', String(payload.prId),
    '--repo-id', payload.repositoryId,
    '--source-branch', payload.sourceBranch || '',
    '--target-branch', payload.targetBranch || '',
    ...(payload.prUrl ? ['--pr-url', payload.prUrl] : []),
    ...(payload.forceFull ? ['--full'] : []),
    '--action-id', String(actionId),
  ];
}

/** Run an action's body and record terminal status in the action store.
 *  On success: markCompleted. On failure: markFailed (the original error is still rethrown). */
export async function trackedExecute(
  actionStore: IActionStore,
  actionId: number,
  body: () => Promise<void>,
): Promise<void> {
  try {
    await body();
    await actionStore.markCompleted(actionId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await actionStore.markFailed(actionId, msg).catch(() => {});
    throw err;
  }
}

export async function processActionFiles(
  stateStore: IStateStore,
  actionStore: IActionStore,
  prReviewStore: IPRReviewStore,
  running: Map<number, Promise<void>>,
  maxConcurrency: number,
  pollingConfig: PipelineConfig,
  watchConfig: WatchConfig,
): Promise<void> {
  const ids = await actionStore.listPending();
  if (ids.length === 0) return;

  for (const workItemId of ids) {
    // Check concurrency limit before claiming (claim transitions pending → running)
    if (running.size >= maxConcurrency) {
      log(`Concurrency limit reached (${running.size}/${maxConcurrency}), deferring remaining actions`);
      break;
    }

    const action = await actionStore.claimNextPending(workItemId);
    if (!action) continue;
    const actionId = action.id!;

    // Force-poll: terminal immediately, no body
    if (action.type === 'force-poll') {
      log('Force-poll requested from dashboard');
      await actionStore.markCompleted(actionId);
      continue;
    }

    // Env actions are quick CLI calls — execute without taking a concurrency slot
    if (action.type.startsWith('env-')) {
      logWI(workItemId, `Processing env action: ${action.type}`);
      trackedExecute(actionStore, actionId,
        () => executeAction(action, stateStore, prReviewStore, pollingConfig, watchConfig),
      ).catch(err => logWIError(workItemId, `Failed env action ${action.type}`, err));
      continue;
    }

    // PR reviews share workItemId=0 — use negative PR ID as concurrency key to allow parallel reviews
    let concurrencyKey = workItemId;
    if (action.type === 'review-pr') {
      const prId = JSON.parse(action.feedback ?? '{}').prId;
      concurrencyKey = prId ? -prId : workItemId;
      if (running.has(concurrencyKey)) {
        log(`[PR #${prId}] Already reviewing, skipping`);
        // Release the claim — another worker still holds the slot.
        await actionStore.markFailed(actionId, 'duplicate: another review for this PR is already running');
        continue;
      }
      log(`[PR #${prId ?? '?'}] Processing review-pr action`);
    } else {
      if (running.has(workItemId)) {
        log(`Skipping action for WI #${workItemId} — pipeline already running`);
        await actionStore.markFailed(actionId, 'duplicate: pipeline already running for this work item');
        continue;
      }
      logWI(workItemId, `Processing dashboard action: ${action.type}`);
    }

    const promise = trackedExecute(actionStore, actionId,
      () => executeAction(action, stateStore, prReviewStore, pollingConfig, watchConfig),
    )
      .catch(err => logWIError(workItemId, `Failed to execute action ${action.type}`, err))
      .finally(() => { running.delete(concurrencyKey); releaseColor(workItemId); });
    running.set(concurrencyKey, promise);
  }
}

export async function executeAction(
  action: PipelineAction,
  stateStore: IStateStore,
  prReviewStore: IPRReviewStore,
  pollingConfig: PipelineConfig,
  watchConfig: WatchConfig,
): Promise<void> {
  // review-pr actions don't have pipeline state (workItemId is 0)
  // Spawn a Docker container that runs the review (same infra as pipeline stages)
  if (action.type === 'review-pr') {
    const payload = JSON.parse(action.feedback ?? '{}');
    const { prId, repoKey, repositoryId, project, sourceBranch, targetBranch, prUrl } = payload;
    if (!prId || !repoKey) {
      log(`Invalid review-pr action: missing prId or repoKey`);
      return;
    }

    const repo = findRepoByRepositoryId(repositoryId);
    if (!repo) {
      log(`Cannot review PR #${prId}: unknown repo ${repositoryId}`);
      return;
    }

    // Acknowledge a `/review` command with a Like, so the author can see it was picked
    // up. A review takes minutes; without a signal people cannot tell the command was
    // seen and comment again.
    //
    // Here rather than in the webhook server, deliberately: this runs once the action
    // has been claimed and the repo resolved, so the Like means "accepted, starting
    // work" rather than "a request arrived that might still be filtered". The
    // duplicate-review guard upstream has already returned by this point, so a
    // re-triggered PR is not liked twice.
    //
    // Cosmetic only — never let a failed reaction stop a review. `commentKey` is
    // `threadId:commentId`, set by the webhook server for comment-triggered reviews
    // and absent for PR-creation triggers.
    const triggerComment = parseCommentKey(payload.commentKey);
    if (triggerComment) {
      // The PR may live in any registered repo, so override the polling config's
      // default repositoryId/project with this PR's own.
      const prConfig: PipelineConfig = {
        ...pollingConfig,
        azureDevOps: {
          ...pollingConfig.azureDevOps,
          repositoryId,
          project: project || pollingConfig.azureDevOps.project,
        },
      };
      try {
        await likePRComment(prId, triggerComment.threadId, triggerComment.commentId, prConfig);
        log(`[PR #${prId}] Acknowledged /review comment ${payload.commentKey} with a Like`);
      } catch (err) {
        log(`[PR #${prId}] Could not Like /review comment ${payload.commentKey}: ${err}`);
      }

      // The thread that carried the command is an orphan once the Like has
      // acknowledged it — it exists only to issue `/review` and needs no
      // resolution from anyone. Close it so the PR's thread list is not left
      // with a permanently unresolved bot-triggering comment.
      //
      // ONLY when the command is the thread's sole comment. `/review` typed as a
      // reply inside a live discussion is not an orphan, and closing there would
      // mark someone else's conversation resolved — a change nobody made, hard
      // to notice and irritating to undo. When in doubt, leave it open.
      //
      // Separate try from the Like above: these are independent courtesies, and
      // a failed reaction should not cost the cleanup (or vice versa). Both are
      // cosmetic — neither may stop a review.
      try {
        const thread = await fetchPRThread(prId, triggerComment.threadId, prConfig);
        const commentCount = thread.comments?.length ?? 0;
        if (commentCount === 1) {
          await closePRThread(prId, triggerComment.threadId, prConfig);
          log(`[PR #${prId}] Closed orphan /review thread ${triggerComment.threadId}`);
        } else {
          log(
            `[PR #${prId}] Left thread ${triggerComment.threadId} open — ` +
              `/review was one of ${commentCount} comments, not an orphan`,
          );
        }
      } catch (err) {
        log(`[PR #${prId}] Could not close /review thread ${triggerComment.threadId}: ${err}`);
      }
    } else if (payload.commentKey) {
      log(`[PR #${prId}] Malformed commentKey '${payload.commentKey}' — skipping the Like`);
    }

    // Use PR ID as workspace volume name (not work item ID)
    const workspaceVolume = `pr-review-${prId}`;
    const containerName = `pr-review-${prId}`;
    // Thrown after cleanup so the action is recorded as failed. Not thrown where it
    // happens: the catch below would send a second, wrong "spawn failed" alert.
    let failure: Error | undefined;
    try {
      // Create workspace volume. Names here are PR-keyed (pr-review-{prId}), not the
      // wi-{id} scheme createWorkspaceVolume derives — use the generic, name-agnostic
      // primitives instead of that helper. Swallow create failures exactly like the
      // original raw spawn did (it awaited .exited without checking the exit code).
      await createVolume(workspaceVolume).catch(() => {});

      // Remove any stale container
      await removeContainer(containerName);

      // Build container args
      const args = buildDockerArgs({
        workItemId: 0,
        repoKey: repo.key,
        repo: repo.config,
        command: 'review-pr',
        env: getPrReviewContainerEnv(),
        stateVolume: watchConfig.stateVolume,
        workspaceVolume,
        imageName: watchConfig.imageName,
        extraArgs: buildReviewPrExtraArgs(payload, action.id),
      });

      // Override container name (buildDockerArgs uses wi-{id} by default)
      const nameIdx = args.indexOf('--name');
      if (nameIdx !== -1 && args[nameIdx + 1]) {
        args[nameIdx + 1] = containerName;
      }

      log(`[PR #${prId}] Spawning review container`);
      const exitCode = await spawnContainer(args);

      if (exitCode === 0) {
        log(`[PR #${prId}] Review completed`);
      } else {
        log(`[PR #${prId}] Review container exited with code ${exitCode}`);
        failure = new Error(`PR review container exited with code ${exitCode}`);
        // Dedup: review-pr.ts inside the container already notifies on agent
        // errors (rate-limit, validation, etc.) and writes a pr_reviews row.
        // Only notify here when the container died before saving — i.e. there
        // is no row for this action yet (OOM kill, segfault, image issue).
        const existing = action.id != null
          ? await prReviewStore.findByActionId(action.id).catch(() => null)
          : null;
        if (!existing) {
          await notifyDiscord({
            title: `PR review container exit ${exitCode}`,
            description: `Container died without saving a review row — likely a host-level issue (OOM, image, docker socket).`,
            severity: 'error',
            source: 'pr-review-watcher',
            url: prUrl,
            fields: [
              { name: 'PR', value: `#${prId}`, inline: true },
              { name: 'Repo', value: repo.config.azureDevOps.repositoryName, inline: true },
              { name: 'Exit code', value: String(exitCode), inline: true },
            ],
          });
        }
      }
    } catch (err) {
      logError(`[PR #${prId}] Failed to review`, err);
      const msg = err instanceof Error ? err.message : String(err);
      failure = err instanceof Error ? err : new Error(msg);
      await notifyDiscord({
        title: `PR review spawn failed`,
        description: msg,
        severity: 'error',
        source: 'pr-review-watcher',
        url: prUrl,
        fields: [
          { name: 'PR', value: `#${prId}`, inline: true },
          { name: 'Repo', value: repo.config.azureDevOps.repositoryName, inline: true },
        ],
      });
    } finally {
      // Clean up workspace volume (PR-keyed name — see createVolume call above)
      await removeVolume(workspaceVolume);
    }
    if (failure) throw failure;
    return;
  }

  // Normal pipeline actions require state
  const state = await stateStore.load(action.workItemId);
  if (!state) {
    logWI(action.workItemId, `No state found, skipping`);
    return;
  }

  switch (action.type) {
    case 'approve-plan': {
      // Add the plan-approved tag, then continue the pipeline
      try {
        await addWorkItemTags(action.workItemId, ['plan-approved'], pollingConfig);
        logWI(action.workItemId, `Added "plan-approved" tag`);
      } catch (err) {
        logWI(action.workItemId, `Warning: failed to add tag: ${err}`);
      }
      await executeContinue(action.workItemId, stateStore, pollingConfig, watchConfig);
      break;
    }

    case 'rerun-plan': {
      applyRerun(state, {
        mode: 'rerun-plan',
        feedback: action.feedback ?? '',
        source: 'dashboard',
        targetStage: 'planning',
      });
      await stateStore.save(action.workItemId, state);
      await executeContinue(action.workItemId, stateStore, pollingConfig, watchConfig);
      break;
    }

    case 'fix': {
      // The Fix button is reachable on any paused or errored item, including one
      // that never produced code. Route it the same way the comment scan does.
      const { targetStage, fixExistingBranch } = resolveFixTarget(state);
      if (!fixExistingBranch) {
        logWI(action.workItemId, `Fix requested but no code exists yet — restarting ${targetStage} with the answer`);
      }
      applyRerun(state, {
        mode: 'fix',
        feedback: action.feedback ?? '',
        source: 'dashboard',
        targetStage,
        fixExistingBranch,
      });
      await stateStore.save(action.workItemId, state);
      await executeContinue(action.workItemId, stateStore, pollingConfig, watchConfig);
      break;
    }

    case 'fix-test': {
      let dashboardTestCaseFailures: TestCaseFailure[] | undefined;
      try {
        dashboardTestCaseFailures = await fetchTestCaseFailures(action.workItemId, pollingConfig);
      } catch (err) {
        logWI(action.workItemId, `Warning: failed to fetch test case failures: ${err}`);
      }
      const fixTestTarget = resolveFixTarget(state);
      applyRerun(state, {
        mode: 'fix-test',
        feedback: action.feedback ?? '',
        source: 'dashboard',
        targetStage: fixTestTarget.targetStage,
        testCaseFailures: dashboardTestCaseFailures,
        fixExistingBranch: fixTestTarget.fixExistingBranch,
      });
      await stateStore.save(action.workItemId, state);
      await executeContinue(action.workItemId, stateStore, pollingConfig, watchConfig);
      break;
    }

    case 'continue': {
      if (state.error?.type === 'revision-exhausted') {
        state.skipResetState = true;
      }
      state.error = undefined;
      await stateStore.save(action.workItemId, state);
      await executeContinue(action.workItemId, stateStore, pollingConfig, watchConfig);
      break;
    }

    case 'env-start':
      await executeEnvStart(action.workItemId, state, stateStore);
      break;

    case 'env-stop':
      await executeEnvStop(action.workItemId, state, stateStore);
      break;

    case 'env-delete':
      await executeEnvDelete(action.workItemId, state, stateStore);
      break;

    case 'env-share':
      await executeEnvShare(action.workItemId, state, stateStore, action.email);
      break;

    case 'reprovision-env':
      await executeReprovisionEnvAction(action.workItemId, state, stateStore, pollingConfig);
      break;
  }
}
