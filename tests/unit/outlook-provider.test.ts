import { afterEach, describe, expect, it, vi } from "vitest";

import {
  OUTLOOK_AUTHORITY,
  OUTLOOK_COMMUNICATION_SCOPES,
  outlookProvider,
} from "@/core/providers/outlook/provider";
import { externalIdScopeValue } from "@/core/registries/provider-registry";

function oauthAuth() {
  const auth = outlookProvider.auth;
  if (auth.kind !== "oauth") throw new Error("expected an OAuth provider");
  return auth;
}

function idToken(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString(
    "base64url"
  );
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.signature`;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Outlook provider definition", () => {
  it("declares the delegated read-only scopes and a common authority", () => {
    expect(OUTLOOK_COMMUNICATION_SCOPES).toEqual([
      "openid",
      "offline_access",
      "https://graph.microsoft.com/User.Read",
      "https://graph.microsoft.com/Mail.Read",
    ]);

    const auth = oauthAuth();
    expect(OUTLOOK_AUTHORITY).toBe(
      "https://login.microsoftonline.com/common/oauth2/v2.0"
    );
    expect(auth.authorizeEndpoint).toBe(`${OUTLOOK_AUTHORITY}/authorize`);
    expect(auth.tokenEndpoint).toBe(`${OUTLOOK_AUTHORITY}/token`);
    expect(auth.revokeEndpoint).toBeUndefined();
    expect(auth.revokeCredential).toBeUndefined();
    expect(outlookProvider.label).toBe("Microsoft Outlook");
    expect(outlookProvider.externalIdScope).toBe("tenant");
  });

  it("asks for an account picker and the exact requested scopes", () => {
    const params = oauthAuth().buildAuthorizeParams({
      clientId: "client",
      redirectUri: "https://app.test/api/oauth/outlook/callback",
      scopes: [...OUTLOOK_COMMUNICATION_SCOPES],
      state: "state",
    });

    expect(params.get("client_id")).toBe("client");
    expect(params.get("response_type")).toBe("code");
    expect(params.get("response_mode")).toBe("query");
    expect(params.get("prompt")).toBe("select_account");
    expect(params.get("redirect_uri")).toBe(
      "https://app.test/api/oauth/outlook/callback"
    );
    expect(params.get("scope")).toBe(OUTLOOK_COMMUNICATION_SCOPES.join(" "));
  });

  it("captures a rotated refresh token, id-token claims, and canonical scopes", () => {
    const token = idToken({
      tid: "tenant-1",
      oid: "object-1",
      preferred_username: "owner@contoso.example",
      email: "owner@contoso.example",
      name: "Owner",
    });

    const parsed = oauthAuth().parseTokenResponse({
      access_token: "access",
      refresh_token: "rotated-refresh",
      expires_in: "3599",
      id_token: token,
      scope:
        "https%3A%2F%2Fgraph.microsoft.com%2Fmail.read " +
        "https%3A%2F%2Fgraph.microsoft.com%2Fuser.read",
    });

    expect(parsed).toMatchObject({
      accessToken: "access",
      refreshToken: "rotated-refresh",
      expiresInSeconds: 3599,
      metadata: {
        tid: "tenant-1",
        oid: "object-1",
        preferred_username: "owner@contoso.example",
        email: "owner@contoso.example",
        name: "Owner",
      },
    });
    expect(new Set(parsed.grantedScopes)).toEqual(
      new Set([
        "https://graph.microsoft.com/Mail.Read",
        "https://graph.microsoft.com/User.Read",
        "openid",
        "offline_access",
      ])
    );
  });

  it("normalizes bare and lower-case scope names to the declared strings", () => {
    const parsed = oauthAuth().parseTokenResponse({
      access_token: "access",
      refresh_token: "refresh",
      id_token: idToken({ tid: "t", oid: "o" }),
      scope: "mail.read user.read",
    });

    expect(parsed.grantedScopes).toEqual([
      "https://graph.microsoft.com/Mail.Read",
      "https://graph.microsoft.com/User.Read",
      "openid",
      "offline_access",
    ]);
  });

  it("treats an absent scope as no grant, not as OIDC-only", () => {
    const parsed = oauthAuth().parseTokenResponse({
      access_token: "access",
      refresh_token: "refresh",
      id_token: idToken({ tid: "t", oid: "o" }),
    });

    expect(parsed.grantedScopes).toEqual([]);
  });

  it("does not add OIDC scopes when the corresponding token is absent", () => {
    const parsed = oauthAuth().parseTokenResponse({
      access_token: "access",
      scope: "mail.read",
    });

    expect(parsed.grantedScopes).toEqual([
      "https://graph.microsoft.com/Mail.Read",
    ]);
  });

  it("does not fail the exchange on a malformed id_token", () => {
    const parsed = oauthAuth().parseTokenResponse({
      access_token: "access",
      refresh_token: "refresh",
      id_token: "not-a-jwt",
      scope: "mail.read",
    });

    expect(parsed.accessToken).toBe("access");
    expect(parsed.metadata).toEqual({});
    expect(parsed.grantedScopes).toContain(
      "https://graph.microsoft.com/Mail.Read"
    );
  });

  it("falls back to 3600 seconds for a missing or invalid expires_in", () => {
    expect(
      oauthAuth().parseTokenResponse({ access_token: "a", expires_in: "soon" })
        .expiresInSeconds
    ).toBe(3600);
    expect(
      oauthAuth().parseTokenResponse({ access_token: "a" }).expiresInSeconds
    ).toBe(3600);
  });

  it("requires an access_token", () => {
    expect(() => oauthAuth().parseTokenResponse({})).toThrow(
      /no access_token/
    );
  });
});

describe("Outlook tenant scope", () => {
  it("prefers tid:oid, then oid, and never falls back to a mutable email", () => {
    expect(
      externalIdScopeValue(outlookProvider, { tid: "t1", oid: "o1" })
    ).toBe("t1:o1");
    expect(externalIdScopeValue(outlookProvider, { oid: "o1" })).toBe("o1");
    expect(
      externalIdScopeValue(outlookProvider, {
        email: "owner@contoso.example",
      })
    ).toBeUndefined();
    expect(externalIdScopeValue(outlookProvider, { tid: "t1" })).toBeUndefined();
  });
});

describe("Outlook /me metadata", () => {
  it("maps mail, or userPrincipalName when mail is null, to email", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          id: "object-1",
          mail: null,
          userPrincipalName: "owner@contoso.example",
          displayName: "Owner",
        }),
        { status: 200 }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    const auth = oauthAuth();
    const metadata = await auth.resolveTokenMetadata?.("access");

    expect(metadata).toEqual({
      email: "owner@contoso.example",
      userPrincipalName: "owner@contoso.example",
      name: "Owner",
      oid: "object-1",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/me?$select="),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer access",
          Accept: "application/json",
        }),
      })
    );
  });

  it("throws when neither mail nor userPrincipalName is present", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ id: "x" }), { status: 200 }))
    );

    await expect(oauthAuth().resolveTokenMetadata?.("access")).rejects.toThrow(
      /no mailbox address/
    );
  });
});
