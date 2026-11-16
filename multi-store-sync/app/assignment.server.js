import prisma from "./db.server";

// IDs of the collections a master product belongs to
async function readProductCollectionIds(admin, productId) {
  const res = await admin.graphql(
    `#graphql
    query($id: ID!) {
      product(id: $id) {
        collections(first: 100) { nodes { id } }
      }
    }`,
    { variables: { id: productId } },
  );
  const json = await res.json();
  return (json.data?.product?.collections?.nodes ?? []).map((n) => n.id);
}

// Splits the child stores into those that should receive this product and those that should not
export async function splitByAssignment(admin, productId, children) {
  const restricted = children.filter((c) => c.assignmentMode === "assigned");
  if (restricted.length === 0) return { assigned: children, skipped: [] };

  const shops = restricted.map((c) => c.shop);
  const collectionIds = await readProductCollectionIds(admin, productId);

  const manual = await prisma.productAssignment.findMany({
    where: { masterProductId: productId, childShop: { in: shops } },
  });
  const viaCollection =
    collectionIds.length > 0
      ? await prisma.collectionAssignment.findMany({
          where: {
            masterCollectionId: { in: collectionIds },
            childShop: { in: shops },
          },
        })
      : [];

  const allowed = new Set([
    ...manual.map((r) => r.childShop),
    ...viaCollection.map((r) => r.childShop),
  ]);

  const assigned = [];
  const skipped = [];
  for (const c of children) {
    if (c.assignmentMode !== "assigned" || allowed.has(c.shop)) {
      assigned.push(c);
    } else {
      skipped.push(c);
    }
  }
  return { assigned, skipped };
}