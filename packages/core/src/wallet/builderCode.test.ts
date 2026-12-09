import { afterEach, describe, expect, it } from "vitest";

import { builderCodeSuffix, withBuilderCode } from "./builderCode.js";

describe("builderCodeSuffix", () => {
  it("matches Base's worked example", () => {
    expect(builderCodeSuffix(["bc_b7k3p9da"])).toBe(
      "0x62635f62376b33703964610b0080218021802180218021802180218021",
    );
  });

  it("encodes Wren's code", () => {
    expect(builderCodeSuffix(["bc_8leuywh2"])).toBe(
      "0x62635f386c6575797768320b0080218021802180218021802180218021",
    );
  });

  it("matches the baseapp example", () => {
    expect(builderCodeSuffix(["baseapp"])).toBe("0x626173656170700700" + "80218021802180218021802180218021");
  });
});

describe("withBuilderCode", () => {
  const saved = process.env.WREN_BUILDER_CODE;
  afterEach(() => {
    if (saved === undefined) delete process.env.WREN_BUILDER_CODE;
    else process.env.WREN_BUILDER_CODE = saved;
  });

  it("appends Wren's code to calldata once", () => {
    delete process.env.WREN_BUILDER_CODE;
    const once = withBuilderCode("0xa9059cbb");
    expect(once).toBe("0xa9059cbb62635f386c6575797768320b0080218021802180218021802180218021");
    expect(withBuilderCode(once)).toBe(once);
  });

  it("tags empty calldata", () => {
    delete process.env.WREN_BUILDER_CODE;
    expect(withBuilderCode(undefined)).toBe("0x62635f386c6575797768320b0080218021802180218021802180218021");
  });

  it("is off when WREN_BUILDER_CODE is empty", () => {
    process.env.WREN_BUILDER_CODE = "";
    expect(withBuilderCode("0xabcd")).toBe("0xabcd");
  });
});
