import { useEffect, useMemo, useState } from "react";
import { useLoaderData, useFetcher } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { requireMaster } from "../master.server";
import prisma from "../db.server";

export const loader = async ({ request }) => {
  const { admin } = await requireMaster(request);

  const children = await prisma.storeConfig.findMany({
    where: { role: "child" },
    orderBy: { id: "asc" },
  });
  const collectionRows = await prisma.collectionAssignment.findMany();
  const productRows = await prisma.productAssignment.findMany();

  const assignments = {};
  for (const c of children) {
    assignments[c.shop] = {
      mode: c.assignmentMode,
      collectionIds: collectionRows
        .filter((r) => r.childShop === c.shop)
        .map((r) => r.masterCollectionId),
      productIds: productRows
        .filter((r) => r.childShop === c.shop)
        .map((r) => r.masterProductId),
    };
  }

  const res = await admin.graphql(
    `#graphql
    {
      collections(first: 100, sortKey: TITLE) {
        nodes { id title productsCount { count } }
      }
      products(first: 250, sortKey: TITLE) {
        pageInfo { hasNextPage }
        nodes {
          id
          title
          status
          featuredMedia { preview { image { url } } }
        }
      }
    }`,
  );
  const json = await res.json();

  return {
    shops: children.map((c) => c.shop),
    assignments,
    collections: json.data.collections.nodes.map((c) => ({
      id: c.id,
      title: c.title,
      count: c.productsCount?.count ?? 0,
    })),
    products: json.data.products.nodes.map((p) => ({
      id: p.id,
      title: p.title,
      status: p.status,
      image: p.featuredMedia?.preview?.image?.url ?? null,
    })),
    hasMore: json.data.products.pageInfo.hasNextPage,
  };
};

export const action = async ({ request }) => {
  await requireMaster(request);
  const form = await request.formData();

  const childShop = String(form.get("childShop"));
  const mode = form.get("mode") === "assigned" ? "assigned" : "all";
  const collectionIds = [...new Set(form.getAll("collectionIds").map(String))];
  const productIds = [...new Set(form.getAll("productIds").map(String))];

  const child = await prisma.storeConfig.findFirst({
    where: { shop: childShop, role: "child" },
  });
  if (!child) return { error: "Child store not found." };

  await prisma.$transaction([
    prisma.storeConfig.update({
      where: { id: child.id },
      data: { assignmentMode: mode },
    }),
    prisma.collectionAssignment.deleteMany({ where: { childShop } }),
    prisma.productAssignment.deleteMany({ where: { childShop } }),
    prisma.collectionAssignment.createMany({
      data: collectionIds.map((id) => ({
        accountId: child.accountId,
        childShop,
        masterCollectionId: id,
      })),
    }),
    prisma.productAssignment.createMany({
      data: productIds.map((id) => ({
        accountId: child.accountId,
        childShop,
        masterProductId: id,
      })),
    }),
  ]);

  return { ok: true, savedShop: childShop };
};

const STATUS_TONES = { ACTIVE: "success", DRAFT: "neutral", ARCHIVED: "neutral" };

function AssignmentEditor({ shop, initial, collections, products, hasMore }) {
  const fetcher = useFetcher();
  const shopify = useAppBridge();

  const [mode, setMode] = useState(initial.mode);
  const [collectionIds, setCollectionIds] = useState(
    () => new Set(initial.collectionIds),
  );
  const [productIds, setProductIds] = useState(
    () => new Set(initial.productIds),
  );
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.savedShop === shop) {
      shopify.toast.show("Assignment saved");
    }
  }, [fetcher.state, fetcher.data, shop, shopify]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return products.filter((p) => !q || p.title.toLowerCase().includes(q));
  }, [products, query]);

  const allVisibleSelected =
    visible.length > 0 && visible.every((p) => productIds.has(p.id));
  const someVisibleSelected = visible.some((p) => productIds.has(p.id));

  const toggleCollection = (id, checked) => {
    const next = new Set(collectionIds);
    if (checked) next.add(id);
    else next.delete(id);
    setCollectionIds(next);
  };

  const toggleProduct = (id, checked) => {
    const next = new Set(productIds);
    if (checked) next.add(id);
    else next.delete(id);
    setProductIds(next);
  };

  const toggleAllVisible = (checked) => {
    const next = new Set(productIds);
    visible.forEach((p) => (checked ? next.add(p.id) : next.delete(p.id)));
    setProductIds(next);
  };

  const save = () => {
    const fd = new FormData();
    fd.set("childShop", shop);
    fd.set("mode", mode);
    collectionIds.forEach((id) => fd.append("collectionIds", id));
    productIds.forEach((id) => fd.append("productIds", id));
    fetcher.submit(fd, { method: "post" });
  };

  return (
    <>
      <s-section heading="Which products go to this store?">
        <s-stack direction="block" gap="base">
          <s-select
            label="Products for this store"
            value={mode}
            onChange={(e) => setMode(e.currentTarget.value)}
          >
            <s-option value="all">All products</s-option>
            <s-option value="assigned">Only assigned products</s-option>
          </s-select>
          {mode === "all" ? (
            <s-paragraph>
              Every product in the master store is synced to this store.
            </s-paragraph>
          ) : (
            <s-banner tone="info">
              A product is synced to this store if it is in a selected
              collection, or if you select it individually below.
            </s-banner>
          )}
        </s-stack>
      </s-section>

      {mode === "assigned" && (
        <>
          <s-section heading="Collections">
            {collections.length === 0 ? (
              <s-paragraph>
                The master store has no collections yet. You can still select
                products individually below.
              </s-paragraph>
            ) : (
              <s-grid gridTemplateColumns="1fr 1fr" gap="small-200">
                {collections.map((c) => (
                  <s-checkbox
                    key={c.id}
                    label={`${c.title} (${c.count})`}
                    checked={collectionIds.has(c.id)}
                    onChange={(e) =>
                      toggleCollection(c.id, e.currentTarget.checked)
                    }
                  />
                ))}
              </s-grid>
            )}
          </s-section>

          <s-section padding="none" heading="Individual products">
            <s-box padding="base">
              <s-stack direction="block" gap="base">
                <s-search-field
                  label="Search products"
                  labelAccessibilityVisibility="exclusive"
                  placeholder="Search by product title"
                  value={query}
                  onInput={(e) => setQuery(e.currentTarget.value)}
                />
                {hasMore && (
                  <s-banner tone="info">
                    The list shows the first 250 products. For more, use
                    collections.
                  </s-banner>
                )}
              </s-stack>
            </s-box>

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
                </s-table-header-row>
                <s-table-body>
                  {visible.map((p) => (
                    <s-table-row key={p.id}>
                      <s-table-cell>
                        <s-checkbox
                          accessibilityLabel={`Select ${p.title}`}
                          checked={productIds.has(p.id)}
                          onChange={(e) =>
                            toggleProduct(p.id, e.currentTarget.checked)
                          }
                        />
                      </s-table-cell>
                      <s-table-cell>
                        <s-stack
                          direction="inline"
                          gap="small-200"
                          alignItems="center"
                        >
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
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            )}
          </s-section>
        </>
      )}

      <s-section>
        <s-stack direction="inline" gap="base" alignItems="center">
          <s-button
            variant="primary"
            onClick={save}
            loading={fetcher.state !== "idle"}
          >
            Save assignment
          </s-button>
          {mode === "assigned" && (
            <s-text color="subdued">
              {`${collectionIds.size} collection(s) and ${productIds.size} individual product(s) selected`}
            </s-text>
          )}
        </s-stack>
      </s-section>
    </>
  );
}

export default function Assignments() {
  const { shops, assignments, collections, products, hasMore } =
    useLoaderData();
  const [shop, setShop] = useState(shops[0] ?? "");

  return (
    <s-page heading="Product assignment">
      {shops.length === 0 ? (
        <s-banner tone="warning" heading="No child stores yet">
          Add a child store in <s-link href="/app/settings">Settings</s-link>{" "}
          first.
        </s-banner>
      ) : (
        <>
          <s-section heading="Child store">
            <s-select
              label="Store"
              value={shop}
              onChange={(e) => setShop(e.currentTarget.value)}
            >
              {shops.map((s) => (
                <s-option key={s} value={s}>
                  {s}
                </s-option>
              ))}
            </s-select>
          </s-section>

          <AssignmentEditor
            key={shop}
            shop={shop}
            initial={assignments[shop]}
            collections={collections}
            products={products}
            hasMore={hasMore}
          />
        </>
      )}
    </s-page>
  );
}