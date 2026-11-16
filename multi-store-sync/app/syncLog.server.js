import prisma from "./db.server";

// Reads the Shopify admin user from an online session (empty for offline sessions)
export function getAdminUser(session) {
  const u = session?.onlineAccessInfo?.associated_user;
  if (!u) return null;
  return {
    id: String(u.id),
    name: [u.first_name, u.last_name].filter(Boolean).join(" ") || null,
    email: u.email ?? null,
  };
}

// Writes one log row per child store result
export async function logSyncResults({
  results,
  masterShop,
  masterProductId,
  productTitle,
  trigger,
  user,
}) {
  const account = await prisma.account.findFirst();
  if (!account) return;

  for (const r of results) {
    const mapping = await prisma.productMapping.findUnique({
      where: {
        masterProductId_childShop: { masterProductId, childShop: r.shop },
      },
    });

    await prisma.syncLog.create({
      data: {
        accountId: account.id,
        action: r.action,
        childShop: r.shop,
        childProductId: mapping?.childProductId ?? null,
        masterShop,
        masterProductId,
        productTitle,
        trigger,
        userId: user?.id ?? null,
        userName: user?.name ?? null,
        userEmail: user?.email ?? null,
        message: r.message,
      },
    });
  }
}