import { describe, test, expect } from 'bun:test';
import { detectCherryPick } from '../../../src/agents/pr-reviewer/config.ts';

// Abridged from the real PR 52307 description. The `/pullrequest/50231` URL is
// load-bearing: it cites an unrelated SIBLING fix (#79506) and appears BEFORE the
// cherry-pick trailer. The old implementation preferred it and returned 50231.
const PR_52307_DESCRIPTION = `Fixes [#80692](https://dev.azure.com/o/p/_workitems/edit/80692).

## Change

Skip registration when Document Output is not part of the license.

Same remedy already applied to the sibling subscriber in [#79506](https://dev.azure.com/o/p/_workitems/edit/79506) ([PR 50231](https://dev.azure.com/o/p/_git/Repo/pullrequest/50231)), which covered only that path.

Cherry picked from !52117

Cherry-picked from commit \`aa4ec8c1\`.`;

// Abridged from the real PR 52309 description — a port of a port. Two trailers
// accumulated; the LAST names the immediate parent (52121), the first is the
// grandparent (51720).
const PR_52309_DESCRIPTION = `## Bug #80408

Embedding attachments into an e-document collided on Insert.

Cherry picked from !51720

Cherry-picked from commit \`c9f261f3\`.

Cherry picked from !52121

Cherry-picked from commit \`fbb6d7d5\`.`;

describe('detectCherryPick', () => {
  test('detects a backport from the description trailer, not the title', () => {
    const r = detectCherryPick({ title: 'Bug #80692: Skip DO app registration', description: PR_52307_DESCRIPTION });
    expect(r.isCherryPick).toBe(true);
  });

  test('ignores an unrelated PR URL in the prose and takes the trailer', () => {
    // The whole point: 50231 is cited earlier and is same-repo and fetchable, so
    // no downstream guard would catch it.
    const r = detectCherryPick({ title: 'Bug #80692', description: PR_52307_DESCRIPTION });
    expect(r.originalPrId).toBe(52117);
    expect(r.originalPrId).not.toBe(50231);
  });

  test('takes the LAST trailer on a port of a port — the immediate parent', () => {
    const r = detectCherryPick({ title: 'Bug #80408', description: PR_52309_DESCRIPTION });
    expect(r.originalPrId).toBe(52121);
    expect(r.originalPrId).not.toBe(51720);
  });

  test('still detects the Azure DevOps UI title form', () => {
    const r = detectCherryPick({ title: 'Cherry-pick Fix posting date', description: undefined });
    expect(r.isCherryPick).toBe(true);
    expect(r.originalPrId).toBeUndefined();
  });

  test('is not a cherry-pick without a trailer or title prefix', () => {
    const r = detectCherryPick({ title: 'Bug #80692: Skip DO app registration', description: 'Fixes [#80692](url). See [PR 50231](https://dev.azure.com/o/p/_git/Repo/pullrequest/50231).' });
    expect(r.isCherryPick).toBe(false);
    expect(r.originalPrId).toBeUndefined();
  });

  test('detected but unresolvable when the trailer carries no id', () => {
    const r = detectCherryPick({ title: 'x', description: 'Cherry-picked from commit `deadbeef`.' });
    expect(r.isCherryPick).toBe(true);
    expect(r.originalPrId).toBeUndefined();
  });
});

// The backport tooling writes a second title shape that the first implementation could
// not see: the marker sits mid-title in brackets, and the description never says "picked
// FROM" anything. Nine real reviews took the full path on these titles and cost $63.71
// between them, against about $0.42 a review on the cheap path. Every title below is
// copied from one of those nine.
describe('detectCherryPick — the bracketed backport titles', () => {
  test('reads the marker mid-title, not only as a prefix', () => {
    const r = detectCherryPick({ title: 'Merged PR 52677: [Cherry-pick 25] Implement renaming of part...' });
    expect(r.isCherryPick).toBe(true);
  });

  test('takes the parent PR from the Merged PR prefix', () => {
    const r = detectCherryPick({ title: 'Merged PR 52677: [Cherry-pick 25] Implement renaming of part...' });
    expect(r.originalPrId).toBe(52677);
  });

  test('the bracketed number is a Business Central version, never a PR id', () => {
    // "[Cherry-pick 25]" means the 25.x branch. Reading it as PR 25 would send the
    // sanity check off to compare against an unrelated four-year-old change.
    const r = detectCherryPick({ title: 'Merged PR 52677: [Cherry-pick 25] Implement renaming of part...' });
    expect(r.originalPrId).not.toBe(25);
  });

  test('a port of a port takes the FIRST Merged PR — the nearest ancestor', () => {
    // PR 52847: 52705 is the port it was taken from, 52680 the one before that.
    // Same rule as the trailers above, where the newest wins; here the nearest
    // ancestor is the outermost prefix.
    const r = detectCherryPick({ title: 'Merged PR 52705: Merged PR 52680: [Cherry-pick 26] Remove DK prefix from 0184...' });
    expect(r.originalPrId).toBe(52705);
    expect(r.originalPrId).not.toBe(52680);
  });

  test('the marker is case-insensitive', () => {
    // PR 52820 capitalises it differently from the other eight.
    const r = detectCherryPick({ title: 'Merged PR 52658: [Cherry-Pick 25] Allow sending eDocs to peppol DK:DIGST' });
    expect(r.isCherryPick).toBe(true);
    expect(r.originalPrId).toBe(52658);
  });

  test('a plain merge title IS a port of the PR it names', () => {
    // Reversed 2026-09-29. This used to assert "not a cherry-pick" on the grounds
    // that every squash-merged PR carries a "Merged PR <id>:" prefix. That is true
    // of the merge COMMIT; a pull request is only TITLED that way when it is raised
    // from a commit that is already merged. Of 50 reviews with this title, none was
    // ever judged original work, and 26 without a marker went down the full path.
    // What keeps the rule narrow now is the anchor (start of title) and the checks
    // downstream: the named PR must exist and its diff must be computable.
    const r = detectCherryPick({ title: 'Merged PR 52700: Fix posting date on service invoices' });
    expect(r.isCherryPick).toBe(true);
    expect(r.originalPrId).toBe(52700);
  });

  test('an explicit trailer still beats the title prefix', () => {
    // A description that says where it came from is stronger evidence than a merge
    // prefix, which only says which PR this branch was cut from.
    const r = detectCherryPick({
      title: 'Merged PR 52677: [Cherry-pick 25] Implement renaming of part...',
      description: 'Cherry picked from !52121',
    });
    expect(r.originalPrId).toBe(52121);
  });

  test('the description carries the bracketed marker too, and that alone is enough', () => {
    const r = detectCherryPick({
      title: 'Remove DK prefix from 0184 in participation management',
      description: 'Merged PR 52052: [Cherry-pick 28] Remove DK prefix from 0184\n\nRelated work items: #78364',
    });
    expect(r.isCherryPick).toBe(true);
    expect(r.originalPrId).toBe(52052);
  });
});

// Every case below is a way the widened detection could send a change that is NOT a port
// down the cheap path. That path compares against the source PR's existing review instead
// of reading the code, so a wrong answer here is a shallow review of a real change — and
// `chooseReviewPath`'s fallbacks only catch a parent that does not exist or whose diff
// will not compute. A wrong-but-real parent sails straight through.
describe('detectCherryPick — what must NOT route to the cheap path', () => {
  test('a revert of a port is not a port', () => {
    // Azure DevOps titles a revert by quoting the original, so the marker comes along
    // for the ride. Comparing a revert against the PR it undoes would call every file
    // diverged and describe the change as something it is the opposite of.
    const r = detectCherryPick({ title: 'Revert "Merged PR 52680: [Cherry-pick 26] Remove DK prefix from 0184"' });
    expect(r.isCherryPick).toBe(false);
    expect(r.originalPrId).toBeUndefined();
  });

  test('a prose mention of another merged PR is not a parent', () => {
    // No colon: `Merged PR 51000:` is a squash-merge prefix, "merged PR 51000 did" is a
    // person writing a sentence. 51000 is real and fetchable, so nothing downstream
    // would notice the sanity check reading the wrong PR.
    const r = detectCherryPick({
      title: '[Cherry-pick 25] Align posting date with what merged PR 51000 did',
    });
    expect(r.isCherryPick).toBe(true);
    expect(r.originalPrId).toBeUndefined();
  });

  test('on the bracketed shape the merge prefix beats a PR URL in the prose', () => {
    // The 52307 lesson on the newer shape: the prefix is written by the tooling, the URL
    // is typed by a person and usually cites a sibling fix, not the source.
    const r = detectCherryPick({
      title: 'Merged PR 52705: [Cherry-pick 26] Remove DK prefix from 0184',
      description: 'Same remedy as [PR 50231](https://dev.azure.com/o/p/_git/Repo/pullrequest/50231).',
    });
    expect(r.originalPrId).toBe(52705);
    expect(r.originalPrId).not.toBe(50231);
  });

  test('an explicit trailer still outranks the merge prefix', () => {
    const r = detectCherryPick({
      title: 'Merged PR 52705: [Cherry-pick 26] Remove DK prefix from 0184',
      description: 'Cherry picked from !52121',
    });
    expect(r.originalPrId).toBe(52121);
  });

  test('the Azure DevOps button shape is unaffected — URL still resolves it', () => {
    // No bracketed marker here, so the ordering above must not apply.
    const r = detectCherryPick({
      title: 'Cherry-pick Fix posting date',
      description: 'Ported from [PR 52117](https://dev.azure.com/o/p/_git/Repo/pullrequest/52117).',
    });
    expect(r.isCherryPick).toBe(true);
    expect(r.originalPrId).toBe(52117);
  });
});

// ---------------------------------------------------------------------------
// The third shape: `[Backport 26.x] <title>`.
//
// PR 53271 carried it. The router saw "not a
// cherry-pick", spent $6.23 on a full review, and all three of its Major
// findings were rejected with "That's a merge from master where it was tested
// and approved" — the review judged the original design of work that had
// already shipped, because nothing told it this was a port.
//
// The marker is structurally the same as `[Cherry-pick 25]`: written by the
// backport tooling, mid-title, in brackets, carrying the Business Central
// version branch rather than a PR id. The version can be written `26` or
// `26.x`.
// ---------------------------------------------------------------------------
describe('detectCherryPick — the [Backport] marker', () => {
  test('recognises the marker, with the version written as 26.x', () => {
    const r = detectCherryPick({ title: '[Backport 26.x] Purchase Receipt/Shipment Unit Cost Matching' });
    expect(r.isCherryPick).toBe(true);
  });

  test('recognises it with a bare version number and mixed case', () => {
    expect(detectCherryPick({ title: '[backport 26] Purchase Receipt matching' }).isCherryPick).toBe(true);
    expect(detectCherryPick({ title: 'Merged PR 42379: [BackPort 25] Fix quantity matching' }).isCherryPick).toBe(true);
  });

  test('the bracketed version is never read as the source PR id', () => {
    const r = detectCherryPick({ title: 'Merged PR 42379: [Backport 26.x] Fix quantity matching' });
    expect(r.originalPrId).toBe(42379);
    expect(r.originalPrId).not.toBe(26);
  });

  test('a revert of a backport is still not a port', () => {
    const r = detectCherryPick({ title: 'Revert "[Backport 26.x] Purchase Receipt matching"' });
    expect(r.isCherryPick).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// A port that carries SEVERAL merged parents has no single source to compare
// against, and the cheap path compares against exactly one. PR 53271's
// description lists two: `- Merged PR 41464: …` and `- Merged PR 42379: …`.
// Taking the first would compare half the change and call the other half
// diverged — a confident wrong answer, which is worse than the full review it
// replaces. Detected as a port (so the prompt frames it as one), unresolved
// (so `chooseReviewPath` keeps the full path).
// ---------------------------------------------------------------------------
describe('detectCherryPick — multi-source ports stay on the full path', () => {
  const MULTI = {
    title: '[Backport 26.x] Purchase Receipt/Shipment Unit Cost Matching',
    description: [
      '- Merged PR 41464: Fix Quantity Matching for Purchase Documents',
      '- Merged PR 42379: Merged PR 42271: Purchase Receipt/Shipment Unit Cost Matching',
    ].join('\n'),
  };

  test('is a port', () => {
    expect(detectCherryPick(MULTI).isCherryPick).toBe(true);
  });

  test('resolves no single parent', () => {
    expect(detectCherryPick(MULTI).originalPrId).toBeUndefined();
  });

  test('says why, so the route reason is not a lie about a missing trailer', () => {
    expect(detectCherryPick(MULTI).multiSourcePrIds).toEqual([41464, 42379]);
  });

  test('nested prefixes on ONE line are a port of a port, not two sources', () => {
    // `Merged PR 52705: Merged PR 52680: [Cherry-pick 26] …` is one chain; the
    // nearest ancestor wins and this must not read as a multi-source port.
    const r = detectCherryPick({ title: 'Merged PR 52705: Merged PR 52680: [Cherry-pick 26] Remove DK prefix' });
    expect(r.originalPrId).toBe(52705);
    expect(r.multiSourcePrIds).toBeUndefined();
  });

  test('the cherry-pick tool\'s bulleted `!<id>:` list, HTML line breaks and all, is several sources', () => {
    // PR 61366: reviewed twice against !59693 alone, and both reviews reported
    // the second source's work as divergence.
    const r = detectCherryPick({
      title: 'Cherry-pick: feat(#85622): Demo eDocuments: let CDN resolve the receiver',
      description: 'Cherry-pick of <strong>!59693</strong> and <strong>!61061</strong> to development/29.x.<br><br>'
        + '<strong>Original Pull Requests:</strong><br>'
        + '• !59693: feat(#85622): Demo eDocuments: let CDN resolve the receiver — completed 2026-11-03<br>'
        + '• !61061: #85622 - Demo eDocuments: mocks act only in the scenario\'s own companies — completed 2026-11-09<br><br>'
        + 'Cherry-picked in chronological order by completion date.',
    });
    expect(r.isCherryPick).toBe(true);
    expect(r.originalPrId).toBeUndefined();
    expect(r.multiSourcePrIds).toEqual([59693, 61061]);
  });

  test('the same list with ONE entry still resolves that single source', () => {
    const r = detectCherryPick({
      title: 'Cherry-pick: fix something',
      description: 'Cherry-pick of <strong>!59693</strong> to development/29.x.<br><br>'
        + '<strong>Original Pull Requests:</strong><br>• !59693: fix something — completed 2026-11-03',
    });
    expect(r.originalPrId).toBe(59693);
    expect(r.multiSourcePrIds).toBeUndefined();
  });

  test('an explicit trailer settles it even with several merged parents listed', () => {
    const r = detectCherryPick({ ...MULTI, description: `${MULTI.description}\nCherry picked from !42379` });
    expect(r.originalPrId).toBe(42379);
    expect(r.multiSourcePrIds).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Sources named in prose rather than as a `Merged PR` / `!<id>:` list.
//
// PR 62550 opened "Backports !62216, !62347 and !62540 to …" and was compared
// against !62216 alone; the other two PRs' work was reported as divergence.
// Counting every `!<id>` in the description is NOT the fix: across 1,049
// cheap-path reviews (Aug–Nov 2026) it would flip 52, and ~34 of those name one
// source and only cite others later ("Builds on !60457", "Not included: !59372").
// The sources sit in the OPENING sentence, in bare `!<id>` lines, or on the
// trailer line. Each case below is a real description, trimmed.
// ---------------------------------------------------------------------------

describe('detectCherryPick — sources listed in prose', () => {
  const several = (title: string, description: string) => detectCherryPick({ title, description });

  test('an opening sentence that names several PRs is several sources (!62550)', () => {
    const r = several('[Backport 29.x] Validate invoice information before it is sent',
      'Backports !62216, !62347 and !62540 to `development/29.x`.\n\n### Summary\n'
      + '- Validates invoice information on every SaaS editing surface (!62216).\n'
      + '- Extends the validation to Phone No. (!62347).');
    expect(r.originalPrId).toBeUndefined();
    expect(r.multiSourcePrIds).toEqual([62216, 62347, 62540]);
  });

  test('the opening sentence counts whatever its verb or markup (!58527, !58021)', () => {
    expect(several('[Backport 28.x] Skip external dependencies in demo pipelines',
      'Backports !58520 and !58525 to `development/28.x`.\n \n## What & why').multiSourcePrIds)
      .toEqual([58520, 58525]);
    expect(several('[Backport 29.x] Add demo release pipeline',
      'Cherry-pick of commits 2626875 and 3a9a82b (squash-merges of !57850 and !57855) onto `release/29.x`.\n\n### Summary')
      .multiSourcePrIds).toEqual([57850, 57855]);
    expect(several('[Backport 29.x] X', '<p>This PR backports !1, !2 and !3 to 29.x.</p>').multiSourcePrIds)
      .toEqual([1, 2, 3]);
  });

  test('bare `!<id>` lines are a list, with or without a colon (!59294, !59950)', () => {
    expect(several('[Backport 29.x] Bug/81808 backport', 'Joint cherry-pick of:\n\n!58364\n\n!58692').multiSourcePrIds)
      .toEqual([58364, 58692]);
    expect(several('[Backport 29.x] Portal changes from development/29.x',
      'Cherry-pick to release/29.x of the portal backports merged on development/29.x:\n\n'
      + '- !59562 #85529 Move the demo portal links\n- !59542 #85133 Item charges lookup').multiSourcePrIds)
      .toEqual([59562, 59542]);
  });

  test('a trailer naming the source and its ancestor is one chain, not two sources (!54746)', () => {
    const r = several('[30.x] Pass the new agent name to EnsureAgent',
      '## What & why\n \nCherry-pick of !54689 onto `master`.\n \nCherry-picked from !54689 (originally !54620, commit `f4db1ca9`).');
    expect(r.multiSourcePrIds).toBeUndefined();
    expect(r.originalPrId).toBe(54689);
  });

  test('a single source with other PRs cited later stays single (!56275, !60553, !59872)', () => {
    const cases: Array<[string, string, number]> = [
      ['[Backport 29.x] fix: update dependency app IDs',
        'Backports !56258 to `release/29.x`.\n\nCherry-pick of commit 2597cd03 (squash-merge of !56258).\n\n'
        + '### Summary\nPoint the cloud app at the app IDs from PRs !56216 (master), !56214, and !56215.', 56258],
      ['[Backport 29.x] #86325 Upgrade: Keep group defaults',
        'Backport of !60552 to development/29.x (29.2). Same change, identical patch. Builds on !60457 (#86267).', 60552],
      ['Cherry-pick: #84840 Failed email through a BC email account raises an error',
        'Cherry-pick of <strong>!59105</strong> to development/29.x.<br><br><strong>Original Pull Request:</strong><br>'
        + '• !59105: #84840 Failed email — completed 2026-10-21<br><br><strong>Not included:</strong> !59372 (fix).', 59105],
    ];
    for (const [title, description, source] of cases) {
      const r = several(title, description);
      expect(r.multiSourcePrIds).toBeUndefined();
      expect(r.originalPrId).toBe(source);
    }
  });

  test('one source in the opening sentence does not combine with a Merged PR title', () => {
    // A port of a port that inherited its parent's description.
    const r = several('Merged PR 62600: [Backport 28.x] X', 'Backports !62216 to development/29.x.');
    expect(r.multiSourcePrIds).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Titles that carry no marker word but still name a port.
//
// Measured 2026-09-29: 41 full reviews had a title starting `Merged PR <id>:`.
// The reviewer itself called 28 of them ports and not one of them original
// work (the other 13 were never asked). A pull request only gets that title
// when it is raised from a commit that is ALREADY merged, so the prefix names
// its source. The other shapes below took the full path in the same window.
// ---------------------------------------------------------------------------
describe('detectCherryPick — ports whose title names the source without a marker', () => {
  test('a title that starts with a squash-merge prefix is a port of that PR (!57034)', () => {
    const r = detectCherryPick({ title: 'Merged PR 56927: Validate export XML against its schema' });
    expect(r.isCherryPick).toBe(true);
    expect(r.originalPrId).toBe(56927);
  });

  test('the prefix outranks a PR URL typed in the description', () => {
    const r = detectCherryPick({
      title: 'Merged PR 55834: #82681 - Keep the record and log the problem',
      description: 'Same fix as [PR 50231](https://dev.azure.com/o/p/_git/Repo/pullrequest/50231).',
    });
    expect(r.originalPrId).toBe(55834);
  });

  test('a git merge-commit title is a port of the PR it names (!57063)', () => {
    const r = detectCherryPick({ title: '[REL 29] Merge pull request 56968 from bug/83641 into master' });
    expect(r.isCherryPick).toBe(true);
    expect(r.originalPrId).toBe(56968);
  });

  test('a "(cherry-pick to <branch>)" suffix is a port, source still unknown (!56661)', () => {
    const r = detectCherryPick({
      title: '#82960 Validate documents on posting (cherry-pick to development/29.x)',
    });
    expect(r.isCherryPick).toBe(true);
    expect(r.originalPrId).toBeUndefined();
  });

  test('a "(port to <branch>)" suffix is a port (!56507)', () => {
    const r = detectCherryPick({
      title: 'Let the demo app configure its settings (port to development/29.x)',
    });
    expect(r.isCherryPick).toBe(true);
  });

  test('prose that only mentions a merged PR mid-title is still not a port', () => {
    expect(detectCherryPick({ title: 'Align posting date with Merged PR 51000: follow-up' }).isCherryPick).toBe(false);
    expect(detectCherryPick({ title: 'Port the report to the new layout' }).isCherryPick).toBe(false);
  });
});
