import { authenticate } from "../shopify.server";
import { handleWebhook } from "../autoSync.server";

export const action = async ({ request }) => {
  const { shop, topic, payload, admin } = await authenticate.webhook(request);

  // Answer Shopify right away. The sync runs in the background.
  handleWebhook({ shop, topic, payload, admin }).catch((e) => {
    console.error(`[auto-sync] ${shop} ${topic} failed: ${e.message}`);
  });

  return new Response();
};