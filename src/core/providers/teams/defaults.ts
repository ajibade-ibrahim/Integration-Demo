/**
 * Suggested Teams communication mappings.
 *
 * Teams uses the provider-neutral conversation defaults: a message has no
 * To/Cc lists and no subject, and the conversation is the recipient.
 */

import { conversationCommunicationDefaults } from "../../communication/defaults";
import type { FieldMappingRule } from "../../types/mapping";

export const teamsCommunicationDefaults: FieldMappingRule[] =
  conversationCommunicationDefaults;
