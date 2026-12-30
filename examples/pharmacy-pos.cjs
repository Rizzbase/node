"use strict";

/**
 * Pharmacy point of sale proof for Rizzbase Node 1.4.
 *
 * One encrypted .rizz file holds products, customers, sales receipts,
 * relational schemas, joins, grouped aggregates and a stock movement
 * time series. Every record here is fake demo data.
 *
 * Run from a checkout of this repository:
 *
 *   npm install
 *   npm run build
 *   RIZZBASE_BINARY=/path/to/rizzbase node examples/pharmacy-pos.cjs
 *
 * The relational and time series methods need an engine built from
 * current Rizzbase main source, or a newer engine release than the
 * published v1.3.0 release, which predates those features. Point
 * RIZZBASE_BINARY at that engine, or put it on PATH as `rizzbase`.
 *
 * Optional environment:
 *   RIZZBASE_EXAMPLE_PATH        where to create the .rizz file
 *   RIZZBASE_EXAMPLE_PASSPHRASE  passphrase for the demo file
 *   RIZZBASE_SESSION=1           resident engine session, unlock once
 */

const assert = require("node:assert/strict");
const { mkdtemp, readFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

let Rizzbase;
try {
  ({ Rizzbase } = require("../dist/index.js"));
} catch {
  ({ Rizzbase } = require("rizzbase"));
}

async function main() {
  const directory = process.env.RIZZBASE_EXAMPLE_PATH
    ? null
    : await mkdtemp(join(tmpdir(), "rizzbase-pharmacy-"));
  const path = process.env.RIZZBASE_EXAMPLE_PATH || join(directory, "pharmacy.rizz");
  const passphrase = process.env.RIZZBASE_EXAMPLE_PASSPHRASE || "fake pharmacy demo passphrase";
  const options = {
    ...(process.env.RIZZBASE_BINARY ? { binaryPath: process.env.RIZZBASE_BINARY } : {}),
    ...(process.env.RIZZBASE_SESSION === "1" ? { session: true } : {}),
  };

  const db = new Rizzbase(path, passphrase, options);
  await db.create("Fake Pharmacy Point of Sale");

  const products = await db.createCollection("products");
  const customers = await db.createCollection("customers");
  const sales = await db.createCollection("sales");

  await db.setRelationalSchema({
    lobbyId: products.id,
    required: ["sku", "name", "price", "stock"],
    unique: ["sku"],
  });
  await db.setRelationalSchema({
    lobbyId: customers.id,
    required: ["name", "phone"],
    unique: ["phone"],
  });
  await db.setRelationalSchema({
    lobbyId: sales.id,
    required: ["customerId", "productId", "quantity", "total", "day"],
    foreignKeys: [
      { field: "customerId", referencedLobbyId: customers.id, onDelete: "restrict" },
      { field: "productId", referencedLobbyId: products.id, onDelete: "restrict" },
    ],
    relations: [
      {
        name: "saleCustomer",
        fromLobbyId: sales.id,
        fromField: "customerId",
        toLobbyId: customers.id,
      },
      {
        name: "saleProduct",
        fromLobbyId: sales.id,
        fromField: "productId",
        toLobbyId: products.id,
      },
    ],
  });

  await db.createDocument(products.id, "prod-paracetamol", {
    sku: "PARA-500",
    name: "Paracetamol 500mg",
    price: 1500,
    stock: 40,
  });
  await db.createDocument(products.id, "prod-vitamin-c", {
    sku: "VITC-100",
    name: "Vitamin C 100mg",
    price: 2500,
    stock: 25,
  });
  await db.createDocument(customers.id, "cust-adaeze", {
    name: "Adaeze Fake Customer",
    phone: "08030000001",
  });
  await db.createDocument(customers.id, "cust-walkin", {
    name: "Walk In Customer",
    phone: "08030000002",
  });

  // Two receipts on day one, one receipt on day two.
  await db.createDocument(sales.id, "receipt-001", {
    customerId: "cust-adaeze",
    productId: "prod-paracetamol",
    quantity: 2,
    total: 3000,
    day: "2026-12-30",
  });
  await db.createDocument(sales.id, "receipt-002", {
    customerId: "cust-walkin",
    productId: "prod-vitamin-c",
    quantity: 1,
    total: 2500,
    day: "2026-12-30",
  });
  await db.createDocument(sales.id, "receipt-003", {
    customerId: "cust-adaeze",
    productId: "prod-paracetamol",
    quantity: 1,
    total: 1500,
    day: "2026-12-31",
  });

  // Stock after those sales, kept on the product documents.
  await db.updateDocument(products.id, "prod-paracetamol", {
    sku: "PARA-500",
    name: "Paracetamol 500mg",
    price: 1500,
    stock: 37,
  });
  await db.updateDocument(products.id, "prod-vitamin-c", {
    sku: "VITC-100",
    name: "Vitamin C 100mg",
    price: 2500,
    stock: 24,
  });

  // The same stock movement as an encrypted time series.
  const stockSeries = await db.createTimeSeries("stock movements");
  await db.appendTimeSeriesPoints(stockSeries.id, [
    {
      series: "PARA-500",
      metric: "stock",
      tags: { shop: "fake pharmacy" },
      timestamp: "2026-12-30T08:00:00Z",
      value: 40,
    },
    {
      series: "PARA-500",
      metric: "stock",
      tags: { shop: "fake pharmacy" },
      timestamp: "2026-12-30T18:00:00Z",
      value: 38,
    },
    {
      series: "PARA-500",
      metric: "stock",
      tags: { shop: "fake pharmacy" },
      timestamp: "2026-12-31T18:00:00Z",
      value: 37,
    },
    {
      series: "VITC-100",
      metric: "stock",
      tags: { shop: "fake pharmacy" },
      timestamp: "2026-12-30T18:00:00Z",
      value: 24,
    },
  ]);

  // Receipt join: every sale with its customer, in one call.
  const receiptRows = await db.joinYaps({ relation: "saleCustomer", type: "inner" });
  assert.equal(receiptRows.length, 3);
  const firstReceipt = receiptRows.find(row => row.left.id === "receipt-001");
  assert.equal(firstReceipt.right.data.name, "Adaeze Fake Customer");
  assert.equal(firstReceipt.left.data.total, 3000);

  // Daily revenue, grouped inside the encrypted file.
  const dailyRevenue = await db.aggregateYaps(sales.id, {
    aggregate: "sum",
    field: "total",
    groupBy: "day",
  });
  const revenueByDay = Object.fromEntries(
    dailyRevenue.map(row => [row.group, row.value]),
  );
  assert.equal(revenueByDay["2026-12-30"], 5500);
  assert.equal(revenueByDay["2026-12-31"], 1500);

  // Stock history range query.
  const stockHistory = await db.queryTimeSeries(stockSeries.id, {
    series: "PARA-500",
    metric: "stock",
    from: "2026-12-30T00:00:00Z",
    to: "2026-12-31T23:59:59Z",
    order: "asc",
  });
  assert.deepEqual(stockHistory.map(point => point.value), [40, 38, 37]);

  // Close and reopen: a fresh instance with the same passphrase.
  const reopened = new Rizzbase(path, passphrase, options);
  const project = await reopened.open();
  assert.equal(project.name, "Fake Pharmacy Point of Sale");
  assert.equal((await reopened.listDocuments(sales.id)).length, 3);
  assert.equal(
    (await reopened.getDocument(products.id, "prod-paracetamol")).stock,
    37,
  );

  // Wrong passphrase must be refused.
  const intruder = new Rizzbase(path, "wrong fake passphrase", options);
  await assert.rejects(
    intruder.open(),
    error => error.code === "AUTHENTICATION_FAILED",
  );

  // Raw file bytes must not expose the records.
  const raw = await readFile(path);
  for (const secretText of [
    "Paracetamol",
    "Adaeze",
    "receipt-001",
    "08030000001",
    "PARA-500",
  ]) {
    assert.equal(
      raw.includes(Buffer.from(secretText)),
      false,
      `raw file bytes exposed ${secretText}`,
    );
  }

  console.log("Pharmacy point of sale proof passed.");
  console.log(`Encrypted file: ${path}`);
  console.log(`Receipts joined to customers: ${receiptRows.length}`);
  console.log(
    `Daily revenue: 2026-12-30 = ${revenueByDay["2026-12-30"]}, ` +
      `2026-12-31 = ${revenueByDay["2026-12-31"]}`,
  );
  console.log(
    `Paracetamol stock history: ${stockHistory.map(point => point.value).join(" -> ")}`,
  );
  console.log("Reopen with same passphrase: ok");
  console.log("Wrong passphrase refused: ok");
  console.log("Raw bytes expose no product, customer or receipt text: ok");
  await db.close();
  await reopened.close();
  await intruder.close();
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
