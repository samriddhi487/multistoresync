import { authenticate } from "./shopify.server";
import prisma from "./db.server";

// Use this instead of authenticate.admin(request) on every settings, sync and log page.
export async function requireMaster(request) {
  const result = await authenticate.admin(request);

  const config = await prisma.storeConfig.findUnique({
    where: { shop: result.session.shop },
  });

  if (config?.role !== "child") {
    throw new Response(
      "This is a child store. Settings are managed from your master store.",
      { status: 403 },
    );
  }

  return result;
}


// import { authenticate } from "./shopify.server";
// import prisma from "./db.server";

// // Use this instead of authenticate.admin(request) on every settings, sync and log page.
// export async function requireMaster(request) {
//   const result = await authenticate.admin(request);
//   const config = await prisma.storeConfig.findUnique({
//     where: { shop: result.session.shop },
//   });
//   if (config?.role === "child") {
//     throw new Response(
//       "This is a child store. Settings are managed from your master store.",
//       { status: 403 },
//     );
//   }
//   return result;
// }