import { describe, expect, it } from 'vitest';
import {
  evaluateEventGuard,
  isActionBotReviewer,
  threadHasRedAlertMarker,
} from '../src/source/event_guard';

const BOT_BODY = '**High** SQL injection\n<!-- rca-finding: fp-1 ruleId=SEC-SQLI -->';
const BOT_LOGIN = 'red-alert-bot[bot]';
const BOT_COMMENT = { body: BOT_BODY, user: { login: BOT_LOGIN } };

describe('isActionBotReviewer', () => {
  it('rejects bot and human reviewers when bot-login is not configured', () => {
    expect(isActionBotReviewer({ login: 'some-app[bot]', type: 'Bot' }, undefined)).toBe(false);
    expect(isActionBotReviewer({ login: 'red-alert[bot]', type: 'User' }, '')).toBe(false);
  });

  it('rejects human and other bot reviewers', () => {
    expect(isActionBotReviewer({ login: 'octocat', type: 'User' }, BOT_LOGIN)).toBe(false);
    expect(isActionBotReviewer({ login: 'other-bot[bot]', type: 'Bot' }, BOT_LOGIN)).toBe(false);
    expect(isActionBotReviewer(null, BOT_LOGIN)).toBe(false);
    expect(isActionBotReviewer({ login: '', type: 'Bot' }, BOT_LOGIN)).toBe(false);
  });

  it('matches the configured bot-login case-insensitively', () => {
    expect(isActionBotReviewer({ login: 'RedAlertApp', type: 'User' }, ' redalertapp ')).toBe(true);
    expect(isActionBotReviewer({ login: BOT_LOGIN, type: 'Bot' }, BOT_LOGIN)).toBe(true);
  });
});

describe('threadHasRedAlertMarker', () => {
  it('detects the marker in comments authored by the configured bot', () => {
    expect(threadHasRedAlertMarker({ thread: { comments: [BOT_COMMENT] } }, BOT_LOGIN)).toBe(true);
    expect(
      threadHasRedAlertMarker({ thread: { comments: { nodes: [BOT_COMMENT] } } }, BOT_LOGIN),
    ).toBe(true);
    expect(
      threadHasRedAlertMarker({ comment: { ...BOT_COMMENT, author: { login: BOT_LOGIN } } }, BOT_LOGIN),
    ).toBe(true);
  });

  it('ignores human threads and spoofed markers from other authors', () => {
    expect(
      threadHasRedAlertMarker({ thread: { comments: [{ body: 'Please fix this' }] } }, BOT_LOGIN),
    ).toBe(false);
    expect(
      threadHasRedAlertMarker(
        { thread: { comments: [{ body: BOT_BODY, user: { login: 'attacker' } }] } },
        BOT_LOGIN,
      ),
    ).toBe(false);
    expect(threadHasRedAlertMarker({ thread: { comments: [BOT_COMMENT] } }, undefined)).toBe(false);
    expect(threadHasRedAlertMarker({ thread: { comments: [] } }, BOT_LOGIN)).toBe(false);
  });
});

describe('evaluateEventGuard', () => {
  it('allows review_requested for the bot actor and forces reanalysis', () => {
    const decision = evaluateEventGuard(
      { action: 'review_requested', requested_reviewer: { login: BOT_LOGIN, type: 'Bot' } },
      { eventName: 'pull_request', botLogin: BOT_LOGIN },
    );
    expect(decision).toEqual({ allowed: true, forceReanalyze: true });
  });

  it('skips review_requested for a human reviewer', () => {
    const decision = evaluateEventGuard(
      { action: 'review_requested', requested_reviewer: { login: 'octocat', type: 'User' } },
      { eventName: 'pull_request', botLogin: BOT_LOGIN },
    );
    expect(decision.allowed).toBe(false);
    expect(decision.forceReanalyze).toBe(false);
  });

  it('allows marker-bearing review thread events and forces reanalysis', () => {
    const decision = evaluateEventGuard(
      {
        action: 'resolved',
        thread: { comments: [BOT_COMMENT] },
      },
      { eventName: 'pull_request_review_thread', botLogin: BOT_LOGIN },
    );
    expect(decision).toEqual({ allowed: true, forceReanalyze: true });
  });

  it('skips review thread events without the Red Alert marker', () => {
    const decision = evaluateEventGuard(
      {
        action: 'resolved',
        thread: { comments: [{ body: 'Human thread', user: { login: 'octocat' } }] },
      },
      { eventName: 'pull_request_review_thread', botLogin: BOT_LOGIN },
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
