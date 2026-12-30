const { execFileSync, spawnSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const { Rizzbase } = require("../dist/index.js");

// Session mode needs an engine with the session command. Point
// RIZZBASE_BINARY at one, or build from engine source beside the SDK.
// Without either, these tests skip plainly.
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
  directory = await mkdtemp(join(tmpdir(), "rizzbase-session-"));
  if (engineSkip) return;
  if (configuredBinary) {
    binary = configuredBinary;
    return;
  }
  binary = join(directory, process.platform === "win32" ? "rizzbase.exe" : "rizzbase");
  execFileSync("go", ["build", "-o", binary, "./cmd/rizzbase"], { cwd: engineDirectory });
});
after(async () => rm(directory, { recursive: true, force: true }));

test("session mode runs the pharmacy flow with one unlock", { skip: engineSkip }, async () => {
  const path = join(directory, "pharmacy.rizz");
  const db = new Rizzbase(path, "session test passphrase", { binaryPath: binary, session: true });
  try {
    await db.create("Session pharmacy");
    const customers = await db.createCollection("customers");
    const receipts = await db.createCollection("receipts");
    await db.createDocument(customers.id, "cust-1", { name: "Ada" });
    await db.setRelationalSchema({
      lobbyId: receipts.id,
      required: ["customerId", "total"],
      foreignKeys: [{ field: "customerId", referencedLobbyId: customers.id }],
      relations: [{ name: "receiptCustomer", fromLobbyId: receipts.id, fromField: "customerId", toLobbyId: customers.id }],
    });
    await db.createDocument(receipts.id, "rcpt-1", { customerId: "cust-1", total: 1500, day: "2026-12-30" });
    await assert.rejects(
      db.createDocument(receipts.id, "rcpt-bad", { customerId: "missing", total: 10, day: "2026-12-30" }),
      error => error.code === "CONSTRAINT_VIOLATION",
    );
    const rows = await db.joinYaps({ relation: "receiptCustomer" });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].right.data.name, "Ada");
    const revenue = await db.aggregateYaps(receipts.id, { aggregate: "sum", field: "total", groupBy: "day" });
    assert.equal(revenue[0].value, 1500);
    const stock = await db.createTimeSeries("stock");
    await db.appendTimeSeriesPoints(stock.id, [
      { series: "paracetamol", timestamp: "2026-12-30T09:00:00Z", value: 40 },
      { series: "paracetamol", timestamp: "2026-12-30T10:00:00Z", value: 38 },
    ]);
    const latest = await db.latestTimeSeries(stock.id);
    assert.equal(latest[0].value, 38);
    await db.updateDocument(receipts.id, "rcpt-1", { customerId: "cust-1", total: 1600, day: "2026-12-30" });
    assert.equal((await db.getDocument(receipts.id, "rcpt-1")).total, 1600);
  } finally {
    await db.close();
  }
  // Legacy transport reads the same file, and raw bytes stay sealed.
  const legacy = new Rizzbase(path, "session test passphrase", { binaryPath: binary, transport: "legacy" });
  const lobbies = await legacy.listCollections();
  const receipts = lobbies.find(lobby => lobby.name === "receipts");
  assert.equal((await legacy.getDocument(receipts.id, "rcpt-1")).total, 1600);
  const raw = await readFile(path, "utf8");
  assert.ok(!raw.includes("Ada") && !raw.includes("cust-1"));
  // Wrong passphrase refuses at unlock.
  const wrong = new Rizzbase(path, "wrong passphrase", { binaryPath: binary, session: true });
  await assert.rejects(wrong.listCollections(), error => error.code === "AUTHENTICATION_FAILED");
  await wrong.close();
});

test("session idle expiry surfaces and close allows a fresh session", { skip: engineSkip }, async () => {
  const path = join(directory, "expiry.rizz");
  const db = new Rizzbase(path, "session test passphrase", {
    binaryPath: binary,
    session: { idleTimeoutMs: 150 },
  });
  await db.create("Expiry");
  await db.createCollection("notes");
  await new Promise(resolve => setTimeout(resolve, 400));
  await assert.rejects(db.listCollections(), error => error.code === "SESSION_EXPIRED");
  await db.close();
  assert.equal((await db.listCollections()).length, 1);
  await db.close();
});

test("session mode refuses an engine without session support, no fallback", { skip: engineSkip }, async () => {
  const fake = join(directory, "fake-engine.cjs");
  await writeFile(fake, "#!/usr/bin/env node\nprocess.exit(2);\n", { mode: 0o755 });
  const path = join(directory, "incompatible.rizz");
  const db = new Rizzbase(path, "session test passphrase", { binaryPath: fake, session: true });
  // Version check runs first and also refuses this binary. Either way the
  // error is incompatibility, never a silent legacy fallback success.
  await assert.rejects(db.listCollections(), error =>
    error.code === "ENGINE_INCOMPATIBLE" || error.code === "BINARY_UNAVAILABLE");
  await db.close();
});

test("engine crash during a session write reports uncertain outcome", { skip: engineSkip }, async () => {
  const fake = join(directory, "crashing-engine.cjs");
  await writeFile(fake, `#!/usr/bin/env node
if (process.argv[2] === "--version") {
  console.log(JSON.stringify({ version: "1.4.0", projectFormatVersion: 2 }));
  process.exit(0);
}
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const frame = JSON.parse(line);
    if (frame.operation === "session.hello") {
      console.log(JSON.stringify({ id: frame.id, ok: true, session: { protocolVersion: 1, engineVersion: "1.4.0", projectFormatVersion: 2, maxRequestBytes: 65536, maxResponseBytes: 67108864 } }));
    } else if (frame.operation === "session.unlock") {
      console.log(JSON.stringify({ id: frame.id, ok: true }));
    } else {
      process.exit(3);
    }
  }
});
`, { mode: 0o755 });
  const path = join(directory, "crash.rizz");
  const db = new Rizzbase(path, "session test passphrase", { binaryPath: fake, session: true });
  await assert.rejects(db.createCollection("notes"), error => error.code === "SESSION_UNCERTAIN_WRITE");
  await db.close();
});
