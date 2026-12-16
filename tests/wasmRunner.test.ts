import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { validateWasmDiagnostics } from "../src/schema";
import { assertWasmSandbox, createWasmModRunner } from "../src/wasmRunner";

function uleb(value: number): number[] {
  const bytes: number[] = [];
  let remaining = value;
  do {
    let byte = remaining & 0x7f;
    remaining = Math.floor(remaining / 128);
    if (remaining) byte |= 0x80;
    bytes.push(byte);
  } while (remaining);
  return bytes;
}

function section(id: number, payload: number[]): number[] {
  return [id, ...uleb(payload.length), ...payload];
}

function name(value: string): number[] {
  return [...uleb(value.length), ...[...value].map(character => character.charCodeAt(0))];
}

/** A guest that writes input[0] + dt into output[0], with memory capped at 16 pages. */
function sampleModule(): Uint8Array {
  const types = [
    4,
    0x60, 0, 1, 0x7f,
    0x60, 3, 0x7c, 0x7f, 0x7f, 1, 0x7f,
    0x60, 0, 0,
    0x60, 1, 0x7c, 1, 0x7f,
  ];
  const functions = [6, 0, 1, 2, 0, 0, 3];
  const memory = [1, 0x01, 1, 16];
  const exportEntry = (label: string, kind: number, index: number) => [...name(label), kind, ...uleb(index)];
  const exports = [
    7,
    ...exportEntry("memory", 0x02, 0),
    ...exportEntry("osfs_mod_abi_version", 0x00, 0),
    ...exportEntry("osfs_mod_init", 0x00, 1),
    ...exportEntry("osfs_mod_reset", 0x00, 2),
    ...exportEntry("osfs_mod_input_ptr", 0x00, 3),
    ...exportEntry("osfs_mod_output_ptr", 0x00, 4),
    ...exportEntry("osfs_mod_step", 0x00, 5),
  ];
  const body = (instructions: number[]) => {
    const bytes = [0x00, ...instructions, 0x0b];
    return [...uleb(bytes.length), ...bytes];
  };
  const code = [
    6,
    ...body([0x41, 0x01]),
    ...body([0x41, 0x00]),
    ...body([]),
    ...body([0x41, 0x00]),
    ...body([0x41, 0xc0, 0x00]),
    ...body([0x41, 0xc0, 0x00, 0x20, 0x00, 0x41, 0x00, 0x2b, 0x03, 0x00, 0xa0, 0x39, 0x03, 0x00, 0x41, 0x00]),
  ];
  return Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, types),
    ...section(3, functions),
    ...section(5, memory),
    ...section(7, exports),
    ...section(10, code),
  ]);
}

describe("sandboxed WASM runner", () => {
  it("accepts the documented manifest and resolves its sample fault and gear slots", () => {
    const html = readFileSync(new URL("../docs/wasm-interface.html", import.meta.url), "utf8");
    const example = html.match(/<code id="example-json">([\s\S]*?)<\/code>/)?.[1];
    expect(example).toBeDefined();
    const entry = JSON.parse(example!);
    validateWasmDiagnostics(entry);
    const frame = [8, 2.8, 1];
    const slot = (property: string) => frame[entry.writeProperties.indexOf(property)];
    const fault = entry.diagnostics.faults[0];
    expect(entry.readProperties).toHaveLength(5);
    expect(entry.writeProperties).toHaveLength(frame.length);
    expect(slot(entry.diagnostics.maskProperty)).toBe(2 ** fault.bit);
    expect(fault.details.map(slot)).toEqual([2.8]);
    expect(slot(entry.gearRequestProperty)).toBe(1);
  });

  it("runs the numeric ABI and disables a mod that misses its frame budget", async () => {
    const runner = await createWasmModRunner(sampleModule(), {
      frameBudgetMs: 1,
      budgetStrikes: 2,
      now: (() => {
        let calls = 0;
        return () => {
          calls += 1;
          return calls * 5;
        };
      })(),
    });
    expect(runner.abiVersion).toBe(1);
    expect(runner.step(0.5, [2])).toEqual([2.5]);
    expect(() => runner.step(0.5, [2])).toThrow(/disabled/);
    expect(runner.disabled).toBe(true);
    expect(() => runner.step(1, [9])).toThrow(/disabled/);
    runner.reset();
    expect(runner.disabled).toBe(false);
    expect(runner.step(.25, [1])).toEqual([1.25]);
    expect(() => runner.step(NaN, [1])).toThrow(/timestep/);
    expect(() => runner.step(.25, [Infinity])).toThrow(/input/);
  });

  it("distinguishes omitted guest counts from zero and rejects invalid ABI sizes and rates", async () => {
    for (const config of [
      { sampleRateHz: NaN }, { sampleRateHz: -1 }, { numInputs: 1.1 }, { numOutputs: 2 ** 32 },
    ]) {
      await expect(createWasmModRunner(sampleModule(), { frameBudgetMs: 2, ...config }))
        .rejects.toThrow(/runner limits/);
    }
    const layout = { numInputs: 0, numOutputs: 1 };
    const guest = await createWasmModRunner(sampleModule(), { frameBudgetMs: 2, ...layout });
    expect(guest.step(.25, [])).toEqual([.25]);
    expect(() => guest.step(.25, [1])).toThrow(/input count/);
  });

  it("rejects host imports and an uncapped or oversized memory", () => {
    const imported = Uint8Array.from([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      ...section(2, [1, ...name("env"), ...name("log"), 0x00, 0]),
    ]);
    expect(() => assertWasmSandbox(imported)).toThrow(/cannot import host functions/);
    const uncapped = Uint8Array.from([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      ...section(5, [1, 0x00, 1]),
    ]);
    expect(() => assertWasmSandbox(uncapped)).toThrow(/maximum memory/);
    const huge = Uint8Array.from([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      ...section(5, [1, 0x01, 1, ...uleb(512)]),
    ]);
    expect(() => assertWasmSandbox(huge)).toThrow(/exceeds the 256-page limit/);
  });
});
