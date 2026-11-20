import { useEffect, useState } from "react";
import { useLoaderData, useFetcher } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { requireMaster } from "../master.server";
import prisma from "../db.server";
import { SYNC_FIELDS, parseFields } from "../syncFields";
import { fetchLocations } from "../locations.server";
import { parseStoreHandle } from "../storeUrl.server";

export const loader = async ({ request }) => {
  await requireMaster(request);

  const configs = await prisma.storeConfig.findMany({ orderBy: { id: "asc" } });

  const sessions = await prisma.session.findMany({
    where: { isOnline: false },
    select: { shop: true },
  });
  const installed = new Set(sessions.map((s) => s.shop));
  const configured = new Set(configs.map((c) => c.shop));
  const available = [...installed].filter((shop) => !configured.has(shop));

  const master = configs.find((c) => c.role === "master");
  let masterLocations = [];
  let masterError = null;
  try {
    if (master) masterLocations = await fetchLocations(master.shop);
  } catch (e) {
    masterError = e.message;
  }

  const childLocations = {};
  const locationErrors = {};
  for (const c of configs.filter((c) => c.role === "child")) {
    if (!installed.has(c.shop)) continue;
    try {
      childLocations[c.shop] = await fetchLocations(c.shop);
    } catch (e) {
      locationErrors[c.shop] = e.message;
    }
  }
  const mappings = await prisma.locationMapping.findMany();

  return {
    configs: configs.map((c) => ({ ...c, installed: installed.has(c.shop) })),
    available,
    masterLocations,
    masterError,
    childLocations,
    locationErrors,
    mappings,
    clientId: process.env.SHOPIFY_API_KEY ?? "",
  };
};

export const action = async ({ request }) => {
  const { redirect } = await requireMaster(request);
  const form = await request.formData();
  const intent = form.get("intent");

  // Location pairing for all child stores at once
  // Location pairing for all child stores at once
  if (intent === "savePairings") {
    const account = await prisma.account.findFirst();

    // Remove old rows that do not hold a real location ID (for example the text "Not paired")
    await prisma.locationMapping.deleteMany({
      where: {
        NOT: { childLocationId: { startsWith: "gid://shopify/Location/" } },
      },
    });

    for (const [key, value] of form.entries()) {
      if (!key.startsWith("loc:")) continue;
      const [childShop, masterLocationId] = key.slice(4).split("|");
      if (!childShop || !masterLocationId) continue;
      const childLocationId = String(value);
      if (childLocationId.startsWith("gid://shopify/Location/")) {
        await prisma.locationMapping.upsert({
          where: {
            masterLocationId_childShop: { masterLocationId, childShop },
          },
          update: { childLocationId },
          create: {
            accountId: account.id,
            masterLocationId,
            childShop,
            childLocationId,
          },
        });
      } else {
        await prisma.locationMapping.deleteMany({
          where: { masterLocationId, childShop },
        });
      }
    }
    return { ok: true, pairingsSaved: true };
  }

  // Make a connected child store the master. There is always exactly one master.
  if (intent === "changeMaster") {
    const shop = String(form.get("shop"));
    const target = await prisma.storeConfig.findFirst({
      where: { shop, role: "child" },
    });
    if (!target) {
      return { masterError: "This store is not one of your child stores." };
    }
    const hasApp = await prisma.session.findFirst({
      where: { shop, isOnline: false },
    });
    if (!hasApp) {
      return { masterError: "The app is not installed in this store yet." };
    }

    await prisma.$transaction([
      // The old master becomes a child, with syncing turned off
      prisma.storeConfig.updateMany({
        where: { role: "master" },
        data: { role: "child", syncEnabled: false, autoSync: false },
      }),
      prisma.storeConfig.update({
        where: { id: target.id },
        data: { role: "master" },
      }),
      // These belong to the old master's product and location IDs
      prisma.productMapping.deleteMany({}),
      prisma.locationMapping.deleteMany({}),
    ]);

    // This store is now a child, so show the child notice with the master link
    return redirect("/app");
  }

  if (intent === "save") {
    const id = Number(form.get("id"));
    const selected = new Set(form.getAll("fields"));
    const fields = Object.fromEntries(
      SYNC_FIELDS.map((f) => [f.key, selected.has(f.key)]),
    );
    await prisma.storeConfig.update({
      where: { id },
      data: {
        syncEnabled: form.get("syncEnabled") === "on",
        autoSync: form.get("autoSync") === "on",
        inventoryMode: String(form.get("inventoryMode")),
        fields: JSON.stringify(fields),
      },
    });
    return { ok: true, savedId: id };
  }

  // Add a child store by typing its URL (the app does not need to be installed yet)
  if (intent === "addByUrl") {
    const handle = parseStoreHandle(form.get("url"));
    if (!handle) {
      return {
        addError:
          "Enter the store's Shopify URL, for example my-store.myshopify.com.",
      };
    }
    const shop = `${handle}.myshopify.com`;
    const hasMaster = await prisma.storeConfig.findFirst({
      where: { role: "master" },
    });
    if (!hasMaster) {
      return { addError: "Set your master store first, then add child stores." };
    }
    const existing = await prisma.storeConfig.findUnique({ where: { shop } });
    if (existing) {
      return {
        addError:
          existing.role === "master"
            ? "This is your master store."
            : "This store is already added.",
      };
    }
    const account =
      (await prisma.account.findFirst()) ??
      (await prisma.account.create({ data: { name: "My Account" } }));
    await prisma.storeConfig.create({
      data: { accountId: account.id, shop, role: "child" },
    });
    return { ok: true, added: shop };
  }

  if (intent === "removeStore") {
    const id = Number(form.get("id"));
    await prisma.storeConfig.deleteMany({ where: { id, role: "child" } });
    return { ok: true, removedId: id };
  }

  // intent === "add": a store that already has the app installed
  const shop = String(form.get("shop"));
  const role = String(form.get("role"));

  const existingMaster = await prisma.storeConfig.findFirst({
    where: { role: "master" },
  });
  if (role === "master" && existingMaster) {
    return { error: "A master store is already set." };
  }
  if (role === "child" && !existingMaster) {
    return { error: "Set your master store first, then add child stores." };
  }

  const account =
    (await prisma.account.findFirst()) ??
    (await prisma.account.create({ data: { name: "My Account" } }));

  await prisma.storeConfig.create({
    data: { accountId: account.id, shop, role },
  });
  return { ok: true, added: shop };
};

const handleOf = (shop) => shop.replace(".myshopify.com", "");
const adminUrl = (shop) => `https://admin.shopify.com/store/${handleOf(shop)}`;
const ADD_TAB = "__add__";

function MasterSection({ master }) {
  return (
    <s-section heading="Master store">
      <s-stack direction="block" gap="small-200">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-link href={adminUrl(master.shop)} target="_blank">
            {master.shop}
          </s-link>
          <s-badge tone="success">Master</s-badge>
        </s-stack>
        <s-text color="subdued">
          Products created or saved here are synced to the child stores. To make
          another store the master, open its tab below.
        </s-text>
      </s-stack>
    </s-section>
  );
}

// One table for all child stores: rows are stores, columns are master locations
// One table for all child stores: rows are stores, columns are master locations
function PairingSection({
  stores,
  masterLocations,
  masterError,
  childLocations,
  locationErrors,
  mappings,
}) {
  const fetcher = useFetcher();
  const shopify = useAppBridge();

  const [selected, setSelected] = useState(() => {
    const initial = {};
    mappings
      .filter((m) => m.childLocationId.startsWith("gid://shopify/Location/"))
      .forEach((m) => {
        initial[`${m.childShop}|${m.masterLocationId}`] = m.childLocationId;
      });
    return initial;
  });

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.pairingsSaved) {
      shopify.toast.show("Location pairing saved");
    }
  }, [fetcher.state, fetcher.data, shopify]);

  const save = () => {
    const fd = new FormData();
    fd.set("intent", "savePairings");
    stores
      .filter((c) => c.installed && !locationErrors[c.shop])
      .forEach((c) => {
        masterLocations.forEach((ml) => {
          const key = `${c.shop}|${ml.id}`;
          const value = selected[key];
          fd.set(`loc:${key}`, value && value.startsWith("gid://") ? value : "");
        });
      });
    fetcher.submit(fd, { method: "post" });
  };

  return (
    <s-section heading="Location pairing (for stock sync)">
      <s-stack direction="block" gap="base">
        <s-paragraph>
          For each child store, choose which of its locations receives the stock
          of each master location.
        </s-paragraph>

        {masterError && (
          <s-banner tone="critical" heading="Could not load master locations">
            {masterError}
          </s-banner>
        )}

        {stores.length === 0 && <s-text>Add a child store first.</s-text>}

        {!masterError && stores.length > 0 && (
          <>
            <s-table>
              <s-table-header-row>
                <s-table-header>Child store</s-table-header>
                {masterLocations.map((ml) => (
                  <s-table-header key={ml.id}>
                    {`From master: ${ml.name}`}
                  </s-table-header>
                ))}
              </s-table-header-row>
              <s-table-body>
                {stores.map((c) => (
                  <s-table-row key={c.id}>
                    <s-table-cell>{c.shop}</s-table-cell>
                    {masterLocations.map((ml) => {
                      const key = `${c.shop}|${ml.id}`;
                      return (
                        <s-table-cell key={ml.id}>
                          {!c.installed ? (
                            <s-text color="subdued">Waiting for install</s-text>
                          ) : locationErrors[c.shop] ? (
                            <s-text color="subdued">
                              Could not load locations
                            </s-text>
                          ) : (
                            <s-select
                              label={`${c.shop}: ${ml.name}`}
                              labelAccessibilityVisibility="exclusive"
                              value={selected[key] ?? "none"}
                              onChange={(e) =>
                                setSelected({
                                  ...selected,
                                  [key]: e.currentTarget.value,
                                })
                              }
                            >
                              <s-option value="none">Not paired</s-option>
                              {(childLocations[c.shop] ?? []).map((cl) => (
                                <s-option key={cl.id} value={cl.id}>
                                  {cl.name}
                                </s-option>
                              ))}
                            </s-select>
                          )}
                        </s-table-cell>
                      );
                    })}
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
            <s-stack direction="inline">
              <s-button
                variant="primary"
                onClick={save}
                loading={fetcher.state !== "idle"}
              >
                Save pairing
              </s-button>
            </s-stack>
          </>
        )}
      </s-stack>
    </s-section>
  );
}

function ChildPanel({ config, master, installLink }) {
  const fetcher = useFetcher();
  const removeFetcher = useFetcher();
  const masterFetcher = useFetcher();
  const shopify = useAppBridge();

  const [enabled, setEnabled] = useState(config.syncEnabled);
  const [auto, setAuto] = useState(config.autoSync);
  const [inventory, setInventory] = useState(config.inventoryMode);
  const [fields, setFields] = useState(parseFields(config.fields));
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [confirmMaster, setConfirmMaster] = useState(false);

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.savedId === config.id) {
      shopify.toast.show("Settings saved");
    }
  }, [fetcher.state, fetcher.data, config.id, shopify]);

  const save = () => {
    const fd = new FormData();
    fd.set("intent", "save");
    fd.set("id", String(config.id));
    if (enabled) fd.set("syncEnabled", "on");
    if (auto) fd.set("autoSync", "on");
    fd.set("inventoryMode", inventory);
    SYNC_FIELDS.forEach((f) => {
      if (fields[f.key]) fd.append("fields", f.key);
    });
    fetcher.submit(fd, { method: "post" });
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(installLink);
      shopify.toast.show("Install link copied");
    } catch {
      shopify.toast.show("Could not copy. Use Open install link instead.", {
        isError: true,
      });
    }
  };

  const remove = () => {
    const fd = new FormData();
    fd.set("intent", "removeStore");
    fd.set("id", String(config.id));
    removeFetcher.submit(fd, { method: "post" });
  };

  const makeMaster = () => {
    const fd = new FormData();
    fd.set("intent", "changeMaster");
    fd.set("shop", config.shop);
    masterFetcher.submit(fd, { method: "post" });
  };

  return (
    <>
      <s-section heading={config.shop}>
        <s-stack direction="block" gap="base">
          {config.installed ? (
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-badge tone="success">Connected</s-badge>
              <s-link href={adminUrl(config.shop)} target="_blank">
                Open in Shopify admin
              </s-link>
            </s-stack>
          ) : (
            <s-banner
              tone="warning"
              heading="Waiting for the app to be installed in this store"
            >
              <s-stack direction="block" gap="small-200">
                <s-paragraph>
                  The owner of this store opens the install link once and
                  presses Install. After that, this store shows as connected
                  here and nobody needs to open the app in it again.
                </s-paragraph>
                <s-stack direction="inline" gap="base">
                  <s-link href={installLink} target="_blank">
                    Open install link
                  </s-link>
                  <s-button onClick={copyLink}>Copy link</s-button>
                </s-stack>
              </s-stack>
            </s-banner>
          )}

          <s-switch
            label="Sync enabled"
            checked={enabled}
            onChange={(e) => setEnabled(e.currentTarget.checked)}
          />

          <s-stack direction="block" gap="small-300">
            <s-switch
              label="Automatic sync"
              checked={auto}
              disabled={!enabled}
              onChange={(e) => setAuto(e.currentTarget.checked)}
            />
            <s-text color="subdued">
              When a product is created, saved or its stock changes in the
              master store, it is synced to this store within seconds.
            </s-text>
          </s-stack>

          <s-select
            label="Inventory mode"
            value={inventory}
            onChange={(e) => setInventory(e.currentTarget.value)}
          >
            <s-option value="independent">Independent (own stock)</s-option>
            <s-option value="sync-from-master">Sync from master</s-option>
          </s-select>

          <s-stack direction="block" gap="small-200">
            <s-text type="strong">Fields to sync</s-text>
            <s-grid gridTemplateColumns="1fr 1fr" gap="small-200">
              {SYNC_FIELDS.map((f) => (
                <s-checkbox
                  key={f.key}
                  label={f.label}
                  checked={fields[f.key]}
                  onChange={(e) =>
                    setFields({ ...fields, [f.key]: e.currentTarget.checked })
                  }
                />
              ))}
            </s-grid>
            <s-text color="subdued">
              Stock is copied only when Stock is ticked here, the Inventory mode
              is "Sync from master", and the locations are paired in the
              Location pairing section at the top of this page.
            </s-text>
          </s-stack>

          <s-stack direction="inline" gap="base" alignItems="center">
            <s-button
              variant="primary"
              onClick={save}
              loading={fetcher.state !== "idle"}
            >
              Save
            </s-button>
            {confirmRemove ? (
              <>
                <s-text>Remove this store from the list?</s-text>
                <s-button
                  tone="critical"
                  onClick={remove}
                  loading={removeFetcher.state !== "idle"}
                >
                  Yes, remove
                </s-button>
                <s-button onClick={() => setConfirmRemove(false)}>
                  Cancel
                </s-button>
              </>
            ) : (
              <s-button
                variant="tertiary"
                tone="critical"
                onClick={() => setConfirmRemove(true)}
              >
                Remove store
              </s-button>
            )}
          </s-stack>
        </s-stack>
      </s-section>

      {config.installed && master && (
        <s-section heading="Make this store the master">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              Only one store can be the master. Making this store the master
              turns {master.shop} into a child store.
            </s-paragraph>

            {masterFetcher.data?.masterError && (
              <s-banner tone="critical">{masterFetcher.data.masterError}</s-banner>
            )}

            {!confirmMaster ? (
              <s-stack direction="inline">
                <s-button onClick={() => setConfirmMaster(true)}>
                  Make master
                </s-button>
              </s-stack>
            ) : (
              <s-banner
                tone="warning"
                heading={`Make ${config.shop} the master store?`}
              >
                <s-stack direction="block" gap="small-200">
                  <s-paragraph>
                    {`${master.shop} becomes a child store, with Sync and Automatic sync turned off.`}
                  </s-paragraph>
                  <s-paragraph>
                    Product matching and location pairing are cleared, because
                    they belong to the old master. Products already in the
                    stores are not changed or deleted. If the same products are
                    synced again from the new master, copies can appear in
                    stores that already have them.
                  </s-paragraph>
                  <s-paragraph>
                    After you confirm, this page changes to the child notice.
                    Open the new master from there, and manage everything in
                    it.
                  </s-paragraph>
                  <s-stack direction="inline" gap="base">
                    <s-button
                      variant="primary"
                      tone="critical"
                      onClick={makeMaster}
                      loading={masterFetcher.state !== "idle"}
                    >
                      Yes, make master
                    </s-button>
                    <s-button onClick={() => setConfirmMaster(false)}>
                      Cancel
                    </s-button>
                  </s-stack>
                </s-stack>
              </s-banner>
            )}
          </s-stack>
        </s-section>
      )}
    </>
  );
}

function AddPanel({ available, onAdded, hasMaster }) {
  const urlFetcher = useFetcher();
  const addFetcher = useFetcher();
  const shopify = useAppBridge();
  const [url, setUrl] = useState("");

  useEffect(() => {
    if (urlFetcher.state === "idle" && urlFetcher.data?.added) {
      shopify.toast.show("Store added. Its install link is in its tab.");
      setUrl("");
      onAdded(urlFetcher.data.added);
    }
  }, [urlFetcher.state, urlFetcher.data]);

  useEffect(() => {
    if (addFetcher.state === "idle" && addFetcher.data?.added) {
      onAdded(addFetcher.data.added);
    }
  }, [addFetcher.state, addFetcher.data]);

  const addByUrl = () => {
    const fd = new FormData();
    fd.set("intent", "addByUrl");
    fd.set("url", url);
    urlFetcher.submit(fd, { method: "post" });
  };

  const addInstalled = (shop, role) => {
    const fd = new FormData();
    fd.set("intent", "add");
    fd.set("shop", shop);
    fd.set("role", role);
    addFetcher.submit(fd, { method: "post" });
  };

  return (
    <>
    {hasMaster && (
      <s-section heading="Add a child store">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            Enter the child store's Shopify URL. You get an install link to open
            once in that store. When it is installed, the store shows as
            connected, and you manage everything from here.
          </s-paragraph>
          {urlFetcher.data?.addError && (
            <s-banner tone="critical">{urlFetcher.data.addError}</s-banner>
          )}
          <s-text-field
            label="Child store URL"
            placeholder="my-child-store.myshopify.com"
            value={url}
            onInput={(e) => setUrl(e.currentTarget.value)}
          />
          <s-stack direction="inline">
            <s-button
              variant="primary"
              onClick={addByUrl}
              loading={urlFetcher.state !== "idle"}
              disabled={url.trim() === ""}
            >
              Add child store
            </s-button>
          </s-stack>
        </s-stack>
      </s-section>
      )}
      <s-section heading="Stores with the app installed">
        <s-stack direction="block" gap="base">
          {addFetcher.data?.error && (
            <s-banner tone="critical">{addFetcher.data.error}</s-banner>
          )}
          {available.length === 0 ? (
            <s-paragraph>
              No other store has the app installed and unassigned.
            </s-paragraph>
          ) : (
            <s-paragraph>
              These stores already have the app. Choose their role here.
            </s-paragraph>
          )}
          {available.map((shop) => (
            <s-stack
              key={shop}
              direction="inline"
              gap="base"
              alignItems="center"
            >
              <s-text>{shop}</s-text>
              <s-button
                onClick={() => addInstalled(shop, "master")}
                loading={addFetcher.state !== "idle"}
              >
                Set as master
              </s-button>
              {hasMaster && (
                <s-button
                  onClick={() => addInstalled(shop, "child")}
                  loading={addFetcher.state !== "idle"}
                >
                  Add as child
                </s-button>
              )}
            </s-stack>
          ))}
        </s-stack>
      </s-section>
    </>
  );
}

export default function Settings() {
  const {
    configs,
    available,
    masterLocations,
    masterError,
    childLocations,
    locationErrors,
    mappings,
    clientId,
  } = useLoaderData();

  const master = configs.find((c) => c.role === "master");
  const children = configs.filter((c) => c.role === "child");

  const tabs = [
    ...children.map((c) => ({
      key: c.shop,
      label: c.installed ? handleOf(c.shop) : `${handleOf(c.shop)} (waiting)`,
    })),
    { key: ADD_TAB, label: "+ Add store" },
  ];

  const [tab, setTab] = useState(null);
  const defaultKey = children[0]?.shop ?? ADD_TAB;
  const current = tabs.some((t) => t.key === tab) ? tab : defaultKey;
  const currentChild = children.find((c) => c.shop === current);

  const installLinkFor = (shop) =>
    `https://admin.shopify.com/store/${handleOf(shop)}/oauth/install?client_id=${clientId}`;

  return (
    <s-page heading="Store settings">
      {master ? (
        <MasterSection master={master} />
      ) : (
        <s-banner tone="warning" heading="No master store yet">
          Open the "+ Add store" tab and choose your master store from the
          Open the "+ Add store" tab and choose your master store from the
          stores that have the app installed.
        </s-banner>
      )}

      {master && (
        <PairingSection
          stores={children}
          masterLocations={masterLocations}
          masterError={masterError}
          childLocations={childLocations}
          locationErrors={locationErrors}
          mappings={mappings}
        />
      )}

      <s-section heading="Child stores">
        <s-grid
          gridTemplateColumns="repeat(auto-fill, minmax(150px, 1fr))"
          gap="small-200"
        >
          {tabs.map((t) => (
            <s-button
              key={t.key}
              variant={current === t.key ? "primary" : "secondary"}
              onClick={() => setTab(t.key)}
            >
              {t.label}
            </s-button>
          ))}
        </s-grid>
      </s-section>

      {current === ADD_TAB && (
        <AddPanel
          available={available}
          hasMaster={!!master}
          onAdded={(shop) => setTab(shop)}
        />      )}
      {currentChild && (
        <ChildPanel
          key={currentChild.id}
          config={currentChild}
          master={master}
          installLink={installLinkFor(currentChild.shop)}
        />
      )}
    </s-page>
  );
}