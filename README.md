# Rizzbase for Node

**Build your backend. Own your database.**

The database that never phones home.

Your database. Your device. Your keys.

Offline business apps die from backend rent and bad network before revenue. Rizzbase for Node gives pharmacy, point of sale, clinic, school and field applications one encrypted local file that keeps working when network fails.

Local encrypted Projects, Collections and Documents for Node.js 20 or newer.
Lobby and Yap remain supported aliases.

```sh
npm install rizzbase
```

```ts
import { Rizzbase } from "rizzbase";

const db = new Rizzbase("./my-project.rizz", getPassphrasePrivately());
await db.open();

const collection = await db.createCollection("general");
await db.createDocument(collection.id, "welcome", { message: "hello" });
const found = await db.queryCollection(collection.id)
  .where("message", "==", "hello")
  .orderBy("message", "asc")
  .limit(10)
  .exec();

await db.export("./backup.json");
const restored = new Rizzbase("./restored.rizz", getPassphrasePrivately());
await restored.importBackup("./backup.json");
```

Install the Go engine separately, or explicitly call `installEngine()` with no
version to resolve the latest stable engine release. The helper downloads only
on that call, verifies the exact release checksum, installs atomically, and
returns the path without executing it. Relational and time series methods
require engine v1.4.0 or newer. Applications that pinned engine v1.3.0 must
upgrade the pin. Then provide the engine using
the `binaryPath` option, `RIZZBASE_BINARY`, or `PATH` (in that order).
The SDK never downloads an engine automatically. It checks the engine version and project format before use. A new Project is created with
`await db.create("Project name")`; `open()` opens an existing Project.

## Business engine: schemas, joins, aggregates, time series

Version 1.4 adds relational discipline and encrypted time series inside the
same one encrypted file. A schema can declare required fields, unique
fields, foreign keys with restrict delete, and named relations. Violations
are refused with `RizzbaseError` code `CONSTRAINT_VIOLATION` and nothing is
written.

```js
const products = await db.createCollection("products");
const customers = await db.createCollection("customers");
const sales = await db.createCollection("sales");

await db.setRelationalSchema({
  lobbyId: products.id,
  required: ["sku", "name", "price", "stock"],
  unique: ["sku"],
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
  ],
});

// Every receipt with its customer, in one call. Use type "left" to keep
// rows whose relation is missing.
const receipts = await db.joinYaps({ relation: "saleCustomer", type: "inner" });

// Daily revenue, grouped inside the encrypted file.
const dailyRevenue = await db.aggregateYaps(sales.id, {
  aggregate: "sum",
  field: "total",
  groupBy: "day",
});

// Stock movement as an encrypted time series in the same file.
const stock = await db.createTimeSeries("stock movements");
await db.appendTimeSeriesPoints(stock.id, [
  { series: "PARA-500", metric: "stock", timestamp: new Date(), value: 37 },
]);
const history = await db.queryTimeSeries(stock.id, {
  series: "PARA-500",
  from: "2026-12-30T00:00:00Z",
  to: "2026-12-31T23:59:59Z",
  order: "asc",
});
```

The full method set is `setRelationalSchema`, `getRelationalSchema`,
`listRelationalSchemas`, `deleteRelationalSchema`, `aggregateYaps`,
`joinYaps`, `createTimeSeries`, `listTimeSeries`, `deleteTimeSeries`,
`appendTimeSeriesPoints`, `queryTimeSeries`, `latestTimeSeries`,
`aggregateTimeSeries`, `downsampleTimeSeries` and `pruneTimeSeries`.

A runnable pharmacy point of sale proof with fake records lives in
`examples/pharmacy-pos.cjs`. It builds products, customers and receipts in
one encrypted file, joins receipts to customers, groups daily revenue,
tracks stock as a time series, reopens the file, refuses a wrong
passphrase, and checks that raw file bytes expose no record text:

```sh
npm install
npm run build
RIZZBASE_BINARY=/path/to/rizzbase node examples/pharmacy-pos.cjs
```

### Honest limits

- Relational and time series methods require engine v1.4.0 or newer.
  Calling `installEngine()` with no version resolves the latest stable
  release. A pinned v1.3.0 engine cannot serve these methods.
- Constraint checks, joins and aggregates decrypt and scan collections in
  memory. There is no SQL parser, server query planner, cascade delete or
  composite unique key.
- Time series queries decrypt and scan the collection, and time series
  writes rewrite the project file like every Rizzbase mutation.
- The V1 file limit of 64 MiB still applies.
- By default Node spawns the engine process for each operation, so every
  call pays process startup, passphrase derivation and project decode.
  Session mode below removes that repeated cost.

## Session mode: unlock once, work fast

Offline business apps die from backend rent and bad network before
revenue. Session mode is for the application that must keep selling
through both: one resident engine process, unlocked once, serving many
operations for one project.

```js
const db = new Rizzbase(path, passphrase, { session: true });
await db.create("Pharmacy");
// Many operations, one unlock.
await db.close();
```

What changes and what does not:

- Reads, queries, joins, aggregates and time series reads serve from
  the resident decrypted project after a snapshot stamp check, so an
  external write is picked up on the next operation.
- Writes apply to the resident project and publish durably before they
  return, sealed with the unlock key and a fresh random nonce. Format
  and crypto envelope are unchanged, and PBKDF2 stays at 600,000 rounds
  at unlock.
- Requests run one at a time for one project. The passphrase travels
  only through the pipe at unlock, never in arguments, environment or
  logs. There is no network listener.
- Idle timeout defaults to five minutes and is configurable with
  `session: { idleTimeoutMs }`. On expiry the engine clears key
  material and exits; the next call raises `SESSION_EXPIRED` until
  `close()` is called and the instance is used again. Nothing reopens
  silently.
- A crash during a write raises `SESSION_UNCERTAIN_WRITE`. Reopen and
  read current state before retrying. Writes are never replayed.
- Session mode is explicit opt in and needs an engine with the session
  command. An older engine raises `ENGINE_INCOMPATIBLE`; there is no
  silent fallback. Force the old transport with `transport: "legacy"`.
- A resident unlocked session raises the value of a compromised
  application process. Close it when work ends.

Measured on a shared Linux virtual machine with fake pharmacy records,
1,000 receipts in a 1.06 MB file, 20 samples per read and 10 per write:
get one record p50 fell from 206 ms to 0.16 ms, query page of 100 from
210 ms to 1.56 ms, receipt join from 417 ms to 5.96 ms, daily revenue
aggregate from 215 ms to 5.22 ms, and update one from 289 ms to
5.80 ms. Unlock itself still pays full passphrase derivation once.
Scans still scan resident collections, writes still rewrite the V1
file, and plain SQLite still wins many plain local query shapes. The
win is felt speed after unlock, with encryption and custody included.

Run the pharmacy proof in session mode:

```sh
RIZZBASE_BINARY=/path/to/rizzbase RIZZBASE_SESSION=1 node examples/pharmacy-pos.cjs
```

Choose Rizzbase for Node when one device must keep selling, treating,
teaching or recording through bad network, records must stay private and
backend rent would arrive before revenue. Choose SQLite for mature SQL.
Choose Firebase or Supabase for hosted realtime collaboration. Rizzbase
wins the offline custody wedge, not every database job.

## Mini Cloud

Cloud mode moves the encrypted Project file between this machine and the
Rizzbase Mini Cloud. The work itself never changes: pull the file, open it
with the local engine as usual, push it back. The server only ever holds
ciphertext, and every push carries the version the work started from, so a
stale copy can never overwrite fresh work.

```js
const { RizzbaseCloud } = require("rizzbase");

process.env.RIZZBASE_CLOUD_API_KEY = "rzb_..."; // or pass { apiKey }
const cloud = new RizzbaseCloud();

const project = await cloud.createProject("Field Notes");
let version = await cloud.push(project.id, "field-notes.rizz", 1);

version = await cloud.pull(project.id, "field-notes.rizz"); // later, or elsewhere
// ... work locally with new Rizzbase("field-notes.rizz", passphrase) ...
version = await cloud.push(project.id, "field-notes.rizz", version);
```

A push that starts from an old version throws `RizzbaseError` with code
`VERSION_CONFLICT` and writes nothing; pull again and push from the fresh
version. Server errors surface with the API code itself, such as
`PROJECT_LIMIT_REACHED` or `INVALID_API_KEY`. Use `cloud.sync(projectId, path, work)` for pull, local work, and push in
one helper. On conflict it saves your changed copy aside, pulls the fresh
copy, and throws `VERSION_CONFLICT` with `conflictPath` in `error.context`.
Keys are managed with `cloud.listKeys()`, `cloud.createKey(name)`, and
`cloud.revokeKey(keyId)`; a created key shows its plain value once, on the
returned object, and never again. `cloud.usage()` reads account usage.
Cloud keys are account keys, not project scoped keys, so keep them server
side. Real time sync moves encrypted change packs with
`cloud.pushPack(projectId, pack, expectedVersion, deviceId)`,
`cloud.listPacks(projectId, sinceVersion)`, and
`cloud.pullPack(projectId, packId)`. The caller seals each pack first, and a
stale pack throws `VERSION_CONFLICT` without being stored. See the Supabase
auth bridge guide in `docs/supabase-auth-bridge.md`.

Indexes are managed with `createIndex(name, fieldPath)`, `listIndexes()`,
and `dropIndex(name)`. They are stored in an encrypted sidecar, and queries
use a usable index automatically with scan fallback.

For the full API reference, query semantics, decrypted-backup safety, security
guidance and V1 limits, see the
[SDK guide](https://github.com/Rizzbase/Rizzbase/blob/main/docs/node-sdk.md). JSON
backups contain plaintext Project data: store them securely and never commit
them. Get private passphrases from your own secure input flow; never commit or
log them. This is a local file library, not a cloud or realtime database.  ---  [Website](https://www.rizzbase.tech) · [SDKs](https://www.rizzbase.tech/sdks/) · [Tools](https://www.rizzbase.tech/tools/) · [Electron store guide](https://www.rizzbase.tech/electron-store/)
