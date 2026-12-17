import { unstable_cache } from "next/cache";
import type { Listing } from "@prisma/client";
import {
  NEARBY_POI_CATEGORIES,
  defaultNearbyPoiCategoryEnabled,
  parseNearbyPoiCategoriesJson,
  type NearbyPoiCategoryId,
} from "@/lib/nearby-poi";

export type NearbyPoiRow = {
  categoryId: NearbyPoiCategoryId;
  categoryLabel: string;
  name: string;
  distanceM: number;
  distanceLabel: string;
};

type OsmElement = {
  type: "node" | "way" | "relation";
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
};

type OverpassResponse = { elements?: OsmElement[]; remark?: string };

function haversineDistanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function formatNearbyDistanceTr(meters: number): string {
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(1).replace(".", ",")} km`;
}

function pickCategory(tags: Record<string, string> | undefined): NearbyPoiCategoryId | null {
  if (!tags) return null;
  const amenity = tags.amenity;
  const shop = tags.shop;
  const leisure = tags.leisure;
  const highway = tags.highway;
  const railway = tags.railway;
  const healthcare = tags.healthcare;

  if (shop === "supermarket" || shop === "convenience" || shop === "grocery") return "market";
  if (shop === "greengrocer" || shop === "kiosk") return "market";
  /* Kırsal/teğet etiketler — çok geniş alanlarda OSM’de sık */
  if (shop === "general") return "market";
  if (amenity === "pharmacy") return "pharmacy";
  if (amenity === "hospital" || amenity === "clinic" || amenity === "doctors") return "hospital";
  if (healthcare === "hospital" || healthcare === "clinic" || healthcare === "centre" || healthcare === "doctor") return "hospital";
  if (amenity === "bus_station" || amenity === "bus_stop" || amenity === "ferry_terminal" || tags.public_transport) return "transit";
  if (highway === "bus_stop" || railway === "tram_stop" || railway === "halt" || railway === "station" || railway === "subway_entrance") return "transit";
  if (shop === "bakery") return "bakery";
  if (amenity === "cafe") return "cafe";
  if (amenity === "restaurant" || amenity === "fast_food" || amenity === "food_court") return "restaurant";
  if (amenity === "atm" || amenity === "bank") return "atm_bank";
  if (leisure === "park" || leisure === "garden" || leisure === "nature_reserve" || leisure === "playground") return "park";
  if (amenity === "school" || amenity === "college" || amenity === "kindergarten") return "school";
  if (leisure === "fitness_centre" || leisure === "sports_centre" || amenity === "gym") return "gym";
  if (amenity === "post_office" || shop === "copyshop") return "post_office";
  if (shop === "mall" || shop === "department_store") return "mall";
  if (shop === "hairdresser" || shop === "beauty") return "hair_salon";

  return null;
}

function overpassQuery(lat: number, lng: number, radiusM: number): string {
  return `
[out:json][timeout:15];
(
  nwr(around:${radiusM},${lat},${lng})["shop"~"supermarket|convenience|grocery|bakery|mall|department_store|hairdresser|beauty|greengrocer|kiosk|general"];
  nwr(around:${radiusM},${lat},${lng})["amenity"~"pharmacy|hospital|clinic|doctors|bus_station|bus_stop|ferry_terminal|cafe|restaurant|fast_food|food_court|atm|bank|school|college|kindergarten|post_office|gym"];
  nwr(around:${radiusM},${lat},${lng})["public_transport"];
  nwr(around:${radiusM},${lat},${lng})["leisure"~"park|garden|fitness_centre|sports_centre|playground|nature_reserve"];
  nwr(around:${radiusM},${lat},${lng})["healthcare"~"hospital|clinic|centre|doctor"];
  nwr(around:${radiusM},${lat},${lng})["highway"="bus_stop"];
  nwr(around:${radiusM},${lat},${lng})["railway"~"tram_stop|halt|station|subway_entrance"];
);
out center tags 320;
`;
}

/** Etiket dar yerlerde (ör. kırsal Kıbrıs): amenity/shop/leisure vardır ama değer listemizde yoktur */
function overpassQueryBroad(lat: number, lng: number, radiusM: number): string {
  return `
[out:json][timeout:15];
(
  nwr(around:${radiusM},${lat},${lng})["amenity"];
  nwr(around:${radiusM},${lat},${lng})["shop"];
  nwr(around:${radiusM},${lat},${lng})["leisure"];
);
out center tags 260;
`;
}

function elementKey(el: OsmElement): string {
  return `${el.type}:${el.id}`;
}

/** Tek bir Overpass isteği için azami bekleme (ms). */
const OVERPASS_REQUEST_TIMEOUT_MS = 15_000;
/** Bir konum için tüm Overpass isteklerinin toplam süre bütçesi (ms). */
const OVERPASS_TOTAL_BUDGET_MS = 25_000;
/** Başarılı sonuç, konum başına bu kadar süre saklanır (sn). Çevre bilgisi nadiren değişir. */
const NEARBY_CACHE_SECONDS = 60 * 60 * 24 * 30;
/** Overpass tümüyle yanıt vermezse, aynı konumu tekrar denemeden önce beklenecek süre (ms). */
const NEARBY_FAILURE_COOLDOWN_MS = 10 * 60 * 1000;

const DEFAULT_OVERPASS_ENDPOINTS = [
  // eski overpass.kumi.systems
  "https://overpass.private.coffee/api/interpreter",
  "https://overpass-api.de/api/interpreter",
  "https://overpass.openstreetmap.fr/api/interpreter",
];
/** OVERPASS_URLS (virgülle ayrılmış) ile kendi/ücretli Overpass sunucusu kullanılabilir. */
const OVERPASS_ENDPOINTS = (process.env.OVERPASS_URLS ?? "")
  .split(",")
  .map((u) => u.trim())
  .filter(Boolean);
if (OVERPASS_ENDPOINTS.length === 0) OVERPASS_ENDPOINTS.push(...DEFAULT_OVERPASS_ENDPOINTS);
/** Yanıt vermeyen uç nokta bu süre boyunca sona alınır (ms). */
const ENDPOINT_PENALTY_MS = 10 * 60 * 1000;
const endpointBadUntil = new Map<string, number>();

/** Sağlıklı uç noktalar önce; yakın zamanda hata verenler sona. */
function orderedEndpoints(): string[] {
  const now = Date.now();
  const healthy = OVERPASS_ENDPOINTS.filter((ep) => (endpointBadUntil.get(ep) ?? 0) <= now);
  const penalized = OVERPASS_ENDPOINTS.filter((ep) => (endpointBadUntil.get(ep) ?? 0) > now);
  return [...healthy, ...penalized];
}

/** null: hiçbir uç nokta yanıt vermedi (hata). [] ise gerçekten sonuç yok demektir. */
async function fetchOverpassOnce(query: string, deadline: number): Promise<OsmElement[] | null> {
  const body = new URLSearchParams({ data: query }).toString();

  for (const ep of orderedEndpoints()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const res = await fetch(ep, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          "User-Agent": "AlfaEmlakNearby/1.0 (contact: site)",
        },
        body,
        cache: "no-store",
        signal: AbortSignal.timeout(Math.min(OVERPASS_REQUEST_TIMEOUT_MS, remaining)),
      });
      if (!res.ok) {
        endpointBadUntil.set(ep, Date.now() + ENDPOINT_PENALTY_MS);
        continue;
      }
      const data = (await res.json()) as OverpassResponse;
      const elements = data.elements ?? [];
      // Sunucu tarafı zaman aşımı 200 + "remark" ile döner; boş sonucu gerçek "sonuç yok" sanma.
      if (elements.length === 0 && data.remark) {
        endpointBadUntil.set(ep, Date.now() + ENDPOINT_PENALTY_MS);
        continue;
      }
      endpointBadUntil.delete(ep);
      return elements;
    } catch {
      // zaman aşımı veya ağ hatası: sıradaki uç noktayı dene
      endpointBadUntil.set(ep, Date.now() + ENDPOINT_PENALTY_MS);
    }
  }
  return null;
}

/** Overpass'a hiç ulaşılamazsa hata fırlatır; böylece boş sonuç önbelleğe yazılmaz. */
async function gatherOsmElements(lat: number, lng: number): Promise<OsmElement[]> {
  const deadline = Date.now() + OVERPASS_TOTAL_BUDGET_MS;
  const seen = new Set<string>();
  const merged: OsmElement[] = [];
  let anySuccess = false;

  const addAll = (els: OsmElement[] | null) => {
    if (!els) return;
    anySuccess = true;
    for (const el of els) {
      const k = elementKey(el);
      if (seen.has(k)) continue;
      seen.add(k);
      merged.push(el);
    }
  };

  for (const r of [4500, 12000, 22000]) {
    if (Date.now() >= deadline) break;
    addAll(await fetchOverpassOnce(overpassQuery(lat, lng, r), deadline));
    if (merged.length >= 350) break;
  }

  if (merged.length === 0 && Date.now() < deadline) {
    addAll(await fetchOverpassOnce(overpassQueryBroad(lat, lng, 28000), deadline));
  }

  if (!anySuccess) throw new Error("Overpass yanıt vermedi");
  return merged;
}

type NearestByCategory = Partial<Record<NearbyPoiCategoryId, { name: string; distanceM: number }>>;

/** Konumun çevresindeki her kategori için en yakın yer (kategori seçiminden bağımsız). */
async function computeNearestByCategory(lat: number, lng: number): Promise<NearestByCategory> {
  const elements = await gatherOsmElements(lat, lng);
  const best: NearestByCategory = {};

  for (const el of elements) {
    const cat = pickCategory(el.tags);
    if (!cat) continue;
    const pLat = el.lat ?? el.center?.lat;
    const pLng = el.lon ?? el.center?.lon;
    if (pLat == null || pLng == null) continue;
    const d = haversineDistanceM(lat, lng, pLat, pLng);
    const name = el.tags?.name?.trim() || NEARBY_POI_CATEGORIES.find((c) => c.id === cat)?.label || cat;
    const prev = best[cat];
    if (!prev || d < prev.distanceM) best[cat] = { name, distanceM: d };
  }
  return best;
}

const getNearestByCategoryCached = unstable_cache(computeNearestByCategory, ["osm-nearby-v1"], {
  revalidate: NEARBY_CACHE_SECONDS,
  tags: ["osm-nearby"],
});

/** Aynı konum için eşzamanlı istekler tek Overpass sorgusunu paylaşır. */
const inFlight = new Map<string, Promise<NearestByCategory>>();
/** Overpass'a ulaşılamayan konumlar: bekleme süresi dolana kadar tekrar denenmez. */
const failedUntil = new Map<string, number>();

async function getNearestByCategory(lat: number, lng: number): Promise<NearestByCategory> {
  // ~1 m hassasiyet: aynı ilan her seferinde aynı önbellek anahtarına düşer.
  const rLat = Math.round(lat * 1e5) / 1e5;
  const rLng = Math.round(lng * 1e5) / 1e5;
  const key = `${rLat},${rLng}`;

  const blockedUntil = failedUntil.get(key);
  if (blockedUntil && blockedUntil > Date.now()) return {};

  let p = inFlight.get(key);
  if (!p) {
    p = getNearestByCategoryCached(rLat, rLng).finally(() => inFlight.delete(key));
    inFlight.set(key, p);
  }
  try {
    const result = await p;
    failedUntil.delete(key);
    return result;
  } catch {
    failedUntil.set(key, Date.now() + NEARBY_FAILURE_COOLDOWN_MS);
    return {};
  }
}

export async function fetchNearbyPoiRows(
  lat: number,
  lng: number,
  enabled: Record<NearbyPoiCategoryId, boolean>,
): Promise<NearbyPoiRow[]> {
  const best = await getNearestByCategory(lat, lng);

  const rows: NearbyPoiRow[] = [];
  for (const cat of NEARBY_POI_CATEGORIES) {
    if (!enabled[cat.id]) continue;
    const hit = best[cat.id];
    if (!hit) continue;
    rows.push({
      categoryId: cat.id,
      categoryLabel: cat.label,
      name: hit.name,
      distanceM: hit.distanceM,
      distanceLabel: formatNearbyDistanceTr(hit.distanceM),
    });
  }
  return rows;
}

export async function getNearbyPoiRowsForListing(listing: Listing): Promise<NearbyPoiRow[]> {
  if (listing.lat == null || listing.lng == null) return [];
  const enabled = parseNearbyPoiCategoriesJson((listing as Listing & { nearbyPoiCategoriesJson?: string | null }).nearbyPoiCategoriesJson);
  return fetchNearbyPoiRows(listing.lat, listing.lng, enabled);
}

export async function fetchNearbyPoiRowsPublic(
  lat: number,
  lng: number,
  enabledPartial?: Partial<Record<NearbyPoiCategoryId, boolean>>,
): Promise<NearbyPoiRow[]> {
  const enabled = defaultNearbyPoiCategoryEnabled();
  if (enabledPartial) {
    for (const k of Object.keys(enabledPartial) as NearbyPoiCategoryId[]) {
      if (typeof enabledPartial[k] === "boolean") enabled[k] = enabledPartial[k]!;
    }
  }
  return fetchNearbyPoiRows(lat, lng, enabled);
}
