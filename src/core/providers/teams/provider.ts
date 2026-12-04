/**
 * Microsoft Teams provider definition (Microsoft Graph v1.0).
 *
 * Delegated, user-token only. The connection reads exactly the conversations
 * the authorizing teammate can see — shared channels, private channels, standard
 * channels inside private teams, and chats with at least one external
 * participant — and nothing else. That is the privacy model, the same one Slack
 * uses.
 *
 * Teams is a separate Entra app registration from Outlook. It needs its own
 * admin-consented Graph permissions (`ChannelMessage.Read.All` is the one most
 * tenants must approve, and Microsoft may gate it behind protected-API
 * approval), so sharing Outlook's client id would quietly change Outlook's
 * grant.
 *
 * There is no Microsoft token-revoke endpoint for this grant kind, so deleting
 * an integration removes only the locally stored credential.
 *
 * The authority defaults to `organizations`, which accepts work/school accounts
 * from any tenant. Set `TEAMS_TENANT` to a tenant id to restrict the app.
 */

import type {
  ParsedTokenResponse,
  ProviderDefinition,
  ProviderMetadata,
} from "../../types/registry";
import { asRecord, asString } from "../http";
import {
  decodeIdToken,
  normalizeGrantedScopes,
} from "../outlook/api";
import { meUrl } from "./api";

export const TEAMS_PROVIDER_NAME = "teams";

export const TEAMS_COMMUNICATION_SCOPES = [
  "openid",
  "offline_access",
  "https://graph.microsoft.com/User.Read",
  "https://graph.microsoft.com/User.Read.All",
  "https://graph.microsoft.com/Team.ReadBasic.All",
  "https://graph.microsoft.com/Channel.ReadBasic.All",
  "https://graph.microsoft.com/ChannelMember.Read.All",
  "https://graph.microsoft.com/ChannelMessage.Read.All",
  "https://graph.microsoft.com/Chat.Read",
] as const;

const DEFAULT_TENANT = "organizations";
const TIMEOUT_MS = 15_000;

/** Read once at module load; the authority host is fixed per deployment. */
function readTenant(): string {
  const raw = process.env["TEAMS_TENANT"]?.trim();
  return raw === undefined || raw === "" ? DEFAULT_TENANT : raw;
}

export const TEAMS_TENANT = readTenant();

export const TEAMS_AUTHORITY = `https://login.microsoftonline.com/${TEAMS_TENANT}/oauth2/v2.0`;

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

/**
 * `/me` names the signed-in user. `tid` comes from the id token and is
 * preserved by the caller's merge; a missing `tid` means no account scope key.
 */
async function fetchTeamsUserMetadata(
  accessToken: string
): Promise<ProviderMetadata> {
  const response = await fetch(meUrl(), {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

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

  return {
    ...(email === undefined ? {} : { email }),
    ...(mail === undefined || mail === "" ? {} : { mail }),
    ...(userPrincipalName === undefined || userPrincipalName === ""
      ? {}
      : { userPrincipalName }),
    ...(name === undefined || name === "" ? {} : { name }),
    ...(id === undefined || id === "" ? {} : { oid: id }),
  };
}

export const teamsProvider: ProviderDefinition = {
  name: TEAMS_PROVIDER_NAME,
  label: "Microsoft Teams",
  description:
    "Read shared-channel, private-channel, private-team standard-channel, and chat conversations with external people, attributed to the customers you map them to.",

  auth: {
    kind: "oauth",

    authorizeEndpoint: `${TEAMS_AUTHORITY}/authorize`,
    tokenEndpoint: `${TEAMS_AUTHORITY}/token`,

    clientIdEnv: "TEAMS_CLIENT_ID",
    clientSecretEnv: "TEAMS_CLIENT_SECRET",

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

      const refreshToken = asString(body["refresh_token"]);
      const idToken = asString(body["id_token"]);
      const scopeValue = asString(body["scope"]);

      // An absent `scope` means Microsoft told us nothing; the OAuth service
      // then treats the requested scopes as granted on connect and the stored
      // grant on refresh.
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

    // Best-effort: a failure is non-fatal, and a missing `tid` simply means no
    // account scope key. `tid` is merged in from the id token beforehand.
    resolveTokenMetadata: fetchTeamsUserMetadata,
  },

  externalIdScope: "tenant",

  tenantScopeValue(metadata) {
    // Microsoft token metadata uses `tid`/`oid`, the same keys Outlook stores.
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
