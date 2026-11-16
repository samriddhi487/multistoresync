import { createHash } from "node:crypto";
import prisma from "./db.server";
import { API_VERSION } from "./config";
import { getChildToken } from "./childToken.server";
import { parseFields } from "./syncFields";
import { syncStock } from "./syncStock.server";
import { syncMetafields } from "./syncMetafields.server";
import { publishToOnlineStore } from "./syncPublishing.server";


async function callChild(shop, token, query, variables) {
  const res = await fetch(
    `https://${shop}/admin/api/${API_VERSION}/graphql.json`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": token,
      },
      body: JSON.stringify({ query, variables }),
    },
  );
  if (!res.ok) throw new Error(`Child API error ${res.status}`);
  const json = await res.json();
  if (json.errors) throw new Error(JSON.stringify(json.errors));
  return json.data;
}

// Two syncs of the same product to the same store wait for each other
const locks = (globalThis.__syncLocks ??= new Map());
async function withLock(key, fn) {
  const previous = locks.get(key) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const chain = previous.then(() => current);
  locks.set(key, chain);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === chain) locks.delete(key);
  }
}

export async function readMasterProduct(admin, productId) {
  const res = await admin.graphql(
    `#graphql
    query($id: ID!) {
      product(id: $id) {
        title
        handle
        descriptionHtml
        vendor
        productType
        tags
        status
        options {
          name
          optionValues { name }
        }
        variants(first: 100) {
          pageInfo { hasNextPage }
          nodes {
            sku
            barcode
            price
            compareAtPrice
            selectedOptions { name value }
          }
        }
        media(first: 50) {
          pageInfo { hasNextPage }
          nodes {
            ... on MediaImage {
              alt
              image { url }
            }
          }
        }
      }
    }`,
    { variables: { id: productId } },
  );
  const json = await res.json();
  return json.data.product;
}

// Is the saved child product still there? (It may have been deleted by hand.)
async function childProductExists(shop, token, id) {
  const data = await callChild(
    shop,
    token,
    `query($id: ID!) { product(id: $id) { id } }`,
    { id },
  );
  return Boolean(data.product);
}

// Finds a product in the child store with the same handle (URL name)
async function findChildProductByHandle(shop, token, handle) {
  try {
    const data = await callChild(
      shop,
      token,
      `query($handle: String!) {
        productByIdentifier(identifier: { handle: $handle }) { id }
      }`,
      { handle },
    );
    return data.productByIdentifier?.id ?? null;
  } catch {
    return null;
  }
}

// Copies options + variants (with prices) from the master to the child product
async function pushVariantsAndPrice(shop, token, childProductId, master) {
  if (master.variants.pageInfo.hasNextPage) {
    throw new Error("More than 100 variants are not supported yet.");
  }

  const productOptions = master.options.map((o) => ({
    name: o.name,
    values: o.optionValues.map((v) => ({ name: v.name })),
  }));

  const variants = master.variants.nodes.map((v) => ({
    optionValues: v.selectedOptions.map((s) => ({
      optionName: s.name,
      name: s.value,
    })),
    price: v.price,
    compareAtPrice: v.compareAtPrice,
    sku: v.sku || undefined,
    barcode: v.barcode || undefined,
  }));

  const data = await callChild(
    shop,
    token,
    `mutation($input: ProductSetInput!, $synchronous: Boolean!) {
      productSet(input: $input, synchronous: $synchronous) {
        product { id }
        userErrors { field message }
      }
    }`,
    {
      input: { id: childProductId, productOptions, variants },
      synchronous: true,
    },
  );

  const errors = data.productSet.userErrors;
  if (errors.length > 0) {
    throw new Error(errors.map((e) => e.message).join("; "));
  }
}

// The master's images as a list the child can download from
function masterImageFiles(master) {
  if (master.media.pageInfo.hasNextPage) {
    throw new Error("More than 50 images are not supported yet.");
  }
  return master.media.nodes
    .filter((n) => n.image && n.image.url)
    .map((n) => ({
      originalSource: n.image.url,
      alt: n.alt || "",
      contentType: "IMAGE",
    }));
}

function imagesSignature(files) {
  return createHash("sha1").update(JSON.stringify(files)).digest("hex");
}

// Replaces the child product's images with the master's images
async function pushImages(shop, token, childProductId, files) {
  const data = await callChild(
    shop,
    token,
    `mutation($input: ProductSetInput!, $synchronous: Boolean!) {
      productSet(input: $input, synchronous: $synchronous) {
        product { id }
        userErrors { field message }
      }
    }`,
    { input: { id: childProductId, files }, synchronous: true },
  );
  const errors = data.productSet.userErrors;
  if (errors.length > 0) {
    throw new Error(errors.map((e) => e.message).join("; "));
  }
}

async function runSync(
  master,
  masterProductId,
  childConfig,
  masterInventory,
  masterMetafields,
) {
  const shop = childConfig.shop;

  try {
    const fields = parseFields(childConfig.fields);

    // Basic fields, only the ticked ones
    const input = {};
    if (fields.title) input.title = master.title;
    if (fields.description) input.descriptionHtml = master.descriptionHtml;
    if (fields.vendor) input.vendor = master.vendor;
    if (fields.productType) input.productType = master.productType;
    if (fields.tags) input.tags = master.tags;
    if (fields.status) input.status = master.status;

    const changed = Object.keys(input).map((k) =>
      k === "descriptionHtml" ? "description" : k,
    );
    const hasBasic = changed.length > 0;

    const token = await getChildToken(shop);

    let existing = await prisma.productMapping.findUnique({
      where: {
        masterProductId_childShop: { masterProductId, childShop: shop },
      },
    });

    // The child product may have been deleted by hand: forget the old match
    if (existing) {
      const stillThere = await childProductExists(
        shop,
        token,
        existing.childProductId,
      );
      if (!stillThere) {
        await prisma.productMapping.delete({ where: { id: existing.id } });
        existing = null;
      }
    }

    // No saved match: link to a product with the same handle instead of creating a copy
    if (!existing && master.handle) {
      const foundId = await findChildProductByHandle(shop, token, master.handle);
      if (foundId) {
        existing = await prisma.productMapping.create({
          data: { masterProductId, childShop: shop, childProductId: foundId },
        });
        changed.unshift("linked to the existing product with the same URL name");
      }
    }

    if (!existing && !fields.title) {
      return {
        shop,
        action: "failed",
        message: "Title must be selected to create a new product.",
      };
    }
    if (
      !hasBasic &&
      !fields.price &&
      !fields.images &&
      !fields.stock &&
      !fields.metafields &&
      !fields.publishing
    ) {
      return { shop, action: "skipped", message: "No fields are selected." };
    }

    // Saves the result of this sync next to the product match
    const saveStatus = async (mappingRow, failedParts, warns = []) => {
      if (!mappingRow) return;
      await prisma.productMapping.update({
        where: { id: mappingRow.id },
        data: {
          lastSyncedAt: new Date(),
          lastStatus:
            failedParts.length > 0
              ? "failed"
              : warns.length > 0
                ? "warning"
                : "ok",
          lastError:
            failedParts.length > 0
              ? failedParts.join(" | ")
              : warns.length > 0
                ? warns.join(" ")
                : null,
        },
      });
    };

    let childProductId;
    let mapping;
    let action;

    if (existing) {
      action = "updated";
      mapping = existing;
      childProductId = existing.childProductId;

      if (hasBasic) {
        const data = await callChild(
          shop,
          token,
          `mutation($product: ProductUpdateInput!) {
            productUpdate(product: $product) {
              product { id }
              userErrors { field message }
            }
          }`,
          { product: { id: childProductId, ...input } },
        );
        const errors = data.productUpdate.userErrors;
        if (errors.length > 0) {
          const message = errors.map((e) => e.message).join("; ");
          await saveStatus(mapping, [`basic fields: ${message}`]);
          return { shop, action: "failed", message };
        }
      }
    } else {
      action = "created";
      const data = await callChild(
        shop,
        token,
        `mutation($product: ProductCreateInput!) {
          productCreate(product: $product) {
            product { id }
            userErrors { field message }
          }
        }`,
        // The same handle as the master, so the product can be found again later
        { product: { ...input, handle: master.handle } },
      );
      const errors = data.productCreate.userErrors;
      if (errors.length > 0) {
        return {
          shop,
          action: "failed",
          message: errors.map((e) => e.message).join("; "),
        };
      }
      childProductId = data.productCreate.product.id;

      // Save the match right away so a later error cannot cause a duplicate
      mapping = await prisma.productMapping.create({
        data: { masterProductId, childShop: shop, childProductId },
      });
    }

    // From here every part runs on its own. A failure in one does not stop the others.
    // A failure = something went wrong. A warning = a setting is missing, so a part was skipped.
    const failedParts = [];
    const warnings = [];
    const runStep = async (name, fn) => {
      try {
        const note = await fn();
        if (note !== false) changed.push(note ?? name);
      } catch (e) {
        failedParts.push(`${name}: ${e.message}`);
      }
    };

    if (fields.price) {
      await runStep("price + variants", async () => {
        await pushVariantsAndPrice(shop, token, childProductId, master);
      });
    }

    if (fields.images) {
      await runStep("images", async () => {
        const files = masterImageFiles(master);
        const signature = imagesSignature(files);
        if (mapping.imagesHash === signature) return "images (unchanged)";
        await pushImages(shop, token, childProductId, files);
        await prisma.productMapping.update({
          where: { id: mapping.id },
          data: { imagesHash: signature },
        });
        return `images (${files.length})`;
      });
    }

    if (fields.stock) {
      if (childConfig.inventoryMode !== "sync-from-master") {
        changed.push("stock skipped (inventory mode is Independent)");
      } else {
        await runStep("stock", async () => {
          const stats = await syncStock({
            callChild,
            shop,
            token,
            childProductId,
            masterInventory,
          });
          if (stats.notConfigured) {
            warnings.push(
              "Stock was not synced because no location pairing is set for this store. Set it in Settings, then sync again.",
            );
            return false;
          }
          if (stats.unpaired?.length > 0) {
            warnings.push(
              `Stock at the master location(s) ${stats.unpaired.join(", ")} was not copied because they are not paired.`,
            );
          }
          return (
            `stock (${stats.updated} quantities` +
            (stats.skippedVariants > 0
              ? `, ${stats.skippedVariants} variants not found in child`
              : "") +
            ")"
          );
        });
      }
    }

    if (fields.metafields) {
      await runStep("metafields", async () => {
        const stats = await syncMetafields({
          callChild,
          shop,
          token,
          childProductId,
          masterMetafields,
        });
        const parts = [
          `${stats.synced} synced` +
            (stats.syncedKeys?.length > 0
              ? ` (${stats.syncedKeys.join(", ")})`
              : ""),
        ];
        if (stats.found === 0) {
          parts.push("the master product has no metafield values");
        }
        if (stats.skippedReferences.length > 0) {
          parts.push(
            `${stats.skippedReferences.length} reference metafield(s) skipped: ${stats.skippedReferences.join(", ")}`,
          );
        }
        if (stats.skippedReserved.length > 0) {
          parts.push(
            `${stats.skippedReserved.length} skipped (reserved by Shopify or other apps): ${stats.skippedReserved.join(", ")}`,
          );
        }
        if (stats.warnings.length > 0) {
          parts.push(`warnings: ${stats.warnings.join("; ")}`);
        }
        return `metafields (${parts.join(", ")})`;
      });
    }

    if (fields.publishing) {
      await runStep("online store", async () => {
        const result = await publishToOnlineStore({
          callChild,
          shop,
          token,
          childProductId,
        });
        if (result.notFound) {
          warnings.push(
            "The Online Store sales channel was not found in this store, so the product was not published.",
          );
          return false;
        }
        return "published to Online Store";
      });
    }

    await saveStatus(mapping, failedParts, warnings);

    const warningText =
      warnings.length > 0 ? ` Warning: ${warnings.join(" ")}` : "";

    if (failedParts.length > 0) {
      return {
        shop,
        action: "failed",
        message:
          `Product ${action}` +
          (changed.length > 0 ? ` (${changed.join(", ")})` : "") +
          `. Failed: ${failedParts.join(" | ")}.` +
          warningText,
      };
    }
    return {
      shop,
      action,
      message: changed.join(", ") + (warnings.length > 0 ? `.${warningText}` : ""),
      warning: warnings.length > 0,
    };
  } catch (e) {
    return { shop, action: "failed", message: e.message };
  }
}

// Manual sync and automatic sync both come through here
export function syncProductToChild(
  master,
  masterProductId,
  childConfig,
  masterInventory,
  masterMetafields,
) {
  return withLock(`${childConfig.shop}|${masterProductId}`, () =>
    runSync(
      master,
      masterProductId,
      childConfig,
      masterInventory,
      masterMetafields,
    ),
  );
}