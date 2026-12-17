import { getNearbyPoiRowsForListing, type NearbyPoiRow } from "@/lib/osm-nearby";
import type { parseNearby } from "@/lib/listing-utils";

type ManualRow = ReturnType<typeof parseNearby>[number];
type NearbyListing = Parameters<typeof getNearbyPoiRowsForListing>[0];

type Labels = { title: string; extraInfo: string };

function NearbySectionView({
  autoRows,
  manualRows,
  labels,
  loading = false,
}: {
  autoRows: NearbyPoiRow[];
  manualRows: ManualRow[];
  labels: Labels;
  loading?: boolean;
}) {
  if (!loading && autoRows.length === 0 && manualRows.length === 0) return null;
  const hasAutoBlock = loading || autoRows.length > 0;

  return (
    <section className="mt-12" aria-busy={loading || undefined}>
      <h2 className="font-headline text-lg font-bold text-primary">{labels.title}</h2>
      {loading ? (
        <ul className="mt-4 space-y-2" aria-hidden>
          {[0, 1, 2].map((i) => (
            <li
              key={i}
              className="h-[66px] animate-pulse rounded-xl bg-surface-high shadow-[var(--shadow-ambient)] ring-1 ring-primary/[0.06]"
            />
          ))}
        </ul>
      ) : autoRows.length > 0 ? (
        <ul className="mt-4 space-y-2">
          {autoRows.map((row) => (
            <li
              key={row.categoryId}
              className="rounded-xl bg-surface-high px-4 py-3 text-sm shadow-[var(--shadow-ambient)] ring-1 ring-primary/[0.06]"
            >
              <p className="label-sm text-on-surface/45">{row.categoryLabel}</p>
              <div className="mt-1 flex justify-between gap-3">
                <span className="font-medium text-primary">{row.name}</span>
                <span className="shrink-0 tabular-nums font-medium text-on-surface/50">{row.distanceLabel}</span>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {manualRows.length > 0 ? (
        <>
          {hasAutoBlock ? (
            <h3 className="mt-8 font-headline text-base font-bold text-primary">{labels.extraInfo}</h3>
          ) : null}
          <ul className={`space-y-2 ${hasAutoBlock ? "mt-3" : "mt-4"}`}>
            {manualRows.map((n) => (
              <li
                key={n.name + n.distance}
                className="flex justify-between rounded-xl bg-surface-high px-4 py-3 text-sm shadow-[var(--shadow-ambient)]"
              >
                <span className="text-primary">{n.name}</span>
                <span className="font-medium text-on-surface/50">{n.distance}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

/** Suspense içinde kullanılır: OSM verisi gelene kadar sayfanın geri kalanı beklemez. */
export async function ListingNearbySection({
  listing,
  manualRows,
  labels,
}: {
  listing: NearbyListing;
  manualRows: ManualRow[];
  labels: Labels;
}) {
  const autoRows = await getNearbyPoiRowsForListing(listing);
  return <NearbySectionView autoRows={autoRows} manualRows={manualRows} labels={labels} />;
}

/** Suspense fallback: başlık, iskelet satırlar ve elle girilen yerler hemen görünür. */
export function ListingNearbySectionSkeleton({ manualRows, labels }: { manualRows: ManualRow[]; labels: Labels }) {
  return <NearbySectionView autoRows={[]} manualRows={manualRows} labels={labels} loading />;
}
