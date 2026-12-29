import type { ModuleMode, ModuleState, ModuleStatus } from "./types.js";
import { errorCode } from "./util.js";

export class ModuleSupervisor {
  #state: ModuleState;
  #reason?: string;
  #failures = 0;
  #openedAt?: number;
  #total = 0;
  #errors = 0;

  constructor(
    readonly module: ModuleStatus["module"],
    public mode: ModuleMode,
    private readonly opts: { circuitAfter?: number; cooldownMs?: number; healthy?: boolean; reason?: string } = {},
  ) {
    this.#state = mode === "off" ? "off" : opts.healthy === false ? "blocked" : mode;
    this.#reason = opts.reason;
  }

  get state(): ModuleState {
    return this.#state;
  }

  get reason(): string | undefined {
    return this.#reason;
  }

  get total(): number {
    return this.#total;
  }

  get errors(): number {
    return this.#errors;
  }

  circuitOpen(now = Date.now()): boolean {
    return this.#openedAt !== undefined && now - this.#openedAt < (this.opts.cooldownMs ?? 60_000);
  }

  effectiveMode(now = Date.now()): ModuleMode {
    if (this.mode === "off") return "off";
    if (this.circuitOpen(now) || this.#state === "blocked" || this.#state === "error") return "off";
    return this.mode;
  }

  canMutate(now = Date.now()): boolean {
    return this.effectiveMode(now) === "enforce";
  }

  setState(state: ModuleState, reason?: string): void {
    this.#state = state;
    this.#reason = reason;
  }

  /** Immediate, non-reversible stop used when consent is revoked in an active runtime. */
  forceOff(reason?: string): void {
    this.mode = "off";
    this.#state = "off";
    this.#reason = reason;
  }

  async run<T>(fn: () => Promise<T> | T): Promise<T | undefined> {
    if (this.mode === "off") return undefined;
    this.#total++;
    try {
      return await fn();
    } catch (error) {
      this.#errors++;
      this.#failures++;
      if (this.#failures >= (this.opts.circuitAfter ?? 3)) {
        this.#openedAt = Date.now();
        this.#state = "error";
        this.#reason = `circuit_open:${errorCode(error)}`;
      }
      return undefined;
    }
  }

  succeed(): void {
    this.#failures = 0;
    this.#openedAt = undefined;
    if (this.#state === "error") this.#state = this.mode;
  }

  status(now = Date.now()): ModuleStatus {
    return {
      module: this.module,
      mode: this.mode,
      state: this.mode === "off" ? "off" : this.circuitOpen(now) ? "error" : this.#state,
      reason: this.#reason,
      failures: this.#failures,
      circuitOpen: this.circuitOpen(now),
    };
  }
}
