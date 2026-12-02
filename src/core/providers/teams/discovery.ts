/**
 * Static Teams field discovery.
 *
 * Teams reuses the provider-neutral conversation field list; the raw record
 * shape is produced entirely by the Teams handler.
 */

import {
  CONVERSATION_MESSAGE_FIELDS,
  conversationFieldDiscovery,
} from "../../communication/discovery";

export const TEAMS_MESSAGE_FIELDS = CONVERSATION_MESSAGE_FIELDS;
export const teamsFieldDiscovery = conversationFieldDiscovery;
