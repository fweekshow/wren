/**
 * Base Builder Codes (ERC-8021, schema 0): a suffix on transaction calldata
 * that credits onchain activity to Wren. Contracts ignore trailing calldata.
 * Layout: codes (ASCII, comma-joined) || codes length (1 byte) || schema id 0x00 || 16-byte marker.
 * https://docs.base.org/specifications/builder-codes/overview
 */

const ERC8021_MARKER = "80218021802180218021802180218021";

/** Wren's code from the Base dashboard. WREN_BUILDER_CODE overrides it; set it empty to turn attribution off. */
export const WREN_BUILDER_CODE = "bc_8leuywh2";

export function builderCodeSuffix(codes: string[]): `0x${string}` {
  const joined = codes.join(",");
  if (!joined || codes.some((c) => !c || c.includes(","))) throw new Error("invalid builder code");
  const ascii = Buffer.from(joined, "ascii");
  if (ascii.length > 255) throw new Error("builder codes too long");
  return `0x${ascii.toString("hex")}${ascii.length.toString(16).padStart(2, "0")}00${ERC8021_MARKER}`;
}

function activeCode(): string {
  const fromEnv = process.env.WREN_BUILDER_CODE;
  return (fromEnv === undefined ? WREN_BUILDER_CODE : fromEnv).trim();
}

/** Appends Wren's builder code to calldata, once. Plain transfers with no data get it too. */
export function withBuilderCode(data: string | undefined): `0x${string}` {
  const base = (data && data !== "0x" ? data : "0x") as `0x${string}`;
  const code = activeCode();
  if (!code) return base;
  if (base.toLowerCase().endsWith(ERC8021_MARKER)) return base;
  return `${base}${builderCodeSuffix([code]).slice(2)}` as `0x${string}`;
}
