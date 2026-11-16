import { Outlet, useLoaderData, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const config = await prisma.storeConfig.findUnique({
    where: { shop: session.shop },
  });
  const isChild = config?.role === "child";

  let masterShop = null;
  if (isChild) {
    const master = await prisma.storeConfig.findFirst({
      where: { role: "master" },
    });
    masterShop = master?.shop ?? null;
  }

  return {
    apiKey: process.env.SHOPIFY_API_KEY || "",
    isChild,
    masterShop,
  };
};
function ChildNotice({ masterShop }) {
  const handle = masterShop ? masterShop.replace(".myshopify.com", "") : null;
  const masterUrl = handle ? `https://admin.shopify.com/store/${handle}` : null;

  return (
    <s-page heading="Managed from your master store">
      <s-section>
        <s-banner tone="info" heading="This is a child store">
          All sync settings are managed from your master store. Nothing needs
          to be done here.
        </s-banner>
      </s-section>

      <s-section heading="Master store">
        {masterShop ? (
          <s-stack direction="block" gap="base">
            <s-link href={masterUrl} target="_blank">
              {masterShop}
            </s-link>
            <s-stack direction="inline">
              <s-button variant="primary" href={masterUrl} target="_blank">
                Open master store
              </s-button>
            </s-stack>
            <s-text color="subdued">
              In the master store, open Apps and then multi-store-sync.
            </s-text>
          </s-stack>
        ) : (
          <s-paragraph>No master store is set yet.</s-paragraph>
        )}
      </s-section>
    </s-page>
  );
}
export default function App() {
  const { apiKey, isChild, masterShop } = useLoaderData();

  return (
    <AppProvider embedded apiKey={apiKey}>
    <s-app-nav>
  <s-link href="/app">Home</s-link>
  {!isChild && <s-link href="/app/settings">Settings</s-link>}
  {!isChild && <s-link href="/app/sync-one">Sync products</s-link>}
  {!isChild && <s-link href="/app/logs">Sync log</s-link>}
</s-app-nav>
{isChild ? <ChildNotice masterShop={masterShop} /> : <Outlet />}
    
    </AppProvider>
  );
}

// Shopify needs React Router to catch some thrown responses, so that their headers are included in the response.
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
