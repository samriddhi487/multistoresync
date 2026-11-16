import { useEffect, useMemo, useRef, useState } from "react";
import { useLoaderData, useFetcher } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { requireMaster } from "../master.server";
import prisma from "../db.server";
import {
  readMasterProduct,
  syncProductToChild,
} from "../syncProduct.server";
import { readMasterInventory } from "../syncStock.server";
import { readMasterMetafields } from "../syncMetafields.server";
import { logSyncResults, getAdminUser } from "../syncLog.server";
import { parseFields } from "../syncFields";

const ALL_PRODUCT_IDS_QUERY = `#graphql
  query ($cursor: String) {
    products(first: 250, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { id }
    }
  }`;

const COLLECTION_PRODUCT_IDS_QUERY = `#graphql
  query ($id: ID!, $cursor: String) {
    collection(id: $id) {
      products(first: 250, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { id }
      }
    }
  }`;

export const loader = async ({ request }) => {
  const { admin } = await requireMaster(request);

  const res = await admin.graphql(
    `#graphql
    {
      products(first: 250, sortKey: TITLE) {
        pageInfo { hasNextPage }
        nodes {
          id
          title
          status
          totalInventory
          featuredMedia { preview { image { url } } }
        }
      }
      collections(first: 100, sortKey: TITLE) {
        nodes { id title productsCount { count } }
      }
    }`,
  );
  const json = await res.json();
  const nodes = json.data.products.nodes;
  const hasMore = json.data.products.pageInfo.hasNextPage;
  const collections = json.data.collections.nodes.map((c) => ({
    id: c.id,
    title: c.title,
    count: c.productsCount?.count ?? 0,
  }));

  const childRows = await prisma.storeConfig.findMany({
    where: { role: "child", syncEnabled: true },
    orderBy: { id: "asc" },
  });
  const sessions = await prisma.session.findMany({
    where: { isOnline: false },
    select: { shop: true },
  });
  const installed = new Set(sessions.map((s) => s.shop));
  const children = childRows.map((c) => ({
    shop: c.shop,
    installed: installed.has(c.shop),
  }));
  const childSet = new Set(children.map((c) => c.shop));

  // The last result of each product in each store
  const mappings = await prisma.productMapping.findMany({
    select: {
      masterProductId: true,
      childShop: true,
      lastSyncedAt: true,
      lastStatus: true,
      lastError: true,
    },
  });
  const syncInfo = {};
  for (const m of mappings) {
    if (!childSet.has(m.childShop)) continue;
    const info = syncInfo[m.masterProductId] ?? {
      stores: 0,
      failed: 0,
      error: null,
      warned: 0,
      warning: null,
      last: null,
    };
    info.stores += 1;
    if (m.lastStatus === "warning") {
      info.warned += 1;
      info.warning = info.warning ?? m.lastError;
    }
    if (m.lastStatus === "failed") {
      info.failed += 1;
      info.error = info.error ?? m.lastError;
    }
    const t = new Date(m.lastSyncedAt).toISOString();
    if (!info.last || t > info.last) info.last = t;
    syncInfo[m.masterProductId] = info;
  }

  const products = nodes.map((n) => ({
    id: n.id,
    title: n.title,
    status: n.status,
    inventory: n.totalInventory,
    image: n.featuredMedia?.preview?.image?.url ?? null,
    synced: syncInfo[n.id] ?? null,
  }));

  return { products, collections, children, hasMore };
};

export const action = async ({ request }) => {
  const { admin, session } = await requireMaster(request);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "sync");

  // Returns the IDs of all products, or of one collection's products
  if (intent === "listProducts") {
    const collectionId = form.get("collectionId")
      ? String(form.get("collectionId"))
      : null;
    const ids = [];
    let cursor = null;
    let truncated = false;

    for (let page = 0; page < 40; page++) {
      const res = await admin.graphql(
        collectionId ? COLLECTION_PRODUCT_IDS_QUERY : ALL_PRODUCT_IDS_QUERY,
        {
          variables: collectionId ? { id: collectionId, cursor } : { cursor },
        },
      );
      const json = await res.json();
      const connection = collectionId
        ? json.data.collection?.products
        : json.data.products;
      if (!connection) {
        return { intent, ids, truncated, error: "Collection not found." };
      }
      ids.push(...connection.nodes.map((n) => n.id));
      if (!connection.pageInfo.hasNextPage) break;
      cursor = connection.pageInfo.endCursor;
      if (page === 39) truncated = true;
    }
    return { intent, ids, truncated };
  }

  // Default: sync ONE product to the stores that were chosen on the page
  const productId = String(form.get("productId"));
  const shops = form.getAll("shops").map(String);

  const master = await readMasterProduct(admin, productId);
  if (!master) {
    return {
      productId,
      title: null,
      results: [],
      error: "Master product not found.",
    };
  }

  const children =
    shops.length > 0
      ? await prisma.storeConfig.findMany({
          where: { role: "child", syncEnabled: true, shop: { in: shops } },
        })
      : [];
  if (children.length === 0) {
    return {
      productId,
      title: master.title,
      results: [],
      error: "Choose at least one store to sync to.",
    };
  }

  // Read master stock once, only if some store needs it
  const needsStock = children.some(
    (c) =>
      c.inventoryMode === "sync-from-master" && parseFields(c.fields).stock,
  );
  let masterInventory = null;
  if (needsStock) {
    try {
      masterInventory = await readMasterInventory(admin, productId);
    } catch (e) {
      return { productId, title: master.title, results: [], error: e.message };
    }
  }

  // Read master metafields once, only if some store needs them
  const needsMetafields = children.some((c) => parseFields(c.fields).metafields);
  let masterMetafields = null;
  if (needsMetafields) {
    try {
      masterMetafields = await readMasterMetafields(admin, productId);
    } catch (e) {
      return { productId, title: master.title, results: [], error: e.message };
    }
  }

  const results = [];
  for (const child of children) {
    results.push(
      await syncProductToChild(
        master,
        productId,
        child,
        masterInventory,
        masterMetafields,
      ),
    );
  }

  await logSyncResults({
    results,
    masterShop: session.shop,
    masterProductId: productId,
    productTitle: master.title,
    trigger: "manual",
    user: getAdminUser(session),
  });

  return { productId, title: master.title, results };
};

function Time({ iso }) {
  const [text, setText] = useState(iso.slice(0, 16).replace("T", " ") + " UTC");
  useEffect(() => {
    setText(new Date(iso).toLocaleString());
  }, [iso]);
  return <s-text color="subdued">{text}</s-text>;
}

const STATUS_TONES = { ACTIVE: "success", DRAFT: "neutral", ARCHIVED: "neutral" };
const RESULT_TONES = {
  created: "success",
  updated: "success",
  failed: "critical",
  skipped: "neutral",
};

const shorten = (text, max = 90) =>
  text && text.length > max ? `${text.slice(0, max)}...` : text;

export default function SyncProducts() {
  const { products, collections, children, hasMore } = useLoaderData();
  const fetcher = useFetcher(); // syncs products, one at a time
  const lookup = useFetcher(); // looks up product IDs (all / by collection)
  const shopify = useAppBridge();

  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [selected, setSelected] = useState(() => new Set());

  // Which stores this manual sync goes to (connected stores only)
  const connectedShops = useMemo(
    () => children.filter((c) => c.installed).map((c) => c.shop),
    [children],
  );
  const [targets, setTargets] = useState(() => new Set(connectedShops));
  const runShops = useRef([]);

  // Sync run state
  const [active, setActive] = useState(false);
  const [pending, setPending] = useState([]);
  const [inFlight, setInFlight] = useState(null);
  const [report, setReport] = useState([]);
  const [total, setTotal] = useState(0);
  const busySeen = useRef(false);

  // Lookup state (Sync all, collection picker)
  const [lookupMode, setLookupMode] = useState(null);
  const [collectionValue, setCollectionValue] = useState("");
  const [confirmAll, setConfirmAll] = useState(null);
  const lastLookup = useRef(null);

  const titles = useMemo(
    () => Object.fromEntries(products.map((p) => [p.id, p.title])),
    [products],
  );

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return products.filter(
      (p) =>
        (statusFilter === "ALL" || p.status === statusFilter) &&
        (!q || p.title.toLowerCase().includes(q)),
    );
  }, [products, query, statusFilter]);

  const allVisibleSelected =
    visible.length > 0 && visible.every((p) => selected.has(p.id));
  const someVisibleSelected = visible.some((p) => selected.has(p.id));

  const toggleOne = (id, checked) => {
    const next = new Set(selected);
    if (checked) next.add(id);
    else next.delete(id);
    setSelected(next);
  };

  const toggleAllVisible = (checked) => {
    const next = new Set(selected);
    visible.forEach((p) => (checked ? next.add(p.id) : next.delete(p.id)));
    setSelected(next);
  };

  const toggleTarget = (shop, checked) => {
    const next = new Set(targets);
    if (checked) next.add(shop);
    else next.delete(shop);
    setTargets(next);
  };

  // Handles the result of "Sync all" and "Add a collection"
  useEffect(() => {
    if (lookup.state !== "idle" || !lookup.data) return;
    if (lookup.data === lastLookup.current) return;
    lastLookup.current = lookup.data;

    if (lookup.data.error) {
      shopify.toast.show(lookup.data.error, { isError: true });
    } else if (lookupMode === "all") {
      setConfirmAll({
        ids: lookup.data.ids,
        truncated: lookup.data.truncated,
      });
    } else if (lookupMode === "collection") {
      setSelected((prev) => new Set([...prev, ...lookup.data.ids]));
      shopify.toast.show(
        `${lookup.data.ids.length} product(s) added to the selection`,
      );
    }
    setCollectionValue("");
    setLookupMode(null);
  }, [lookup.state, lookup.data, lookupMode, shopify]);

  // Runs the queue: submits one product, waits for its result, then the next
  useEffect(() => {
    if (!active) return;

    if (fetcher.state !== "idle") {
      busySeen.current = true;
      return;
    }

    if (inFlight) {
      if (fetcher.data?.productId === inFlight) {
        setReport((r) => [...r, fetcher.data]);
        busySeen.current = false;
        setInFlight(null);
      } else if (busySeen.current) {
        // The request ended without a result (for example a server error)
        setReport((r) => [
          ...r,
          {
            productId: inFlight,
            title: titles[inFlight],
            results: [],
            error: "The sync request failed. Please try again.",
          },
        ]);
        busySeen.current = false;
        setInFlight(null);
      }
      return;
    }

    if (pending.length > 0) {
      const [next, ...rest] = pending;
      setPending(rest);
      setInFlight(next);
      const fd = new FormData();
      fd.set("productId", next);
      runShops.current.forEach((s) => fd.append("shops", s));
      fetcher.submit(fd, { method: "post" });
    } else {
      setActive(false);
      shopify.toast.show("Sync finished");
    }
  }, [active, fetcher.state, fetcher.data, inFlight, pending, titles, shopify]);

  const startSync = (ids) => {
    if (ids.length === 0 || targets.size === 0) return;
    runShops.current = [...targets];
    setConfirmAll(null);
    setReport([]);
    setTotal(ids.length);
    setPending(ids);
    setInFlight(null);
    busySeen.current = false;
    setActive(true);
  };

  const stopSync = () => setPending([]);

  const requestAll = () => {
    setLookupMode("all");
    const fd = new FormData();
    fd.set("intent", "listProducts");
    lookup.submit(fd, { method: "post" });
  };

  const requestCollection = (collectionId) => {
    setCollectionValue(collectionId);
    if (!collectionId) return;
    setLookupMode("collection");
    const fd = new FormData();
    fd.set("intent", "listProducts");
    fd.set("collectionId", collectionId);
    lookup.submit(fd, { method: "post" });
  };

  const looking = lookup.state !== "idle";
  const noTargets = targets.size === 0;
  const doneCount = report.length;
  const failedCount = report.filter(
    (r) => r.error || r.results.some((x) => x.action === "failed"),
  ).length;

  const resultRows = report.flatMap((r) =>
    r.error
      ? [
          {
            key: `${r.productId}-error`,
            title: r.title ?? titles[r.productId] ?? r.productId,
            shop: "All chosen stores",
            action: "failed",
            message: r.error,
          },
        ]
      : r.results.map((x) => ({
          key: `${r.productId}-${x.shop}`,
          title: r.title ?? titles[r.productId] ?? r.productId,
          shop: x.shop,
          action: x.action,
          message: x.message,
          warning: x.warning,
        })),
  );

  return (
    <s-page heading="Sync products">
      {active ? (
        <s-button slot="primary-action" onClick={stopSync}>
          Stop after current product
        </s-button>
      ) : (
        <s-button
          slot="primary-action"
          variant="primary"
          onClick={() => startSync([...selected])}
          disabled={selected.size === 0 || noTargets || looking}
        >
          {`Sync selected (${selected.size})`}
        </s-button>
      )}
      {!active && (
        <s-button
          slot="secondary-actions"
          onClick={requestAll}
          loading={looking && lookupMode === "all"}
          disabled={noTargets || looking}
        >
          Sync all products
        </s-button>
      )}

      {children.length === 0 ? (
        <s-banner tone="warning" heading="No child store is ready to sync">
          Turn on sync for a child store in{" "}
          <s-link href="/app/settings">Settings</s-link>.
        </s-banner>
      ) : (
        <s-section heading="Sync to these stores">
          <s-stack direction="block" gap="base">
            <s-grid gridTemplateColumns="1fr 1fr" gap="small-200">
              {children.map((c) => (
                <s-checkbox
                  key={c.shop}
                  label={
                    c.installed ? c.shop : `${c.shop} (waiting for install)`
                  }
                  checked={targets.has(c.shop)}
                  disabled={!c.installed || active}
                  onChange={(e) => toggleTarget(c.shop, e.currentTarget.checked)}
                />
              ))}
            </s-grid>
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-button
                variant="tertiary"
                disabled={active}
                onClick={() => setTargets(new Set(connectedShops))}
              >
                Select all
              </s-button>
              <s-button
                variant="tertiary"
                disabled={active}
                onClick={() => setTargets(new Set())}
              >
                Clear
              </s-button>
              <s-text color="subdued">
                {`${targets.size} of ${connectedShops.length} store(s) chosen`}
              </s-text>
            </s-stack>
            {noTargets && (
              <s-banner tone="warning">
                Choose at least one store to sync to.
              </s-banner>
            )}
          </s-stack>
        </s-section>
      )}

      {confirmAll && !active && (
        <s-section heading={`Sync all ${confirmAll.ids.length} products?`}>
          <s-stack direction="block" gap="base">
            <s-paragraph>
              {`This syncs every product in your master store to the ${targets.size} chosen store${targets.size === 1 ? "" : "s"}, one product at a time. It can take a while. Keep this page open, and use the Stop button if you need to.`}
            </s-paragraph>
            {confirmAll.truncated && (
              <s-banner tone="warning">
                Your catalog is very large. Only the first{" "}
                {confirmAll.ids.length} products are included in this run.
              </s-banner>
            )}
            <s-stack direction="inline" gap="base">
              <s-button
                variant="primary"
                onClick={() => startSync(confirmAll.ids)}
              >
                {`Start syncing ${confirmAll.ids.length} products`}
              </s-button>
              <s-button onClick={() => setConfirmAll(null)}>Cancel</s-button>
            </s-stack>
          </s-stack>
        </s-section>
      )}

      {active && (
        <s-section heading="Sync in progress">
          <s-stack direction="inline" gap="base" alignItems="center">
            <s-spinner accessibilityLabel="Syncing" />
            <s-text>
              {`Syncing product ${Math.min(doneCount + 1, total)} of ${total}...`}
            </s-text>
          </s-stack>
        </s-section>
      )}

      {report.length > 0 && (
        <s-section heading="Results">
          <s-stack direction="block" gap="base">
            {!active && (
              <s-banner
                tone={failedCount > 0 ? "warning" : "success"}
                heading={
                  failedCount > 0
                    ? `${doneCount - failedCount} synced, ${failedCount} with errors`
                    : `${doneCount} product${doneCount === 1 ? "" : "s"} synced`
                }
              >
                {doneCount < total
                  ? `Stopped early: ${total - doneCount} product(s) were not synced.`
                  : "See the details below. Every action is also saved in the Sync log."}
              </s-banner>
            )}
            <s-table>
              <s-table-header-row>
                <s-table-header>Product</s-table-header>
                <s-table-header>Child store</s-table-header>
                <s-table-header>Result</s-table-header>
                <s-table-header>Details</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {resultRows.map((row) => (
                  <s-table-row key={row.key}>
                    <s-table-cell>{row.title}</s-table-cell>
                    <s-table-cell>{row.shop}</s-table-cell>
                    <s-table-cell>
                      <s-stack direction="inline" gap="small-200" alignItems="center">
                        <s-badge tone={RESULT_TONES[row.action] ?? "neutral"}>
                          {row.action}
                        </s-badge>
                        {row.warning && <s-badge tone="warning">warning</s-badge>}
                      </s-stack>
                    </s-table-cell>
                    <s-table-cell>{row.message}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          </s-stack>
        </s-section>
      )}

      <s-section padding="none" heading="Products">
        <s-box padding="base">
          <s-stack direction="block" gap="base">
            <s-grid gridTemplateColumns="2fr 1fr 1fr" gap="base">
              <s-search-field
                label="Search products"
                labelAccessibilityVisibility="exclusive"
                placeholder="Search by product title"
                value={query}
                onInput={(e) => setQuery(e.currentTarget.value)}
              />
              <s-select
                label="Status"
                labelAccessibilityVisibility="exclusive"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.currentTarget.value)}
              >
                <s-option value="ALL">All statuses</s-option>
                <s-option value="ACTIVE">Active</s-option>
                <s-option value="DRAFT">Draft</s-option>
                <s-option value="ARCHIVED">Archived</s-option>
              </s-select>
              <s-select
                label="Add a collection"
                labelAccessibilityVisibility="exclusive"
                value={collectionValue}
                disabled={active || looking}
                onChange={(e) => requestCollection(e.currentTarget.value)}
              >
                <s-option value="">Add a collection...</s-option>
                {collections.map((c) => (
                  <s-option key={c.id} value={c.id}>
                    {`${c.title} (${c.count})`}
                  </s-option>
                ))}
              </s-select>
            </s-grid>

            {selected.size > 0 && (
              <s-stack direction="inline" gap="base" alignItems="center">
                <s-text>{`${selected.size} selected`}</s-text>
                <s-button
                  variant="tertiary"
                  onClick={() => setSelected(new Set())}
                  disabled={active}
                >
                  Clear selection
                </s-button>
              </s-stack>
            )}
          </s-stack>
        </s-box>

        {hasMore && (
          <s-box padding="base">
            <s-banner tone="info">
              The table shows the first 250 products. "Sync all products" and
              the collection picker still include your whole catalog.
            </s-banner>
          </s-box>
        )}

        {visible.length === 0 ? (
          <s-box padding="base">
            <s-paragraph>No products match your search.</s-paragraph>
          </s-box>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>
                <s-checkbox
                  accessibilityLabel="Select all products in this list"
                  checked={allVisibleSelected}
                  indeterminate={someVisibleSelected && !allVisibleSelected}
                  onChange={(e) => toggleAllVisible(e.currentTarget.checked)}
                />
              </s-table-header>
              <s-table-header>Product</s-table-header>
              <s-table-header>Status</s-table-header>
              <s-table-header>Stock</s-table-header>
              <s-table-header>Sync status</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {visible.map((p) => (
                <s-table-row key={p.id}>
                  <s-table-cell>
                    <s-checkbox
                      accessibilityLabel={`Select ${p.title}`}
                      checked={selected.has(p.id)}
                      onChange={(e) => toggleOne(p.id, e.currentTarget.checked)}
                    />
                  </s-table-cell>
                  <s-table-cell>
                    <s-stack direction="inline" gap="small-200" alignItems="center">
                      {p.image && (
                        <s-thumbnail src={p.image} alt={p.title} size="small" />
                      )}
                      <s-text>{p.title}</s-text>
                    </s-stack>
                  </s-table-cell>
                  <s-table-cell>
                    <s-badge tone={STATUS_TONES[p.status] ?? "neutral"}>
                      {p.status.toLowerCase()}
                    </s-badge>
                  </s-table-cell>
                  <s-table-cell>{p.inventory}</s-table-cell>
                  <s-table-cell>
                    {!p.synced ? (
                      <s-badge tone="neutral">Not synced</s-badge>
                    ) : p.synced.failed > 0 ? (
                      <s-stack direction="block" gap="small-300">
                        <s-badge tone="critical">
                          {`Failed in ${p.synced.failed} store${p.synced.failed === 1 ? "" : "s"}`}
                        </s-badge>
                        {p.synced.error && (
                          <s-text color="subdued">
                            {shorten(p.synced.error)}
                          </s-text>
                        )}
                        <Time iso={p.synced.last} />
                      </s-stack>
                    ) : (
                      <s-stack direction="block" gap="small-300">
                        <s-badge
                          tone={
                            p.synced.stores >= children.length
                              ? "success"
                              : "warning"
                          }
                        >
                          {p.synced.stores >= children.length
                            ? "Synced"
                            : `Synced to ${p.synced.stores} of ${children.length}`}
                        </s-badge>
                        <Time iso={p.synced.last} />
                      </s-stack>
                    )}
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>
    </s-page>
  );
}