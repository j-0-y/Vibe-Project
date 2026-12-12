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
import type {
  ShopData,
  Order,
  Product,
  Variant,
  Settings,
  SalesDay,
  Move,
  Notif,
  AdExpense,
  MonthAd,
} from "@/lib/types";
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
const UNTRUSTED_BASE_KEY = "bag_base_untrusted";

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

export function normalize(d: any): ShopData {
  const settings = d?.settings ? { ...d.settings } : {};
  if (settings.ship?.outside?.fee === 130 && !settings.shipMigrated140) {
    settings.ship = {
      ...settings.ship,
      outside: { ...settings.ship.outside, fee: 140 },
    };
    settings.shipMigrated140 = true;
  }
  const itemTs: Record<string, number> = {};
  for (const [id, ts] of Object.entries(d?.itemTs || {})) {
    const n = Number(ts) || 0;
    if (id && n > 0) itemTs[id] = n;
  }
  const deleted: Record<string, number> = {};
  for (const [id, ts] of Object.entries(d?.deleted || {})) {
    const n = Number(ts) || 0;
    if (id && n > 0) deleted[id] = n;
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
    itemTs,
    deleted,
    salesTs: Number(d?.salesTs || 0),
    syncV: 2,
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

function maxNum(...vals: number[]): number {
  let m = 0;
  for (const v of vals) if (Number.isFinite(v) && v > m) m = v;
  return m;
}

/**
 * Device-এর clock পেছনে থাকলেও causality ঠিক রাখার জন্য Lamport timestamp।
 * নিজের নতুন change সবসময় আগে দেখা সবকিছুর চেয়ে বড় হবে।
 */
export function nextLogicalTs(current: number, wall = Date.now()): number {
  return Math.max(wall, current + 1);
}

/** Settings-এর নিজের version timestamp — যাতে settings order data merge-এ হারিয়ে না যায়। */
function settingsVersion(d: ShopData): number {
  return Number((d.settings as any)?.updatedAt || 0);
}

/** Shop data-র ভেতরে থাকা সবচেয়ে বড় timestamp (clock skew নিরপেক্ষ) */
export function shopClock(d?: ShopData): number {
  if (!d) return 0;
  return maxNum(
    Number((d as any)?.updated_at || 0),
    Number(d.salesTs || 0),
    settingsVersion(d),
    ...Object.values(d.itemTs || {}).map(Number),
    ...Object.values(d.deleted || {}).map(Number)
  );
}

/** Order-এর শুধু বদলানো field — instant delta ছোট রাখার জন্য */
export interface OrderPatch extends Partial<Order> {
  id: string;
}
/** Product variant-এর শুধু বদলানো field (qty/img/...) */
export interface VariantPatch extends Partial<Variant> {
  id: string;
}
/** Product-এর top-level field patch + variant-level patch */
export interface ProductPatch extends Partial<Omit<Product, "variants">> {
  id: string;
  variants?: VariantPatch[];
  removeVariants?: string[];
}

/** অন্য device-এ instant পাঠানোর ছোট delta (পুরো 2.3MB blob নয়) */
export interface SyncDelta {
  /** delta format version — পুরনো client-এর message নতুন code ignore করবে */
  v?: number;
  /** পাঠানো device-এর id — sync_head মিলিয়ে দেখার জন্য */
  from?: string;
  ts: number;
  orders?: OrderPatch[];
  products?: ProductPatch[];
  /** যেসব order পুরো object (নতুন create) — বাকিগুলো patch */
  newOrders?: string[];
  /** যেসব product পুরো object (নতুন create) */
  newProducts?: string[];
  moves?: Move[];
  notifs?: Notif[];
  ads?: AdExpense[];
  monthAds?: MonthAd[];
  itemTs?: Record<string, number>;
  deleted?: Record<string, number>;
  settings?: Settings;
  salesDay?: { start: number } | null;
  salesDays?: SalesDay[];
  salesTs?: number;
}

/**
 * push শেষে পাঠানো ছোট "head" signal। এতে push-করা device-এর দেখা
 * delta frontier থাকে — receiver-এর কাছে ওই সব delta থাকলে full pull লাগে না।
 */
export interface SyncHead {
  v?: number;
  from: string;
  /** cloud row-এর updated_at (push timestamp) */
  ts: number;
  /** এই push-এ যাওয়া নিজের শেষ delta-র ts; 0 হলে receiver pull করবে */
  deltaTs: number;
  /** sender কোন কোন device-এর কোন delta পর্যন্ত apply করেছে */
  seen?: Record<string, number>;
}

/**
 * head দেখে full pull দরকার কি না। receiver-এর frontier, sender-এর seen-কে
 * cover করলে pull লাগে না (delta-ই যথেষ্ট); কোনো device পিছিয়ে থাকলে pull।
 */
export function headNeedsFullPull(
  ownFrontier: Record<string, number>,
  head: SyncHead | null | undefined
): boolean {
  if (!head || !Number(head.ts)) return false;
  if (!Number(head.deltaTs)) return true; // delta ছাড়া push — safe pull
  const seen = head.seen || {};
  for (const [dev, raw] of Object.entries(seen)) {
    const ts = Number(raw) || 0;
    if (ts <= 0) continue;
    if ((Number(ownFrontier[dev]) || 0) < ts) return true;
  }
  return false;
}

function mergeTsMaps(
  a?: Record<string, number>,
  b?: Record<string, number>
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const src of [a, b]) {
    for (const [id, ts] of Object.entries(src || {})) {
      const n = Number(ts) || 0;
      if (id && n > 0) out[id] = Math.max(out[id] || 0, n);
    }
  }
  return out;
}

/** ৯০ দিনের পুরনো tombstone ফেলে দিই — blob ছোট থাকে */
const TOMBSTONE_TTL = 90 * 24 * 60 * 60 * 1000;
function trimTombstones(
  map: Record<string, number>,
  now = Date.now()
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, ts] of Object.entries(map || {})) {
    const n = Number(ts) || 0;
    if (id && n >= now - TOMBSTONE_TTL) out[id] = n;
  }
  return out;
}

/**
 * দুই দিকের items + per-item timestamp + tombstone মিলিয়ে merge।
 * - delete করা item कभीও ফিরে আসে না (tombstone জেতে)
 * - edit হলে যার timestamp বড় সে জেতে
 * - একদিকে-only item সবসময় থাকে (data loss হয় না)
 */
function mergeCollection<T extends { id?: string }>(
  localItems: T[] | undefined,
  remoteItems: T[] | undefined,
  localItemTs: Record<string, number>,
  remoteItemTs: Record<string, number>,
  deleted: Record<string, number>,
  localFallback: number,
  remoteFallback: number,
  sort?: (a: T, b: T) => number
): T[] {
  const localMap = new Map<string, T>();
  const ids: string[] = [];
  for (const it of localItems || []) {
    if (!it?.id) continue;
    const id = String(it.id);
    localMap.set(id, it);
    ids.push(id);
  }
  const remoteMap = new Map<string, T>();
  const seen = new Set(ids);
  for (const it of remoteItems || []) {
    if (!it?.id) continue;
    const id = String(it.id);
    remoteMap.set(id, it);
    if (!seen.has(id)) {
      ids.push(id);
      seen.add(id);
    }
  }

  const out: T[] = [];
  for (const id of ids) {
    const l = localMap.get(id);
    const r = remoteMap.get(id);
    const lt = Number(localItemTs[id] || (l ? localFallback : 0));
    const rt = Number(remoteItemTs[id] || (r ? remoteFallback : 0));
    const tomb = Number(deleted[id] || 0);
    // Tombstone শুধু স্পষ্ট per-item version-এর কাছে হারবে। Snapshot timestamp
    // fallback ব্যবহার করলে অন্য device-এর নতুন push delete-কে resurrect করতে পারে।
    const explicitVer = Math.max(
      Number(localItemTs[id] || 0),
      Number(remoteItemTs[id] || 0)
    );
    if (tomb > 0 && tomb >= explicitVer) continue;
    if (l && r) {
      if (lt > rt) out.push(l);
      else if (rt > lt) out.push(r);
      // একই timestamp হলে deterministic winner — দুই device একই ফল পাবে
      else out.push(stableStringify(l) >= stableStringify(r) ? l : r);
    } else if (l) out.push(l);
    else if (r) out.push(r);
  }
  return sort ? out.sort(sort) : out;
}

function mergeSettings(remote: ShopData, local: ShopData): Settings | undefined {
  const rt = settingsVersion(remote);
  const lt = settingsVersion(local);
  if (rt > lt) return remote.settings;
  if (lt > rt) return local.settings;
  const rs = stableStringify(remote.settings || {});
  const ls = stableStringify(local.settings || {});
  return rs !== ls && rs > ls ? remote.settings : local.settings;
}

function mergeSalesDays(remote: ShopData, local: ShopData): SalesDay[] {
  const map = new Map<number, SalesDay>();
  for (const d of [...(local.salesDays || []), ...(remote.salesDays || [])]) {
    if (!d || typeof d.start !== "number") continue;
    const prev = map.get(d.start);
    if (!prev || (d.end || 0) >= (prev.end || 0)) map.set(d.start, d);
  }
  return [...map.values()]
    .sort((a, b) => (b.start || 0) - (a.start || 0))
    .slice(0, 365);
}

/**
 * Fresh/seed/stale-file base থেকে আসা untouched item বাদ দাও।
 * User এই session-এ যা create/edit করেছে (itemTs আছে) শুধু সেগুলো রাখি।
 */
export function filterUntrustedLocal(remote: ShopData, local: ShopData): ShopData {
  const touched = new Set(Object.keys(local.itemTs || {}));
  const remoteOrderIds = new Set((remote.orders || []).map((o) => o.id));
  const remoteProductIds = new Set((remote.products || []).map((p) => p.id));
  return {
    ...local,
    orders: (local.orders || []).filter(
      (o) => o.id && (remoteOrderIds.has(o.id) || touched.has(String(o.id)))
    ),
    products: (local.products || []).filter(
      (p) => p.id && (remoteProductIds.has(p.id) || touched.has(String(p.id)))
    ),
    settings: settingsVersion(local) > 0 ? local.settings : remote.settings,
  };
}

/**
 * Remote snapshot + local snapshot — সবসময় deterministic merge।
 * Delete শুধু timestamp-based tombstone দিয়েই হয়, তাই reload/logout করলেও
 * deleted order আর ফিরে আসে না।
 */
export function mergeRemoteData(
  remote: ShopData,
  local: ShopData,
  remoteTs: number,
  localTs: number,
  _hasLocalEdits?: boolean
): ShopData {
  // একেবারে fresh device (seed data, কখনো edit হয়নি) — cloud-ই সত্য
  if (!localTs) return remote;
  if (!remoteTs) return local;

  const deleted = trimTombstones(mergeTsMaps(local.deleted, remote.deleted));
  const itemTs = mergeTsMaps(local.itemTs, remote.itemTs);
  // নতুন করে create/edit হওয়া item-এর পুরনো tombstone আর দরকার নেই
  for (const id of Object.keys(deleted)) {
    if (Number(itemTs[id] || 0) > Number(deleted[id] || 0)) delete deleted[id];
  }
  const settings = mergeSettings(remote, local);

  const orders = mergeCollection(
    local.orders,
    remote.orders,
    local.itemTs || {},
    remote.itemTs || {},
    deleted,
    localTs,
    remoteTs,
    (a, b) => (b.ts || 0) - (a.ts || 0)
  );
  const products = mergeCollection(
    local.products,
    remote.products,
    local.itemTs || {},
    remote.itemTs || {},
    deleted,
    localTs,
    remoteTs
  );
  const moves = mergeCollection(
    local.moves,
    remote.moves,
    {},
    {},
    {},
    localTs,
    remoteTs
  ).slice(0, 100);
  const notifs = mergeCollection(
    local.notifs,
    remote.notifs,
    {},
    {},
    {},
    localTs,
    remoteTs,
    (a, b) => (b.ts || 0) - (a.ts || 0)
  ).slice(0, 60);
  const ads = mergeCollection(local.ads, remote.ads, {}, {}, {}, localTs, remoteTs);
  const monthAds = mergeCollection(
    local.monthAds,
    remote.monthAds,
    {},
    {},
    {},
    localTs,
    remoteTs
  );

  const salesTs = maxNum(Number(local.salesTs || 0), Number(remote.salesTs || 0));
  const localSalesNewer = Number(local.salesTs || 0) >= Number(remote.salesTs || 0);
  const salesDay = localSalesNewer ? local.salesDay : remote.salesDay;

  return {
    ...local,
    orders,
    products,
    moves,
    notifs,
    ads,
    monthAds,
    settings,
    salesDay,
    salesDays: mergeSalesDays(remote, local),
    salesTs,
    itemTs,
    deleted,
    syncV: 2,
  };
}

/**
 * mutate হওয়ার পর কোন কোন item/settings আসলে বদলেছে সেটা stamp করে।
 * এখানেই delete-এর tombstone তৈরি হয়।
 */
export function stampShopChanges(prev: ShopData, next: ShopData, ts: number): void {
  const itemTs = { ...(prev.itemTs || {}) };
  const deleted = { ...(prev.deleted || {}) };

  const stampList = <T extends { id?: string }>(prevList?: T[], nextList?: T[]) => {
    const prevMap = new Map<string, T>();
    for (const it of prevList || []) if (it?.id) prevMap.set(String(it.id), it);
    const nextMap = new Map<string, T>();
    for (const it of nextList || []) if (it?.id) nextMap.set(String(it.id), it);

    for (const id of prevMap.keys()) {
      if (!nextMap.has(id)) {
        deleted[id] = Math.max(deleted[id] || 0, ts);
        delete itemTs[id];
      }
    }
    for (const [id, it] of nextMap) {
      const old = prevMap.get(id);
      if (!old || stableStringify(old) !== stableStringify(it)) {
        itemTs[id] = ts;
        delete deleted[id];
      }
    }
  };

  stampList(prev.orders, next.orders);
  stampList(prev.products, next.products);

  if (stableStringify(prev.settings || {}) !== stableStringify(next.settings || {})) {
    next.settings = { ...(next.settings || {}), updatedAt: ts } as ShopData["settings"];
  }
  if (
    stableStringify(prev.salesDay) !== stableStringify(next.salesDay) ||
    stableStringify(prev.salesDays || []) !== stableStringify(next.salesDays || [])
  ) {
    next.salesTs = ts;
  }

  next.itemTs = itemTs;
  next.deleted = trimTombstones(deleted);
  next.syncV = 2;
}

/** শুধু বদলানো field-গুলোর diff — বড় image/base64 বাদ দিয়ে delta ছোট রাখে */
function shallowFieldDiff<T extends object>(
  prev: T | undefined,
  next: T,
  skip: string[] = []
): Partial<T> {
  if (!prev) return { ...next };
  const out: Partial<T> = {};
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const k of keys) {
    if (k === "id" || skip.includes(k)) continue;
    if (stableStringify((prev as any)[k]) !== stableStringify((next as any)[k])) {
      (out as any)[k] = (next as any)[k];
    }
  }
  return out;
}

/** moves/notifs/ads/monthAds — নতুন বা badলানো item (এগুলো ছোট, full object ঠিক আছে) */
function collectChangedItems<T extends { id?: string }>(
  prevList: T[] | undefined,
  nextList: T[] | undefined
): T[] {
  const prevMap = new Map<string, T>();
  for (const it of prevList || []) if (it?.id) prevMap.set(String(it.id), it);
  const out: T[] = [];
  for (const it of nextList || []) {
    if (!it?.id) continue;
    const old = prevMap.get(String(it.id));
    if (!old || stableStringify(old) !== stableStringify(it)) out.push(it);
  }
  return out;
}

/**
 * এই mutate-এ কী বদলালো তার ছোট delta।
 * Order/Product-এ শুধু changed field যায় — যেমন status বদলালে 60KB image না,
 * শুধু {id, status} (~100 bytes)। Stock বদলালে শুধু {variants:[{id, qty}]}।
 * Image বদলালে তবেই image যায়।
 */
export function buildSyncDelta(
  prev: ShopData,
  next: ShopData,
  ts: number
): SyncDelta | null {
  const delta: SyncDelta = { v: 3, ts, itemTs: {}, deleted: {} };
  let any = false;

  // ---- Orders ----
  const prevOrders = new Map<string, Order>();
  for (const o of prev.orders || []) if (o?.id) prevOrders.set(String(o.id), o);
  const nextOrders = new Map<string, Order>();
  for (const o of next.orders || []) if (o?.id) nextOrders.set(String(o.id), o);

  for (const id of prevOrders.keys()) {
    if (!nextOrders.has(id)) {
      delta.deleted![id] = ts;
      delete delta.itemTs![id];
      any = true;
    }
  }
  for (const [id, o] of nextOrders) {
    const old = prevOrders.get(id);
    if (!old) {
      (delta.orders ||= []).push(o as OrderPatch);
      (delta.newOrders ||= []).push(id);
    } else {
      const patch = shallowFieldDiff(old, o);
      if (Object.keys(patch).length === 0) continue;
      (delta.orders ||= []).push({ id, ...patch } as OrderPatch);
    }
    delta.itemTs![id] = ts;
    any = true;
  }

  // ---- Products (top-level + per-variant patch) ----
  const prevProducts = new Map<string, Product>();
  for (const p of prev.products || []) if (p?.id) prevProducts.set(String(p.id), p);
  const nextProducts = new Map<string, Product>();
  for (const p of next.products || []) if (p?.id) nextProducts.set(String(p.id), p);

  for (const id of prevProducts.keys()) {
    if (!nextProducts.has(id)) {
      delta.deleted![id] = ts;
      delete delta.itemTs![id];
      any = true;
    }
  }
  for (const [id, p] of nextProducts) {
    const old = prevProducts.get(id);
    if (!old) {
      (delta.products ||= []).push(p as unknown as ProductPatch);
      (delta.newProducts ||= []).push(id);
      delta.itemTs![id] = ts;
      any = true;
      continue;
    }

    const nextVarList = p.variants || [];
    const prevVarList = old.variants || [];
    const { variants: _nv, ...nextRest } = p;
    const { variants: _ov, ...prevRest } = old;
    const patch: ProductPatch = {
      id,
      ...(shallowFieldDiff(prevRest, nextRest) as Partial<Omit<Product, "variants">>),
    };

    const prevVars = new Map<string, Variant>();
    for (const v of prevVarList) if (v?.id) prevVars.set(String(v.id), v);
    const nextVars = new Map<string, Variant>();
    for (const v of nextVarList) if (v?.id) nextVars.set(String(v.id), v);

    const variantPatches: VariantPatch[] = [];
    for (const [vid, v] of nextVars) {
      const oldV = prevVars.get(vid);
      const vp = oldV ? shallowFieldDiff(oldV, v) : { ...v };
      if (Object.keys(vp).length > 0) {
        variantPatches.push({ id: vid, ...vp } as VariantPatch);
      }
    }
    const removedVariants = [...prevVars.keys()].filter((vid) => !nextVars.has(vid));
    if (variantPatches.length) patch.variants = variantPatches;
    if (removedVariants.length) patch.removeVariants = removedVariants;

    if (Object.keys(patch).length <= 1) continue; // শুধু id ছাড়া কিছু বদলায়নি
    (delta.products ||= []).push(patch);
    delta.itemTs![id] = ts;
    any = true;
  }

  // ---- ছোট list-গুলো (activity log, ad expense, monthly ad) ----
  const moves = collectChangedItems(prev.moves, next.moves);
  if (moves.length) {
    delta.moves = moves;
    any = true;
  }
  const notifs = collectChangedItems(prev.notifs, next.notifs);
  if (notifs.length) {
    delta.notifs = notifs;
    any = true;
  }
  const ads = collectChangedItems(prev.ads, next.ads);
  if (ads.length) {
    delta.ads = ads;
    any = true;
  }
  const monthAds = collectChangedItems(prev.monthAds, next.monthAds);
  if (monthAds.length) {
    delta.monthAds = monthAds;
    any = true;
  }

  // ---- Settings & sales day ----
  if (stableStringify(prev.settings || {}) !== stableStringify(next.settings || {})) {
    delta.settings = next.settings;
    any = true;
  }
  if (
    stableStringify(prev.salesDay) !== stableStringify(next.salesDay) ||
    stableStringify(prev.salesDays || []) !== stableStringify(next.salesDays || [])
  ) {
    delta.salesDay = next.salesDay;
    delta.salesDays = next.salesDays || [];
    delta.salesTs = ts;
    any = true;
  }
  return any ? delta : null;
}

/** Variant patch গুলো local variant-এর উপর merge করো (image না পাঠালে পুরনোটা থাকে) */
export function mergeVariantPatches(
  localVariants: Variant[] | undefined,
  patches: VariantPatch[] | undefined,
  remove: string[] | undefined
): Variant[] {
  const list = (localVariants || []).map((v) => {
    const p = (patches || []).find((x) => x.id === v.id);
    return p ? ({ ...v, ...p } as Variant) : v;
  });
  for (const p of patches || []) {
    if (!list.some((v) => v.id === p.id)) list.push({ ...p } as Variant);
  }
  return remove && remove.length
    ? list.filter((v) => !remove.includes(v.id))
    : list;
}

/** partial patch-এর base item local-এ না থাকলে full pull দরকার */
export function deltaNeedsFullPull(local: ShopData, delta: SyncDelta): boolean {
  const newOrders = new Set(delta.newOrders || []);
  const newProducts = new Set(delta.newProducts || []);
  const orderIds = new Set((local.orders || []).map((o) => o.id));
  const productIds = new Set((local.products || []).map((p) => p.id));
  return (
    (delta.orders || []).some((p) => !orderIds.has(p.id) && !newOrders.has(p.id)) ||
    (delta.products || []).some((p) => !productIds.has(p.id) && !newProducts.has(p.id))
  );
}

/** Realtime broadcast দিয়ে আসা delta local data-তে apply করো (instant) */
export function applySyncDelta(
  local: ShopData,
  delta: SyncDelta,
  localTs: number
): ShopData {
  const ts = Number(delta.ts || 0);
  if (!localTs) return local; // fresh device — initial pull শেষ হোক

  // Order patch → local order-এর উপর merge (image/items না পাঠালে অক্ষত থাকে)
  const localOrders = new Map<string, Order>();
  for (const o of local.orders || []) if (o?.id) localOrders.set(String(o.id), o);
  const newOrders = new Set(delta.newOrders || []);
  const orders: Order[] = [];
  for (const p of delta.orders || []) {
    const old = localOrders.get(p.id);
    if (old) {
      orders.push({ ...old, ...p } as Order);
    } else if (newOrders.has(p.id)) {
      orders.push({ ...(p as Order), items: (p as Order).items || [] } as Order);
    }
    // base নেই + নতুনও না → skip; caller full pull নেবে
  }

  // Product patch → top-level field + variant merge
  const localProducts = new Map<string, Product>();
  for (const p of local.products || []) if (p?.id) localProducts.set(String(p.id), p);
  const newProducts = new Set(delta.newProducts || []);
  const products: Product[] = [];
  for (const p of delta.products || []) {
    const old = localProducts.get(p.id);
    if (old) {
      const { variants, removeVariants, ...fields } = p;
      products.push({
        ...old,
        ...(fields as Partial<Product>),
        variants: mergeVariantPatches(old.variants, variants, removeVariants),
      });
    } else if (newProducts.has(p.id)) {
      const { removeVariants: _rv, ...full } = p;
      products.push({
        ...(full as Product),
        variants: ((full as Product).variants as Variant[]) || [],
      });
    }
  }

  const incoming: ShopData = {
    ...local,
    orders,
    products,
    moves: delta.moves || [],
    notifs: delta.notifs || [],
    ads: delta.ads || [],
    monthAds: delta.monthAds || [],
    itemTs: delta.itemTs || {},
    deleted: delta.deleted || {},
    settings: delta.settings || local.settings,
    salesDay: delta.salesTs ? delta.salesDay ?? null : local.salesDay,
    salesDays: delta.salesTs ? delta.salesDays || [] : local.salesDays,
    salesTs: delta.salesTs || 0,
  };
  return mergeRemoteData(incoming, local, ts || localTs, localTs, false);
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
  // Lamport clock — device clock skew হলেও ordering ঠিক থাকে
  const clockRef = useRef<number>(shopClock(initialLocal.current.data));
  // cloud-এ সর্বশেষ দেখা updated_at — fast poll এ তুলনার জন্য
  const lastRemoteTsRef = useRef<number>(initialLocal.current.updatedAt);
  // instant delta broadcast channel
  const broadcastChannelRef = useRef<RealtimeChannel | null>(null);
  // pushNow থেকে pullNow ডাকার জন্য (circular dependency এড়াতে)
  const pullNowRef = useRef<(() => Promise<boolean>) | null>(null);
  // subscription join হওয়ার আগে পাঠানো delta জমা রাখি (কয়েকটা হলে সবগুলোই)
  const pendingDeltasRef = useRef<SyncDelta[]>([]);
  // এই tab-এর নিজস্ব id — delta/head মিলিয়ে দেখার জন্য
  const clientIdRef = useRef(uid());
  // কোন device-এর কোন delta পর্যন্ত apply হয়েছে
  const appliedFromTsRef = useRef<Map<string, number>>(new Map());
  // সর্বশেষ যে delta সত্যিই broadcast হয়েছে
  const lastSentDeltaTsRef = useRef(0);
  // সর্বশেষ যে delta sync_head-এ ঘোষণা হয়েছে — নতুন delta আছে কি না বোঝার জন্য
  const announcedDeltaTsRef = useRef(0);
  // একসাথে একাধিক updated_at check যেন না জমে / বারবার না হয়
  const checkingHeadRef = useRef(false);
  const lastHeadCheckRef = useRef(0);
  const checkRemoteRef = useRef<(() => Promise<void>) | null>(null);
  const hasSubscribedRef = useRef(false);
  // খুব বড় delta broadcast হয়নি — push শেষে অন্য device-দের full pull করতে বলব
  const pendingPullNotifyRef = useRef(false);
  // /api/config শুধু একবার আনলোডে — প্রতিটা pull-এ নয় (sync দ্রুত রাখতে)
  const configPulledRef = useRef(false);
  // প্রতিটা local change-এর sequence — push চলার সময় নতুন change এলে dirty মোছা যাবে না
  const editSeqRef = useRef(0);
  // localStorage খালি/পুরনো file থেকে আসা data = untrusted; প্রথম cloud pull-এ
  // এর untouched seed/stale items বাদ দিতে হবে, নাহলে ghost product/order cloud-ে উঠবে।
  // reload করলেও flag টেকে, তাই আগে edit হয়ে গেলেও seed base trusted হয়ে যায় না।
  const untrustedBaseRef = useRef<boolean>(
    initialLocal.current.updatedAt === 0 ||
      (() => {
        try {
          return localStorage.getItem(UNTRUSTED_BASE_KEY) === "1";
        } catch {
          return false;
        }
      })()
  );

  const persistLocal = (d: ShopData, ts: number, markedUserEdited = false) => {
    try {
      localUpdatedAt.current = ts;
      (d as any).updated_at = ts;
      if (markedUserEdited) (d as any).hasUserEdited = true;
      localStorage.setItem(LS_KEY, JSON.stringify(d));
      localStorage.setItem(UNTRUSTED_BASE_KEY, untrustedBaseRef.current ? "1" : "0");
    } catch {
      console.warn("Local storage quota exceeded");
    }
  };

  /** delta-র UTF-8 আকার — Supabase broadcast limit bytes-এ */
  const deltaBytes = (delta: SyncDelta): number => {
    try {
      return new TextEncoder().encode(JSON.stringify(delta)).length;
    } catch {
      return JSON.stringify(delta).length;
    }
  };

  /** এই device-এর দেখা delta frontier (নিজেরটা included) */
  const buildFrontier = useCallback((): Record<string, number> => {
    // পুরনো session-এর entry জমে frontier বিরাট না হয় — সর্বশেষ ১২টা device
    const entries = [...appliedFromTsRef.current.entries()]
      .filter(([dev, ts]) => dev && (Number(ts) || 0) > 0)
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .slice(0, 12);
    const frontier: Record<string, number> = {};
    for (const [dev, ts] of entries) frontier[dev] = Number(ts) || 0;
    const own = Number(lastSentDeltaTsRef.current) || 0;
    if (own > 0) frontier[clientIdRef.current] = own;
    return frontier;
  }, []);

  /** অন্য device-এ সাথে সাথে দেখানোর জন্য ছোট delta broadcast (full blob নয়) */
  const broadcastDelta = useCallback((delta: SyncDelta) => {
    // একক broadcast message-এর limit ~1MB; image-সহ খুব বড় bulk হলে
    // এই device push শেষে অন্য device-দের full pull করার signal দেবে
    if (deltaBytes(delta) > 900_000) {
      pendingPullNotifyRef.current = true;
      return;
    }

    const payload: SyncDelta = { ...delta, from: clientIdRef.current };
    const ch = broadcastChannelRef.current;
    if (!ch || (ch as any).state !== "joined") {
      // channel এখনো join হয়নি — join হলে queue flush হবে
      pendingDeltasRef.current.push(payload);
      if (pendingDeltasRef.current.length > 10) pendingDeltasRef.current.shift();
      return;
    }
    try {
      void ch.send({ type: "broadcast", event: "sync_delta", payload });
      lastSentDeltaTsRef.current = Math.max(
        lastSentDeltaTsRef.current,
        Number(delta.ts) || 0
      );
    } catch (err) {
      pendingDeltasRef.current.push(payload);
      if (pendingDeltasRef.current.length > 10) pendingDeltasRef.current.shift();
      console.warn("Delta broadcast failed:", err);
    }
  }, []);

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
      lastPush.current = Date.now();
      const sb = getSupabase();

      // cloud-এর সর্বশেষ updated_at জেনে logical clock বাড়াও — device-এর clock
      // পেছনে থাকলেও আমাদের লেখা marker আগের সব কিছুর চেয়ে বড় হবে
      let now = nextLogicalTs(clockRef.current);
      if (sb) {
        try {
          const head = await sb
            .from("shops")
            .select("updated_at")
            .eq("id", shopId)
            .maybeSingle();
          const remoteTs = Number(head?.data?.updated_at || 0);
          // আমাদের অজানা নতুন data cloud-এ আছে — আগে merge করি, নাহলে এই device-এর
          // পুরনো snapshot cloud-এ গিয়ে অন্য device-এর নতুন order/delete মুছে দেবে।
          // (নতুন delta/head এসে থাকলে lastRemoteTs আগেই আপডেট হয়ে গেছে — pull লাগবে না)
          if (remoteTs > lastRemoteTsRef.current) {
            await pullNowRef.current?.();
          }
          now = nextLogicalTs(clockRef.current);
          if (remoteTs >= now) now = remoteTs + 1;
          if (remoteTs) {
            lastRemoteTsRef.current = Math.max(lastRemoteTsRef.current, remoteTs);
          }
        } catch {}
      }
      clockRef.current = now;
      const d = dbRef.current;
      persistLocal(d, now, true);
      const seqAtPush = editSeqRef.current;
      // এই push-এর data-র সাথে যে delta-গুলো ইতিমধ্যে broadcast হয়েছে
      const deltaTsForPush =
        lastSentDeltaTsRef.current > announcedDeltaTsRef.current
          ? lastSentDeltaTsRef.current
          : 0;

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
        itemTs: d.itemTs || {},
        deleted: d.deleted || {},
        salesTs: d.salesTs || 0,
        syncV: 2,
        // কোন কোন device-এর কোন delta এই row-তে ধরা আছে — pull করা device
        // এটা দিয়ে নিজের frontier সেট করতে পারে, তাই বারবার pull লাগে না
        syncSeen: buildFrontier(),
        updated_at: now,
      };

      // 1. PRIMARY: Supabase cloud (cross-device source of truth) — retry সহ।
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
        lastRemoteTsRef.current = Math.max(lastRemoteTsRef.current, now);
        const ch = broadcastChannelRef.current;
        const joined = !!ch && (ch as any).state === "joined";
        if (joined) {
          if (pendingPullNotifyRef.current) {
            // বড় delta broadcast করা যায়নি → অন্য device-রা এখন full pull করুক
            pendingPullNotifyRef.current = false;
            try {
              void ch!.send({
                type: "broadcast",
                event: "sync_pull",
                payload: { ts: now },
              });
            } catch {}
          } else if (deltaTsForPush > 0) {
            // ছোট head signal — receiver-এর কাছে delta থাকলে full pull লাগবে না
            const head: SyncHead = {
              v: 3,
              from: clientIdRef.current,
              ts: now,
              deltaTs: deltaTsForPush,
              seen: buildFrontier(),
            };
            try {
              void ch!.send({ type: "broadcast", event: "sync_head", payload: head });
              announcedDeltaTsRef.current = Math.max(
                announcedDeltaTsRef.current,
                deltaTsForPush
              );
            } catch {}
          } else {
            // delta broadcast হয়নি (offline/queue) — অন্য device full pull করুক
            try {
              void ch!.send({
                type: "broadcast",
                event: "sync_pull",
                payload: { ts: now },
              });
            } catch {}
          }
        }
        if (editSeqRef.current === seqAtPush) {
          hasLocalEdits.current = false;
        } else {
          // push চলার সময় নতুন change হয়েছে — শেষের data-ও পাঠাতে হবে
          pendingPushRef.current = true;
        }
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
      const prev = dbRef.current;
      hasLocalEdits.current = true;
      editSeqRef.current += 1;
      const now = nextLogicalTs(clockRef.current);
      clockRef.current = now;
      const copy: ShopData = JSON.parse(JSON.stringify(prev));
      fn(copy);
      stampShopChanges(prev, copy, now);
      const delta = buildSyncDelta(prev, copy, now);
      dbRef.current = copy;
      persistLocal(copy, now, true);
      setDb(copy);
      // অন্য device-এ full blob push-এর আগেই ছোট delta পাঠিয়ে দাও (instant)
      if (delta) broadcastDelta(delta);

      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        void pushNow();
      }, 500);
    },
    [pushNow, broadcastDelta]
  );

  const mutateAndSync = useCallback(
    async (fn: (d: ShopData) => void) => {
      const prev = dbRef.current;
      hasLocalEdits.current = true;
      editSeqRef.current += 1;
      const now = nextLogicalTs(clockRef.current);
      clockRef.current = now;
      const copy: ShopData = JSON.parse(JSON.stringify(prev));
      fn(copy);
      stampShopChanges(prev, copy, now);
      const delta = buildSyncDelta(prev, copy, now);
      dbRef.current = copy;
      persistLocal(copy, now, true);
      setDb(copy);
      if (delta) broadcastDelta(delta);
      await pushNow();
    },
    [pushNow, broadcastDelta]
  );

  // Remote snapshot apply: content compare + mergeRemoteData সিদ্ধান্ত।
  // Timestamp gate নেই — creator device এর clock পেছনে থাকলেও order adopt হবে।
  const applyRemoteData = useCallback(
    (remoteNorm: ShopData, remoteTs: number) => {
      const localNorm = normalize(dbRef.current);
      const baseWasUntrusted = untrustedBaseRef.current;
      if (remoteTs > 0) {
        // cloud row-ই source of truth — local clock ভুল/ভবিষ্যতে থাকলেও এটাই সঠিক
        lastRemoteTsRef.current = remoteTs;
        untrustedBaseRef.current = false; // প্রথম সফল cloud contact — এরপর normal merge
        try {
          localStorage.setItem(UNTRUSTED_BASE_KEY, "0");
        } catch {}
      }
      // causality-র জন্য দেখা সব timestamp মনে রাখো
      clockRef.current = Math.max(
        clockRef.current,
        remoteTs,
        shopClock(remoteNorm),
        shopClock(localNorm)
      );
      if (stableStringify(remoteNorm) === stableStringify(localNorm)) {
        // content একই → local timestamp cloud-এর সাথে মিলিয়ে নাও (future clock আটকে না)
        if (remoteTs > 0) localUpdatedAt.current = remoteTs;
        return;
      }

      // Fresh device-এ cloud pull দেরি হলে user আগেই order/settings বদলাতে পারে।
      // তখন শুধু user-এর touched item রাখি; untouched seed/stale product-order বাদ।
      const localForMerge =
        baseWasUntrusted && remoteTs > 0
          ? filterUntrustedLocal(remoteNorm, localNorm)
          : localNorm;

      const merged = mergeRemoteData(
        remoteNorm,
        localForMerge,
        remoteTs,
        localUpdatedAt.current,
        hasLocalEdits.current
      );
      const differsLocal = stableStringify(merged) !== stableStringify(localNorm);
      const differsRemote = stableStringify(merged) !== stableStringify(remoteNorm);
      if (differsLocal) {
        // local-এ এমন data আছে যা cloud-এ নেই (differsRemote) হলে local ts এগিয়ে রাখো;
        // নাহলে cloud-এর timestamp-ই ব্যবহার করো — ভুল future clock আর আটকাবে না
        const ts =
          differsRemote || remoteTs <= 0
            ? Math.max(remoteTs, localUpdatedAt.current)
            : remoteTs;
        localUpdatedAt.current = ts;
        // merged-এ এমন data থাকলে যা cloud-এ নেই → dirty রেখে push করতে হবে
        hasLocalEdits.current = differsRemote;
        if (differsRemote) editSeqRef.current += 1;
        setDb(merged);
        persistLocal(merged, ts, differsRemote);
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

  /**
   * অন্য device থেকে broadcast আসা ছোট delta সাথে সাথে apply করি —
   * full 2.3MB blob pull-এর অপেক্ষা নেই, তাই ইনস্ট্যান্ট।
   */
  const applyRemoteDelta = useCallback((delta: SyncDelta) => {
    const ts = Number(delta?.ts || 0);
    if (!ts) return;
    // পুরনো version-এর delta format ভিন্ন — poll/push fallback-ই নিরাপদ
    if (delta.v !== 3) return;
    // নিজের echo (self:false হলেও safety) — ignore
    if (delta.from && delta.from === clientIdRef.current) return;
    // একেবারে fresh device — initial pull শেষ হওয়ার আগে delta merge করলে
    // খালি local data-র উপর apply হয়ে দিন। initial pull-ই সব আনবে।
    if (localUpdatedAt.current === 0) return;

    const localNorm = normalize(dbRef.current);
    // patch-এর base item local-এ নেই (যেমন অনেকদিন offline ছিল) → full pull নিরাপদ
    if (deltaNeedsFullPull(localNorm, delta)) {
      void pullNowRef.current?.();
      return;
    }
    const merged = applySyncDelta(localNorm, delta, localUpdatedAt.current);
    clockRef.current = Math.max(clockRef.current, ts);
    if (delta.from) {
      const prevTs = appliedFromTsRef.current.get(delta.from) || 0;
      if (ts > prevTs) appliedFromTsRef.current.set(delta.from, ts);
    }
    if (stableStringify(merged) !== stableStringify(localNorm)) {
      // push চলার সময় remote delta এলে শেষে আরেকবার push হবে — cloud-এও merge টা থাকবে
      editSeqRef.current += 1;
      localUpdatedAt.current = Math.max(localUpdatedAt.current, ts);
      dbRef.current = merged;
      persistLocal(merged, localUpdatedAt.current, false);
      setDb(merged);
      setCloudMsg("⚡ অন্য ডিভাইস থেকে ইনস্ট্যান্ট আপডেট");
      setIsCloudSynced(true);
    }
  }, []);

  const pullNow = useCallback(async (): Promise<boolean> => {
    if (!shopId) {
      setReady(true);
      return false;
    }
    if (pullingRef.current) return false; // overlap guard: slow network এ pull stack হবে না
    pullingRef.current = true;
    let reachable = false;

    try {
      // Step 1: Pull shared system config (keys, URLs) across devices — একবারই
      if (!configPulledRef.current) {
        configPulledRef.current = true;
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
            const rawRemote = res.data.data as any;

            applyRemoteData(normalize(rawRemote), remoteUpdatedAt);
            loadedFromRemote = true;

            // pull করা row-তে যত device-এর delta ধরা আছে, সব "দেখা" হিসেবে গণ্য।
            // এতে পরের sync_head-গুলোতে অকারণে full pull হবে না।
            const seen = rawRemote?.syncSeen;
            if (seen && typeof seen === "object") {
              for (const [dev, rawTs] of Object.entries(seen)) {
                if (!dev || dev === clientIdRef.current) continue;
                const n = Number(rawTs) || 0;
                if (n > (appliedFromTsRef.current.get(dev) || 0)) {
                  appliedFromTsRef.current.set(dev, n);
                }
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
            reachable = true;
            const resJson = await serverRes.json();
            if (resJson?.success && resJson?.data) {
              // Server file পুরনো snapshot হতে পারে — শুধু fresh device (local খালি) দেখানোর জন্য
              // adopt করি, কিন্তু timestamp 0-ই রাখি। পরে Supabase থেকে সফল pull হলে
              // cloud wholesale জিতবে, তাই পুরনো file-এর ghost order cloud-ে উঠবে না।
              const shouldAdopt = localUpdatedAt.current === 0;

              if (shouldAdopt) {
                localUpdatedAt.current = 0;
                hasLocalEdits.current = false;
                const normalized = normalize(resJson.data);
                setDb(normalized);
                persistLocal(normalized, 0, false);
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

  pullNowRef.current = pullNow;

  /**
   * Settings tab-এর "এখনই সিঙ্ক করুন" — আগে cloud থেকে টানে (অন্য device-এর
   * settings/orders আসবে), তারপর নিজের সর্বশেষ data push করে।
   */
  const syncNow = useCallback(async () => {
    setCloudMsg("🔄 ক্লাউডের সাথে সিঙ্ক হচ্ছে...");
    // চলমান push শেষ হওয়ার আগে pull করলে merge আর push এলোমেলো হতে পারে
    for (let i = 0; i < 25 && pushingRef.current; i++) {
      await new Promise((r) => setTimeout(r, 200));
    }
    let reachable = await pullNow();
    if (!reachable) {
      // background pull চলছিল → শেষ হওয়া পর্যন্ত অপেক্ষা করে আবার টানি
      for (let i = 0; i < 25 && pullingRef.current; i++) {
        await new Promise((r) => setTimeout(r, 200));
      }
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
    const prev = dbRef.current;
    const fresh = getInitialSeedData();
    const now = nextLogicalTs(clockRef.current);
    clockRef.current = now;
    editSeqRef.current += 1;
    untrustedBaseRef.current = false; // explicit user reset — এর data trusted
    // পুরনো সব order/product মুছে গেল — tombstone দাও, নাহলে অন্য device আবার ফিরিয়ে আনবে
    const freshIds = new Set<string>();
    for (const o of fresh.orders || []) if (o.id) freshIds.add(String(o.id));
    for (const p of fresh.products || []) if (p.id) freshIds.add(String(p.id));
    const deleted = { ...(prev.deleted || {}) };
    for (const it of [...(prev.orders || []), ...(prev.products || [])]) {
      if (it?.id && !freshIds.has(String(it.id))) deleted[it.id] = now;
    }
    const itemTs: Record<string, number> = {};
    for (const id of freshIds) itemTs[id] = now;
    fresh.deleted = deleted;
    fresh.itemTs = itemTs;
    fresh.salesTs = now;
    fresh.syncV = 2;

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
          .channel(`shop_${shopId}`, {
            config: { broadcast: { self: false } },
          })
          .on("broadcast", { event: "sync_delta" }, (msg: any) => {
            // অন্য device থেকে ছোট delta — সাথে সাথে apply (২.৩MB pull নয়)
            applyRemoteDelta(msg?.payload as SyncDelta);
          })
          .on("broadcast", { event: "sync_head" }, (msg: any) => {
            // push শেষের ছোট signal — আমাদের কাছে delta থাকলে pull লাগবে না
            const head = msg?.payload as SyncHead;
            if (!head || Number(head.v) !== 3) return;
            if (!head.from || head.from === clientIdRef.current) return;
            const own: Record<string, number> = {};
            appliedFromTsRef.current.forEach((ts, dev) => {
              if (dev) own[dev] = ts;
            });
            // নিজের device-এর পুরনো delta (reload-এর আগের) head-এ থাকতে পারে —
            // সেগুলো আমরা সবসময় applied ধরি, নাহলে প্রতিবার অকারণে full pull হবে
            const seen: Record<string, number> = {};
            for (const [dev, rawTs] of Object.entries(head.seen || {})) {
              if (!dev || dev === clientIdRef.current) continue;
              seen[dev] = Number(rawTs) || 0;
            }
            if (headNeedsFullPull(own, { ...head, seen })) {
              void pullNowRef.current?.();
              return;
            }
            // frontier মিলে গেছে — head-এর updated_at পর্যন্ত আমাদের data আপডেটেড
            lastRemoteTsRef.current = Math.max(
              lastRemoteTsRef.current,
              Number(head.ts) || 0
            );
          })
          .on("broadcast", { event: "sync_pull" }, () => {
            // বড় change broadcast করা যায়নি — এখন full pull দরকার
            void pullNowRef.current?.();
          })
          .subscribe((status) => {
            if (status === "SUBSCRIBED") {
              const isReconnect = hasSubscribedRef.current;
              hasSubscribedRef.current = true;
              broadcastChannelRef.current = ch;
              const queued = pendingDeltasRef.current;
              pendingDeltasRef.current = [];
              for (const d of queued) {
                try {
                  void ch!.send({ type: "broadcast", event: "sync_delta", payload: d });
                  lastSentDeltaTsRef.current = Math.max(
                    lastSentDeltaTsRef.current,
                    Number(d.ts) || 0
                  );
                } catch {
                  pendingDeltasRef.current.push(d);
                }
              }
              if (pendingPullNotifyRef.current) {
                pendingPullNotifyRef.current = false;
                try {
                  void ch!.send({
                    type: "broadcast",
                    event: "sync_pull",
                    payload: { ts: Date.now() },
                  });
                } catch {}
              }
              // reconnect-এ missed delta থাকতে পারে — একবার হালকা check
              if (isReconnect) void checkRemoteRef.current?.();
            } else if (
              status === "CHANNEL_ERROR" ||
              status === "TIMED_OUT" ||
              status === "CLOSED"
            ) {
              broadcastChannelRef.current = null;
            }
          });
        broadcastChannelRef.current = ch;
      } catch {}
    }

    // 2. Fallback poll — ৩০ সেকেন্ডে একবার শুধু ছোট updated_at check।
    //    Realtime delta-ই instant path; poll শুধু missed message ধরার safety net।
    //    (পুরনো code-এ প্রতি ৮s-এ পুরো 2.3MB নামত — Supabase Disk IO-র মূল কারণ)
    const checkRemote = async () => {
      if (document.visibilityState !== "visible") return;
      if (checkingHeadRef.current || pullingRef.current || pushingRef.current) return;
      const nowMs = Date.now();
      // focus/visibility বারবার এলেও ১০ সেকেন্ডে একবারের বেশি query নয়
      if (nowMs - lastHeadCheckRef.current < 10_000) return;
      lastHeadCheckRef.current = nowMs;
      checkingHeadRef.current = true;
      const client = getSupabase();
      if (!client) {
        checkingHeadRef.current = false;
        return;
      }
      try {
        const head = await client
          .from("shops")
          .select("updated_at")
          .eq("id", shopId)
          .maybeSingle();
        if (head?.error) return;
        const remoteTs = Number(head?.data?.updated_at || 0);
        if (remoteTs > lastRemoteTsRef.current) {
          // sync_head মিস হয়েছে বা অন্য device push করেছে — একবার full pull
          void pullNow();
        }
      } catch {
      } finally {
        checkingHeadRef.current = false;
      }
    };
    checkRemoteRef.current = checkRemote;
    const syncInterval = setInterval(() => {
      void checkRemote();
    }, 30_000);

    // 3. Window Focus & Visibility Listener — full 2.3MB pull নয়,
    //    আগে হালকা timestamp check; unsynced edit থাকলে সরাসরি push।
    const onFocus = () => {
      if (hasLocalEdits.current) void pushNow();
      else if (Date.now() - lastPush.current > 2000) void checkRemote();
    };
    window.addEventListener("focus", onFocus);
    const onVisChange = () => {
      if (document.visibilityState === "visible" && Date.now() - lastPush.current > 2000) {
        if (hasLocalEdits.current) void pushNow();
        else void checkRemote();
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
      broadcastChannelRef.current = null;
      if (ch && sb) {
        try {
          void sb.removeChannel(ch);
        } catch {}
      }
    };
  }, [pullNow, shopId, applyRemoteDelta]);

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
