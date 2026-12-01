/**
 * Reconnect cleanup for the Outlook mailbox change.
 *
 * The helper is the destructive half of the reconnect comparison: if a
 * credential now points at a different Microsoft account, the stored messages
 * belong to the previous mailbox and must not survive. The comparison itself is
 * pure, so its edge cases are pinned here without a token exchange.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { prisma } from "@/lib/prisma";
import { clearEmailMessageDataForIntegration } from "@/core/repositories/email-message-repository";
import { outlookAccountChanged } from "@/core/oauth/oauth-service";
import { NON_EXPIRING_AT, saveToken } from "@/core/repositories/token-repository";

const USER_ID = "user-outlook-reconnect";
const INTEGRATION_ID = "integration-outlook-reconnect";

beforeAll(async () => {
  await prisma.user.upsert({
    where: { id: USER_ID },
    create: { id: USER_ID, email: "outlook-reconnect@example.test" },
    update: {},
  });
});

afterAll(async () => {
  await prisma.user.delete({ where: { id: USER_ID } }).catch(() => {});
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.integration.deleteMany({ where: { id: INTEGRATION_ID } });

  await prisma.integration.create({
    data: {
      id: INTEGRATION_ID,
      userId: USER_ID,
      providerName: "outlook",
      status: "active",
      instanceLabel: "Outlook",
      functions: {
        create: [
          {
            functionName: "communication",
            lastCompleteSyncAt: new Date("2026-02-01T12:00:00Z"),
            syncFingerprint: "old-fingerprint",
          },
        ],
      },
    },
  });

  await saveToken({
    integrationId: INTEGRATION_ID,
    accessToken: "old-token",
    expiresAt: NON_EXPIRING_AT,
    grantedScopes: [],
    metadata: { email: "old@contoso.example", tid: "t1", oid: "o1" },
  });

  await prisma.emailMessage.create({
    data: {
      integrationId: INTEGRATION_ID,
      externalSourceId: "old-message-1",
      subject: "Old mail",
      sentAt: new Date("2026-01-15T10:00:00Z"),
      direction: "received",
    },
  });
});

describe("clearEmailMessageDataForIntegration", () => {
  it("deletes the integration's messages and resets the communication watermark", async () => {
    await clearEmailMessageDataForIntegration(INTEGRATION_ID);

    expect(
      await prisma.emailMessage.count({ where: { integrationId: INTEGRATION_ID } })
    ).toBe(0);

    const state = await prisma.integrationFunction.findFirstOrThrow({
      where: { integrationId: INTEGRATION_ID, functionName: "communication" },
    });
    expect(state.lastCompleteSyncAt).toBeNull();
    expect(state.syncFingerprint).toBeNull();
  });

  it("leaves another integration's mailbox alone", async () => {
    const other = await prisma.integration.create({
      data: {
        id: `${INTEGRATION_ID}-other`,
        userId: USER_ID,
        providerName: "outlook",
        status: "active",
        instanceLabel: "Other Outlook",
        functions: { create: [{ functionName: "communication" }] },
      },
      select: { id: true },
    });

    await prisma.emailMessage.create({
      data: {
        integrationId: other.id,
        externalSourceId: "other-message",
        sentAt: new Date("2026-01-15T10:00:00Z"),
        direction: "received",
      },
    });

    try {
      await clearEmailMessageDataForIntegration(INTEGRATION_ID);
      expect(
        await prisma.emailMessage.count({
          where: { integrationId: other.id },
        })
      ).toBe(1);
    } finally {
      await prisma.integration.deleteMany({ where: { id: other.id } });
    }
  });
});

describe("outlookAccountChanged", () => {
  it("treats the same tid:oid as the same account even if the alias changed", () => {
    expect(
      outlookAccountChanged(
        { tid: "t1", oid: "o1", email: "old@contoso.example" },
        { tid: "t1", oid: "o1", email: "new@contoso.example" }
      )
    ).toBe(false);
  });

  it("detects a different account from the authoritative pair", () => {
    expect(
      outlookAccountChanged(
        { tid: "t1", oid: "o1", email: "same@contoso.example" },
        { tid: "t1", oid: "o2", email: "same@contoso.example" }
      )
    ).toBe(true);
  });

  it("falls back to a case-insensitive mailbox comparison when the pair is incomplete", () => {
    expect(
      outlookAccountChanged(
        { email: "Owner@Contoso.Example" },
        { email: "owner@contoso.example" }
      )
    ).toBe(false);
    expect(
      outlookAccountChanged(
        { email: "owner@contoso.example" },
        { email: "other@contoso.example" }
      )
    ).toBe(true);
    expect(
      outlookAccountChanged(
        { preferred_username: "owner@contoso.example" },
        { email: "other@contoso.example" }
      )
    ).toBe(true);
  });

  it("never clears when one side cannot name a principal", () => {
    expect(outlookAccountChanged({}, { email: "other@contoso.example" })).toBe(
      false
    );
    expect(outlookAccountChanged({ email: "owner@contoso.example" }, {})).toBe(
      false
    );
    expect(outlookAccountChanged({ tid: "t1" }, { oid: "o1" })).toBe(false);
  });
});
