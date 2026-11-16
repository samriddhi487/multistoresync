// Accepts: my-store, my-store.myshopify.com, https://my-store.myshopify.com/admin,
// or admin.shopify.com/store/my-store. Returns the store handle, or null.
export function parseStoreHandle(input) {
  let value = String(input ?? "").trim().toLowerCase();
  value = value.replace(/^https?:\/\//, "");

  const adminUrl = /^admin\.shopify\.com\/store\/([a-z0-9][a-z0-9-]*)/.exec(value);
  if (adminUrl) return adminUrl[1];

  value = value.split("/")[0].replace(".myshopify.com", "");
  return /^[a-z0-9][a-z0-9-]*$/.test(value) ? value : null;
}