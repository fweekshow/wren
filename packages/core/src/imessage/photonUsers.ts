import { config } from "@/config/config.js";
import { canonicalizeSenderId } from "@/messaging/utils/senderId.utils.js";
import { logger } from "@/utils/logger.js";

/**
 * Photon's free plan routes each person through a number from a shared pool.
 * Registering them returns that number; Photon answers the same user when
 * they're already registered, so this is safe to call on every Connect.
 */

const SPECTRUM_API = "https://spectrum.photon.codes";
const cache = new Map<string, string>();

type CreateUserResponse = {
  succeed?: boolean;
  data?: { assignedPhoneNumber?: string | null };
};

export async function imessageLineFor(
  senderId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const phone = canonicalizeSenderId(senderId);
  if (!phone.startsWith("+")) return null;
  const known = cache.get(phone);
  if (known) return known;

  const { projectId, projectSecret } = config.spectrum;
  if (!projectId || !projectSecret) return null;

  try {
    const res = await fetchImpl(`${SPECTRUM_API}/projects/${projectId}/users/`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${projectId}:${projectSecret}`).toString("base64")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ type: "shared", phoneNumber: phone }),
      signal: AbortSignal.timeout(8_000),
    });
    const body = (await res.json().catch(() => null)) as CreateUserResponse | null;
    const line = body?.data?.assignedPhoneNumber?.trim();
    if (!res.ok || !line) {
      logger.warn({ status: res.status }, "[photon] no shared iMessage line for user");
      return null;
    }
    cache.set(phone, line);
    return line;
  } catch (err) {
    logger.warn({ err }, "[photon] shared iMessage line lookup failed");
    return null;
  }
}

export function resetImessageLineCache(): void {
  cache.clear();
}
