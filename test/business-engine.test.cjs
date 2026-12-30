const { execFileSync, spawnSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const { mkdtemp, readFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const { Rizzbase } = require("../dist/index.js");

// Relational and time series methods need an engine built from current
// Rizzbase main source, or a newer engine release than the published
// v1.3.0 release, which predates those features. Point RIZZBASE_BINARY
// at such an engine to run these tests against it. Without one, and
// without engine source beside the SDK, the tests skip plainly.
let directory;
let binary;
const configuredBinary = process.env.RIZZBASE_BINARY;
const engineDirectory = join(__dirname, "../../engine");
const goAvailable = spawnSync("go", ["version"], { encoding: "utf8" }).status === 0;
const engineSourceAvailable = existsSync(join(engineDirectory, "cmd", "rizzbase", "main.go"));
const engineSkip = configuredBinary
  ? false
  : !goAvailable
    ? "Go toolchain not available to build the engine fixture"
    : !engineSourceAvailable
      ? "engine source not available beside the Node SDK and RIZZBASE_BINARY is not set"
      : false;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "rizzbase-business-"));
  if (engineSkip) return;
  if (configuredBinary) {
    binary = configuredBinary;
    return;
  }
  binary = join(directory, process.platform === "win32" ? "rizzbase.exe" : "rizzbase");
  execFileSync("go", ["build", "-ldflags=-X main.version=1.3.0", "-o", binary, "./cmd/rizzbase"], {
    cwd: engineDirectory,
  });
});
after(async () => rm(directory, { recursive: true, force: true }));

async function pharmacyProject(name) {
  const path = join(directory, name);
  const db = new Rizzbase(path, "business engine test passphrase", { binaryPath: binary });
  await db.create("Business engine test");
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
    required: ["customerId", "productId", "total", "day"],
    foreignKeys: [
      { field: "customerId", referencedLobbyId: customers.id, onDelete: "restrict" },
      { field: "productId", referencedLobbyId: products.id, onDelete: "restrict" },
    ],
    relations: [
      { name: "saleCustomer", fromLobbyId: sales.id, fromField: "customerId", toLobbyId: customers.id },
      { name: "saleProduct", fromLobbyId: sales.id, fromField: "productId", toLobbyId: products.id },
    ],
  });
  return { path, db, products, customers, sales };
}

const constraintViolation = error => error.code === "CONSTRAINT_VIOLATION";

test("relational schemas refuse required, unique, foreign key and restrict delete violations", { skip: engineSkip }, async () => {
  const { db, products, customers, sales } = await pharmacyProject("constraints.rizz");

  // Required field refusal.
  await assert.rejects(
    db.createDocument(products.id, "prod-missing", { sku: "MISS-1", price: 100, stock: 1 }),
    constraintViolation,
  );

  await db.createDocument(products.id, "prod-para", {
    sku: "PARA-500", name: "Paracetamol 500mg", price: 1500, stock: 40,
  });
  // Unique field refusal.
  await assert.rejects(
    db.createDocument(products.id, "prod-para-copy", {
      sku: "PARA-500", name: "Paracetamol copy", price: 1500, stock: 5,
    }),
    constraintViolation,
  );

  await db.createDocument(customers.id, "cust-ada", {
    name: "Ada Fake Customer", phone: "08030000001",
  });

  // Foreign key insert refusal: the customer does not exist.
  await assert.rejects(
    db.createDocument(sales.id, "receipt-ghost", {
      customerId: "cust-ghost", productId: "prod-para", total: 1500, day: "2026-12-30",
    }),
    constraintViolation,
  );

  await db.createDocument(sales.id, "receipt-001", {
    customerId: "cust-ada", productId: "prod-para", total: 1500, day: "2026-12-30",
  });

  // Restrict delete refusal: a receipt still points at this customer
  // and at this product.
  await assert.rejects(db.deleteDocument(customers.id, "cust-ada"), constraintViolation);
  await assert.rejects(db.deleteDocument(products.id, "prod-para"), constraintViolation);

  // Schema round trip through the typed API.
  const schema = await db.getRelationalSchema(sales.id);
  assert.deepEqual(schema.required, ["customerId", "productId", "total", "day"]);
  assert.equal((await db.listRelationalSchemas()).length, 3);
  await db.deleteRelationalSchema(sales.id);
  await assert.rejects(
    db.getRelationalSchema(sales.id),
    error => error.code === "RELATIONAL_SCHEMA_NOT_FOUND",
  );
});

test("inner and left joins plus grouped aggregates answer business questions", { skip: engineSkip }, async () => {
  const { db, products, customers, sales } = await pharmacyProject("joins.rizz");
  await db.createDocument(products.id, "prod-para", {
    sku: "PARA-500", name: "Paracetamol 500mg", price: 1500, stock: 40,
  });
  await db.createDocument(customers.id, "cust-ada", {
    name: "Ada Fake Customer", phone: "08030000001",
  });
  await db.createDocument(sales.id, "receipt-001", {
    customerId: "cust-ada", productId: "prod-para", total: 3000, day: "2026-12-30",
  });
  await db.createDocument(sales.id, "receipt-002", {
    customerId: "cust-ada", productId: "prod-para", total: 2500, day: "2026-12-30",
  });
  await db.createDocument(sales.id, "receipt-003", {
    customerId: "cust-ada", productId: "prod-para", total: 1500, day: "2026-12-31",
  });

  const inner = await db.joinYaps({ relation: "saleCustomer", type: "inner" });
  assert.equal(inner.length, 3);
  assert.ok(inner.every(row => row.right && row.right.data.name === "Ada Fake Customer"));

  // Left join with a missing relation: notes may point at a customer
  // who is not in the file, and the note must still come back.
  const notes = await db.createCollection("notes");
  await db.setRelationalSchema({
    lobbyId: notes.id,
    relations: [
      { name: "noteCustomer", fromLobbyId: notes.id, fromField: "customerId", toLobbyId: customers.id },
    ],
  });
  await db.createDocument(notes.id, "note-1", { customerId: "cust-ada", text: "prefers morning pickup" });
  await db.createDocument(notes.id, "note-2", { customerId: "cust-unknown", text: "walk in, no record yet" });
  const left = await db.joinYaps({ relation: "noteCustomer", type: "left" });
  assert.equal(left.length, 2);
  const orphan = left.find(row => row.left.id === "note-2");
  assert.ok(orphan);
  assert.equal(orphan.right, undefined);
  const innerNotes = await db.joinYaps({ relation: "noteCustomer", type: "inner" });
  assert.equal(innerNotes.length, 1);

  // Grouped aggregate correctness.
  const daily = await db.aggregateYaps(sales.id, {
    aggregate: "sum", field: "total", groupBy: "day",
  });
  const byDay = Object.fromEntries(daily.map(row => [row.group, row]));
  assert.equal(byDay["2026-12-30"].value, 5500);
  assert.equal(byDay["2026-12-30"].count, 2);
  assert.equal(byDay["2026-12-31"].value, 1500);
  assert.equal(byDay["2026-12-31"].count, 1);

  const totals = await db.aggregateYaps(sales.id, { aggregate: "count" });
  assert.equal(totals.length, 1);
  assert.equal(totals[0].count, 3);
});

test("time series points write, range query, aggregate and prune", { skip: engineSkip }, async () => {
  const { db } = await pharmacyProject("timeseries.rizz");
  const stock = await db.createTimeSeries("stock movements");
  await db.appendTimeSeriesPoints(stock.id, [
    { series: "PARA-500", metric: "stock", timestamp: "2026-12-30T08:00:00Z", value: 40 },
    { series: "PARA-500", metric: "stock", timestamp: "2026-12-30T18:00:00Z", value: 38 },
    { series: "PARA-500", metric: "stock", timestamp: "2026-12-31T18:00:00Z", value: 37 },
    { series: "VITC-100", metric: "stock", timestamp: "2026-12-30T18:00:00Z", value: 24 },
  ]);

  const range = await db.queryTimeSeries(stock.id, {
    series: "PARA-500",
    from: "2026-12-30T00:00:00Z",
    to: "2026-12-30T23:59:59Z",
    order: "asc",
  });
  assert.deepEqual(range.map(point => point.value), [40, 38]);

  const latest = await db.latestTimeSeries(stock.id, { series: "PARA-500" });
  assert.equal(latest.length, 1);
  assert.equal(latest[0].value, 37);

  const aggregate = await db.aggregateTimeSeries(stock.id, {
    series: "PARA-500", aggregate: "min",
  });
  assert.equal(aggregate.value, 37);
  assert.equal(aggregate.count, 3);

  const buckets = await db.downsampleTimeSeries(stock.id, {
    series: "PARA-500", bucketMs: 24 * 60 * 60 * 1000, aggregate: "last",
  });
  assert.ok(buckets.length >= 1);

  assert.equal((await db.listTimeSeries()).length, 1);
  assert.equal(await db.pruneTimeSeries(stock.id, "2026-12-31T00:00:00Z"), 3);
  await db.deleteTimeSeries(stock.id);
  assert.deepEqual(await db.listTimeSeries(), []);
});

test("wrong passphrase is refused and raw bytes expose no records", { skip: engineSkip }, async () => {
  const { path, db, products, customers, sales } = await pharmacyProject("privacy.rizz");
  await db.createDocument(products.id, "prod-para", {
    sku: "PARA-500", name: "Paracetamol 500mg", price: 1500, stock: 40,
  });
  await db.createDocument(customers.id, "cust-ada", {
    name: "Ada Fake Customer", phone: "08030000001",
  });
  await db.createDocument(sales.id, "receipt-001", {
    customerId: "cust-ada", productId: "prod-para", total: 1500, day: "2026-12-30",
  });

  const reopened = new Rizzbase(path, "business engine test passphrase", { binaryPath: binary });
  assert.equal((await reopened.listDocuments(sales.id)).length, 1);

  await assert.rejects(
    new Rizzbase(path, "wrong passphrase", { binaryPath: binary }).open(),
    error => error.code === "AUTHENTICATION_FAILED",
  );

  const raw = await readFile(path);
  for (const secretText of ["Paracetamol", "Ada Fake Customer", "receipt-001", "08030000001", "PARA-500"]) {
    assert.equal(raw.includes(Buffer.from(secretText)), false, `raw bytes exposed ${secretText}`);
  }
});
