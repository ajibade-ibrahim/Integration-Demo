/**
 * A Microsoft Teams communication sync end to end.
 *
 * The handler runs against msw's Microsoft Graph fake and the writer against the
 * real test database. This covers the seam the unit tests cannot: composite
 * conversation ids, channel replies, chat messages, member snapshots,
 * attribution through the mapped customer, soft-deleted tombstones, and the
 * complete-pass watermark.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";

import { bootstrap } from "@/core/bootstrap";
import { executeSync } from "@/core/sync/sync-engine";
import { saveMappings } from "@/core/repositories/mapping-repository";
import { defaultMappingsFor } from "@/core/providers/defaults-registry";
import { NON_EXPIRING_AT, saveToken } from "@/core/repositories/token-repository";
import { createFakeClock } from "@/core/sync/clock";
import { upsertConversationMapping } from "@/core/repositories/conversation-mapping-repository";
import { prisma } from "@/lib/prisma";

const USER_ID = "user-teams-sync";
const INTEGRATION_ID = "integration-teams-sync";
const GRAPH = "https://graph.microsoft.com/v1.0";

const server = setupServer();

const TENANT = "T1";

let channelRoot: Record<string, unknown>;
let channelReplies: unknown[];
let chatMessages: unknown[];

beforeAll(async () => {
  process.env["TEAMS_API_BASE"] = GRAPH;
  bootstrap();
  server.listen({ onUnhandledRequest: "error" });
  await prisma.user.upsert({
    where: { id: USER_ID },
    create: { id: USER_ID, email: "teams-sync@example.test" },
    update: {},
  });
});

afterEach(() => {
  server.resetHandlers();
});

afterAll(async () => {
  server.close();
  delete process.env["TEAMS_API_BASE"];
  await prisma.user.delete({ where: { id: USER_ID } }).catch(() => {});
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.integration.deleteMany({ where: { id: INTEGRATION_ID } });
  channelRoot = message("m1", "me", "Internal note about Acme", {
    created: "2026-01-15T10:00:00Z",
  });
  channelReplies = [
    message("r1", "alice", "Thanks, Alice", {
      created: "2026-01-16T10:00:00Z",
      replyToId: "m1",
    }),
  ];
  chatMessages = [
    message("c1", "alice", "Hello from Teams", {
      created: "2026-01-17T10:00:00Z",
    }),
  ];
});

function json(body: unknown) {
  return HttpResponse.json(body as Record<string, unknown>);
}

function message(
  id: string,
  userId: string,
  text: string,
  options: { created: string; replyToId?: string; deleted?: string }
): Record<string, unknown> {
  return {
    id,
    messageType: "message",
    createdDateTime: options.created,
    lastModifiedDateTime: options.deleted ?? options.created,
    ...(options.deleted === undefined ? {} : { deletedDateTime: options.deleted }),
    ...(options.replyToId === undefined ? {} : { replyToId: options.replyToId }),
    ...(options.deleted !== undefined
      ? {}
      : { from: { user: { id: userId, displayName: userId } } }),
    body: { contentType: "html", content: `<p>${text}</p>` },
  };
}

function serveGraph(): void {
  server.use(
    http.get(`${GRAPH}/users/me`, () =>
      json({
        id: "me",
        displayName: "Me",
        mail: "me@our-company.example",
      })
    ),
    // External authors may be unreadable through /users; the member snapshot is
    // the documented fallback.
    http.get(`${GRAPH}/users/alice`, () =>
      HttpResponse.json({ error: { code: "Forbidden" } }, { status: 403 })
    ),
    http.get(`${GRAPH}/teams/teamA/channels/chanA/messages`, () =>
      json({ value: [channelRoot] })
    ),
    http.get(`${GRAPH}/teams/teamA/channels/chanA/messages/m1/replies`, () =>
      json({ value: channelReplies })
    ),
    http.get(`${GRAPH}/teams/teamA/channels/chanA/allMembers`, () =>
      json({ value: members() })
    ),
    http.get(`${GRAPH}/chats/chatA/messages`, () =>
      json({ value: chatMessages })
    ),
    http.get(`${GRAPH}/chats/chatA/members`, () => json({ value: members() }))
  );
}

function members(): unknown[] {
  return [
    { userId: "me", displayName: "Me", tenantId: TENANT, roles: [] },
    {
      userId: "alice",
      displayName: "Alice External",
      email: "alice@acme.example",
      tenantId: "T2",
      roles: [],
    },
  ];
}

async function connect(): Promise<void> {
  await prisma.integration.create({
    data: {
      id: INTEGRATION_ID,
      userId: USER_ID,
      providerName: "teams",
      status: "active",
      instanceLabel: "Teams",
      functions: { create: [{ functionName: "communication" }] },
    },
  });

  await saveToken({
    integrationId: INTEGRATION_ID,
    accessToken: "fake-teams-token",
    expiresAt: NON_EXPIRING_AT,
    grantedScopes: [],
    metadata: {
      tid: TENANT,
      oid: "me",
      email: "me@our-company.example",
    },
  });

  await saveMappings(
    INTEGRATION_ID,
    "communication",
    defaultMappingsFor("communication", "teams")
  );
}

async function seedParties(): Promise<string> {
  const acme = await prisma.customer.create({
    data: {
      integrationId: INTEGRATION_ID,
      externalSourceId: "acme",
      name: "Acme",
      email: "alice@acme.example",
      domain: "acme.example",
    },
    select: { id: true },
  });
  await prisma.contact.create({
    data: {
      integrationId: INTEGRATION_ID,
      externalSourceId: "alice",
      name: "Alice",
      email: "alice@acme.example",
      customerId: acme.id,
    },
  });
  return acme.id;
}

async function syncAt(iso: string) {
  return executeSync(INTEGRATION_ID, {
    trigger: "manual",
    clock: createFakeClock(Date.parse(iso)),
  });
}

describe("a Microsoft Teams communication sync", () => {
  it("writes channel roots, replies and chats with mapping attribution", async () => {
    await connect();
    const acmeId = await seedParties();
    await upsertConversationMapping({
      integrationId: INTEGRATION_ID,
      conversationId: "channel:teamA:chanA",
      kind: "shared_channel",
      label: "Acme Team / Support",
      customerId: acmeId,
    });
    await upsertConversationMapping({
      integrationId: INTEGRATION_ID,
      conversationId: "chat:chatA",
      kind: "direct_chat",
      label: "Chat with Alice",
      customerId: acmeId,
    });

    serveGraph();
    const result = await syncAt("2026-02-01T12:00:00Z");

    expect(result.status).toBe("success");
    expect(result.recordCounts.conversationMessage).toBe(3);

    const messages = await prisma.conversationMessage.findMany({
      where: { integrationId: INTEGRATION_ID },
      include: { mapping: true, authorContact: true },
    });
    expect(messages).toHaveLength(3);

    const root = messages.find(
      (row) => row.externalSourceId === "channel:teamA:chanA:m1"
    );
    expect(root).toMatchObject({
      authorId: "me",
      authorName: "Me",
      authorIsExternal: false,
      threadRootId: "m1",
      direction: "sent",
      bodyText: "Internal note about Acme",
      deletedAt: null,
    });
    expect(root?.mapping.customerId).toBe(acmeId);
    expect(root?.authorContact).toBeNull();

    const reply = messages.find(
      (row) => row.externalSourceId === "channel:teamA:chanA:m1:reply:r1"
    );
    expect(reply).toMatchObject({
      authorId: "alice",
      authorName: "Alice External",
      authorEmail: "alice@acme.example",
      authorIsExternal: true,
      threadRootId: "m1",
      direction: "received",
      bodyText: "Thanks, Alice",
    });
    expect(reply?.authorContact).toMatchObject({
      email: "alice@acme.example",
      customerId: acmeId,
    });

    const chat = messages.find(
      (row) => row.externalSourceId === "chat:chatA:c1"
    );
    expect(chat).toMatchObject({
      authorId: "alice",
      threadRootId: "c1",
      direction: "received",
      bodyText: "Hello from Teams",
    });

    const members = await prisma.conversationMember.findMany({
      where: { integrationId: INTEGRATION_ID },
      orderBy: { providerUserId: "asc" },
    });
    expect(members).toHaveLength(4);
    expect(members.map((member) => member.providerUserId)).toEqual([
      "alice",
      "alice",
      "me",
      "me",
    ]);
    expect(
      members.filter((member) => member.isExternal).map((member) => member.providerUserId)
    ).toEqual(["alice", "alice"]);
  });

  it("tombstones a deleted message without deleting the row or its author", async () => {
    await connect();
    const acmeId = await seedParties();
    await upsertConversationMapping({
      integrationId: INTEGRATION_ID,
      conversationId: "chat:chatA",
      kind: "direct_chat",
      label: "Chat with Alice",
      customerId: acmeId,
    });

    serveGraph();
    await syncAt("2026-02-01T12:00:00Z");

    // The provider now reports the same message as deleted, with no author.
    chatMessages = [
      message("c1", "alice", "Hello from Teams", {
        created: "2026-01-17T10:00:00Z",
        deleted: "2026-02-02T09:00:00Z",
      }),
    ];

    const result = await syncAt("2026-02-03T12:00:00Z");
    expect(result.status).toBe("success");

    const row = await prisma.conversationMessage.findUniqueOrThrow({
      where: {
        integrationId_externalSourceId: {
          integrationId: INTEGRATION_ID,
          externalSourceId: "chat:chatA:c1",
        },
      },
    });

    expect(row.authorId).toBe("alice");
    expect(row.deletedAt).not.toBeNull();
    expect(row.bodyText).toBeNull();
    expect(row.snippet).toBeNull();
    expect(row.direction).toBe("received");

    // A second run must not create a duplicate row for the same message.
    expect(
      await prisma.conversationMessage.count({
        where: { integrationId: INTEGRATION_ID },
      })
    ).toBe(1);
  });

  it("withholds completeness when only one conversation is forbidden", async () => {
    await connect();
    const acmeId = await seedParties();
    await upsertConversationMapping({
      integrationId: INTEGRATION_ID,
      conversationId: "channel:teamA:chanA",
      kind: "shared_channel",
      label: "Acme Team / Support",
      customerId: acmeId,
    });
    await upsertConversationMapping({
      integrationId: INTEGRATION_ID,
      conversationId: "chat:chatA",
      kind: "direct_chat",
      label: "Chat with Alice",
      customerId: acmeId,
    });

    serveGraph();
    server.use(
      http.get(`${GRAPH}/chats/chatA/messages`, () =>
        HttpResponse.json({ error: { code: "Forbidden" } }, { status: 403 })
      )
    );

    const result = await syncAt("2026-02-01T12:00:00Z");

    // The channel still writes, but the handler's final page withholds
    // completeness, so the watermark does not advance and the next run retries
    // the denied chat. (A per-conversation 403 is a warning, not a failed run,
    // matching Slack's skippable-conversation behavior.)
    expect(result.status).toBe("success");
    expect(result.recordCounts.conversationMessage).toBeGreaterThan(0);

    const state = await prisma.integrationFunction.findFirstOrThrow({
      where: { integrationId: INTEGRATION_ID, functionName: "communication" },
    });
    expect(state.lastCompleteSyncAt).toBeNull();
  });

  it("fails the run when every mapped conversation is forbidden", async () => {
    await connect();
    const acmeId = await seedParties();
    await upsertConversationMapping({
      integrationId: INTEGRATION_ID,
      conversationId: "chat:chatA",
      kind: "direct_chat",
      label: "Chat with Alice",
      customerId: acmeId,
    });
    await upsertConversationMapping({
      integrationId: INTEGRATION_ID,
      conversationId: "channel:teamA:chanA",
      kind: "shared_channel",
      label: "Acme Team / Support",
      customerId: acmeId,
    });

    // Members are readable; the message lists are not.
    server.use(
      http.get(`${GRAPH}/chats/chatA/members`, () => json({ value: members() })),
      http.get(`${GRAPH}/teams/teamA/channels/chanA/allMembers`, () =>
        json({ value: members() })
      ),
      http.get(`${GRAPH}/chats/chatA/messages`, () =>
        HttpResponse.json({ error: { code: "Forbidden" } }, { status: 403 })
      ),
      http.get(`${GRAPH}/teams/teamA/channels/chanA/messages`, () =>
        HttpResponse.json({ error: { code: "Forbidden" } }, { status: 403 })
      )
    );

    const result = await syncAt("2026-02-01T12:00:00Z");
    expect(result.status).toBe("failed");
    expect(
      await prisma.conversationMessage.count({
        where: { integrationId: INTEGRATION_ID },
      })
    ).toBe(0);
  });
});
