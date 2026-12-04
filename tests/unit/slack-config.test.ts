import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  DEFAULT_CONVERSATION_MESSAGE_LIMIT,
  MAX_CONVERSATION_MESSAGE_LIMIT,
  MIN_CONVERSATION_MESSAGE_LIMIT,
  conversationMessageLimit,
} from "@/core/communication/config";

const KEY = "CONVERSATION_MESSAGE_LIMIT";
const LEGACY_KEY = "SLACK_CONVERSATION_MESSAGE_LIMIT";
const saved = process.env[KEY];
const savedLegacy = process.env[LEGACY_KEY];

beforeEach(() => {
  delete process.env[KEY];
  delete process.env[LEGACY_KEY];
});

afterEach(() => {
  delete process.env[KEY];
  delete process.env[LEGACY_KEY];
  if (saved !== undefined) process.env[KEY] = saved;
  if (savedLegacy !== undefined) process.env[LEGACY_KEY] = savedLegacy;
});

describe("conversation message limit", () => {
  it("defaults when unset or blank", () => {
    expect(conversationMessageLimit()).toBe(DEFAULT_CONVERSATION_MESSAGE_LIMIT);

    process.env[KEY] = "   ";
    expect(conversationMessageLimit()).toBe(DEFAULT_CONVERSATION_MESSAGE_LIMIT);
  });

  it("falls back to the default for a malformed value", () => {
    process.env[KEY] = "not-a-number";
    expect(conversationMessageLimit()).toBe(DEFAULT_CONVERSATION_MESSAGE_LIMIT);
  });

  it("accepts a value inside the window", () => {
    process.env[KEY] = "25";
    expect(conversationMessageLimit()).toBe(25);
  });

  it("accepts the legacy Slack spelling as a fallback", () => {
    process.env[LEGACY_KEY] = "40";
    expect(conversationMessageLimit()).toBe(40);

    // The new name wins when both are set.
    process.env[KEY] = "30";
    expect(conversationMessageLimit()).toBe(30);
  });

  it("clamps below the minimum instead of loading nothing", () => {
    process.env[KEY] = "0";
    expect(conversationMessageLimit()).toBe(MIN_CONVERSATION_MESSAGE_LIMIT);

    process.env[KEY] = "-10";
    expect(conversationMessageLimit()).toBe(MIN_CONVERSATION_MESSAGE_LIMIT);
  });

  it("clamps above the maximum instead of loading everything", () => {
    process.env[KEY] = "99999";
    expect(conversationMessageLimit()).toBe(MAX_CONVERSATION_MESSAGE_LIMIT);
  });
});
