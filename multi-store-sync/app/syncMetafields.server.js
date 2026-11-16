// Definitions already handled in a child store (reset when the server restarts)
const knownDefinitions = new Set();

const isReference = (type) => type.includes("reference");

// Names reserved by Shopify and other apps. These cannot be written.
const isReserved = (ns) => ns.startsWith("shopify--") || ns.startsWith("app--");

// Reads the master product's metafields and the master's product metafield definitions
export async function readMasterMetafields(admin, productId) {
  const res = await admin.graphql(
    `#graphql
    query($id: ID!) {
      product(id: $id) {
        metafields(first: 100) {
          pageInfo { hasNextPage }
          nodes { namespace key type value }
        }
      }
      metafieldDefinitions(ownerType: PRODUCT, first: 100) {
        nodes {
          namespace
          key
          name
          description
          pinnedPosition
          type { name }
          validations { name value }
        }
      }
    }`,
    { variables: { id: productId } },
  );
  const json = await res.json();
  if (json.errors) throw new Error(JSON.stringify(json.errors));

  const product = json.data.product;
  if (product.metafields.pageInfo.hasNextPage) {
    throw new Error("More than 100 metafields per product are not supported yet.");
  }
  return {
    metafields: product.metafields.nodes,
    definitions: json.data.metafieldDefinitions.nodes,
  };
}

// Pins a definition in the child store, so its value shows on the product page
async function pinInChild(callChild, shop, token, namespace, key) {
  const data = await callChild(
    shop,
    token,
    `query($identifier: MetafieldDefinitionIdentifierInput!) {
      metafieldDefinition(identifier: $identifier) { id pinnedPosition }
    }`,
    { identifier: { ownerType: "PRODUCT", namespace, key } },
  );
  const def = data.metafieldDefinition;
  if (!def || def.pinnedPosition !== null) return;

  const res = await callChild(
    shop,
    token,
    `mutation($id: ID!) {
      metafieldDefinitionPin(definitionId: $id) {
        userErrors { message }
      }
    }`,
    { id: def.id },
  );
  const errors = res.metafieldDefinitionPin.userErrors;
  if (errors.length > 0) throw new Error(errors.map((e) => e.message).join(", "));
}

// Writes the master's metafields into the child product
export async function syncMetafields({
  callChild,
  shop,
  token,
  childProductId,
  masterMetafields,
}) {
  if (!masterMetafields) throw new Error("Master metafields were not read.");
  const { metafields, definitions } = masterMetafields;
  const definitionByKey = new Map(
    definitions.map((d) => [`${d.namespace}.${d.key}`, d]),
  );

  const toSync = [];
  const skippedReferences = [];
  const skippedReserved = [];
  for (const m of metafields) {
    const id = `${m.namespace}.${m.key}`;
    if (isReserved(m.namespace)) {
      skippedReserved.push(id);
      continue;
    }
    if (isReference(m.type)) {
      skippedReferences.push(id);
      continue;
    }
    toSync.push(m);
  }

  // 1. Make sure each definition exists in the child (one by one, so one failure does not block the rest)
  const warnings = [];
  for (const m of toSync) {
    const id = `${m.namespace}.${m.key}`;
    const cacheKey = `${shop}|${id}`;
    if (knownDefinitions.has(cacheKey)) continue;

    try {
      if (m.namespace === "shopify") {
        // Standard definitions are enabled by name instead of created
        const data = await callChild(
          shop,
          token,
          `mutation($namespace: String!, $key: String!) {
            standardMetafieldDefinitionEnable(
              ownerType: PRODUCT, namespace: $namespace, key: $key
            ) {
              userErrors { message code }
            }
          }`,
          { namespace: m.namespace, key: m.key },
        );
        const real = data.standardMetafieldDefinitionEnable.userErrors.filter(
          (e) => e.code !== "TAKEN",
        );
        if (real.length > 0) {
          warnings.push(`${id}: ${real.map((e) => e.message).join(", ")}`);
        } else {
          knownDefinitions.add(cacheKey);
        }
        continue;
      }

      const def = definitionByKey.get(id);
      if (!def) continue; // a value without a definition is copied as it is

      const wantPin =
        def.pinnedPosition !== null && def.pinnedPosition !== undefined;

      const data = await callChild(
        shop,
        token,
        `mutation($definition: MetafieldDefinitionInput!) {
          metafieldDefinitionCreate(definition: $definition) {
            userErrors { field message code }
          }
        }`,
        {
          definition: {
            name: def.name,
            namespace: def.namespace,
            key: def.key,
            type: def.type.name,
            description: def.description || undefined,
            ownerType: "PRODUCT",
            pin: wantPin,
            validations: def.validations.map((v) => ({
              name: v.name,
              value: v.value,
            })),
          },
        },
      );
      // TAKEN means the definition already exists, which is fine
      const real = data.metafieldDefinitionCreate.userErrors.filter(
        (e) => e.code !== "TAKEN",
      );
      if (real.length > 0) {
        warnings.push(`${id}: ${real.map((e) => e.message).join(", ")}`);
      } else {
        knownDefinitions.add(cacheKey);
      }

      // An older definition in the child may not be pinned. Pin it like in the master.
      if (wantPin && real.length === 0) {
        try {
          await pinInChild(callChild, shop, token, def.namespace, def.key);
        } catch (e) {
          warnings.push(`${id} (pin): ${e.message}`);
        }
      }
    } catch (e) {
      warnings.push(`${id}: ${e.message}`);
    }
  }

  // 2. Write the values (25 per request). If a batch has an error, retry one by one.
  const setMutation = `mutation($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      userErrors { field message }
    }
  }`;
  const toInput = (m) => ({
    ownerId: childProductId,
    namespace: m.namespace,
    key: m.key,
    type: m.type,
    value: m.value,
  });

  let synced = 0;
  const syncedKeys = [];
  for (let i = 0; i < toSync.length; i += 25) {
    const chunk = toSync.slice(i, i + 25);
    const data = await callChild(shop, token, setMutation, {
      metafields: chunk.map(toInput),
    });
    if (data.metafieldsSet.userErrors.length === 0) {
      synced += chunk.length;
      chunk.forEach((m) => syncedKeys.push(`${m.namespace}.${m.key}`));
      continue;
    }
    for (const m of chunk) {
      try {
        const one = await callChild(shop, token, setMutation, {
          metafields: [toInput(m)],
        });
        const errors = one.metafieldsSet.userErrors;
        if (errors.length === 0) {
          synced += 1;
          syncedKeys.push(`${m.namespace}.${m.key}`);
        } else {
          warnings.push(
            `${m.namespace}.${m.key}: ${errors.map((e) => e.message).join(", ")}`,
          );
        }
      } catch (e) {
        warnings.push(`${m.namespace}.${m.key}: ${e.message}`);
      }
    }
  }

  return {
    found: metafields.length,
    synced,
    syncedKeys,
    skippedReferences,
    skippedReserved,
    warnings,
  };
}