# Changelog

## Unreleased

### Added

- Explicit opt in session mode: `new Rizzbase(path, passphrase, { session: true })`
  keeps one resident engine process, unlocks once, and serves reads,
  queries, joins, aggregates, time series and durable writes without
  repeated process startup, passphrase derivation or project decode.
  Idle expiry, clean close, uncertain write errors and forced legacy
  transport included. Requires an engine with the session command; no
  silent fallback for older engines.

## 1.4.0

One File Business Engine release.

### Added

- Relational schemas inside the encrypted project file:
  `setRelationalSchema`, `getRelationalSchema`, `listRelationalSchemas`
  and `deleteRelationalSchema`, with required fields, unique fields,
  foreign keys with restrict delete, and named relations.
- `joinYaps` for inner and left joins over named relations.
- `aggregateYaps` for count, sum, avg, min and max, with optional
  filters and group by field.
- Encrypted time series collections in the same file:
  `createTimeSeries`, `listTimeSeries`, `deleteTimeSeries`,
  `appendTimeSeriesPoints`, `queryTimeSeries`, `latestTimeSeries`,
  `aggregateTimeSeries`, `downsampleTimeSeries` and
  `pruneTimeSeries`.
- Typed options and results for the new methods, plus SDK error codes
  `RELATIONAL_SCHEMA_NOT_FOUND` and `CONSTRAINT_VIOLATION`.
- Runnable pharmacy point of sale proof in
  `examples/pharmacy-pos.cjs`, using fake records only.

### Changed

- Engine install defaults now point at the `Rizzbase/Rizzbase`
  repository.
- Retry policy treats the new reads as retry safe and never replays
  the new writes after a timeout.

### Honest limits

- The relational and time series methods need an engine built from
  current Rizzbase main source, or a newer engine release than the
  published v1.3.0 release, which predates those features. A normal
  v1.3.0 engine install cannot serve these methods yet.
- Constraint checks, joins, aggregates and time series queries
  decrypt and scan in memory. Writes rewrite the project file.
- The V1 file limit of 64 MiB still applies.
- Node still spawns the engine process for each operation. There is
  no session mode in this release.

## 1.3.0

- Previous published release: encrypted collections and documents,
  queries, indexes, batches, backup import and export, Doctor, paged
  projects, and Mini Cloud file movement.
