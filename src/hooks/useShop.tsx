"use client";
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { getSupabase } from "@/lib/supabase";
import { uid } from "@/lib/utils";
import { getInitialSeedData } from "@/lib/seed";
import type { ShopData } from "@/lib/types";
import { useAuth } from "./useAuth";
import type { RealtimeChannel } from "@supabase/supabase-js";

interface ShopCtx {
  db: ShopData;
  ready: boolean;
  cloudMsg: string;
  isCloudSynced: boolean;
  mutate: (fn: (d: ShopData) => void) => void;
  mutateAndSync: (fn: (d: ShopData) => void) => Promise<void>;
  pushNow: () => Promise<void>;
  pullNow: () => Promise<void>;
  resetToDemoData: () => void;
  notify: (title: string, body: string) => void;
  unread: number;
  markRead: () => void;
}

const Ctx = createContext<ShopCtx | null>(null);

const LS_KEY = "bag_shop_v1";

interface LocalStoreState {
  data: ShopData;
  updatedAt: number;
  hasUserEdited: boolean;
}

function loadLocal(): LocalStoreState {
  if (typeof window === "undefined") {
    return { data: getInitialSeedData(), updatedAt: 0, hasUserEdited: false };
  }
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.products)) {
        return {
          data: normalize(parsed),
          updatedAt: Number(parsed.updated_at || 0),
          hasUserEdited: Boolean(parsed.hasUserEdited || parsed.updated_at),
        };
      }
    }
  } catch {}
  return { data: getInitialSeedData(), updatedAt: 0, hasUserEdited: false };
}

function normalize(d: any): ShopData {
  const settings = d?.settings ? { ...d.settings } : {};
  if (settings.ship?.outside?.fee === 130 && !settings.shipMigrated140) {
    settings.ship = {
      ...settings.ship,
      outside: { ...settings.ship.outside, fee: 140 },
    };
    settings.shipMigrated140 = true;
  }
  return {
    products: Array.isArray(d?.products) ? d.products : [],
    orders: Array.isArray(d?.orders) ? d.orders : [],
    moves: Array.isArray(d?.moves) ? d.moves : [],
    ads: Array.isArray(d?.ads) ? d.ads : [],
    notifs: Array.isArray(d?.notifs) ? d.notifs : [],
    settings,
    salesDay: d?.salesDay ?? null,
    salesDays: Array.isArray(d?.salesDays) ? d.salesDays : [],
    monthAds: Array.isArray(d?.monthAds) ? d.monthAds : [],
  };
}

/** Network call jeno UI kokhono infinite hang na kore — sob fetch e timeout */
async function fetchWithTimeout(
  input: string,
  ms = 8000,
  init?: RequestInit
): Promise<Response> {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try {
    return await fetch(input, { ...init, signal: c.signal });
  } finally {
    clearTimeout(t);
  }
}

/** Promise race with timeout fallback (request background e cholte thakbe, UI atkabena) */
async function raceTimeout<T>(p: PromiseLike<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((res) => setTimeout(() => res(fallback), ms)),
  ]);
}

/** Key-order insensitive stringify — Supabase JSONB key order change kore, tai content compare er jonno lagbe */
function stableStringify(v: any): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return "[" + v.map(stableStringify).join(",") + "]";
  return (
    "{" +
    Object.keys(v)
      .sort()
      .map((k) => JSON.stringify(k) + ":" + stableStringify(v[k]))
      .join(",") +
    "}"
  );
}

export function ShopProvider({ children }: { children: React.ReactNode }) {
  const { shopId: rawShopId } = useAuth();
  // shopId khali thakle (admin login path) default shop e sync hobe — na hole device ta local-only hoye jabe
  const shopId = rawShopId || "bag_store_1";
  const initialLocal = useRef<LocalStoreState>(loadLocal());
  const [db, setDb] = useState<ShopData>(initialLocal.current.data);
  const [ready, setReady] = useState(false);
  const [cloudMsg, setCloudMsg] = useState("☁️ ক্লাউড সিঙ্ক সক্রিয়");
  const [isCloudSynced, setIsCloudSynced] = useState(false);
  const [unread, setUnread] = useState(0);

  const lastPush = useRef(0);
  const pushInFlightRef = useRef<Promise<void> | null>(null);
  const pushAgainRef = useRef(false);
  const pullingRef = useRef(false);
  const localUpdatedAt = useRef<number>(initialLocal.current.updatedAt);
  const hasLocalEdits = useRef<boolean>(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dbRef = useRef(db);
  dbRef.current = db;

  const persistLocal = (d: ShopData, ts: number, markedUserEdited = false) => {
    try {
      localUpdatedAt.current = ts;
      (d as any).updated_at = ts;
      if (markedUserEdited) (d as any).hasUserEdited = true;
      localStorage.setItem(LS_KEY, JSON.stringify(d));
    } catch {
      console.warn("Local storage quota exceeded");
    }
  };

  const pushOnce = useCallback(async () => {
    if (!shopId) return;

    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }

    try {
      const now = Date.now();
      lastPush.current = now;
      const d = dbRef.current;
      persistLocal(d, now, true);

      const payload = {
        products: d.products,
        orders: d.orders,
        moves: d.moves.slice(0, 100),
        ads: d.ads,
        notifs: (d.notifs || []).slice(0, 60),
        settings: d.settings || {},
        salesDay: d.salesDay ?? null,
        salesDays: (d.salesDays || []).slice(0, 365),
        monthAds: d.monthAds || [],
        updated_at: now,
      };

      // 1. PRIMARY: Supabase cloud-e push (retry soho) — eitai cross-device source of truth
      const sb = getSupabase();
      let synced = false;
      if (sb) {
        for (let attempt = 0; attempt < 2 && !synced; attempt++) {
          try {
            // Timeout race: network hang korleo push kokhono infinite atkabena
            const res: any = await raceTimeout(
              sb.from("shops").upsert({
                id: shopId,
                data: payload,
                updated_at: now,
              }),
              8000,
              { error: { message: "sync timeout (8s)" } } as any
            );
            if (!res.error) {
              synced = true;
            } else {
              console.warn(`Supabase upsert error (attempt ${attempt + 1}):`, res.error);
            }
          } catch (sbErr) {
            console.warn(`Supabase push error (attempt ${attempt + 1}):`, sbErr);
          }
          if (!synced && attempt === 0) {
            await new Promise((r) => setTimeout(r, 600));
          }
        }
      }

      // 2. FALLBACK: file server (Vercel-e ephemeral, tai Supabase er pore fire-and-forget)
      try {
        const serverBody = JSON.stringify({ id: shopId, data: payload, updatedAt: now });
        if (sb) {
          void fetchWithTimeout("/api/shop", 8000, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: serverBody,
          }).catch(() => {});
        } else {
          const serverRes = await fetchWithTimeout("/api/shop", 8000, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: serverBody,
          });
          synced = serverRes.ok;
        }
      } catch (err) {
        console.warn("Server sync error:", err);
      }

      if (synced) {
        hasLocalEdits.current = false;
        setCloudMsg("☁️ ক্লাউডে সিঙ্ক হয়েছে ✅");
        setIsCloudSynced(true);
      } else {
        // মিথ্যা "synced" দেখানো হবে না — dirty flag thakbe, porer pull/push e retry hobe
        setCloudMsg("⚠️ ক্লাউড সিঙ্ক হয়নি (লোকালে সেভ আছে)");
        setIsCloudSynced(false);
      }
    } catch (e: unknown) {
      setCloudMsg("⚠️ লোকাল সেভ (ক্লাউড বাকি)");
      console.warn("Push error:", e);
    }
  }, [shopId]);

  // Serialized push: ek somoy e ekta push, majhe notun edit hole abar push hobe.
  // Concurrent push er race (purono data pore land) ar hang duitai thakbena.
  const pushNow = useCallback(async () => {
    if (pushInFlightRef.current) {
      pushAgainRef.current = true;
      return pushInFlightRef.current;
    }
    const run = (async () => {
      do {
        pushAgainRef.current = false;
        await pushOnce();
      } while (pushAgainRef.current);
    })();
    pushInFlightRef.current = run;
    try {
      await run;
    } finally {
      pushInFlightRef.current = null;
    }
  }, [pushOnce]);

  const mutate = useCallback(
    (fn: (d: ShopData) => void) => {
      hasLocalEdits.current = true;
      const now = Date.now();
      const copy: ShopData = JSON.parse(JSON.stringify(dbRef.current));
      fn(copy);
      dbRef.current = copy;
      persistLocal(copy, now, true);
      setDb(copy);

      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        void pushNow();
      }, 500);
    },
    [pushNow]
  );

  const mutateAndSync = useCallback(
    async (fn: (d: ShopData) => void) => {
      hasLocalEdits.current = true;
      const now = Date.now();
      const copy: ShopData = JSON.parse(JSON.stringify(dbRef.current));
      fn(copy);
      dbRef.current = copy;
      persistLocal(copy, now, true);
      setDb(copy);
      // Local-first: UI kokhono network er jonno atkabena.
      // Push background e cholbe; druto network hole 3s er moddhe complete hobe, slow hole UI age agabe.
      const p = pushNow();
      await Promise.race([
        p,
        new Promise((r) => setTimeout(r, 3000)),
      ]);
    },
    [pushNow]
  );

  const pullNow = useCallback(async () => {
    if (!shopId) {
      setReady(true);
      return;
    }
    // Overlap guard: slow network e ekadhik pull stack hobe na
    if (pullingRef.current) return;
    pullingRef.current = true;

    try {
      // Step 1: Pull shared system config (keys, URLs) across devices
      try {
        const cfgRes = await fetchWithTimeout("/api/config", 8000);
        if (cfgRes.ok) {
          const cfg = await cfgRes.json();
          if (cfg && (cfg.supabase?.url || cfg.steadfast?.key || cfg.bdCourierKey)) {
            try {
              if (cfg.steadfast) {
                localStorage.setItem("steadfast_creds", JSON.stringify(cfg.steadfast));
              }
              if (cfg.bdCourierKey) {
                localStorage.setItem("bd_courier_api_key", cfg.bdCourierKey);
              }
              // NOTE: Supabase client reset করা যাবে না — realtime channel ভেঙে যায়,
              // instant sync বন্ধ হয়ে যায়। Creds env/permanent থেকে আসে, reset দরকার নেই।
            } catch {}
          }
        }
      } catch (cfgErr) {
        console.warn("Config pull error:", cfgErr);
      }

      // Step 2: Try pulling from Supabase
      const sb = getSupabase();
      let loadedFromRemote = false;

      if (sb) {
        try {
          const res = await sb
            .from("shops")
            .select("data, updated_at")
            .eq("id", shopId)
            .maybeSingle();

          if (!res.error && res.data && res.data.data) {
            const remoteUpdatedAt = Number(
              res.data.updated_at || (res.data.data as any)?.updated_at || 0
            );

            // Content-based adoption: clock skew (mobile vs PC time alada) holeo
            // remote data local theke alada hole adopt hobe — sudhu timestamp er upor depend na.
            const normalized = normalize(res.data.data);
            const differs =
              stableStringify(normalized) !== stableStringify(normalize(dbRef.current));
            const dirtyLocalWins =
              hasLocalEdits.current && localUpdatedAt.current >= remoteUpdatedAt;

            if (!differs) {
              if (remoteUpdatedAt > localUpdatedAt.current) {
                localUpdatedAt.current = remoteUpdatedAt;
              }
              loadedFromRemote = true;
            } else if (dirtyLocalWins) {
              // এই device এর unsynced edit আছে যার timestamp remote এর >= — push করে জিতবে
              void pushNow();
              loadedFromRemote = true;
            } else {
              // Safety merge: এই device এ local-only order/product থাকলে (cloud এ কখনো push হয়নি)
              // সেগুলো হারাবে না — remote এর সাথে merge করে adopt + push হবে
              const localNorm = normalize(dbRef.current);
              const remoteOrderIds = new Set((normalized.orders || []).map((o) => o.id));
              const localOnlyOrders = (localNorm.orders || []).filter(
                (o) => o.id && !remoteOrderIds.has(o.id)
              );
              const remoteProdIds = new Set((normalized.products || []).map((p) => p.id));
              const localOnlyProducts = (localNorm.products || []).filter(
                (p) => p.id && !remoteProdIds.has(p.id)
              );
              const hasLocalOnly = localOnlyOrders.length > 0 || localOnlyProducts.length > 0;
              if (hasLocalOnly) {
                normalized.orders = [...localOnlyOrders, ...(normalized.orders || [])];
                normalized.products = [...localOnlyProducts, ...(normalized.products || [])];
              }
              localUpdatedAt.current = remoteUpdatedAt;
              hasLocalEdits.current = false;
              setDb(normalized);
              persistLocal(normalized, remoteUpdatedAt, false);
              dbRef.current = normalized;

              // Auto-extract Steadfast & BD Courier credentials across devices
              if (normalized.settings?.steadfast?.key) {
                try {
                  localStorage.setItem(
                    "steadfast_creds",
                    JSON.stringify(normalized.settings.steadfast)
                  );
                } catch {}
              }
              if (normalized.settings?.bdCourierKey) {
                try {
                  localStorage.setItem(
                    "bd_courier_api_key",
                    normalized.settings.bdCourierKey
                  );
                } catch {}
              }

              setCloudMsg("☁️ সুপাবেস থেকে ডাটা সিঙ্ক হয়েছে ✅");
              setIsCloudSynced(true);
              loadedFromRemote = true;
              if (hasLocalOnly) {
                // Merge করা local-only data cloud এ তুলে দাও যাতে সব device পায়
                void pushNow();
              }
            }
          }
        } catch (sbErr) {
          console.warn("Supabase pull error:", sbErr);
        }
      }

      // Step 3: Central server sync fallback
      if (!loadedFromRemote) {
        try {
          const serverRes = await fetchWithTimeout(
            `/api/shop?id=${encodeURIComponent(shopId)}`,
            8000
          );
          if (serverRes.ok) {
            const resJson = await serverRes.json();
            if (resJson?.success && resJson?.data) {
              const remoteUpdatedAt = Number(resJson.updatedAt || resJson.data?.updated_at || 0);
              const differs =
                stableStringify(normalize(resJson.data)) !==
                stableStringify(normalize(dbRef.current));
              const shouldAdopt =
                differs &&
                !(hasLocalEdits.current && localUpdatedAt.current >= remoteUpdatedAt);

              if (shouldAdopt) {
                localUpdatedAt.current = remoteUpdatedAt;
                hasLocalEdits.current = false;
                const normalized = normalize(resJson.data);
                setDb(normalized);
                persistLocal(normalized, remoteUpdatedAt, false);
                dbRef.current = normalized;

                if (normalized.settings?.steadfast?.key) {
                  try {
                    localStorage.setItem(
                      "steadfast_creds",
                      JSON.stringify(normalized.settings.steadfast)
                    );
                  } catch {}
                }
                if (normalized.settings?.bdCourierKey) {
                  try {
                    localStorage.setItem(
                      "bd_courier_api_key",
                      normalized.settings.bdCourierKey
                    );
                  } catch {}
                }

                setCloudMsg("☁️ ক্লাউড ডাটা সিঙ্ক হয়েছে ✅");
                setIsCloudSynced(true);
              }
            }
          }
        } catch (servErr) {
          console.warn("Server shop pull error:", servErr);
        }
      }
    } catch (err) {
      console.warn("Pull error:", err);
    } finally {
      pullingRef.current = false;
      setReady(true);
    }
  }, [shopId, pushNow]);

  const resetToDemoData = useCallback(() => {
    const fresh = getInitialSeedData();
    const now = Date.now();
    hasLocalEdits.current = true;
    setDb(fresh);
    persistLocal(fresh, now, true);
    dbRef.current = fresh;
    void pushNow();
  }, [pushNow]);

  const notify = useCallback(
    (title: string, body: string) => {
      const n = { id: uid(), title, body, ts: Date.now() };
      mutate((d) => {
        d.notifs = d.notifs || [];
        d.notifs.unshift(n);
      });
      setUnread((u) => u + 1);
    },
    [mutate]
  );

  const markRead = useCallback(() => {
    setUnread(0);
  }, []);

  // Initial pull and realtime connection
  useEffect(() => {
    void pullNow();

    // 1. Supabase Realtime WebSocket subscription
    const sb = getSupabase();
    let ch: RealtimeChannel | null = null;
    if (sb && shopId) {
      try {
        ch = sb
          .channel(`shop_${shopId}`)
          .on(
            "postgres_changes",
            { event: "*", schema: "public", table: "shops" },
            (payload) => {
              const newShopId = (payload.new as any)?.id;
              if (newShopId && newShopId !== shopId) return;

              const remoteUpdatedAt = Number(
                (payload.new as any)?.updated_at || (payload.new as any)?.data?.updated_at || 0
              );
              const newData = (payload.new as any)?.data;
              if (newData) {
                // Content compare: nijer push er echo hole differs=false hobe, tai overwrite hobe na.
                // Clock skew thakleo onno device er notun data adopt hobe.
                const normalized = normalize(newData);
                const differs =
                  stableStringify(normalized) !== stableStringify(normalize(dbRef.current));
                const dirtyLocalWins =
                  hasLocalEdits.current && localUpdatedAt.current >= remoteUpdatedAt;
                if (differs && !dirtyLocalWins) {
                  localUpdatedAt.current = remoteUpdatedAt;
                  hasLocalEdits.current = false;
                  setDb(normalized);
                  persistLocal(normalized, remoteUpdatedAt, false);
                  dbRef.current = normalized;
                  setCloudMsg("⚡ ক্লাউড থেকে ইনস্ট্যান্ট আপডেট এলো");
                } else if (!differs && remoteUpdatedAt > localUpdatedAt.current) {
                  localUpdatedAt.current = remoteUpdatedAt;
                }
              }
            }
          )
          .subscribe();
      } catch {}
    }

    // 2. Periodic sync check (every 5 seconds — realtime miss holeo taratari milbe)
    const syncInterval = setInterval(() => {
      // Don't pull if we just pushed in the last 3 seconds
      if (Date.now() - lastPush.current > 3000) {
        void pullNow();
      }
    }, 5000);

    // 3. Window Focus & Visibility Listener (Syncs when you switch back to Laptop/Phone tab)
    const onFocus = () => {
      if (Date.now() - lastPush.current > 2000) {
        void pullNow();
      }
    };
    window.addEventListener("focus", onFocus);
    const onVisChange = () => {
      if (document.visibilityState === "visible" && Date.now() - lastPush.current > 2000) {
        void pullNow();
      } else if (document.visibilityState === "hidden" && hasLocalEdits.current) {
        // App background/close korar age unsynced edit cloud-e flush
        void pushNow();
      }
    };
    document.addEventListener("visibilitychange", onVisChange);
    const onBeforeUnload = () => {
      if (hasLocalEdits.current) void pushNow();
    };
    window.addEventListener("beforeunload", onBeforeUnload);

    return () => {
      clearInterval(syncInterval);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisChange);
      window.removeEventListener("beforeunload", onBeforeUnload);
      if (ch && sb) {
        try {
          void sb.removeChannel(ch);
        } catch {}
      }
    };
  }, [pullNow, shopId]);

  return (
    <Ctx.Provider
      value={{
        db,
        ready,
        cloudMsg,
        isCloudSynced,
        mutate,
        mutateAndSync,
        pushNow,
        pullNow,
        resetToDemoData,
        notify,
        unread,
        markRead,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}

export function useShop(): ShopCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error("useShop must be inside ShopProvider");
  return v;
}
