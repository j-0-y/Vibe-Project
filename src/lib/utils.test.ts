import test from "node:test";
import assert from "node:assert/strict";
import {
  toEnDigits,
  validPhone,
  extractPhone,
  guessZone,
  parseCustomerBlock,
  codOf,
  DEFAULT_SHIP,
  getZoneDeliveryFee,
  calculateOrderCod,
  mapSteadfastDeliveryStatus,
  filterOrdersForTab,
  calculateBagProfitBreakdown,
  calculateVariantSalesReport,
  getSoldQtyByVariant,
} from "./utils.ts";
import { restoreInto, deductInto, reconcileStockOnOrderEdit } from "./stock.ts";
import type { ShopData, Product, Order } from "./types.ts";

test("toEnDigits converts Bengali digits to English digits", () => {
  assert.equal(toEnDigits("০১৭১২৩৪৫৬৭৮"), "01712345678");
  assert.equal(toEnDigits("দাম ১২৫০ টাকা"), "দাম 1250 টাকা");
});

test("validPhone checks 11 digit Bangladeshi numbers", () => {
  assert.equal(validPhone("01712345678"), true);
  assert.equal(validPhone("01812345678"), true);
  assert.equal(validPhone("01912345678"), true);
  assert.equal(validPhone("01212345678"), false); // 012 invalid operator
  assert.equal(validPhone("0171234567"), false); // 10 digits
  assert.equal(validPhone("017123456789"), false); // 12 digits
});

test("extractPhone finds BD numbers with spaces, prefix +880 and dashes", () => {
  assert.equal(extractPhone("Call me at +8801712-345678 please"), "01712345678");
  assert.equal(extractPhone("নাম: সুমাইয়া, ফোন: ০১৭১২৩৪৫৬৭৮"), "01712345678");
  assert.equal(extractPhone("Phone: 01811 223344"), "01811223344");
});

test("guessZone correctly identifies Dhaka inside, sub-Dhaka and outside", () => {
  assert.equal(guessZone("House 12, Road 4, Dhanmondi, Dhaka"), "inside");
  assert.equal(guessZone("মিরপুর ১০, ঢাকা"), "inside");
  assert.equal(guessZone("সাভার বাসস্ট্যান্ড, সাভার"), "sub");
  assert.equal(guessZone("টঙ্গী বাজার, গাজীপুর"), "sub");
  assert.equal(guessZone("নারায়ণগঞ্জ চাষাড়া"), "sub");
  assert.equal(guessZone("কাজীর দেউড়ি, চট্টগ্রাম"), "outside");
  assert.equal(guessZone("জিন্দাবাজার, সিলেট"), "outside");
});

test("parseCustomerBlock parses Facebook Messenger order text", () => {
  const messengerMsg = `
    নাম: সাদিয়া ইসলাম
    মোবাইল: ০১৮১২৩৪৫৬৭৮
    ঠিকানা: বাসা নং ৪৫, রোড ৩, সেক্টর ৭, উত্তরা, ঢাকা
  `;
  const parsed = parseCustomerBlock(messengerMsg);
  assert.equal(parsed.name, "সাদিয়া ইসলাম");
  assert.equal(parsed.phone, "01812345678");
  assert.match(parsed.address, /উত্তরা/);
  assert.equal(parsed.zone, "inside");
});

test("parseCustomerBlock handles raw text without labels", () => {
  const rawMsg = `
    তানভীর আহমেদ
    01912345678
    চৌধুরীপাড়া, রাজশাহী
  `;
  const parsed = parseCustomerBlock(rawMsg);
  assert.equal(parsed.name, "তানভীর আহমেদ");
  assert.equal(parsed.phone, "01912345678");
  assert.equal(parsed.zone, "outside");
});

test("codOf calculates total or cod value correctly", () => {
  assert.equal(codOf({ cod: 1500, total: 1350 }), 1500);
  assert.equal(codOf({ cod: null, total: 1350 }), 1350);
});

test("stock deductInto and restoreInto correctly alters inventory quantities", () => {
  const initialShop: ShopData = {
    products: [
      {
        id: "p1",
        name: "Luxe Leather Bag",
        code: "BG-01",
        cat: "হ্যান্ডব্যাগ",
        buy: 600,
        sell: 1200,
        low: 2,
        variants: [
          { id: "v1", size: "Standard", color: "Black", qty: 10 },
          { id: "v2", size: "Standard", color: "Brown", qty: 5 },
        ],
      },
    ],
    orders: [],
    moves: [],
    ads: [],
    salesDay: null,
    salesDays: [],
    monthAds: [],
  };

  // Deduct 2 pcs of Black
  deductInto(initialShop, [
    {
      productId: "p1",
      variantId: "v1",
      productName: "Luxe Leather Bag",
      variantLabel: "Standard Black",
      qty: 2,
      price: 1200,
    },
  ]);

  assert.equal(initialShop.products[0].variants[0].qty, 8);

  // Restore 1 pc (e.g. partial return or cancel)
  restoreInto(initialShop, [
    {
      productId: "p1",
      variantId: "v1",
      productName: "Luxe Leather Bag",
      variantLabel: "Standard Black",
      qty: 1,
      price: 1200,
    },
  ]);

  assert.equal(initialShop.products[0].variants[0].qty, 9);
});

test("delivery fees default to inside 80, sub 100, outside 140", () => {
  assert.equal(DEFAULT_SHIP.inside.fee, 80);
  assert.equal(DEFAULT_SHIP.sub.fee, 100);
  assert.equal(DEFAULT_SHIP.outside.fee, 140);

  assert.equal(getZoneDeliveryFee(undefined, "inside"), 80);
  assert.equal(getZoneDeliveryFee(undefined, "sub"), 100);
  assert.equal(getZoneDeliveryFee(undefined, "outside"), 140);
});

test("calculateOrderCod supports automatic delivery total and manual COD override", () => {
  // Auto calculation with 140 outside Dhaka delivery
  assert.equal(calculateOrderCod(1200, 140, ""), 1340);
  assert.equal(calculateOrderCod(1200, 140, undefined), 1340);
  // Manual COD increase or decrease
  assert.equal(calculateOrderCod(1200, 140, "1500"), 1500);
  assert.equal(calculateOrderCod(1200, 140, "1000"), 1000);
  assert.equal(calculateOrderCod(1200, 140, "0"), 0);
});

test("mapSteadfastDeliveryStatus maps approval pending, delivered, cancelled, and in-transit accurately", () => {
  const pendingApproval = mapSteadfastDeliveryStatus("delivered_approval_pending");
  assert.equal(pendingApproval.orderStatus, "Delivered");
  assert.equal(pendingApproval.isDeliveredPendingApproval, true);
  assert.equal(pendingApproval.isFinalBalanceAdded, false);
  assert.equal(pendingApproval.step, 3);

  const finalDelivered = mapSteadfastDeliveryStatus("delivered");
  assert.equal(finalDelivered.orderStatus, "Delivered");
  assert.equal(finalDelivered.isDeliveredPendingApproval, false);
  assert.equal(finalDelivered.isFinalBalanceAdded, true);
  assert.equal(finalDelivered.step, 3);

  const cancelled = mapSteadfastDeliveryStatus("cancelled");
  assert.equal(cancelled.orderStatus, "Cancelled");
  assert.equal(cancelled.isCancelled, true);

  const inTransit = mapSteadfastDeliveryStatus("pending");
  assert.equal(inTransit.orderStatus, "Shipped");
  assert.equal(inTransit.step, 2);
});

test("reconcileStockOnOrderEdit adjusts variant inventory cleanly across qty and variant changes", () => {
  const shop: ShopData = {
    products: [
      {
        id: "p1",
        name: "Tote Bag",
        code: "TB-01",
        cat: "টোট ব্যাগ",
        buy: 400,
        sell: 800,
        low: 2,
        variants: [
          { id: "v1", size: "Standard", color: "Black", qty: 9 }, // 10 -> 1 ordered -> 9
          { id: "v2", size: "Standard", color: "Brown", qty: 5 },
        ],
      },
    ],
    orders: [],
    moves: [],
    ads: [],
    salesDay: null,
    salesDays: [],
    monthAds: [],
  };

  const oldItems = [
    {
      productId: "p1",
      variantId: "v1",
      productName: "Tote Bag",
      variantLabel: "Black (Standard)",
      qty: 1,
      price: 800,
    },
  ];
  const newItems = [
    {
      productId: "p1",
      variantId: "v2",
      productName: "Tote Bag",
      variantLabel: "Brown (Standard)",
      qty: 2,
      price: 800,
    },
  ];

  // Swapping 1x Black -> 2x Brown restores Black (+1 -> 10) and deducts Brown (-2 -> 3)
  reconcileStockOnOrderEdit(shop, oldItems, newItems, false, false);
  assert.equal(shop.products[0].variants[0].qty, 10);
  assert.equal(shop.products[0].variants[1].qty, 3);

  // Editing an already-returned order that stays Returned must not double-restore or deduct
  reconcileStockOnOrderEdit(shop, newItems, oldItems, true, true);
  assert.equal(shop.products[0].variants[0].qty, 10);
  assert.equal(shop.products[0].variants[1].qty, 3);

  // Marking an active order as Returned restores oldItems (+2 Brown -> 5) without deducting newItems
  reconcileStockOnOrderEdit(shop, newItems, oldItems, false, true);
  assert.equal(shop.products[0].variants[1].qty, 5);
  assert.equal(shop.products[0].variants[0].qty, 10);

  // Moving a Returned order back to active deducts newItems (-1 Black -> 9)
  reconcileStockOnOrderEdit(shop, newItems, oldItems, true, false);
  assert.equal(shop.products[0].variants[0].qty, 9);
  assert.equal(shop.products[0].variants[1].qty, 5);
});

test("filterOrdersForTab keeps only open sales-day non-Delivered orders in Today tab and separates Delivered tab", () => {
  const day1Start = 1_700_000_000_000;
  const day1Close = 1_700_050_000_000;
  const orders: Order[] = [
    {
      id: "ORD-OLD-PENDING",
      ts: day1Start + 1000,
      date: "d1",
      customer: "Old Pending",
      phone: "01711111111",
      address: "Dhaka",
      items: [],
      total: 800,
      status: "Pending",
      payment: "COD",
    },
    {
      id: "ORD-NEW-DELIVERED",
      ts: day1Close + 1000,
      date: "d2",
      customer: "New Delivered",
      phone: "01722222222",
      address: "Dhaka",
      items: [],
      total: 900,
      status: "Delivered",
      payment: "COD",
    },
    {
      id: "ORD-NEW-SHIPPED",
      ts: day1Close + 2000,
      date: "d2",
      customer: "New Shipped",
      phone: "01733333333",
      address: "Dhaka",
      items: [],
      total: 1000,
      status: "Shipped",
      payment: "COD",
    },
  ];

  // Today tab after sales day close: must exclude closed-day ORD-OLD-PENDING AND exclude ORD-NEW-DELIVERED
  const todayList = filterOrdersForTab(orders, {
    filter: "today",
    salesDayStart: day1Close,
    lastClosedSalesDay: { start: day1Start, end: day1Close },
  });
  assert.deepEqual(
    todayList.map((o) => o.id),
    ["ORD-NEW-SHIPPED"]
  );

  // Yesterday tab shows orders from the last closed sales day
  const yesterdayList = filterOrdersForTab(orders, {
    filter: "yesterday",
    salesDayStart: day1Close,
    lastClosedSalesDay: { start: day1Start, end: day1Close },
  });
  assert.deepEqual(
    yesterdayList.map((o) => o.id),
    ["ORD-OLD-PENDING"]
  );

  // Delivered tab shows Delivered orders
  const deliveredList = filterOrdersForTab(orders, {
    filter: "delivered",
    salesDayStart: day1Close,
  });
  assert.deepEqual(
    deliveredList.map((o) => o.id),
    ["ORD-NEW-DELIVERED"]
  );

  // All tab keeps everything
  const allList = filterOrdersForTab(orders, {
    filter: "all",
    salesDayStart: day1Close,
  });
  assert.equal(allList.length, 3);
});

test("calculateBagProfitBreakdown computes bag-wise total sell and profit from buying & selling price excluding delivery", () => {
  const products: Product[] = [
    {
      id: "p1",
      name: "Party Bag",
      code: "PB-01",
      cat: "হ্যান্ডব্যাগ",
      buy: 400,
      sell: 800,
      low: 2,
      variants: [{ id: "v1", size: "Standard", color: "Black", qty: 5 }],
    },
    {
      id: "p2",
      name: "Tote Bag",
      code: "TB-02",
      cat: "টোট ব্যাগ",
      buy: 500,
      sell: 950,
      low: 2,
      variants: [{ id: "v2", size: "Standard", color: "Brown", qty: 5 }],
    },
  ];

  const orders: Order[] = [
    {
      id: "ORD-1",
      ts: 1_700_000_001_000,
      date: "d1",
      customer: "Ayesha",
      phone: "01711111111",
      address: "Dhaka",
      dcharge: 140,
      cod: 940, // 800 + 140 delivery -> delivery must be ignored
      total: 800,
      status: "Delivered",
      payment: "COD",
      items: [
        {
          productId: "p1",
          variantId: "v1",
          productName: "Party Bag",
          variantLabel: "Black",
          qty: 1,
          price: 800,
          buy: 400,
        },
      ],
    },
    {
      id: "ORD-2",
      ts: 1_700_000_002_000,
      date: "d1",
      customer: "Mim",
      phone: "01722222222",
      address: "Dhaka",
      dcharge: 80,
      cod: 1680,
      total: 1600,
      status: "Shipped",
      payment: "COD",
      items: [
        {
          productId: "p1",
          variantId: "v1",
          productName: "Party Bag",
          variantLabel: "Black",
          qty: 2,
          price: 800,
          buy: 400,
        },
      ],
    },
    {
      id: "ORD-CANCELLED",
      ts: 1_700_000_003_000,
      date: "d1",
      customer: "Cancel User",
      phone: "01733333333",
      address: "Dhaka",
      dcharge: 80,
      cod: 1030,
      total: 950,
      status: "Cancelled",
      payment: "COD",
      items: [
        {
          productId: "p2",
          variantId: "v2",
          productName: "Tote Bag",
          variantLabel: "Brown",
          qty: 1,
          price: 950,
          buy: 500,
        },
      ],
    },
  ];

  const res = calculateBagProfitBreakdown(orders, products);
  assert.equal(res.rows.length, 1); // Cancelled order excluded
  assert.equal(res.rows[0].productId, "p1");
  assert.equal(res.rows[0].qtySold, 3);
  assert.equal(res.rows[0].ordersCount, 2);
  assert.equal(res.rows[0].totalSell, 2400); // 3 * 800 (no delivery)
  assert.equal(res.rows[0].totalBuy, 1200); // 3 * 400
  assert.equal(res.rows[0].totalProfit, 1200); // 2400 - 1200
  assert.equal(res.totals.totalSell, 2400);
  assert.equal(res.totals.totalProfit, 1200);
});

test("calculateVariantSalesReport and getSoldQtyByVariant compute color-specific sales, profit, and variant photo", () => {
  const products: Product[] = [
    {
      id: "p1",
      name: "Tote Bag",
      code: "TB-1",
      cat: "টোট ব্যাগ",
      buy: 400,
      sell: 800,
      low: 2,
      img: "main.jpg",
      variants: [
        { id: "v_black", size: "স্ট্যান্ডার্ড", color: "কালো", qty: 5, img: "black.jpg" },
        { id: "v_white", size: "স্ট্যান্ডার্ড", color: "সাদা", qty: 3, img: "white.jpg" },
      ],
    },
  ];

  const orders: Order[] = [
    {
      id: "ORD-1",
      ts: 1_700_000_001_000,
      date: "d1",
      customer: "Nusrat",
      phone: "01711111111",
      address: "Dhaka",
      dcharge: 80,
      cod: 880,
      total: 800,
      status: "Delivered",
      payment: "COD",
      items: [
        {
          productId: "p1",
          variantId: "v_black",
          productName: "Tote Bag",
          variantLabel: "কালো (স্ট্যান্ডার্ড)",
          qty: 1,
          price: 800,
          buy: 400,
          img: "black.jpg",
        },
      ],
    },
    {
      id: "ORD-2",
      ts: 1_700_000_002_000,
      date: "d2",
      customer: "Riya",
      phone: "01722222222",
      address: "Sylhet",
      dcharge: 140,
      cod: 1840,
      total: 1700,
      status: "Shipped",
      payment: "COD",
      items: [
        {
          productId: "p1",
          variantId: "v_white",
          productName: "Tote Bag",
          variantLabel: "সাদা (স্ট্যান্ডার্ড)",
          qty: 2,
          price: 850,
          buy: 400,
          img: "white.jpg",
        },
      ],
    },
    {
      id: "ORD-CANCELLED",
      ts: 1_700_000_003_000,
      date: "d3",
      customer: "Cancel",
      phone: "01733333333",
      address: "Dhaka",
      total: 800,
      status: "Cancelled",
      payment: "COD",
      items: [
        {
          productId: "p1",
          variantId: "v_black",
          productName: "Tote Bag",
          variantLabel: "কালো (স্ট্যান্ডার্ড)",
          qty: 1,
          price: 800,
          buy: 400,
        },
      ],
    },
  ];

  const soldCounts = getSoldQtyByVariant(orders, products[0]);
  assert.equal(soldCounts.v_black, 1);
  assert.equal(soldCounts.v_white, 2);

  // White color report uses white.jpg and calculates only white's buy vs sell (no delivery)
  const whiteRep = calculateVariantSalesReport(orders, products, {
    productId: "p1",
    variantId: "v_white",
  });
  assert.ok(whiteRep);
  assert.equal(whiteRep.img, "white.jpg");
  assert.equal(whiteRep.qtySold, 2);
  assert.equal(whiteRep.totalSell, 1700);
  assert.equal(whiteRep.totalBuy, 800);
  assert.equal(whiteRep.totalProfit, 900);
  assert.equal(whiteRep.sales.length, 1);

  // All colors of p1 aggregates black + white (excluding cancelled)
  const allColorsRep = calculateVariantSalesReport(orders, products, {
    productId: "p1",
    variantId: "__all__",
  });
  assert.ok(allColorsRep);
  assert.equal(allColorsRep.img, "main.jpg");
  assert.equal(allColorsRep.qtySold, 3);
  assert.equal(allColorsRep.totalSell, 2500);
  assert.equal(allColorsRep.totalBuy, 1200);
  assert.equal(allColorsRep.totalProfit, 1300);
});

test("calculateVariantSalesReport does not cross-match duplicate color names with distinct variantIds", () => {
  const products: Product[] = [
    {
      id: "boro_tote",
      name: "বড় টোট ব্যাগ",
      code: "১০০-১",
      cat: "টোট ব্যাগ",
      buy: 450,
      sell: 950,
      low: 2,
      img: "main_brown.jpg",
      variants: [
        { id: "v_tan_black", size: "স্ট্যান্ডার্ড", color: "ট্যান (Tan)", qty: 2, img: "tan_black.jpg" },
        { id: "v_tan_leopard", size: "স্ট্যান্ডার্ড", color: "ট্যান (Tan)", qty: 1, img: "tan_leopard.jpg" },
      ],
    },
  ];

  const orders: Order[] = [
    {
      id: "BG-9220",
      ts: 1_796_000_000_000,
      date: "২ ডিসে, ২০২৬",
      customer: "Jannatul",
      phone: "01600000000",
      address: "Dhaka",
      dcharge: 80,
      cod: 1030,
      total: 950,
      status: "Shipped",
      payment: "COD",
      items: [
        {
          productId: "boro_tote",
          variantId: "v_tan_leopard",
          productName: "বড় টোট ব্যাগ",
          variantLabel: "ট্যান (Tan) (স্ট্যান্ডার্ড)",
          qty: 1,
          price: 950,
          buy: 450,
          img: "tan_leopard.jpg",
        },
      ],
    },
  ];

  const soldCounts = getSoldQtyByVariant(orders, products[0]);
  assert.equal(soldCounts.v_tan_black || 0, 0);
  assert.equal(soldCounts.v_tan_leopard, 1);

  const zeroVariantRep = calculateVariantSalesReport(orders, products, {
    productId: "boro_tote",
    variantId: "v_tan_black",
  });
  assert.ok(zeroVariantRep);
  assert.equal(zeroVariantRep.img, "tan_black.jpg");
  assert.equal(zeroVariantRep.qtySold, 0);
  assert.equal(zeroVariantRep.totalSell, 0);
  assert.equal(zeroVariantRep.totalProfit, 0);
  assert.equal(zeroVariantRep.sales.length, 0);

  const soldVariantRep = calculateVariantSalesReport(orders, products, {
    productId: "boro_tote",
    variantId: "v_tan_leopard",
  });
  assert.ok(soldVariantRep);
  assert.equal(soldVariantRep.img, "tan_leopard.jpg");
  assert.equal(soldVariantRep.qtySold, 1);
  assert.equal(soldVariantRep.totalSell, 950);
  assert.equal(soldVariantRep.totalProfit, 500);
  assert.equal(soldVariantRep.sales.length, 1);
});

