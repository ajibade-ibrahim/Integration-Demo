/**
 * An Outlook communication sync end to end.
 *
 * The provider runs against msw and the writer against the real test database,
 * so this covers the seam the unit tests cannot: folder resolution, the
 * mandatory Sent Items pass, dedupe by immutable id before body fetches,
 * direction from Sent Items child folders, and the complete-pass watermark.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";

import { prisma } from "@/lib/prisma";
import { bootstrap } from "@/core/bootstrap";
import { executeSync } from "@/core/sync/sync-engine";
import { saveMappings } from "@/core/repositories/mapping-repository";
import { defaultMappingsFor } from "@/core/providers/defaults-registry";
import { NON_EXPIRING_AT, saveToken } from "@/core/repositories/token-repository";
import { createFakeClock } from "@/core/sync/clock";

const USER_ID = "user-outlook-sync";
const INTEGRATION_ID = "integration-outlook-sync";
const GRAPH = "https://graph.microsoft.com/v1.0";
const OWNER = "owner@our-company.example";

const server = setupServer();

beforeAll(async () => {
  bootstrap();
  server.listen({ onUnhandledRequest: "error" });

  await prisma.user.upsert({
    where: { id: USER_ID },
    create: { id: USER_ID, email: "outlook-sync@example.test" },
    update: {},
  });
});

afterEach(() => server.resetHandlers());

afterAll(async () => {
  server.close();
  await prisma.user.delete({ where: { id: USER_ID } }).catch(() => {});
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.integration.deleteMany({ where: { id: INTEGRATION_ID } });
});

async function connect(): Promise<void> {
  await prisma.integration.create({
    data: {
      id: INTEGRATION_ID,
      userId: USER_ID,
      providerName: "outlook",
      status: "active",
      instanceLabel: "Outlook",
      functions: { create: [{ functionName: "communication" }] },
    },
  });

  await saveToken({
    integrationId: INTEGRATION_ID,
    accessToken: "fake-graph-token",
    expiresAt: NON_EXPIRING_AT,
    grantedScopes: [],
    metadata: { email: OWNER, tid: "tenant-1", oid: "object-1" },
  });

  await saveMappings(
    INTEGRATION_ID,
    "communication",
    defaultMappingsFor("communication", "outlook")
  );
}

async function seedParty(): Promise<void> {
  const customer = await prisma.customer.create({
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
      customerId: customer.id,
    },
  });
}

function message(
  id: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id,
    conversationId: `conversation-${id}`,
    isDraft: false,
    parentFolderId: "inbox",
    subject: `Subject ${id}`,
    bodyPreview: `Snippet ${id}`,
    sentDateTime: "2026-01-15T10:00:00Z",
    receivedDateTime: "2026-01-15T10:00:00Z",
    from: { emailAddress: { address: "alice@acme.example", name: "Alice" } },
    toRecipients: [{ emailAddress: { address: OWNER } }],
    ccRecipients: [],
    ...overrides,
  };
}

interface GraphFixture {
  main?: readonly Record<string, unknown>[];
  sentByFolder?: Record<string, readonly Record<string, unknown>[]>;
  bodies?: Record<string, Record<string, unknown> | "404">;
  sentChildFolders?: readonly string[];
}

interface Observed {
  mainFilters: string[];
  sentFilters: string[];
  preferHeaders: string[];
  folderUrls: string[];
  bodyFetches: Record<string, number>;
}

function serve(fixture: GraphFixture): Observed {
  const observed: Observed = {
    mainFilters: [],
    sentFilters: [],
    preferHeaders: [],
    folderUrls: [],
    bodyFetches: {},
  };

  const wellKnown: Record<string, string> = {
    sentitems: "sent",
    junkemail: "junk",
    deleteditems: "deleted",
  };

  server.use(
    http.get(`${GRAPH}/me/mailFolders/:name`, ({ request, params }) => {
      observed.folderUrls.push(request.url);
      const name = String(params["name"]);
      const id = wellKnown[name];
      if (id === undefined) {
        return HttpResponse.json({ error: { code: "ErrorInvalidIdMalformed" } }, { status: 400 });
      }
      return HttpResponse.json({ id });
    }),
    http.get(`${GRAPH}/me/mailFolders/:folderId/childFolders`, ({ request, params }) => {
      observed.folderUrls.push(request.url);
      if (params["folderId"] === "sent") {
        return HttpResponse.json({
          value: (fixture.sentChildFolders ?? ["sent-child"]).map((id) => ({
            id,
            displayName: id,
          })),
        });
      }
      return HttpResponse.json({ value: [] });
    }),
    http.get(`${GRAPH}/me/messages`, ({ request }) => {
      observed.mainFilters.push(
        new URL(request.url).searchParams.get("$filter") ?? ""
      );
      observed.preferHeaders.push(request.headers.get("prefer") ?? "");
      return HttpResponse.json({ value: fixture.main ?? [] });
    }),
    http.get(
      `${GRAPH}/me/mailFolders/:folderId/messages`,
      ({ request, params }) => {
        const folderId = String(params["folderId"]);
        observed.sentFilters.push(
          new URL(request.url).searchParams.get("$filter") ?? ""
        );
        observed.preferHeaders.push(request.headers.get("prefer") ?? "");
        return HttpResponse.json({
          value: fixture.sentByFolder?.[folderId] ?? [],
        });
      }
    ),
    http.get(`${GRAPH}/me/messages/:id`, ({ request, params }) => {
      const id = String(params["id"]);
      observed.bodyFetches[id] = (observed.bodyFetches[id] ?? 0) + 1;
      observed.preferHeaders.push(request.headers.get("prefer") ?? "");

      const body = fixture.bodies?.[id];
      if (body === "404" || body === undefined) {
        return new HttpResponse("not found", { status: 404 });
      }
      return HttpResponse.json({ body });
    })
  );

  return observed;
}

async function run(at = "2026-02-01T12:00:00Z") {
  return executeSync(INTEGRATION_ID, {
    trigger: "manual",
    clock: createFakeClock(Date.parse(at)),
  });
}

describe("an Outlook communication sync", () => {
  it("pages both the main window and Sent Items, dedupes, and skips excluded mail", async () => {
    await connect();
    await seedParty();

    const received = message("m-received", {
      subject: "Hello from Acme",
    });
    const sent = message("m-sent", {
      parentFolderId: "sent",
      from: { emailAddress: { address: OWNER } },
      toRecipients: [{ emailAddress: { address: "alice@acme.example" } }],
    });
    const sentChild = message("m-sent-child", {
      parentFolderId: "sent-child",
      from: { emailAddress: { address: OWNER } },
      toRecipients: [{ emailAddress: { address: "alice@acme.example" } }],
    });
    const duplicate = message("m-dup", {
      parentFolderId: "sent",
      from: { emailAddress: { address: OWNER } },
      toRecipients: [{ emailAddress: { address: "alice@acme.example" } }],
    });
    const draft = message("m-draft", { isDraft: true });
    const junk = message("m-junk", { parentFolderId: "junk" });
    const unmatched = message("m-unmatched", {
      from: { emailAddress: { address: "stranger@other.example" } },
    });

    const observed = serve({
      main: [received, duplicate, draft, junk, unmatched],
      sentByFolder: { sent: [sent, duplicate], "sent-child": [sentChild] },
      bodies: {
        "m-received": {
          contentType: "html",
          content: "<p>Hi <b>there</b></p>",
        },
        "m-sent": { contentType: "text", content: "Sent body" },
        "m-sent-child": { contentType: "text", content: "Child body" },
        "m-dup": { contentType: "text", content: "Duplicate body" },
        // Deliberately absent for draft/junk/unmatched: the handler must not
        // ask for a body it has already decided not to store.
      },
    });

    const result = await run();

    expect(result.status).toBe("success");
    expect(result.recordCounts.emailMessage).toBe(4);

    const messages = await prisma.emailMessage.findMany({
      where: { integrationId: INTEGRATION_ID },
      include: { participants: true },
      orderBy: { externalSourceId: "asc" },
    });
    const byId = new Map(
      messages.map((row) => [row.externalSourceId, row] as const)
    );

    expect([...byId.keys()]).toEqual([
      "m-dup",
      "m-received",
      "m-sent",
      "m-sent-child",
    ]);

    const receivedRow = byId.get("m-received");
    expect(receivedRow).toMatchObject({
      subject: "Hello from Acme",
      fromEmail: "alice@acme.example",
      direction: "received",
      bodyHtml: "<p>Hi <b>there</b></p>",
      bodyText: "Hi there",
    });
    expect(receivedRow?.participants).toHaveLength(2);
    expect(
      receivedRow?.participants.filter((row) => row.isPrimary)
    ).toHaveLength(1);
    expect(
      receivedRow?.participants.find((row) => row.isPrimary)?.matchKind
    ).toBe("contact_email");

    expect(byId.get("m-sent")?.direction).toBe("sent");
    expect(byId.get("m-sent")?.bodyText).toBe("Sent body");
    expect(byId.get("m-sent-child")?.direction).toBe("sent");
    expect(byId.get("m-dup")?.direction).toBe("sent");

    expect(byId.has("m-draft")).toBe(false);
    expect(byId.has("m-junk")).toBe(false);
    expect(byId.has("m-unmatched")).toBe(false);

    expect(observed.bodyFetches).toEqual({
      "m-received": 1,
      "m-sent": 1,
      "m-sent-child": 1,
      "m-dup": 1,
    });
    expect(observed.bodyFetches["m-dup"]).toBe(1);

    // Every message request, including the Sent Items child folder and the body
    // GET, must carry the immutable-id preference.
    expect(observed.preferHeaders.length).toBeGreaterThan(0);
    for (const header of observed.preferHeaders) {
      expect(header).toContain('IdType="ImmutableId"');
    }

    // Well-known folders are addressed by path segment. Graph v1.0 `mailFolder`
    // has no `wellKnownName` property, so selecting it is the live 400 this
    // guards against.
    expect(
      observed.folderUrls.some((url) =>
        url.includes("/me/mailFolders/sentitems")
      )
    ).toBe(true);
    expect(
      observed.folderUrls.some((url) =>
        url.includes("/me/mailFolders/junkemail")
      )
    ).toBe(true);
    expect(
      observed.folderUrls.some((url) =>
        url.includes("/me/mailFolders/deleteditems")
      )
    ).toBe(true);
    for (const url of observed.folderUrls) {
      expect(url).not.toContain("wellKnownName");
    }

    const state = await prisma.integrationFunction.findFirstOrThrow({
      where: { integrationId: INTEGRATION_ID, functionName: "communication" },
    });
    expect(state.lastCompleteSyncAt).not.toBeNull();
    expect(state.syncFingerprint).not.toBeNull();
  });

  it("uses the overlap window in both filters on the second run", async () => {
    await connect();
    await seedParty();

    const observed = serve({ main: [], sentByFolder: {} });

    await run("2026-02-01T12:00:00Z");
    await run("2026-02-03T12:00:00Z");

    expect(observed.mainFilters[0]).toContain("receivedDateTime ge 2025-02-01");
    expect(observed.mainFilters[1]).toContain("receivedDateTime ge 2026-01-30");
    // Both the Sent Items root and its child are paged on each run, so assert
    // over the set of filters rather than one folder's position.
    expect(
      observed.sentFilters.some((filter) =>
        filter.includes("sentDateTime ge 2025-02-01")
      )
    ).toBe(true);
    expect(
      observed.sentFilters.some((filter) =>
        filter.includes("sentDateTime ge 2026-01-30")
      )
    ).toBe(true);
  });

  it("does not call Graph at all when there are no known parties", async () => {
    await connect();

    const result = await run();

    expect(result.status).toBe("success");
    expect(result.coverage.functions[0]?.skippedReason).toBe("no known parties");
    const state = await prisma.integrationFunction.findFirstOrThrow({
      where: { integrationId: INTEGRATION_ID, functionName: "communication" },
    });
    expect(state.lastCompleteSyncAt).toBeNull();
    expect(state.syncFingerprint).toBeNull();
  });

  it("skips a body GET that returns 404 without failing the run", async () => {
    await connect();
    await seedParty();

    const observed = serve({
      main: [message("m-vanished")],
      sentByFolder: {},
      bodies: { "m-vanished": "404" },
    });

    const result = await run();

    expect(result.status).toBe("success");
    expect(result.recordCounts.emailMessage).toBe(0);
    expect(observed.bodyFetches["m-vanished"]).toBe(1);
    expect(
      await prisma.emailMessage.count({ where: { integrationId: INTEGRATION_ID } })
    ).toBe(0);
  });
});
