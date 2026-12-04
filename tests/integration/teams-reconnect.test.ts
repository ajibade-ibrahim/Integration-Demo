/**
 * Reconnect cleanup for a Microsoft Teams account change.
 *
 * A credential that now points at a different tenant or user must not retain
 * the previous account's conversation mappings, messages or member snapshots.
 * The comparison reuses `outlookAccountChanged`; its edge cases are pinned in
 * the Outlook reconnect test, so this focuses on the destructive half.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { prisma } from "@/lib/prisma";
import { clearConversationDataForIntegration } from "@/core/repositories/conversation-mapping-repository";
import { NON_EXPIRING_AT, saveToken } from "@/core/repositories/token-repository";

const USER_ID = "user-teams-reconnect";
const INTEGRATION_ID = "integration-teams-reconnect";

beforeAll(async () => {
  await prisma.user.upsert({
    where: { id: USER_ID },
    create: { id: USER_ID, email: "teams-reconnect@example.test" },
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
      providerName: "teams",
      status: "active",
      instanceLabel: "Teams",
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
    metadata: { tid: "t1", oid: "o1", email: "old@contoso.example" },
  });

  const customer = await prisma.customer.create({
    data: {
      integrationId: INTEGRATION_ID,
      externalSourceId: "acme",
      name: "Acme",
    },
    select: { id: true },
  });

  const mapping = await prisma.conversationMapping.create({
    data: {
      integrationId: INTEGRATION_ID,
      conversationId: "chat:chat-1",
      conversationKind: "direct_chat",
      label: "Chat with Alice",
      customerId: customer.id,
    },
    select: { id: true },
  });

  await prisma.conversationMember.create({
    data: {
      integrationId: INTEGRATION_ID,
      mappingId: mapping.id,
      providerUserId: "alice",
      name: "Alice",
      isExternal: true,
    },
  });

  await prisma.conversationMessage.create({
    data: {
      integrationId: INTEGRATION_ID,
      externalSourceId: "chat:chat-1:m1",
      mappingId: mapping.id,
      authorId: "alice",
      authorIsExternal: true,
      threadRootId: "m1",
      bodyText: "hello",
      sentAt: new Date("2026-01-15T10:00:00Z"),
      direction: "received",
    },
  });
});

describe("clearConversationDataForIntegration", () => {
  it("removes mappings, messages and members, and resets the watermark", async () => {
    await clearConversationDataForIntegration(INTEGRATION_ID);

    expect(
      await prisma.conversationMapping.count({
        where: { integrationId: INTEGRATION_ID },
      })
    ).toBe(0);
    expect(
      await prisma.conversationMessage.count({
        where: { integrationId: INTEGRATION_ID },
      })
    ).toBe(0);
    expect(
      await prisma.conversationMember.count({
        where: { integrationId: INTEGRATION_ID },
      })
    ).toBe(0);

    const state = await prisma.integrationFunction.findFirstOrThrow({
      where: { integrationId: INTEGRATION_ID, functionName: "communication" },
    });
    expect(state.lastCompleteSyncAt).toBeNull();
    expect(state.syncFingerprint).toBeNull();
  });
});
