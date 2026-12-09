import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/config/config.js", () => ({
  config: { spectrum: { projectId: "proj", projectSecret: "secret" } },
}));

import { imessageLineFor, resetImessageLineCache } from "./photonUsers.js";

const ok = (line: string | null, status = 200) =>
  vi.fn(async () =>
    new Response(JSON.stringify({ succeed: status < 300, data: { assignedPhoneNumber: line } }), { status }),
  ) as unknown as typeof fetch;

describe("imessageLineFor", () => {
  beforeEach(() => resetImessageLineCache());

  it("registers the person as a shared user and returns their pool number", async () => {
    const fetchImpl = ok("+14156057073");
    expect(await imessageLineFor("+18185306378", fetchImpl)).toBe("+14156057073");
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("https://spectrum.photon.codes/projects/proj/users/");
    expect(JSON.parse(init.body)).toEqual({ type: "shared", phoneNumber: "+18185306378" });
    expect(init.headers.authorization).toBe(`Basic ${Buffer.from("proj:secret").toString("base64")}`);
  });

  it("asks Photon once per person", async () => {
    const fetchImpl = ok("+14156057073");
    await imessageLineFor("+18185306378", fetchImpl);
    await imessageLineFor("+18185306378", fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("returns null when Photon has no number or fails", async () => {
    expect(await imessageLineFor("+18185306378", ok(null))).toBeNull();
    expect(await imessageLineFor("+18185306378", ok("+14156057073", 500))).toBeNull();
    const boom = vi.fn(async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    expect(await imessageLineFor("+18185306378", boom)).toBeNull();
  });

  it("skips handles that aren't phone numbers", async () => {
    const fetchImpl = ok("+14156057073");
    expect(await imessageLineFor("someone@example.com", fetchImpl)).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
