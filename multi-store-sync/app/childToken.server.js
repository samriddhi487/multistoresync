import prisma from "./db.server";

export async function getChildToken(shop) {
  const session = await prisma.session.findFirst({
    where: { shop, isOnline: false },
  });
  if (!session) throw new Error("Child session nahi mili");

  const expiresAt = session.expires ? session.expires.getTime() : null;

  // Token abhi 5 minute se zyada chalega -> wahi use karo
  if (!expiresAt || expiresAt - Date.now() > 5 * 60 * 1000) {
    return session.accessToken;
  }

  // Expire hone wala hai -> refresh karo
  if (!session.refreshToken) {
    throw new Error(
      "Refresh token nahi hai. Child store mein app ek baar kholo.",
    );
  }

  const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: process.env.SHOPIFY_API_KEY,
      client_secret: process.env.SHOPIFY_API_SECRET,
      grant_type: "refresh_token",
      refresh_token: session.refreshToken,
    }),
  });

  if (!res.ok) {
    throw new Error(`Token refresh fail: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();

  await prisma.session.update({
    where: { id: session.id },
    data: {
      accessToken: data.access_token,
      expires: new Date(Date.now() + data.expires_in * 1000),
      // Refresh token ek hi baar chalta hai, har baar naya save karna zaroori hai
      refreshToken: data.refresh_token ?? session.refreshToken,
      refreshTokenExpires: data.refresh_token_expires_in
        ? new Date(Date.now() + data.refresh_token_expires_in * 1000)
        : session.refreshTokenExpires,
    },
  });

  return data.access_token;
}