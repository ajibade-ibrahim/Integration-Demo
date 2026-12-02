import { redirect } from "next/navigation";

/**
 * Legacy detail path. Conversation details moved to the provider-neutral route;
 * keep the old address working for existing links.
 */
export default async function LegacySlackConversationDetailPage({
  params,
}: {
  params: Promise<{ mappingId: string }>;
}) {
  const { mappingId } = await params;
  redirect(`/customers/conversations/${mappingId}`);
}
