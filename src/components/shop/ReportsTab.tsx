"use client";
import React, { useMemo, useState } from "react";
import { useShop } from "@/hooks/useShop";
import {
  buyOf,
  codOf,
  uid,
  todayBn,
  calculateDayTotals,
  calculateVariantSalesReport,
  getSoldQtyByVariant,
  isGoodOrder,
  bnStatus,
} from "@/lib/utils";
import type { MonthAd, Order, Product, SalesDay } from "@/lib/types";
import { Btn, Card, Stat, Modal, inputCls, Field } from "@/components/ui";
import ProductImg from "@/components/shared/ProductImg";

const GOOD = isGoodOrder;
const ots = (o: Order) => +(o.ts || 0);

const curMonthKey = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};

export default function ReportsTab() {
  const { db, mutateAndSync, notify } = useShop();

  // Current open sales day
  const dayStart = db.salesDay?.start ?? 0;
  const openOrders = useMemo(() => {
    return (db.orders || []).filter((o) => GOOD(o) && ots(o) >= dayStart);
  }, [db.orders, dayStart]);

  const openSummary = useMemo(() => {
    return calculateDayTotals(openOrders, db.products || []);
  }, [openOrders, db.products]);

  // Monthly Report
  const [selectedMonth, setSelectedMonth] = useState(curMonthKey());
  const fxRate = db.settings?.fxRate || 130;

  const currentMonthAd = useMemo(() => {
    return (db.monthAds || []).find((m) => m.month === selectedMonth);
  }, [db.monthAds, selectedMonth]);

  const [adUsdInput, setAdUsdInput] = useState(currentMonthAd?.usd?.toString() || "");

  // Orders in selected month
  const monthOrders = useMemo(() => {
    return (db.orders || []).filter((o) => {
      if (!GOOD(o)) return false;
      const d = new Date(o.ts || 0);
      const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      return k === selectedMonth;
    });
  }, [db.orders, selectedMonth]);

  const monthSummary = useMemo(() => {
    return calculateDayTotals(monthOrders, db.products || []);
  }, [monthOrders, db.products]);

  const monthAdBdt = currentMonthAd ? currentMonthAd.bdt : (+adUsdInput || 0) * fxRate;
  const monthFinalNet = monthSummary.profit - monthAdBdt;

  // Bag + Color-wise Profit report (Buy vs Sell only, excluding delivery)
  const [bagScope, setBagScope] = useState<"all" | "month" | "today" | "delivered">("all");
  const [selectedBagId, setSelectedBagId] = useState("");
  const [selectedVariantId, setSelectedVariantId] = useState("");
  const [showBagPicker, setShowBagPicker] = useState(false);
  const [bagPickerSearch, setBagPickerSearch] = useState("");

  const scopedBagOrders = useMemo(() => {
    return (db.orders || []).filter((o) => {
      if (!GOOD(o)) return false;
      if (bagScope === "month") {
        const d = new Date(o.ts || 0);
        const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
        return k === selectedMonth;
      }
      if (bagScope === "today") {
        return ots(o) >= dayStart;
      }
      if (bagScope === "delivered") {
        return o.status === "Delivered";
      }
      return true;
    });
  }, [db.orders, bagScope, selectedMonth, dayStart]);

  const effectiveBag = useMemo(() => {
    const prods = db.products || [];
    return prods.find((p) => p.id === selectedBagId) || prods[0] || null;
  }, [db.products, selectedBagId]);

  const soldByVariant = useMemo(() => {
    return getSoldQtyByVariant(scopedBagOrders, effectiveBag);
  }, [scopedBagOrders, effectiveBag]);

  const effectiveVariantId = useMemo(() => {
    if (!effectiveBag) return "__all__";
    if (
      selectedVariantId === "__all__" ||
      (selectedVariantId && effectiveBag.variants.some((v) => v.id === selectedVariantId))
    ) {
      return selectedVariantId;
    }
    const firstSoldVar = effectiveBag.variants.find((v) => (soldByVariant[v.id] || 0) > 0);
    return firstSoldVar?.id || effectiveBag.variants[0]?.id || "__all__";
  }, [effectiveBag, selectedVariantId, soldByVariant]);

  const variantReport = useMemo(() => {
    if (!effectiveBag) return null;
    return calculateVariantSalesReport(scopedBagOrders, db.products || [], {
      productId: effectiveBag.id,
      variantId: effectiveVariantId,
    });
  }, [scopedBagOrders, db.products, effectiveBag, effectiveVariantId]);

  const filteredPickerBags = useMemo(() => {
    const q = bagPickerSearch.trim().toLowerCase();
    return (db.products || []).filter((p) => {
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        (p.code || "").toLowerCase().includes(q) ||
        (p.cat || "").toLowerCase().includes(q)
      );
    });
  }, [db.products, bagPickerSearch]);

  const saveMonthAd = async () => {
    const usd = +adUsdInput || 0;
    const bdt = Math.round(usd * fxRate);

    await mutateAndSync((d) => {
      d.monthAds = d.monthAds || [];
      const idx = d.monthAds.findIndex((m) => m.month === selectedMonth);
      if (idx >= 0) {
        d.monthAds[idx] = {
          id: d.monthAds[idx].id,
          month: selectedMonth,
          usd,
          rate: fxRate,
          bdt,
          ts: Date.now(),
        };
      } else {
        d.monthAds.push({
          id: uid(),
          month: selectedMonth,
          usd,
          rate: fxRate,
          bdt,
          ts: Date.now(),
        });
      }
    });

    notify("অ্যাড খরচ সংরক্ষিত", `${selectedMonth} মাসের বিজ্ঞাপন খরচ $${usd} (৳${bdt}) আপডেট করা হয়েছে`);
  };

  const closeSalesDay = async () => {
    if (openOrders.length === 0) {
      if (!confirm("চলতি সেলস ডে-তে কোন অর্ডার নেই। তবুও কি দিন সমাপ্ত করবেন?")) return;
    } else {
      if (
        !confirm(
          `আজকের সেলস ডে শেষ করবেন?\nমোট অর্ডার: ${openSummary.orders}টি\nমোট বিক্রি: ৳${openSummary.sales}\nমোট লাভ: ৳${openSummary.profit}`
        )
      ) {
        return;
      }
    }

    const now = Date.now();
    const closedDay: SalesDay = {
      id: uid(),
      start: dayStart,
      end: now,
      orders: openSummary.orders,
      sales: openSummary.sales,
      cogs: openSummary.cogs,
      delivery: openSummary.delivery,
      profit: openSummary.profit,
    };

    await mutateAndSync((d) => {
      d.salesDays = d.salesDays || [];
      d.salesDays.unshift(closedDay);
      d.salesDay = { start: now };
      d.moves.unshift({
        id: uid(),
        date: todayBn(),
        text: `🌙 সেলস ডে সমাপ্ত: ${openSummary.orders} অর্ডার, বিক্রি ৳${openSummary.sales}, লাভ ৳${openSummary.profit}`,
      });
    });

    notify("সেলস ডে সমাপ্ত!", "আজকের হিসাব ক্লোজ করে নতুন দিনের হিসাব চালু করা হয়েছে ✅");
  };

  return (
    <div className="space-y-4 pb-8">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-black text-stone-900 flex items-center gap-1.5">
          📊 দোকান হিসাব ও লাভ-ক্ষতির রিপোর্ট
        </h2>
      </div>

      {/* 🌅 Current Active Sales Day Card */}
      <Card className="border-amber-900/20 bg-gradient-to-br from-amber-50/50 to-white">
        <div className="flex items-center justify-between border-b border-amber-900/10 pb-2.5 mb-3">
          <div>
            <span className="text-xs font-black text-amber-950 uppercase tracking-wide flex items-center gap-1">
              🌅 চলতি সেলস ডে (লাইভ হিসাব)
            </span>
            <div className="text-[11px] text-stone-500 mt-0.5">
              শুরু: {dayStart ? new Date(dayStart).toLocaleTimeString("bn-BD", { hour: "numeric", minute: "2-digit" }) : "শুরু থেকে"}
            </div>
          </div>
          <Btn small color="dark" onClick={closeSalesDay}>
            🌙 দিন ক্লোজ করুন
          </Btn>
        </div>

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat num={openSummary.orders} label="আজকের অর্ডার" />
          <Stat num={`৳${openSummary.sales}`} label="মোট বিক্রি (COD)" />
          <Stat num={`৳${openSummary.cogs}`} label="পণ্যের কেনা দাম" />
          <Stat
            num={`৳${openSummary.profit}`}
            label="আজকের প্রফিট (Ad বাদে)"
            alert={openSummary.profit < 0}
          />
        </div>
      </Card>

      {/* 📅 Monthly Financial Statement */}
      <Card>
        <div className="flex items-center justify-between border-b border-stone-200 pb-2 mb-3">
          <h3 className="font-bold text-stone-900 text-sm flex items-center gap-1.5">
            📅 মাসিক লাভ-ক্ষতির পূর্ণাঙ্গ বিবরণী
          </h3>
          <input
            type="month"
            className="text-xs rounded-lg border border-stone-300 p-1 bg-stone-50 focus:outline-none"
            value={selectedMonth}
            onChange={(e) => {
              setSelectedMonth(e.target.value);
              const m = (db.monthAds || []).find((x) => x.month === e.target.value);
              setAdUsdInput(m?.usd?.toString() || "");
            }}
          />
        </div>

        {/* Facebook Ad Expense Input */}
        <div className="bg-stone-50 p-3 rounded-xl border border-stone-200 mb-3">
          <div className="text-xs font-bold text-stone-800 mb-1.5">
            📢 ফেসবুক বুস্টিং / অ্যাড খরচ (ডলারে)
          </div>
          <div className="flex items-center gap-2">
            <div className="flex-1">
              <input
                type="number"
                placeholder="যেমন: 50 ($ USD)"
                className="w-full text-xs rounded-xl border border-stone-300 bg-white p-2 focus:outline-none font-bold"
                value={adUsdInput}
                onChange={(e) => setAdUsdInput(e.target.value)}
              />
            </div>
            <div className="text-xs text-stone-500 shrink-0">
              রেট: ৳{fxRate}/$ = <b>৳{monthAdBdt}</b>
            </div>
            <Btn small color="amber" onClick={saveMonthAd}>
              💾 সেভ
            </Btn>
          </div>
        </div>

        {/* 9-Field Statement Table */}
        <div className="space-y-1.5 text-xs">
          <div className="flex justify-between py-1.5 border-b border-stone-100">
            <span className="text-stone-600">১. মোট সফল অর্ডার সংখ্যা:</span>
            <span className="font-bold text-stone-900">{monthSummary.orders} টি</span>
          </div>
          <div className="flex justify-between py-1.5 border-b border-stone-100">
            <span className="text-stone-600">২. মোট বিক্রি / কালেকশন (Gross Sales):</span>
            <span className="font-black text-stone-900">৳{monthSummary.sales}</span>
          </div>
          <div className="flex justify-between py-1.5 border-b border-stone-100">
            <span className="text-stone-600">৩. ব্যাগের পাইকারি কেনা খরচ (COGS):</span>
            <span className="text-red-700 font-bold">- ৳{monthSummary.cogs}</span>
          </div>
          <div className="flex justify-between py-1.5 border-b border-stone-100">
            <span className="text-stone-600">৪. কুরিয়ার ডেলিভারি চার্জ খরচ:</span>
            <span className="text-red-700 font-bold">- ৳{monthSummary.delivery}</span>
          </div>
          <div className="flex justify-between py-1.5 border-b border-stone-100 bg-stone-50/70 px-2 rounded-lg font-bold">
            <span className="text-stone-800">৫. বিজ্ঞাপন পূর্ব প্রফিট (Gross Profit):</span>
            <span className="text-stone-900">৳{monthSummary.profit}</span>
          </div>
          <div className="flex justify-between py-1.5 border-b border-stone-100">
            <span className="text-stone-600">৬. ফেসবুক অ্যাড খরচ (USD):</span>
            <span className="text-stone-700 font-bold">${currentMonthAd?.usd || (+adUsdInput || 0)}</span>
          </div>
          <div className="flex justify-between py-1.5 border-b border-stone-100">
            <span className="text-stone-600">৭. মোট ফেসবুক বিজ্ঞাপন খরচ (BDT):</span>
            <span className="text-red-700 font-bold">- ৳{monthAdBdt}</span>
          </div>
          <div className="flex justify-between py-2.5 px-3 rounded-xl bg-amber-900 text-white font-black text-sm mt-2 shadow-sm">
            <span>৮. নিট লাভ (চূড়ান্ত লাভ / Final Net Profit):</span>
            <span className="text-amber-200 text-base">৳{monthFinalNet}</span>
          </div>
        </div>
      </Card>

      {/* 👜 Color-Specific Bag Sales & Profit Report (Select Bag -> Select Color -> Show Report) */}
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 pb-2.5 mb-3">
          <div>
            <h3 className="font-bold text-stone-900 text-sm flex items-center gap-1.5">
              👜 ব্যাগ ও কালার অনুযায়ী বিক্রি ও লাভ
            </h3>
            <p className="text-[11px] text-stone-500 mt-0.5">
              ব্যাগ ও কালার নির্বাচন করুন — ডেলিভারি চার্জ ছাড়া শুধু কেনা ও বিক্রয় মূল্যের হিসাব
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1 text-[11px]">
            {(
              [
                { id: "all", label: "সব অর্ডার" },
                { id: "month", label: "এই মাস" },
                { id: "today", label: "চলতি সেলস ডে" },
                { id: "delivered", label: "ডেলিভারড ✅" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setBagScope(opt.id)}
                className={`px-2.5 py-1 rounded-lg font-bold transition-colors cursor-pointer ${
                  bagScope === opt.id
                    ? "bg-amber-800 text-white"
                    : "bg-stone-100 text-stone-700 hover:bg-stone-200"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {!effectiveBag ? (
          <p className="text-xs text-stone-400 py-4 text-center">
            স্টকে কোনো ব্যাগ পাওয়া যায়নি
          </p>
        ) : (
          <div className="space-y-3">
            {/* Step 1: Select Bag */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-[11px] font-black text-stone-700">
                  ১. ব্যাগ নির্বাচন করুন
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setBagPickerSearch("");
                    setShowBagPicker(true);
                  }}
                  className="text-[11px] font-bold text-amber-800 bg-amber-50 hover:bg-amber-100 px-2.5 py-1 rounded-lg border border-amber-300 cursor-pointer"
                >
                  🔄 অন্য ব্যাগ বেছে নিন ▼
                </button>
              </div>

              <button
                type="button"
                onClick={() => {
                  setBagPickerSearch("");
                  setShowBagPicker(true);
                }}
                className="w-full text-left flex items-center gap-3 p-2.5 rounded-2xl border-2 border-amber-500/70 bg-amber-50/40 hover:bg-amber-50 transition-all cursor-pointer"
              >
                <ProductImg src={effectiveBag.img} size={56} alt={effectiveBag.name} />
                <div className="flex-1 min-w-0">
                  <div className="font-black text-stone-900 text-sm truncate">
                    {effectiveBag.name}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-stone-600 mt-0.5">
                    {effectiveBag.code && (
                      <span className="font-bold text-stone-800 bg-white px-1.5 py-0.5 rounded border border-stone-200">
                        {effectiveBag.code}
                      </span>
                    )}
                    <span>কেনা: <b>৳{effectiveBag.buy}</b></span>
                    <span>• বিক্রি: <b>৳{effectiveBag.sell}</b></span>
                  </div>
                </div>
                <span className="text-xs font-bold text-amber-800 shrink-0">বদলান ▼</span>
              </button>
            </div>

            {/* Step 2: Select Color Variant (with specific variant picture) */}
            <div>
              <span className="text-[11px] font-black text-stone-700 block mb-1.5">
                ২. কালার নির্বাচন করুন ({effectiveBag.variants.length}টি কালার)
              </span>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedVariantId("__all__")}
                  className={`flex items-center gap-2 p-2 rounded-xl border text-left transition-all cursor-pointer ${
                    effectiveVariantId === "__all__"
                      ? "border-amber-600 bg-amber-50 ring-2 ring-amber-500"
                      : "border-stone-200 bg-white hover:border-amber-400"
                  }`}
                >
                  <ProductImg src={effectiveBag.img} size={40} alt={effectiveBag.name} />
                  <div className="min-w-0 flex-1">
                    <span className="font-black text-stone-900 block text-xs truncate">
                      সব কালার (মোট)
                    </span>
                    <span className="text-[10px] font-bold text-amber-800">
                      {Object.values(soldByVariant).reduce((a, b) => a + b, 0)} পিস বিক্রি
                    </span>
                  </div>
                </button>

                {effectiveBag.variants.map((v, idx) => {
                  const isSel = effectiveVariantId === v.id;
                  const soldQty = soldByVariant[v.id] || 0;
                  const vImg = v.img || effectiveBag.img;
                  const sameColorVars = effectiveBag.variants.filter(
                    (x) => x.color.trim().toLowerCase() === v.color.trim().toLowerCase()
                  );
                  const dupSuffix =
                    sameColorVars.length > 1
                      ? ` (#${sameColorVars.findIndex((x) => x.id === v.id) + 1})`
                      : "";
                  const displayColor = `${v.color}${dupSuffix}`;
                  return (
                    <button
                      key={v.id || idx}
                      type="button"
                      onClick={() => setSelectedVariantId(v.id)}
                      className={`flex items-center gap-2 p-2 rounded-xl border text-left transition-all cursor-pointer ${
                        isSel
                          ? "border-amber-600 bg-amber-50 ring-2 ring-amber-500"
                          : "border-stone-200 bg-white hover:border-amber-400"
                      }`}
                    >
                      {vImg ? (
                        <img
                          src={vImg}
                          alt={displayColor}
                          className="w-10 h-10 rounded-lg object-cover border border-stone-200 shrink-0 bg-stone-50"
                        />
                      ) : (
                        <div className="w-10 h-10 rounded-lg bg-stone-100 border border-stone-200 flex items-center justify-center text-sm shrink-0">
                          👜
                        </div>
                      )}
                      <div className="min-w-0 flex-1">
                        <span className="font-black text-stone-900 block text-xs leading-tight truncate">
                          {displayColor}
                        </span>
                        <span
                          className={`text-[10px] font-bold block mt-0.5 ${
                            soldQty > 0 ? "text-emerald-700" : "text-stone-400"
                          }`}
                        >
                          {soldQty > 0 ? `${soldQty} পিস বিক্রি` : "বিক্রি নেই"}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Step 3: Focused Single Bag + Color Report */}
            {variantReport && (
              <div className="rounded-2xl border border-stone-200 bg-stone-50/70 p-3 space-y-3">
                <div className="flex items-center gap-3">
                  <ProductImg
                    src={variantReport.img}
                    size={64}
                    alt={`${variantReport.productName} - ${variantReport.colorLabel}`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="font-black text-stone-900 text-sm">
                      {variantReport.productName}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 mt-1">
                      <span className="bg-amber-100 text-amber-950 border border-amber-300 px-2 py-0.5 rounded-md text-xs font-black">
                        🎨 {variantReport.colorLabel}
                      </span>
                      {variantReport.code && (
                        <span className="text-[11px] font-bold text-stone-600 bg-white px-2 py-0.5 rounded-md border border-stone-200">
                          {variantReport.code}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
                  <div className="bg-white border border-stone-200 rounded-xl p-2.5">
                    <div className="text-[10px] font-bold text-stone-500">মোট বিক্রি সংখ্যা</div>
                    <div className="text-base font-black text-stone-900 mt-0.5">
                      {variantReport.qtySold} পিস
                    </div>
                    <div className="text-[10px] text-stone-500">
                      {variantReport.ordersCount} টি অর্ডার
                    </div>
                  </div>

                  <div className="bg-white border border-stone-200 rounded-xl p-2.5">
                    <div className="text-[10px] font-bold text-stone-500">কেনা → বিক্রি (পিস)</div>
                    <div className="text-sm font-black text-stone-900 mt-1">
                      ৳{variantReport.avgBuy} → ৳{variantReport.avgSell}
                    </div>
                    <div className="text-[10px] text-stone-500">
                      মোট কেনা: ৳{variantReport.totalBuy}
                    </div>
                  </div>

                  <div className="bg-white border border-stone-200 rounded-xl p-2.5">
                    <div className="text-[10px] font-bold text-stone-500">মোট বিক্রি (ডেলিভারি বাদে)</div>
                    <div className="text-base font-black text-amber-950 mt-0.5">
                      ৳{variantReport.totalSell}
                    </div>
                    <div className="text-[10px] text-stone-500">শুধু ব্যাগের দাম</div>
                  </div>

                  <div
                    className={`border rounded-xl p-2.5 ${
                      variantReport.totalProfit >= 0
                        ? "bg-emerald-50 border-emerald-300"
                        : "bg-red-50 border-red-300"
                    }`}
                  >
                    <div className="text-[10px] font-bold text-stone-700">মোট লাভ (Profit)</div>
                    <div
                      className={`text-base font-black mt-0.5 ${
                        variantReport.totalProfit >= 0 ? "text-emerald-800" : "text-red-700"
                      }`}
                    >
                      ৳{variantReport.totalProfit}
                    </div>
                    <div className="text-[10px] text-stone-600">
                      {variantReport.totalSell > 0
                        ? `${Math.round((variantReport.totalProfit / variantReport.totalSell) * 100)}% মার্জিন`
                        : "বিক্রি নেই"}
                    </div>
                  </div>
                </div>

                {variantReport.sales.length === 0 ? (
                  <p className="text-xs text-stone-400 text-center py-2">
                    এই ফিল্টারে নির্বাচিত কালারের কোনো বিক্রি পাওয়া যায়নি
                  </p>
                ) : (
                  <div className="space-y-1.5 pt-1">
                    <div className="text-[11px] font-bold text-stone-600">
                      বিক্রয়ের তালিকা ({variantReport.sales.length}টি আইটেম):
                    </div>
                    <div className="space-y-1.5 max-h-56 overflow-y-auto pr-0.5">
                      {variantReport.sales.map((s, i) => (
                        <div
                          key={`${s.orderId}-${i}`}
                          className="bg-white px-2.5 py-2 rounded-xl border border-stone-200 text-[11px] flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <div className="font-bold text-stone-900 truncate flex flex-wrap items-center gap-1">
                              <span>{s.customer}</span>
                              <span className="text-stone-400 font-normal">• {s.orderId}</span>
                              <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-stone-100 text-stone-700 border border-stone-200">
                                {bnStatus(s.status)}
                              </span>
                            </div>
                            <div className="text-[10px] text-stone-500 mt-0.5">
                              {s.variantLabel} • {s.qty} পিস (@৳{s.unitSell})
                              {s.date ? ` • ${s.date}` : ""}
                            </div>
                          </div>
                          <div className="text-right shrink-0">
                            <div className="font-bold text-stone-900">
                              বিক্রি ৳{s.lineSell} <span className="text-stone-400 font-normal">(কেনা ৳{s.lineBuy})</span>
                            </div>
                            <div
                              className={`font-black ${
                                s.lineProfit >= 0 ? "text-emerald-700" : "text-red-600"
                              }`}
                            >
                              লাভ: ৳{s.lineProfit}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </Card>

      {/* Visual Bag Picker Modal for Profit Report */}
      {showBagPicker && (
        <Modal
          title="👜 রিপোর্ট দেখতে ব্যাগ নির্বাচন করুন"
          onClose={() => setShowBagPicker(false)}
        >
          <div className="space-y-3">
            <input
              type="search"
              placeholder="🔍 ব্যাগের নাম বা কোড দিয়ে খুঁজুন..."
              className={inputCls}
              value={bagPickerSearch}
              onChange={(e) => setBagPickerSearch(e.target.value)}
              autoFocus
            />

            <div className="space-y-2 max-h-[60vh] overflow-y-auto pr-1">
              {filteredPickerBags.map((p) => {
                const isSelected = effectiveBag?.id === p.id;
                const soldMap = getSoldQtyByVariant(scopedBagOrders, p);
                const totalSoldForBag = Object.values(soldMap).reduce((a, b) => a + b, 0);
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      setSelectedBagId(p.id);
                      setSelectedVariantId("");
                      setShowBagPicker(false);
                    }}
                    className={`w-full text-left flex items-center gap-3 p-3 rounded-2xl border-2 transition-all cursor-pointer ${
                      isSelected
                        ? "border-amber-600 bg-amber-50 ring-2 ring-amber-500"
                        : "border-stone-200 bg-white hover:border-amber-400 hover:bg-stone-50"
                    }`}
                  >
                    <ProductImg src={p.img} size={60} alt={p.name} />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-start justify-between gap-2">
                        <h4 className="font-black text-stone-900 text-sm truncate">
                          {p.name}
                        </h4>
                        <span className="font-black text-emerald-700 text-xs shrink-0">
                          {totalSoldForBag} পিস বিক্রি
                        </span>
                      </div>
                      <div className="text-[11px] text-stone-500 mt-0.5 flex flex-wrap gap-1.5">
                        {p.code && (
                          <span className="font-bold text-stone-700 bg-stone-100 px-1.5 py-0.5 rounded border border-stone-200">
                            {p.code}
                          </span>
                        )}
                        <span>কেনা: ৳{p.buy}</span>
                        <span>• বিক্রি: ৳{p.sell}</span>
                      </div>
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {p.variants.map((v) => {
                          const cnt = soldMap[v.id] || 0;
                          const sameColorVars = p.variants.filter(
                            (x) => x.color.trim().toLowerCase() === v.color.trim().toLowerCase()
                          );
                          const dupSuffix =
                            sameColorVars.length > 1
                              ? ` (#${sameColorVars.findIndex((x) => x.id === v.id) + 1})`
                              : "";
                          return (
                            <span
                              key={v.id}
                              className="text-[11px] bg-stone-100 text-stone-700 px-1.5 py-0.5 rounded-md border border-stone-200 inline-flex items-center gap-1"
                            >
                              {v.img ? (
                                <img
                                  src={v.img}
                                  alt={`${v.color}${dupSuffix}`}
                                  className="w-4 h-4 rounded object-cover"
                                />
                              ) : null}
                              <span>{v.color}{dupSuffix}</span>
                              {cnt > 0 && <b className="text-emerald-700">({cnt})</b>}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="pt-1 text-right">
              <Btn small color="gray" onClick={() => setShowBagPicker(false)}>
                বন্ধ করুন
              </Btn>
            </div>
          </div>
        </Modal>
      )}

      {/* 📜 Closed Sales Days History */}
      <Card>
        <h3 className="font-bold text-stone-900 text-sm mb-2.5">
          📜 বিগত সেলস ডে সমূহের হিস্ট্রি
        </h3>
        {(!db.salesDays || db.salesDays.length === 0) ? (
          <p className="text-xs text-stone-400 py-3 text-center">
            এখনও কোন দিন ক্লোজ করা হয়নি। রাতে "দিন ক্লোজ করুন" চাপলে এখানে হিসাব সংরক্ষণ থাকবে।
          </p>
        ) : (
          <div className="space-y-2 max-h-60 overflow-y-auto">
            {db.salesDays.map((sd, i) => (
              <div
                key={sd.id || i}
                className="bg-stone-50 p-2.5 rounded-xl border border-stone-200 text-xs flex items-center justify-between"
              >
                <div>
                  <div className="font-bold text-stone-900">
                    দিন #{db.salesDays.length - i} (
                    {new Date(sd.end).toLocaleDateString("bn-BD", { day: "numeric", month: "short" })})
                  </div>
                  <div className="text-[11px] text-stone-500">
                    {sd.orders} টি অর্ডার • বিক্রি: ৳{sd.sales}
                  </div>
                </div>
                <div className="text-right">
                  <div className="font-black text-emerald-800">লাভ: ৳{sd.profit}</div>
                  <div className="text-[10px] text-stone-400">COGS: ৳{sd.cogs}</div>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
