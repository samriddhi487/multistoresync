// The Online Store sales channel has a different ID in every store
const cache = (globalThis.__onlineStoreIds ??= new Map());

const NAME_QUERIES = [
  `query { publications(first: 20) { nodes { id name } } }`,
  `query { publications(first: 20) { nodes { id app { title } } } }`,
];

const noPermission = () =>
  new Error(
    "The app does not have permission to publish yet. Open this store's install link again and approve the new permission.",
  );

async function findOnlineStorePublicationId(callChild, shop, token) {
  if (cache.has(shop)) return cache.get(shop);

  for (const query of NAME_QUERIES) {
    try {
      const data = await callChild(shop, token, query, {});
      const match = data.publications.nodes.find((p) =>
        String(p.name ?? p.app?.title ?? "")
          .toLowerCase()
          .includes("online store"),
      );
      if (match) {
        cache.set(shop, match.id);
        return match.id;
      }
    } catch (e) {
      if (/access|permission|scope/i.test(e.message)) throw noPermission();
      // otherwise try the next query
    }
  }
  return null;
}

// Publishes a child product to the store's Online Store channel
export async function publishToOnlineStore({
  callChild,
  shop,
  token,
  childProductId,
}) {
  const publicationId = await findOnlineStorePublicationId(
    callChild,
    shop,
    token,
  );
  if (!publicationId) return { notFound: true };

  let data;
  try {
    data = await callChild(
      shop,
      token,
      `mutation($id: ID!, $input: [PublicationInput!]!) {
        publishablePublish(id: $id, input: $input) {
          userErrors { field message }
        }
      }`,
      { id: childProductId, input: [{ publicationId }] },
    );
  } catch (e) {
    if (/access|permission|scope/i.test(e.message)) throw noPermission();
    throw e;
  }

  const errors = data.publishablePublish.userErrors;
  if (errors.length > 0) {
    throw new Error(errors.map((e) => e.message).join("; "));
  }
  return { published: true };
}