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

/**
 * দুই device এর snapshot merge: order/product কখনো হারাবে না।
 * - Union by id: এক side এ থাকা order/product অন্য side এ merge হবে
 * - Same id conflict: newer side জিতবে
 * - Stale snapshot detection: remote এ order অনেক কম / product কম থাকলে
 *   সেটা পুরনো snapshot push — local (fuller) side জিতবে, তারপর cloud এ merged push হবে
 */
export function reconcileShopData(
  remote: ShopData,
  local: ShopData,
  remoteTs: number,
  localTs: number
): ShopData {
  if (!remoteTs) return local;
  if (!localTs) return remote; // fresh device (seed data) — remote ই সত্য
  const orderRegression = (local.orders?.length || 0) - (remote.orders?.length || 0);
  const prodRegression = (local.products?.length || 0) - (remote.products?.length || 0);
  const newestTs = (list?: Array<{ ts?: number }>) =>
    Math.max(0, ...(list || []).map((o) => o.ts || 0));
  const remoteStale =
    (orderRegression >= 2 && newestTs(remote.orders) < newestTs(local.orders)) ||
    (prodRegression >= 1 && orderRegression >= 1);
  const hasUnique = (a?: Array<{ id?: string }>, b?: Array<{ id?: string }>) => {
    const bIds = new Set((b || []).map((x) => x.id));
    return (a || []).some((x) => x.id && !bIds.has(x.id));
  };
  const diverged =
    (hasUnique(local.orders, remote.orders) && hasUnique(remote.orders, local.orders)) ||
    (hasUnique(local.products, remote.products) && hasUnique(remote.products, local.products));
  const localNewer = remoteStale ? true : localTs >= remoteTs;
  // Normal case (stale না, diverged না): newer side wholesale — delete/edit ঠিকমতো propagate হবে
  if (!remoteStale && !diverged) {
    return localNewer ? local : remote;
  }
  const newer: any = localNewer ? local : remote;
  const older: any = localNewer ? remote : local;
  const mergeList = (
    olderList: any[] | undefined,
    newerList: any[] | undefined,
    key: (x: any) => string | undefined
  ) => {
    const m = new Map<string, any>();
    for (const it of olderList || []) {
      const k = key(it);
      if (k) m.set(k, it);
    }
    for (const it of newerList || []) {
      const k = key(it);
      if (k) m.set(k, it);
    }
    const out = [...m.values()];
    for (const it of [...(olderList || []), ...(newerList || [])]) {
      if (!key(it)) out.push(it);
    }
    return out;
  };
  const orders = mergeList(older.orders, newer.orders, (o) => o?.id).sort(
    (a, b) => (b.ts || 0) - (a.ts || 0)
  );
  const products = mergeList(older.products, newer.products, (p) => p?.id);
  const moves = mergeList(older.moves, newer.moves, (m) => m?.id).slice(0, 100);
  const ads = mergeList(older.ads, newer.ads, (a) => a?.id);
  const notifs = mergeList(older.notifs, newer.notifs, (n) => n?.id)
    .sort((a, b) => (b.ts || 0) - (a.ts || 0))
    .slice(0, 60);
  const salesDays = mergeList(older.salesDays, newer.salesDays, (s) => s?.id).sort(
    (a, b) => (b.start || 0) - (a.start || 0)
  );
  const monthAds = mergeList(older.monthAds, newer.monthAds, (m) => m?.month);
  return {
    products,
    orders,
    moves,
    ads,
    notifs,
    settings: newer.settings || {},
    salesDay: newer.salesDay ?? null,
    salesDays,
    monthAds,
  };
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
            // Timeout race + real cancellation: abort hole request cancel hobe,
            // pore land kore notun data overwrite korte parbena
            const ctrl = new AbortController();
            const abortTimer = setTimeout(() => ctrl.abort(), 8000);
            const query: any = sb.from("shops").upsert({
              id: shopId,
              data: payload,
              updated_at: now,
            });
            const q = typeof query.abortSignal === "function" ? query.abortSignal(ctrl.signal) : query;
            const res: any = await raceTimeout(q, 9000, {
              error: { message: "sync timeout (8s)" },
            } as any);
            clearTimeout(abortTimer);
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

  // Remote data reconcile করে apply: data কখনো হারাবে না, stale push ও merge হয়ে যাবে
  const applyRemoteData = useCallback(
    (remoteNorm: ShopData, remoteTs: number) => {
      const localNorm = normalize(dbRef.current);
      const merged = reconcileShopData(remoteNorm, localNorm, remoteTs, localUpdatedAt.current);
      const mergedStr = stableStringify(merged);
      const differsLocal = mergedStr !== stableStringify(localNorm);
      const differsRemote = mergedStr !== stableStringify(remoteNorm);
      if (differsLocal) {
        const ts = Math.max(remoteTs, localUpdatedAt.current);
        localUpdatedAt.current = ts;
        hasLocalEdits.current = false;
        setDb(merged);
        persistLocal(merged, ts, false);
        dbRef.current = merged;
        setCloudMsg("⚡ ক্লাউড থেকে ইনস্ট্যান্ট আপডেট এলো");
        setIsCloudSynced(true);
        if (merged.settings?.steadfast?.key) {
          try {
            localStorage.setItem(
              "steadfast_creds",
              JSON.stringify(merged.settings.steadfast)
            );
          } catch {}
        }
        if (merged.settings?.bdCourierKey) {
          try {
            localStorage.setItem("bd_courier_api_key", merged.settings.bdCourierKey);
          } catch {}
        }
      }
      if (differsRemote) {
        // Local/merged data cloud এ নেই (stale push overwrite করেছে) — merged তুলে দাও
        void pushNow();
      }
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

            // Reconcile merge: remote wholesale adopt না — union merge হবে,
            // stale snapshot push করলেও local fuller data বাঁচবে
            applyRemoteData(normalize(res.data.data), remoteUpdatedAt);
            loadedFromRemote = true;
          }
        } catch (sbErr) {
          console.warn("Supabase pull error:", sbErr);
        }
      }

      // Step 3 REMOVED: server file (repo data/shop_*.json) purono snapshot hote pare —
      // Supabase-ই একমাত্র source of truth. Server file adopt করলে stale data cloud overwrite করে।
    } catch (err) {
      console.warn("Pull error:", err);
    } finally {
      pullingRef.current = false;
      setReady(true);
    }
  }, [shopId, pushNow, applyRemoteData]);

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
                // Reconcile merge (pull er motoi): wholesale adopt না —
                // stale snapshot realtime diye asleo local fuller data বাঁচবে
                applyRemoteData(normalize(newData), remoteUpdatedAt);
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
  }, [pullNow, shopId, applyRemoteData]);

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
