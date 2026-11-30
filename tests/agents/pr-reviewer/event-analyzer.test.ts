import { describe, test, expect } from 'bun:test';
import { existsSync, readFileSync } from 'fs';
import { PR_SUB_AGENTS } from '../../../src/agents/pr-reviewer/schema.ts';

const DIR = 'src/agents/pr-reviewer';
const read = (p: string) => readFileSync(`${DIR}/${p}`, 'utf-8');

describe('al-event-analyzer wiring', () => {
  test('every roster agent has a prompt file the Agent tool can discover', () => {
    for (const name of PR_SUB_AGENTS) {
      expect(existsSync(`${DIR}/.claude/agents/${name}.md`)).toBe(true);
    }
  });

  test('the agent file names itself and pins the sub-agent model', () => {
    const src = read('.claude/agents/al-event-analyzer.md');
    expect(src).toMatch(/^---\r?\nname: al-event-analyzer\r?\n/);
    expect(src).toMatch(/\r?\nmodel: claude-sonnet-5-5\r?\n/);
  });

  test('the orchestrator dispatches it and counts eight agents', () => {
    const src = read('CLAUDE.md');
    expect(src).toContain('Dispatch the `al-event-analyzer` agent.');
    expect(src).toContain('Launch **8 agents in parallel**');
    expect(src).not.toMatch(/\b7 (specialized|review) agents|\*\*7 agents/);
    expect(src).toContain('| `al-event-analyzer` |');
  });

  test('a broken event contract is a logic error; obsoletion hygiene is best practice', () => {
    const src = read('CLAUDE.md');
    expect(src).toContain('| events: existing event contract broken (high, medium) | Logic Error |');
    expect(src).toContain('| events: obsoletion hygiene, raise inside a TryFunction (low) | Best Practice |');
  });

  test('an extension-point event can reach Critical without a named subscriber', () => {
    // Partner subscribers cannot be seen from the repository, so requiring a named one
    // made Critical reachable only through the organisation's own apps.
    expect(read('CLAUDE.md')).toContain('declared in an extension-point object');
    expect(read('.claude/agents/al-event-analyzer.md')).toContain('`extension_point`');
  });

  test('an obsoleted event that stops firing is medium, not high', () => {
    expect(read('.claude/agents/al-event-analyzer.md'))
      .toContain('When the event that stopped firing carries `[Obsolete]`, this medium rating applies, not the high one');
  });

  test('signature breaks drop to low when the pull-request build already fails on them', () => {
    expect(read('.claude/agents/al-event-analyzer.md'))
      .toContain('When the repository\'s pull-request build fails on AppSourceCop errors');
  });

  test('the test-only-subscriber downgrade does not apply to shipped extension events, internal ones included', () => {
    const src = read('CLAUDE.md');
    expect(src).toContain('This does not apply to a shipped Business or Integration event');
    expect(src).toContain('an Internal event used by an app named in `internalsVisibleTo`');
  });

  test('the release-state gate covers changes to existing events', () => {
    expect(read('CLAUDE.md')).toContain('This gate covers removing or changing an existing event too');
  });

  test('the agent reads the target side through a tool that can see it', () => {
    const src = read('.claude/agents/al-event-analyzer.md');
    expect(src).toContain('git grep');
    expect(src).toContain("git branch -r --list 'origin/release/*'");
  });

  test('the agent cites only validated rules and claims', () => {
    const src = read('.claude/agents/al-event-analyzer.md');
    expect(src).toContain('| AS0049 |');
    expect(src).not.toContain('SetLoadFields');
    expect(src).not.toContain('both must honour');
  });

  test('the inventory follows a changed value through unchanged callers to a raise (PR 53410)', () => {
    // A mapper changed to return a blank record; the events that hand that record to
    // subscribers were raised in a file the PR did not touch, so an inventory of the
    // changed files alone found no event and the break went unreported.
    const src = read('.claude/agents/al-event-analyzer.md');
    expect(src).toContain('reaches an event raise in a caller');
    expect(src).toContain('LSP incomingCalls');
  });

  test('existing subscribers that are re-pointed have an owner', () => {
    expect(read('.claude/agents/al-event-analyzer.md')).toContain('re-pointed to a different event');
    expect(read('.claude/agents/al-integration-analyzer.md')).toContain('Publisher isolation');
  });

  test('the integration analyzer keeps only the design of new events', () => {
    const src = read('.claude/agents/al-integration-analyzer.md');
    expect(src).toContain('### 1. Event Publisher/Subscriber Patterns (new events)');
    expect(src).toContain('al-event-analyzer');
  });
});
