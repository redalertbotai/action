import { describe, expect, it } from 'vitest';
import {
  evaluateEventGuard,
  isActionBotReviewer,
  threadHasRedAlertMarker,
} from '../src/source/event_guard';

const BOT_BODY = '**High** SQL injection\n<!-- rca-finding: fp-1 ruleId=SEC-SQLI -->';

describe('isActionBotReviewer', () => {
  it('accepts Bot types and [bot] logins by default', () => {
    expect(isActionBotReviewer({ login: 'some-app[bot]', type: 'Bot' }, undefined)).toBe(true);
    expect(isActionBotReviewer({ login: 'red-alert[bot]', type: 'User' }, undefined)).toBe(true);
  });

  it('rejects human reviewers', () => {
    expect(isActionBotReviewer({ login: 'octocat', type: 'User' }, undefined)).toBe(false);
    expect(isActionBotReviewer(null, undefined)).toBe(false);
    expect(isActionBotReviewer({ login: '', type: 'Bot' }, undefined)).toBe(false);
  });

  it('matches the configured bot-login case-insensitively', () => {
    expect(isActionBotReviewer({ login: 'RedAlertApp', type: 'User' }, ' redalertapp ')).toBe(true);
    expect(isActionBotReviewer({ login: 'other-bot[bot]', type: 'Bot' }, 'redalertapp')).toBe(false);
  });
});

describe('threadHasRedAlertMarker', () => {
  it('detects the marker in thread comments arrays and node lists', () => {
    expect(threadHasRedAlertMarker({ thread: { comments: [{ body: BOT_BODY }] } })).toBe(true);
    expect(
      threadHasRedAlertMarker({ thread: { comments: { nodes: [{ body: BOT_BODY }] } } }),
    ).toBe(true);
    expect(threadHasRedAlertMarker({ comment: { body: BOT_BODY } })).toBe(true);
  });

  it('ignores human threads without the marker', () => {
    expect(
      threadHasRedAlertMarker({ thread: { comments: [{ body: 'Please fix this' }] } }),
    ).toBe(false);
    expect(threadHasRedAlertMarker({ thread: { comments: [] } })).toBe(false);
  });
});

describe('evaluateEventGuard', () => {
  it('allows review_requested for the bot actor and forces reanalysis', () => {
    const decision = evaluateEventGuard(
      { action: 'review_requested', requested_reviewer: { login: 'red-alert-bot[bot]', type: 'Bot' } },
      { eventName: 'pull_request' },
    );
    expect(decision).toEqual({ allowed: true, forceReanalyze: true });
  });

  it('skips review_requested for a human reviewer', () => {
    const decision = evaluateEventGuard(
      { action: 'review_requested', requested_reviewer: { login: 'octocat', type: 'User' } },
      { eventName: 'pull_request' },
    );
    expect(decision.allowed).toBe(false);
    expect(decision.forceReanalyze).toBe(false);
  });

  it('allows marker-bearing review thread events and forces reanalysis', () => {
    const decision = evaluateEventGuard(
      {
        action: 'resolved',
        thread: { comments: [{ body: BOT_BODY }] },
      },
      { eventName: 'pull_request_review_thread' },
    );
    expect(decision).toEqual({ allowed: true, forceReanalyze: true });
  });

  it('skips review thread events without the Red Alert marker', () => {
    const decision = evaluateEventGuard(
      {
        action: 'resolved',
        thread: { comments: [{ body: 'Human thread' }] },
      },
      { eventName: 'pull_request_review_thread' },
    );
    expect(decision.allowed).toBe(false);
  });

  it('allows regular pull_request events without forcing reanalysis', () => {
    expect(evaluateEventGuard({ action: 'opened' }, { eventName: 'pull_request' })).toEqual({
      allowed: true,
      forceReanalyze: false,
    });
  });
});
