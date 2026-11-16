import prisma from "./db.server";

function optionKey(selectedOptions) {
  return selectedOptions
    .map((o) => `${o.name}=${o.value}`)
    .sort()
    .join("|");
}

// Reads stock per variant and location from the master store
export async function readMasterInventory(admin, productId) {
  const res = await admin.graphql(
    `#graphql
    query($id: ID!) {
      product(id: $id) {
        variants(first: 20) {
          pageInfo { hasNextPage }
          nodes {
            selectedOptions { name value }
            inventoryItem {
              tracked
              inventoryLevels(first: 10) {
                nodes {
                  location { id name }
                  quantities(names: ["available"]) { name quantity }
                }
              }
            }
          }
        }
      }
    }`,
    { variables: { id: productId } },
  );
  const json = await res.json();
  const variants = json.data.product.variants;
  if (variants.pageInfo.hasNextPage) {
    throw new Error("Stock sync supports up to 20 variants per product for now.");
  }
  return variants.nodes;
}

function assertNoErrors(errors) {
  if (errors && errors.length > 0) {
    throw new Error(errors.map((e) => e.message).join("; "));
  }
}

// Writes the master quantities into the child store
export async function syncStock({
  callChild,
  shop,
  token,
  childProductId,
  masterInventory,
}) {
  if (!masterInventory) throw new Error("Master stock was not read.");

  const allPairs = await prisma.locationMapping.findMany({
    where: { childShop: shop },
  });
  // Ignore rows that do not hold a real location ID
  const pairs = allPairs.filter((p) =>
    p.childLocationId.startsWith("gid://shopify/Location/"),
  );
  if (pairs.length === 0) {
    // Not an error: the product is synced without stock, and the caller shows a warning
    return { updated: 0, skippedVariants: 0, unpaired: [], notConfigured: true };
  }
  const locationMap = new Map(
    pairs.map((p) => [p.masterLocationId, p.childLocationId]),
  );

  // Find the child's inventory items, matched by option values
  const childData = await callChild(
    shop,
    token,
    `query($id: ID!) {
      product(id: $id) {
        variants(first: 100) {
          nodes { selectedOptions { name value } inventoryItem { id } }
        }
      }
    }`,
    { id: childProductId },
  );
  const childItems = new Map(
    childData.product.variants.nodes.map((v) => [
      optionKey(v.selectedOptions),
      v.inventoryItem.id,
    ]),
  );

  const totals = new Map();
  const unpaired = new Set();
  let skippedVariants = 0;

  for (const mv of masterInventory) {
    const itemId = childItems.get(optionKey(mv.selectedOptions));
    if (!itemId) {
      skippedVariants++;
      continue;
    }

    // Same tracking setting as the master
    const tracking = await callChild(
      shop,
      token,
      `mutation($id: ID!, $input: InventoryItemInput!) {
        inventoryItemUpdate(id: $id, input: $input) {
          userErrors { message }
        }
      }`,
      { id: itemId, input: { tracked: mv.inventoryItem.tracked } },
    );
    assertNoErrors(tracking.inventoryItemUpdate.userErrors);

    for (const level of mv.inventoryItem.inventoryLevels.nodes) {
      const childLocationId = locationMap.get(level.location.id);
      if (!childLocationId) {
        unpaired.add(level.location.name);
        continue;
      }

      // Make sure the item is stocked at the child location
      const activate = await callChild(
        shop,
        token,
        `mutation($itemId: ID!, $locationId: ID!) {
          inventoryActivate(inventoryItemId: $itemId, locationId: $locationId) {
            userErrors { message }
          }
        }`,
        { itemId, locationId: childLocationId },
      );
      assertNoErrors(activate.inventoryActivate.userErrors);

      const available =
        level.quantities.find((q) => q.name === "available")?.quantity ?? 0;

      // Several master locations can point to one child location: add them up
      const key = `${itemId}|${childLocationId}`;
      const existing = totals.get(key);
      if (existing) {
        existing.quantity += available;
      } else {
        totals.set(key, {
          inventoryItemId: itemId,
          locationId: childLocationId,
          quantity: available,
        });
      }
    }
  }

  const quantities = [...totals.values()];
  for (let i = 0; i < quantities.length; i += 100) {
    const data = await callChild(
      shop,
      token,
      `mutation($input: InventorySetQuantitiesInput!) {
        inventorySetQuantities(input: $input) {
          userErrors { message }
        }
      }`,
      {
        input: {
          name: "available",
          reason: "correction",
          ignoreCompareQuantity: true,
          quantities: quantities.slice(i, i + 100),
        },
      },
    );
    assertNoErrors(data.inventorySetQuantities.userErrors);
  }

  return {
    updated: quantities.length,
    skippedVariants,
    unpaired: [...unpaired],
  };
}