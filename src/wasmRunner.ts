/** Default linear-memory cap: 16 MiB. Audio and DSP mods use 4 MiB. */
export const WASM_MAX_MEMORY_PAGES = 256;
export const WASM_AUDIO_MAX_MEMORY_PAGES = 64;
const PAGE_BYTES = 65536;

export interface WasmModExports {
  memory: WebAssembly.Memory;
  _initialize?: () => void;
  osfs_mod_abi_version: () => number;
  osfs_mod_init: (sampleRateHz: number, numInputs: number, numOutputs: number) => number;
  osfs_mod_reset: () => void;
  osfs_mod_input_ptr: () => number;
  osfs_mod_output_ptr: () => number;
  osfs_mod_step: (dtSec: number) => number;
}

export interface RunnerEvent {
  kind: "budget" | "disabled" | "trap" | "status" | "bounds" | "nonfinite"
  elapsedMs: number
  strikes: number
  index?: number
  status?: number
}
export interface WasmModRunnerOptions {
  onRunnerEvent?: (event: RunnerEvent) => void;
  maxMemoryPages?: number;
  frameBudgetMs?: number;
  budgetStrikes?: number;
  sampleRateHz?: number;
  numInputs?: number;
  numOutputs?: number;
  now?: () => number;
  onDiagnostic?: (message: string) => void;
}

export interface WasmModRunner {
  readonly abiVersion: number;
  readonly disabled: boolean;
  reset(): void;
  step(dtSec: number, inputs: ArrayLike<number>): number[];
}

const text = new TextDecoder();

function readLeb(bytes: Uint8Array, offset: number): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  let next = offset;
  for (;;) {
    if (shift >= 35) throw new Error("Invalid WASM integer length.");
    const byte = bytes[next];
    if (byte === undefined) throw new Error("The WASM module ended inside an integer.");
    next += 1;
    value += (byte & 0x7f) * (2 ** shift);
    if ((byte & 0x80) === 0) return { value, next };
    shift += 7;
  }
}

function sections(bytes: Uint8Array): { id: number; body: Uint8Array }[] {
  if (bytes.length < 8 || text.decode(bytes.slice(0, 4)) !== "\0asm") throw new Error("Not a WebAssembly module.");
  const found: { id: number; body: Uint8Array }[] = [];
  let offset = 8;
  while (offset < bytes.length) {
    const id = bytes[offset]!;
    const size = readLeb(bytes, offset + 1);
    const start = size.next;
    const end = start + size.value;
    if (end > bytes.length) throw new Error("WASM section exceeds the module length.");
    found.push({ id, body: bytes.slice(start, end) });
    offset = end;
  }
  return found;
}

/** Reject host imports and a linear memory with no cap or a cap above the limit. */
export function assertWasmSandbox(bytes: Uint8Array, maxMemoryPages = WASM_MAX_MEMORY_PAGES): void {
  let pages = 0;
  for (const section of sections(bytes)) {
    if (section.id === 2) {
      const count = readLeb(section.body, 0);
      if (count.value > 0) throw new Error("WASM mods cannot import host functions.");
    }
    if (section.id === 5) {
      const count = readLeb(section.body, 0);
      let cursor = count.next;
      for (let index = 0; index < count.value; index += 1) {
        const flags = section.body[cursor];
        if (flags === undefined) throw new Error("The WASM memory section is truncated.");
        cursor += 1;
        const minimum = readLeb(section.body, cursor);
        cursor = minimum.next;
        const hasMaximum = (flags & 0x01) !== 0;
        if (!hasMaximum) throw new Error("WASM mods must declare a maximum memory size.");
        const maximum = readLeb(section.body, cursor);
        cursor = maximum.next;
        pages += maximum.value;
        if (pages > maxMemoryPages) {
          throw new Error(`WASM memory of ${pages} pages exceeds the ${maxMemoryPages}-page limit (${maxMemoryPages * PAGE_BYTES} bytes).`);
        }
      }
    }
  }
}

/**
 * Instantiates a mod with an empty import object. The guest only sees its own linear memory.
 * Throw on invalid data, traps or disablement so the host never applies an invalid command.
 */
export async function createWasmModRunner(bytes: Uint8Array, options: WasmModRunnerOptions = {}): Promise<WasmModRunner> {
  const maxMemoryPages = options.maxMemoryPages ?? WASM_MAX_MEMORY_PAGES;
  assertWasmSandbox(bytes, maxMemoryPages);
  const instantiated = await WebAssembly.instantiate(bytes, { env: {} }) as unknown as WebAssembly.WebAssemblyInstantiatedSource;
  const exports = instantiated.instance.exports as unknown as Partial<WasmModExports>;
  const required = ["memory", "osfs_mod_abi_version", "osfs_mod_init", "osfs_mod_reset", "osfs_mod_input_ptr", "osfs_mod_output_ptr", "osfs_mod_step"] as const;
  for (const name of required) {
    if (exports[name] === undefined) throw new Error(`WASM mod is missing export ${name}.`);
  }
  let wasm = exports as WasmModExports;
  wasm._initialize?.();
  const abiVersion = wasm.osfs_mod_abi_version();
  if (abiVersion !== 1) throw new Error(`WASM mod ABI version ${abiVersion} is not supported.`);
  const budgetMs = options.frameBudgetMs ?? 2;
  const strikes = options.budgetStrikes ?? 3;
  // Older callers omit the guest layout. A declared zero-length input
  // buffer is distinct from an unspecified one, which accepts dynamic input.
  const sampleRateHz = "sampleRateHz" in options ? options.sampleRateHz ?? 0 : 0;
  const numInputs = "numInputs" in options ? options.numInputs : undefined;
  const numOutputs = "numOutputs" in options ? options.numOutputs : undefined;
  const validCount = (n: unknown): n is number | undefined =>
    n === undefined || (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff);
  if (!Number.isFinite(budgetMs) || budgetMs <= 0 || !Number.isInteger(strikes) || strikes < 1 ||
      typeof sampleRateHz !== "number" || !Number.isFinite(sampleRateHz) || sampleRateHz < 0 ||
      !validCount(numInputs) || !validCount(numOutputs)) {
    throw new Error("Invalid WASM runner limits");
  }
  const init = () => {
    const status = wasm.osfs_mod_init(sampleRateHz, numInputs ?? 0, numOutputs ?? 0);
    if (status !== 0) throw new Error(`osfs_mod_init returned ${status}.`);
  };
  const now = options.now ?? (() => performance.now());
  let overBudget = 0;
  let disabled = false;
  const runner: WasmModRunner = {
    get abiVersion() { return abiVersion; },
    get disabled() { return disabled; },
    reset() {
      // A disabled guest can have partially updated state. Recreate it from
      // the compiled module before the new session uses any of its memory.
      if (disabled) {
        wasm = new WebAssembly.Instance(instantiated.module, {}).exports as unknown as WasmModExports;
        wasm._initialize?.();
        init();
      }
      wasm.osfs_mod_reset();
      disabled = false;
      overBudget = 0;
    },
    step(dtSec, inputs) {
      const count = numOutputs ?? Math.max(inputs.length, 1);
      if (disabled) throw new Error("WASM runner disabled");
      if (numInputs !== undefined && inputs.length !== numInputs) throw new Error("WASM input count mismatch");
      if (!Number.isFinite(dtSec) || dtSec <= 0) throw new Error("Invalid WASM timestep");
      const inputPtr = wasm.osfs_mod_input_ptr();
      const outputPtr = wasm.osfs_mod_output_ptr();
      const memory = new Float64Array(wasm.memory.buffer);
      const endIn = inputPtr + inputs.length * 8, endOut = outputPtr + count * 8;
      if (inputPtr < 0 || outputPtr < 0 || (inputPtr | outputPtr) & 7 ||
          Math.max(endIn, endOut) > memory.byteLength ||
          (inputs.length && count && inputPtr < endOut && outputPtr < endIn)) {
        options.onRunnerEvent?.({ kind: "bounds", elapsedMs: 0, strikes: overBudget });
        throw new Error("Invalid WASM buffer range");
      }
      for (let i = 0; i < inputs.length; ++i) {
        const value = inputs[i]!;
        if (!Number.isFinite(value)) throw new Error(`Non-finite WASM input ${i}`);
        memory[inputPtr / 8 + i] = value;
      }
      const started = now();
      let code: number;
      try { code = wasm.osfs_mod_step(dtSec); }
      catch (error) {
        options.onRunnerEvent?.({ kind: "trap", elapsedMs: now() - started, strikes: overBudget });
        throw error;
      }
      const elapsed = now() - started;
      if (code !== 0) {
        options.onRunnerEvent?.({ kind: "status", elapsedMs: elapsed, status: code, strikes: overBudget });
        throw new Error(`osfs_mod_step returned ${code}`);
      }
      if (elapsed > budgetMs) {
        overBudget += 1;
        options.onRunnerEvent?.({ kind: "budget", elapsedMs: elapsed, strikes: overBudget });
        if (overBudget >= strikes) {
          disabled = true;
          options.onRunnerEvent?.({ kind: "disabled", elapsedMs: elapsed, strikes: overBudget });
          options.onDiagnostic?.(`Disabled a WASM mod after it exceeded ${budgetMs} ms ${strikes} times.`);
          throw new Error("WASM runner disabled after repeated frame budget overruns");
        }
      } else overBudget = 0;
      const output = new Float64Array(wasm.memory.buffer);
      return Array.from({ length: count }, (_, index) => {
        const value = output[outputPtr / 8 + index]!;
        if (!Number.isFinite(value)) {
          options.onRunnerEvent?.({ kind: "nonfinite", elapsedMs: elapsed, strikes: overBudget, index });
          throw new Error(`Non-finite WASM output ${index}`);
        }
        return value;
      });
    },
  };
  init();
  return runner;
}
