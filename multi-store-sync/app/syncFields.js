export const SYNC_FIELDS = [
  { key: "title", label: "Title" },
  { key: "description", label: "Description" },
  { key: "vendor", label: "Vendor" },
  { key: "productType", label: "Product type" },
  { key: "tags", label: "Tags" },
  { key: "status", label: "Status (active / draft)" },
  { key: "price", label: "Price" },
  { key: "stock", label: "Stock" },
  { key: "images", label: "Images" },
  { key: "metafields", label: "Metafields" },
  { key: "publishing", label: "Publish to Online Store" },
];

export const DEFAULT_FIELDS = {
  title: true,
  description: true,
  vendor: true,
  productType: true,
  tags: true,
  status: true,
  price: true,
  stock: false,
  images: true,
  metafields: false,
  publishing: true,
};

export function parseFields(json) {
  try {
    return { ...DEFAULT_FIELDS, ...JSON.parse(json || "{}") };
  } catch {
    return { ...DEFAULT_FIELDS };
  }
}