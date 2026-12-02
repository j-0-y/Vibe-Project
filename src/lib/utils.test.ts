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
} from "./utils.ts";
import { restoreInto, deductInto, reconcileStockOnOrderEdit } from "./stock.ts";
import type { ShopData, Product } from "./types.ts";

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
