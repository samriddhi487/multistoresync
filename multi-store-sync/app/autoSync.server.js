import prisma from "./db.server";
import { API_VERSION } from "./config";
import { getChildToken } from "./childToken.server";
import { readMasterProduct, syncProductToChild } from "./syncProduct.server";
import { readMasterInventory } from "./syncStock.server";
import { logSyncResults } from "./syncLog.server";
import { parseFields } from "./syncFields";
import { readMasterMetafields } from "./syncMetafields.server";

const DEBOUNCE_MS = 5000;

// Works like the admin object from authenticate, but for background work
function backgroundAdmin(shop) {
  return {
    graphql: async (query, options = {}) => {
      const token = await getChildToken(shop);
      return fetch(`https://${shop}/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Access-Token": token,
        },
        body: JSON.stringify({ query, variables: options.variables }),
      });
    },
  };
}

// A stock change gives an inventory item ID. This finds the product it belongs to.
async function productIdFromInventoryItem(admin, inventoryItemId) {
  const res = await admin.graphql(
    `query($id: ID!) {
      inventoryItem(id: $id) { variant { product { id } } }
    }`,
    { variables: { id: `gid://shopify/InventoryItem/${inventoryItemId}` } },
  );
  const json = await res.json();
  return json.data?.inventoryItem?.variant?.product?.id ?? null;
}

async function runProductSync(productId, admin, masterShop) {
  const children = await prisma.storeConfig.findMany({
    where: { role: "child", syncEnabled: true, autoSync: true },
  });
  if (children.length === 0) return;

  const client = admin ?? backgroundAdmin(masterShop);
  const product = await readMasterProduct(client, productId);
  if (!product) return; // deleted in the master: we never delete in children

  const logFailure = async (message) => {
    await logSyncResults({
      results: children.map((c) => ({
        shop: c.shop,
        action: "failed",
        message,
      })),
      masterShop,
      masterProductId: productId,
      productTitle: product.title,
      trigger: "webhook",
      user: null,
    });
  };

  const needsStock = children.some(
    (c) =>
      c.inventoryMode === "sync-from-master" && parseFields(c.fields).stock,
  );
  let inventory = null;
  if (needsStock) {
    try {
      inventory = await readMasterInventory(client, productId);
    } catch (e) {
      await logFailure(e.message);
      return;
    }
  }
  let metafields = null;
  if (children.some((c) => parseFields(c.fields).metafields)) {
    try {
      metafields = await readMasterMetafields(client, productId);
    } catch (e) {
      await logFailure(e.message);
      return;
    }
  }
  for (const child of children) {
    let result;
    try {
      result = await syncProductToChild(
        product,
        productId,
        child,
        inventory,
        metafields,
      );
    } catch (e) {
      result = { shop: child.shop, action: "failed", message: e.message };
    }
    await logSyncResults({
      results: [result],
      masterShop,
      masterProductId: productId,
      productTitle: product.title,
      trigger: "webhook",
      user: null,
    });
    console.log(
      `[auto-sync] ${product.title} -> ${child.shop}: ${result.action}`,
    );
  }
}

// Many quick saves of one product become one sync. Syncs run one after another.
const timers = new Map();
let queue = Promise.resolve();

function scheduleProductSync(productId, admin, masterShop) {
  clearTimeout(timers.get(productId));
  timers.set(
    productId,
    setTimeout(() => {
      timers.delete(productId);
      queue = queue
        .then(() => runProductSync(productId, admin, masterShop))
        .catch((e) =>
          console.error(`[auto-sync] ${productId} failed: ${e.message}`),
        );
    }, DEBOUNCE_MS),
  );
}

export async function handleWebhook({ shop, topic, payload, admin }) {
  const name = String(topic).toUpperCase().replace("/", "_");
  console.log(`[auto-sync] ${name} received from ${shop}`);

  const master = await prisma.storeConfig.findFirst({
    where: { role: "master" },
  });
  if (!master || master.shop !== shop) {
    console.log("[auto-sync] ignored: this is not the master store");
    return;
  }

  const targets = await prisma.storeConfig.count({
    where: { role: "child", syncEnabled: true, autoSync: true },
  });
  if (targets === 0) {
    console.log("[auto-sync] ignored: no child store has Automatic sync on");
    return;
  }

  let productId = null;
  if (name === "PRODUCTS_CREATE" || name === "PRODUCTS_UPDATE") {
    productId = payload.admin_graphql_api_id;
  } else if (name === "INVENTORY_LEVELS_UPDATE") {
    productId = await productIdFromInventoryItem(
      admin ?? backgroundAdmin(shop),
      payload.inventory_item_id,
    );
  }
  if (!productId) return;

  scheduleProductSync(productId, admin ?? null, master.shop);
}