import prisma from "./db.server";
import { API_VERSION } from "./config";
import { getChildToken } from "./childToken.server";
import { readMasterProduct, syncProductToChild } from "./syncProduct.server";
import { readMasterInventory } from "./syncStock.server";
import { logSyncResults } from "./syncLog.server";
import { parseFields } from "./syncFields";

const MINUTE = 60 * 1000;
const INTERVALS = {
  "every-5-minutes": 5 * MINUTE,
  hourly: 60 * MINUTE,
  "every-6-hours": 6 * 60 * MINUTE,
  daily: 24 * 60 * MINUTE,
};

function intervalMs(schedule) {
  if (INTERVALS[schedule]) return INTERVALS[schedule];
  const m = /^every:(\d+)$/.exec(schedule);
  if (m) return Math.max(5, Number(m[1])) * MINUTE;
  return null;
}

// Works like the admin object from authenticate.admin, but for background work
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

// IDs of master products changed since the last run
async function changedProductIds(admin, since) {
  const ids = [];
  let cursor = null;
  for (let page = 0; page < 40; page++) {
    const res = await admin.graphql(
      `query ($query: String, $cursor: String) {
        products(first: 250, after: $cursor, query: $query) {
          pageInfo { hasNextPage endCursor }
          nodes { id }
        }
      }`,
      {
        variables: {
          query: `updated_at:>='${since.toISOString()}'`,
          cursor,
        },
      },
    );
    const json = await res.json();
    if (json.errors) throw new Error(JSON.stringify(json.errors));
    const connection = json.data.products;
    ids.push(...connection.nodes.map((n) => n.id));
    if (!connection.pageInfo.hasNextPage) break;
    cursor = connection.pageInfo.endCursor;
  }
  return ids;
}

// IDs of all master products
async function allProductIds(admin) {
  const ids = [];
  let cursor = null;
  for (let page = 0; page < 40; page++) {
    const res = await admin.graphql(
      `query ($cursor: String) {
        products(first: 250, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes { id }
        }
      }`,
      { variables: { cursor } },
    );
    const json = await res.json();
    if (json.errors) throw new Error(JSON.stringify(json.errors));
    const connection = json.data.products;
    ids.push(...connection.nodes.map((n) => n.id));
    if (!connection.pageInfo.hasNextPage) break;
    cursor = connection.pageInfo.endCursor;
  }
  return ids;
}

const MAX_NEW_PER_RUN = 200;
const RETRY_FAILED_AFTER = 6 * 60 * MINUTE;

async function runStore(config, since) {
  const master = await prisma.storeConfig.findFirst({
    where: { role: "master" },
  });
  if (!master) throw new Error("No master store is set.");

  const admin = backgroundAdmin(master.shop);

  // 1. Products changed in the master since the last run
  const changed = await changedProductIds(admin, since);

  // 2. Products that do not exist in this child store yet
  const allIds = await allProductIds(admin);
  const mapped = new Set(
    (
      await prisma.productMapping.findMany({
        where: { childShop: config.shop },
        select: { masterProductId: true },
      })
    ).map((m) => m.masterProductId),
  );
  const recentlyFailed = new Set(
    (
      await prisma.syncLog.findMany({
        where: {
          childShop: config.shop,
          action: "failed",
          createdAt: { gte: new Date(Date.now() - RETRY_FAILED_AFTER) },
        },
        select: { masterProductId: true },
      })
    ).map((l) => l.masterProductId),
  );
  const missing = allIds
    .filter((id) => !mapped.has(id) && !recentlyFailed.has(id))
    .slice(0, MAX_NEW_PER_RUN);

  const ids = [...new Set([...changed, ...missing])];

  const fields = parseFields(config.fields);
  const needsStock =
    config.inventoryMode === "sync-from-master" && fields.stock;

  for (const id of ids) {
    let title = null;
    let result;
    try {
      const product = await readMasterProduct(admin, id);
      if (!product) continue;
      title = product.title;
      const inventory = needsStock ? await readMasterInventory(admin, id) : null;
      result = await syncProductToChild(product, id, config, inventory);
    } catch (e) {
      result = { shop: config.shop, action: "failed", message: e.message };
    }
    await logSyncResults({
      results: [result],
      masterShop: master.shop,
      masterProductId: id,
      productTitle: title,
      trigger: "cron",
      user: null,
    });
  }

  console.log(
    `[scheduler] ${config.shop}: ${changed.length} changed, ${missing.length} not yet synced`,
  );
  return ids.length;
}
function scheduleToMs(schedule) {
  if (INTERVALS[schedule]) return INTERVALS[schedule];
  const m = /^every:(\d+)$/.exec(schedule);
  if (m) return Math.max(5, Number(m[1])) * MINUTE;
  return null;
}

async function tick() {
  if (globalThis.__syncRunning) return; // never run two rounds at once
  globalThis.__syncRunning = true;
  try {
    const stores = await prisma.storeConfig.findMany({
      where: { role: "child", syncEnabled: true, NOT: { syncSchedule: "off" } },
    });
    const lastTry = (globalThis.__syncLastTry ??= {});

    for (const store of stores) {
      const every = scheduleToMs(store.syncSchedule);
      if (!every) {
        console.log(
          `[scheduler] ${store.shop}: unknown schedule "${store.syncSchedule}", skipped`,
        );
        continue;
      }

      // First time we see this schedule: set the starting point only
      if (!store.lastScheduledAt) {
        await prisma.storeConfig.update({
          where: { id: store.id },
          data: { lastScheduledAt: new Date() },
        });
        console.log(
          `[scheduler] ${store.shop}: starting point saved, first run in ${Math.round(every / MINUTE)} minute(s)`,
        );
        continue;
      }

      const now = Date.now();
      const waitMs = every - (now - store.lastScheduledAt.getTime());
      if (waitMs > 5000) {
        console.log(
          `[scheduler] ${store.shop}: next run in ${Math.ceil(waitMs / 1000)}s`,
        );
        continue;
      }
      // After an error, wait 10 minutes before trying again
      if (lastTry[store.id] && now - lastTry[store.id] < 10 * MINUTE) {
        console.log(`[scheduler] ${store.shop}: waiting after an earlier error`);
        continue;
      }
      lastTry[store.id] = now;
      console.log(`[scheduler] ${store.shop}: run started`);

      const startedAt = new Date();
      try {
        const count = await runStore(store, store.lastScheduledAt);
        await prisma.storeConfig.update({
          where: { id: store.id },
          data: { lastScheduledAt: startedAt },
        });
        delete lastTry[store.id]; // success: no waiting period
        console.log(
          `[scheduler] ${store.shop}: run finished, ${count} product(s) processed`,
        );
      } catch (e) {
        console.error(`[scheduler] ${store.shop} failed: ${e.message}`);
      }
    }
  } catch (e) {
    console.error(`[scheduler] round failed: ${e.message}`);
  } finally {
    globalThis.__syncRunning = false;
  }
}

// Start once per server process
if (!globalThis.__syncScheduler) {
  globalThis.__syncScheduler = setInterval(tick, MINUTE);
  console.log("[scheduler] started");
}