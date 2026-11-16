import { useEffect, useState } from "react";
import { useLoaderData } from "react-router";
import prisma from "../db.server";
import { requireMaster } from "../master.server";

export const loader = async ({ request }) => {
  await requireMaster(request);
  const logs = await prisma.syncLog.findMany({
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return {
    logs: logs.map((l) => ({
      ...l,
      createdAt: new Date(l.createdAt).toISOString(),
    })),
  };
};

function Time({ iso }) {
  const [text, setText] = useState(iso.slice(0, 16).replace("T", " ") + " UTC");
  useEffect(() => {
    setText(new Date(iso).toLocaleString());
  }, [iso]);
  return <s-text>{text}</s-text>;
}

const TONES = {
  created: "success",
  updated: "success",
  failed: "critical",
  skipped: "neutral",
};

function triggeredBy(log) {
  if (log.userName) return log.userName;
  if (log.userEmail) return log.userEmail;
  if (log.trigger === "manual") return "Manual (admin)";
  return "System";
}

export default function SyncLogPage() {
  const { logs } = useLoaderData();

  return (
    <s-page heading="Sync log">
      <s-section heading="Latest 100 sync actions">
        {logs.length === 0 ? (
          <s-banner tone="info" heading="Nothing synced yet">
            Sync a product from the Sync products page and it will appear here.
          </s-banner>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>Time</s-table-header>
              <s-table-header>Child store</s-table-header>
              <s-table-header>Product</s-table-header>
              <s-table-header>Result</s-table-header>
              <s-table-header>Details</s-table-header>
              <s-table-header>Triggered by</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {logs.map((l) => (
                <s-table-row key={l.id}>
                  <s-table-cell>
                    <Time iso={l.createdAt} />
                  </s-table-cell>
                  <s-table-cell>{l.childShop}</s-table-cell>
                  <s-table-cell>{l.productTitle ?? l.masterProductId}</s-table-cell>
                  <s-table-cell>
                    <s-stack direction="inline" gap="small-200" alignItems="center">
                      <s-badge tone={TONES[l.action] ?? "neutral"}>
                        {l.action}
                      </s-badge>
                      {l.message?.includes("Warning:") && (
                        <s-badge tone="warning">warning</s-badge>
                      )}
                    </s-stack>
                  </s-table-cell>
                  <s-table-cell>{l.message}</s-table-cell>
                  <s-table-cell>{triggeredBy(l)}</s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>
    </s-page>
  );
}