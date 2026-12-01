/**
 * Microsoft Outlook provider definition (Microsoft Graph v1.0).
 *
 * Docs: https://learn.microsoft.com/en-us/graph/auth-v2-user
 *
 * Delegated, own-mailbox only: `Mail.Read` reads the signed-in user's mail and
 * `User.Read` names the mailbox so the sync can exclude its owner from
 * attribution. Both are delegated permissions, and a tenant may require an
 * administrator to grant consent before the first connection can complete —
 * that is an Azure portal prerequisite, not a code workaround.
 *
 * There is no Microsoft token-revoke endpoint for this grant kind, so deleting
 * an integration removes only the locally stored credential.
 *
 * `common` accepts both work/school and personal Microsoft accounts. Set
 * `OUTLOOK_TENANT` to a tenant id to restrict the app to one organization.
 */

import type {
  ParsedTokenResponse,
  ProviderDefinition,
  ProviderMetadata,
} from "../../types/registry";
import { asRecord, asString } from "../http";
import {
  decodeIdToken,
  meUrl,
  normalizeGrantedScopes,
} from "./api";

export const OUTLOOK_PROVIDER_NAME = "outlook";

export const OUTLOOK_COMMUNICATION_SCOPES = [
  "openid",
  "offline_access",
  "https://graph.microsoft.com/User.Read",
  "https://graph.microsoft.com/Mail.Read",
] as const;

const DEFAULT_TENANT = "common";
const TIMEOUT_MS = 15_000;

/** Read once at module load; the authority host is fixed per deployment. */
function readTenant(): string {
  const raw = process.env["OUTLOOK_TENANT"]?.trim();
  return raw === undefined || raw === "" ? DEFAULT_TENANT : raw;
}

export const OUTLOOK_TENANT = readTenant();

export const OUTLOOK_AUTHORITY = `https://login.microsoftonline.com/${OUTLOOK_TENANT}/oauth2/v2.0`;

function parseExpiresIn(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number.parseInt(value, 10);
    if (parsed > 0) return parsed;
  }
  return 3600;
}

async function fetchOutlookUserMetadata(
  accessToken: string
): Promise<ProviderMetadata> {
  const response = await fetch(
    meUrl({ select: "id,mail,userPrincipalName,displayName" }),
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }
  );

  if (!response.ok) {
    throw new Error(`Microsoft Graph /me responded ${response.status}`);
  }

  const body = asRecord(await response.json());
  if (body === undefined) {
    throw new Error("Microsoft Graph /me returned a non-object body");
  }

  const id = asString(body["id"])?.trim();
  const mail = asString(body["mail"])?.trim();
  const userPrincipalName = asString(body["userPrincipalName"])?.trim();
  const name = asString(body["displayName"])?.trim();
  const email =
    mail !== undefined && mail !== ""
      ? mail
      : userPrincipalName !== undefined && userPrincipalName !== ""
        ? userPrincipalName
        : undefined;

  if (email === undefined) {
    throw new Error("Microsoft Graph /me returned no mailbox address");
  }

  return {
    email,
    ...(mail === undefined || mail === "" ? {} : { mail }),
    ...(userPrincipalName === undefined || userPrincipalName === ""
      ? {}
      : { userPrincipalName }),
    ...(name === undefined || name === "" ? {} : { name }),
    ...(id === undefined || id === "" ? {} : { oid: id }),
  };
}

export const outlookProvider: ProviderDefinition = {
  name: OUTLOOK_PROVIDER_NAME,
  label: "Microsoft Outlook",
  description: "Sync read-only email communication from an Outlook mailbox.",

  auth: {
    kind: "oauth",

    authorizeEndpoint: `${OUTLOOK_AUTHORITY}/authorize`,
    tokenEndpoint: `${OUTLOOK_AUTHORITY}/token`,

    clientIdEnv: "OUTLOOK_CLIENT_ID",
    clientSecretEnv: "OUTLOOK_CLIENT_SECRET",

    buildAuthorizeParams({ clientId, redirectUri, scopes, state }) {
      return new URLSearchParams({
        client_id: clientId,
        response_type: "code",
        redirect_uri: redirectUri,
        state,
        response_mode: "query",
        prompt: "select_account",
        scope: scopes.join(" "),
      });
    },

    parseTokenResponse(json: unknown): ParsedTokenResponse {
      const body = asRecord(json);
      if (body === undefined) {
        throw new Error("Microsoft token response is not an object");
      }

      const accessToken = asString(body["access_token"]);
      if (accessToken === undefined) {
        throw new Error("Microsoft token response has no access_token");
      }

      // Microsoft rotates refresh tokens. Treating a returned one as the new
      // credential is what keeps a long-lived integration refreshable.
      const refreshToken = asString(body["refresh_token"]);
      const idToken = asString(body["id_token"]);
      const scopeValue = asString(body["scope"]);

      // An absent `scope` is not an OIDC-only grant: it says Microsoft told us
      // nothing. The OAuth service turns an empty list into the requested
      // scopes on connect and into the stored grant on refresh.
      const grantedScopes =
        scopeValue === undefined
          ? []
          : normalizeGrantedScopes(scopeValue, {
              hasIdToken: idToken !== undefined,
              hasRefreshToken: refreshToken !== undefined,
            });

      return {
        accessToken,
        ...(refreshToken === undefined ? {} : { refreshToken }),
        expiresInSeconds: parseExpiresIn(body["expires_in"]),
        metadata: idToken === undefined ? {} : decodeIdToken(idToken),
        grantedScopes,
      };
    },

    // Captured once at connect time so the sync engine can exclude the mailbox
    // owner from known parties and the fingerprint. A failure here is
    // non-fatal: the access token is already proven, and the handler retries
    // the lookup when token metadata has no address.
    resolveTokenMetadata: fetchOutlookUserMetadata,
  },

  externalIdScope: "tenant",

  tenantScopeValue(metadata) {
    const tenantId = metadata["tid"]?.trim();
    const objectId = metadata["oid"]?.trim();

    if (
      tenantId !== undefined &&
      tenantId !== "" &&
      objectId !== undefined &&
      objectId !== ""
    ) {
      return `${tenantId}:${objectId}`;
    }
    if (objectId !== undefined && objectId !== "") return objectId;
    return undefined;
  },
};
