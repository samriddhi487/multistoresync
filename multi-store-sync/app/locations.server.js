import { getChildToken } from "./childToken.server";

// Use the same version as apiVersion in app/shopify.server.js
const API_VERSION = "2025-10";

// Works for any store that has the app installed (master or child)
export async function fetchLocations(shop) {
  const token = await getChildToken(shop);
  const res = await fetch(
    `https://${shop}/admin/api/${API_VERSION}/graphql.json`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": token,
      },
      body: JSON.stringify({
        query: `{ locations(first: 50) { nodes { id name isActive } } }`,
      }),
    },
  );
  if (!res.ok) throw new Error(`${shop}: API error ${res.status}`);
  const json = await res.json();
  if (json.errors) throw new Error(`${shop}: ${JSON.stringify(json.errors)}`);
  return json.data.locations.nodes.filter((l) => l.isActive);
}