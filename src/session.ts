import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { RizzbaseError, type ErrorCode } from "./errors.js";

const MAX_OUTPUT = 64 << 20;
const ERROR_CODES: string[] = [
  "INVALID_ARGUMENT", "AUTHENTICATION_FAILED", "INVALID_FORMAT", "PROJECT_BUSY",
  "LOBBY_NOT_FOUND", "LOBBY_EXISTS", "YAP_NOT_FOUND", "YAP_EXISTS", "INDEX_NOT_FOUND",
  "INDEX_EXISTS", "INDEX_LIMIT", "RELATIONAL_SCHEMA_NOT_FOUND", "CONSTRAINT_VIOLATION",
  "FILE_NOT_FOUND", "FILE_EXISTS", "PERMISSION_DENIED", "INVALID_BACKUP",
  "INVALID_CURSOR", "ENGINE_ERROR", "SYNC_NOT_ENABLED",
  "SYNC_IDENTITY_UNAVAILABLE", "SYNC_ALREADY_ENABLED", "SYNC_CONFLICT",
  "SYNC_CONFLICT_NOT_FOUND", "SYNC_INVALID_STATE", "SYNC_HISTORY_LIMIT",
  "SYNC_UNSUPPORTED_KEY", "SYNC_STALE_MEMBERSHIP", "SYNC_NOT_MEMBER",
  "SYNC_PERMISSION_DENIED", "SYNC_INVALID_MEMBERSHIP", "SYNC_INVALID_SIGNATURE",
  "SYNC_INVALID_OPERATION", "SYNC_OPERATION_COLLISION", "SYNC_MERGE_LIMIT",
  "SYNC_INVALID_TRANSITION", "SYNC_INVALID_CHECKPOINT", "SYNC_INVALID_VALUE",
  "SESSION_NOT_UNLOCKED", "SESSION_ALREADY_UNLOCKED", "SESSION_PROJECT_MISMATCH",
  "SESSION_PROTOCOL_ERROR", "SESSION_FRAME_TOO_LARGE", "SESSION_SNAPSHOT_CHANGED",
  "SESSION_CLOSED",
];

interface Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: RizzbaseError) => void;
  isWrite: boolean;
  timer: NodeJS.Timeout;
}

/**
 * One resident engine child for one project. Unlock happens once through
 * the pipe. The passphrase never appears in arguments, environment or
 * logs. A crash during a write reports an uncertain outcome and never
 * retries. Idle expiry surfaces as SESSION_EXPIRED; call close() then
 * use the instance again to start a fresh session explicitly.
 */
export class EngineSession {
  #child: ChildProcessWithoutNullStreams | undefined;
  #buffer = "";
  #nextId = 1;
  #pending = new Map<number, Pending>();
  #unlocked = false;
  #dead = false;
  #expired = false;
  #starting: Promise<void> | undefined;

  constructor(
    private readonly binary: string,
    private readonly path: string,
    private readonly passphrase: string,
    private readonly idleTimeoutMs: number,
    private readonly timeoutMs: number,
  ) {}

  async call(operation: string, fields: object, isWrite: boolean): Promise<Record<string, unknown>> {
    if (this.#expired) {
      throw new RizzbaseError(
        "Session expired after idle timeout. Call close() then use the instance again to unlock a fresh session.",
        "SESSION_EXPIRED",
      );
    }
    await this.#ensureStarted(operation === "create" || operation === "create.paged");
    const payload: Record<string, unknown> = { operation, ...fields };
    if (operation === "create" || operation === "create.paged") {
      payload.path = this.path;
      payload.passphrase = this.passphrase;
    }
    return this.#send(payload, isWrite);
  }

  async close(): Promise<void> {
    const child = this.#child;
    this.#expired = false;
    this.#unlocked = false;
    this.#dead = false;
    this.#starting = undefined;
    this.#child = undefined;
    if (!child || child.exitCode !== null) return;
    try {
      await Promise.race([
        this.#sendRaw(child, { operation: "session.close" }, false),
        new Promise(resolve => setTimeout(resolve, 2000)),
      ]);
    } catch { /* terminate below */ }
    if (child.exitCode === null) child.kill();
  }

  async #ensureStarted(allowCreate: boolean): Promise<void> {
    if (this.#child && !this.#dead) {
      if (!this.#unlocked && !allowCreate) await this.#unlock();
      return;
    }
    if (this.#dead && this.#unlocked) {
      this.#expired = true;
      throw new RizzbaseError(
        "Session ended. Call close() then use the instance again to unlock a fresh session.",
        "SESSION_EXPIRED",
      );
    }
    this.#starting ??= this.#start(allowCreate);
    try {
      await this.#starting;
    } finally {
      this.#starting = undefined;
    }
  }

  async #start(allowCreate: boolean): Promise<void> {
    this.#dead = false;
    this.#buffer = "";
    const child = spawn(this.binary, ["session"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.#child = child;
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.#onData(chunk));
    child.stdin.on("error", () => { /* close handler reports */ });
    child.on("error", () => this.#onExit(true));
    child.on("close", () => this.#onExit(false));
    let hello: Record<string, unknown>;
    try {
      hello = await this.#sendRaw(child, { operation: "session.hello" }, false);
    } catch {
      child.kill();
      this.#dead = true;
      throw new RizzbaseError(
        "Engine does not support session mode. Upgrade the engine or remove the session option. No fallback was used.",
        "ENGINE_INCOMPATIBLE",
      );
    }
    const info = hello.session as Record<string, unknown> | undefined;
    if (!info || info.protocolVersion !== 1) {
      child.kill();
      this.#dead = true;
      throw new RizzbaseError(
        "Engine session protocol is incompatible. No fallback was used.",
        "ENGINE_INCOMPATIBLE",
      );
    }
    if (!allowCreate) await this.#unlock();
  }

  async #unlock(): Promise<void> {
    await this.#send({
      operation: "session.unlock",
      path: this.path,
      passphrase: this.passphrase,
      idleTimeoutMs: this.idleTimeoutMs,
    }, false);
    this.#unlocked = true;
  }

  #send(payload: Record<string, unknown>, isWrite: boolean): Promise<Record<string, unknown>> {
    if (!this.#child || this.#dead) {
      return Promise.reject(new RizzbaseError("Session is closed.", "SESSION_CLOSED"));
    }
    return this.#sendRaw(this.#child, payload, isWrite);
  }

  #sendRaw(child: ChildProcessWithoutNullStreams, payload: Record<string, unknown>, isWrite: boolean): Promise<Record<string, unknown>> {
    const id = this.#nextId++;
    const line = JSON.stringify({ id, ...payload }) + "\n";
    if (Buffer.byteLength(line) > 64 << 10) {
      return Promise.reject(new RizzbaseError("Engine requests cannot exceed 64 KiB.", "INVALID_ARGUMENT"));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        child.kill();
        reject(isWrite
          ? new RizzbaseError("Session write timed out; the outcome is uncertain. Reopen and read current state before retrying.", "SESSION_UNCERTAIN_WRITE")
          : new RizzbaseError("Engine request timed out.", "ENGINE_TIMEOUT"));
      }, this.timeoutMs);
      this.#pending.set(id, { resolve, reject, isWrite, timer });
      child.stdin.write(line, error => {
        if (error) {
          const pending = this.#pending.get(id);
          if (pending) {
            this.#pending.delete(id);
            clearTimeout(pending.timer);
            reject(isWrite
              ? new RizzbaseError("Session write could not be sent; the outcome is uncertain. Reopen and read current state before retrying.", "SESSION_UNCERTAIN_WRITE")
              : new RizzbaseError("Session is closed.", "SESSION_CLOSED"));
          }
        }
      });
    });
  }

  #onData(chunk: string): void {
    this.#buffer += chunk;
    if (this.#buffer.length > MAX_OUTPUT) {
      this.#child?.kill();
      return;
    }
    let index: number;
    while ((index = this.#buffer.indexOf("\n")) >= 0) {
      const line = this.#buffer.slice(0, index);
      this.#buffer = this.#buffer.slice(index + 1);
      if (!line.trim()) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const pending = this.#pending.get(Number(parsed.id));
      if (!pending) continue;
      this.#pending.delete(Number(parsed.id));
      clearTimeout(pending.timer);
      if (parsed.ok === false) {
        const code = ERROR_CODES.includes(String(parsed.errorCode))
          ? parsed.errorCode as ErrorCode : "ENGINE_ERROR";
        const context = parsed.errorContext && typeof parsed.errorContext === "object" && !Array.isArray(parsed.errorContext)
          ? parsed.errorContext as Record<string, unknown> : undefined;
        pending.reject(new RizzbaseError(
          typeof parsed.error === "string" ? parsed.error : "Engine operation failed.",
          code, undefined, context,
        ));
      } else {
        pending.resolve(parsed);
      }
    }
  }

  #onExit(spawnFailed: boolean): void {
    if (this.#dead) return;
    this.#dead = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(pending.isWrite
        ? new RizzbaseError("Engine session ended during a write; the outcome is uncertain. Reopen and read current state before retrying.", "SESSION_UNCERTAIN_WRITE")
        : new RizzbaseError(
            spawnFailed ? "Cannot start engine; check binaryPath, permissions and platform." : "Engine session ended.",
            spawnFailed ? "BINARY_UNAVAILABLE" : "SESSION_CLOSED",
          ));
    }
    this.#pending.clear();
  }
}
