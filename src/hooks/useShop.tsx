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
  pullNow: () => Promise<boolean>;
  /** দুই-মুখী সিঙ্ক: আগে cloud থেকে টানবে, তারপর নিজের data পাঠাবে */
  syncNow: () => Promise<void>;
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

/** Key-order insensitive stringify (Supabase JSONB key order বদলায়) — content compare এর জন্য */
export function stableStringify(v: any): string {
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

/** Fetch with timeout — slow network এ pull/push infinite hang হবে না */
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

/** Settings-এর নিজের version timestamp — যাতে settings order data merge-এ হারিয়ে না যায়। */
function settingsVersion(d: ShopData): number {
  return Number((d.settings as any)?.updatedAt || 0);
}

/** কোনো mutate আসলে settings বদলালে তার নিজের timestamp বসাও। */
function stampSettingsIfChanged(prev: ShopData, next: ShopData, ts: number) {
  const before = (prev && prev.settings) || {};
  const after = (next && next.settings) || {};
  if (stableStringify(before) !== stableStringify(after)) {
    next.settings = { ...after, updatedAt: ts } as ShopData["settings"];
  }
}

/**
 * Remote snapshot কীভাবে apply হবে তার pure সিদ্ধান্ত:
 * - স্বাভাবিক case (remote নতুন, local dirty না, regression না): remote wholesale
 *   → add/edit/delete সব ঠিকমতো propagate হবে
 * - Behind-clock creator / local dirty / stale-snapshot regression:
 *   local base + remote-only order/product union → কোনো data হারাবে না,
 *   তারপর merged data cloud-এ push হবে
 * - Settings সবসময় নিজের updatedAt অনুযায়ী আলাদাভাবে merge হয়, তাই শুধু
 *   settings বদলালেও সেটা অন্য device-এ পৌঁছায়।
 */
export function mergeRemoteData(
  remote: ShopData,
  local: ShopData,
  remoteTs: number,
  localTs: number,
  hasLocalEdits: boolean
): ShopData {
  const orderReg = (local.orders?.length || 0) - (remote.orders?.length || 0);
  const prodReg = (local.products?.length || 0) - (remote.products?.length || 0);
  const rescue = orderReg >= 2 || prodReg >= 1;
  const useLocalBase = rescue || hasLocalEdits || remoteTs < localTs;

  const remoteSettingTs = settingsVersion(remote);
  const localSettingTs = settingsVersion(local);
  // equal হলে normal case-এ remote, local-base case-এ local
  const settings =
    remoteSettingTs > localSettingTs
      ? remote.settings
      : localSettingTs > remoteSettingTs
      ? local.settings
      : useLocalBase
      ? local.settings
      : remote.settings;

  if (!useLocalBase) {
    return { ...remote, settings };
  }

  const localOrderIds = new Set((local.orders || []).map((o) => o.id));
  const extraOrders = (remote.orders || []).filter(
    (o) => o.id && !localOrderIds.has(o.id)
  );
  const localProdIds = new Set((local.products || []).map((p) => p.id));
  const extraProds = (remote.products || []).filter(
    (p) => p.id && !localProdIds.has(p.id)
  );
  return {
    ...local,
    settings,
    orders:
      extraOrders.length > 0
        ? [...(local.orders || []), ...extraOrders].sort(
            (a, b) => (b.ts || 0) - (a.ts || 0)
          )
        : local.orders,
    products:
      extraProds.length > 0
        ? [...(local.products || []), ...extraProds]
        : local.products,
  };
}

export function ShopProvider({ children }: { children: React.ReactNode }) {
  const { shopId: rawShopId } = useAuth();
  // Admin login session এ shopId "" হয় — তখন device টা local-only হয়ে যায়।
  // Default shop এ sync হবে, যাতে কোনো device ই আলাদা হয়ে না যায়।
  const shopId = rawShopId || "bag_store_1";
  const initialLocal = useRef<LocalStoreState>(loadLocal());
  const [db, setDb] = useState<ShopData>(initialLocal.current.data);
  const [ready, setReady] = useState(false);
  const [cloudMsg, setCloudMsg] = useState("☁️ ক্লাউড সিঙ্ক সক্রিয়");
  const [isCloudSynced, setIsCloudSynced] = useState(false);
  const [unread, setUnread] = useState(0);

  const lastPush = useRef(0);
  const pullingRef = useRef(false);
  // একসাথে দুইটা push গেলে শেষেরটা আগেরটাকে overwrite করতে পারে — তাই serialize
  const pushingRef = useRef(false);
  const pendingPushRef = useRef(false);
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

  const pushNow = useCallback(async () => {
    if (!shopId) return;

    // initial/background pull এখনো চলছে — আগে সেটা শেষ হোক, নাহলে এই device-এর
    // পুরনো snapshot cloud-এ গিয়ে অন্য device-এর নতুন data মুছে দিতে পারে
    if (pullingRef.current) {
      pendingPushRef.current = true;
      return;
    }

    // আগের push এখনো চলছে — শেষের data-ই যেন জেতে, তাই queue করি
    if (pushingRef.current) {
      pendingPushRef.current = true;
      return;
    }
    pushingRef.current = true;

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

      // 1. PRIMARY: Supabase cloud (cross-device source of truth) — retry সহ।
      //    আগে server file await করা হতো, সেটা slow/flaky হলে cloud push আটকে যেত।
      const sb = getSupabase();
      let synced = false;
      if (sb) {
        for (let attempt = 0; attempt < 2 && !synced; attempt++) {
          try {
            const res = await sb.from("shops").upsert({
              id: shopId,
              data: payload,
              updated_at: now,
            });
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

      // 2. Server file best-effort (Vercel এ ephemeral) — Supabase এর পরে, আটকাবে না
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
        // মিথ্যা "synced" দেখানো হবে না — dirty থাকবে, পরের pull/push এ আবার চেষ্টা হবে
        setCloudMsg("⚠️ ক্লাউড সিঙ্ক হয়নি (লোকালে সেভ আছে)");
        setIsCloudSynced(false);
      }
    } catch (e: unknown) {
      setCloudMsg("⚠️ লোকাল সেভ (ক্লাউড বাকি)");
      console.warn("Push error:", e);
    } finally {
      pushingRef.current = false;
      if (pendingPushRef.current) {
        pendingPushRef.current = false;
        // queue করা সর্বশেষ state-টা পাঠাও
        void pushNow();
      }
    }
  }, [shopId]);

  const mutate = useCallback(
    (fn: (d: ShopData) => void) => {
      hasLocalEdits.current = true;
      const now = Date.now();
      const copy: ShopData = JSON.parse(JSON.stringify(dbRef.current));
      fn(copy);
      stampSettingsIfChanged(dbRef.current, copy, now);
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
      stampSettingsIfChanged(dbRef.current, copy, now);
      dbRef.current = copy;
      persistLocal(copy, now, true);
      setDb(copy);
      await pushNow();
    },
    [pushNow]
  );

  // Remote snapshot apply: content compare + mergeRemoteData সিদ্ধান্ত।
  // Timestamp gate নেই — creator device এর clock পেছনে থাকলেও order adopt হবে।
  const applyRemoteData = useCallback(
    (remoteNorm: ShopData, remoteTs: number) => {
      const localNorm = normalize(dbRef.current);
      if (stableStringify(remoteNorm) === stableStringify(localNorm)) {
        if (remoteTs > localUpdatedAt.current) {
          localUpdatedAt.current = remoteTs;
        }
        return;
      }
      const merged = mergeRemoteData(
        remoteNorm,
        localNorm,
        remoteTs,
        localUpdatedAt.current,
        hasLocalEdits.current
      );
      const differsLocal = stableStringify(merged) !== stableStringify(localNorm);
      const differsRemote = stableStringify(merged) !== stableStringify(remoteNorm);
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
        // Local/merged data cloud এ নেই — push করে সব device এ পৌঁছে দাও
        void pushNow();
      }
    },
    [pushNow]
  );

  const pullNow = useCallback(async (): Promise<boolean> => {
    if (!shopId) {
      setReady(true);
      return false;
    }
    if (pullingRef.current) return false; // overlap guard: slow network এ pull stack হবে না
    pullingRef.current = true;
    let reachable = false;

    try {
      // Step 1: Pull shared system config (keys, URLs) across devices
      try {
        const cfgRes = await fetchWithTimeout("/api/config", 8000);
        if (cfgRes.ok) {
          const cfg = await cfgRes.json();
          if (cfg && (cfg.supabase?.url || cfg.steadfast?.key || cfg.bdCourierKey)) {
            try {
              // শুধু খালি থাকলে পুরনো server config দিয়ে ভরো —
              // cloud/Settings থেকে আসা নতুন key কখনো overwrite হবে না
              let hasStoredKey = false;
              try {
                const stored = JSON.parse(localStorage.getItem("steadfast_creds") || "{}");
                hasStoredKey = Boolean(stored.key && stored.secret);
              } catch {}
              if (cfg.steadfast && !hasStoredKey) {
                localStorage.setItem("steadfast_creds", JSON.stringify(cfg.steadfast));
              }
              if (cfg.bdCourierKey && !localStorage.getItem("bd_courier_api_key")) {
                localStorage.setItem("bd_courier_api_key", cfg.bdCourierKey);
              }
              // NOTE: Supabase client reset করা যাবে না — realtime channel ভেঙে যায়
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

          if (!res.error) reachable = true;
          if (!res.error && res.data && res.data.data) {
            const remoteUpdatedAt = Number(
              res.data.updated_at || (res.data.data as any)?.updated_at || 0
            );

            applyRemoteData(normalize(res.data.data), remoteUpdatedAt);
            loadedFromRemote = true;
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
            reachable = true;
            const resJson = await serverRes.json();
            if (resJson?.success && resJson?.data) {
              const remoteUpdatedAt = Number(resJson.updatedAt || resJson.data?.updated_at || 0);
              // Server file পুরনো snapshot হতে পারে — শুধু fresh device (local খালি) adopt করবে,
              // fuller local data কখনো server file দিয়ে overwrite হবে না
              const shouldAdopt = localUpdatedAt.current === 0;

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
      // pull চলার সময় আটকে রাখা push এখন চালাও (সর্বশেষ merged data নিয়ে)
      if (pendingPushRef.current && !pushingRef.current) {
        pendingPushRef.current = false;
        void pushNow();
      }
    }
    return reachable;
  }, [shopId, pushNow, applyRemoteData]);

  /**
   * Settings tab-এর "এখনই সিঙ্ক করুন" — আগে cloud থেকে টানে (অন্য device-এর
   * settings/orders আসবে), তারপর নিজের সর্বশেষ data push করে।
   */
  const syncNow = useCallback(async () => {
    setCloudMsg("🔄 ক্লাউডের সাথে সিঙ্ক হচ্ছে...");
    let reachable = await pullNow();
    // background pull চলছিল বলে merge হয়নি — শেষ হওয়া পর্যন্ত অপেক্ষা করে আবার টানি
    for (let i = 0; i < 10 && !reachable && pullingRef.current; i++) {
      await new Promise((r) => setTimeout(r, 400));
      reachable = await pullNow();
    }
    if (reachable) {
      await pushNow();
      setCloudMsg("☁️ ক্লাউড সিঙ্ক সম্পন্ন ✅");
      setIsCloudSynced(true);
    } else {
      // cloud-এ পৌঁছানো যায়নি — তবু local data push করার চেষ্টা (offline হলে local-ই থাকবে)
      await pushNow();
    }
  }, [pullNow, pushNow]);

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
                // Pull এর মতোই merge logic — clock gate নেই, wholesale adopt না
                applyRemoteData(normalize(newData), remoteUpdatedAt);
              }
            }
          )
          .subscribe();
      } catch {}
    }

    // 2. Periodic sync check (every 8 seconds for real-time multi-device sync without reload)
    const syncInterval = setInterval(() => {
      // Don't pull if we just pushed in the last 3 seconds
      if (Date.now() - lastPush.current > 3000) {
        void pullNow();
      }
    }, 8000);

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
        // App background/close হওয়ার আগে unsynced edit cloud-এ flush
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
        syncNow,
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
