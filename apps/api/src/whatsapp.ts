import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { providerFetch, readCapped, type ChannelAdapter, type Incoming } from "./channels.js";

// PLT-027. WhatsApp Business Cloud API: webhooks signed with the app secret over the exact bytes, media
// fetched in two steps (id -> short-lived URL -> bytes), both with the access token.

export interface WhatsAppConfig {
  appSecret: string; verifyToken: string; accessToken: string; phoneNumberId: string; apiVersion?: string;
  /** Tests only: local fakes. Never read from the environment. */
  apiUrl?: string; mediaOrigin?: string;
}

const digest = (text: string) => createHash("sha256").update(text).digest();

interface WhatsAppMessage {
  from?: string; id?: string; type?: string; group_id?: string; text?: { body?: string };
  image?: { id?: string; caption?: string };
  document?: { id?: string; caption?: string; filename?: string };
}

export function whatsappAdapter({ appSecret, verifyToken, accessToken, phoneNumberId, apiVersion = "v27.0",
  apiUrl = "https://graph.facebook.com", mediaOrigin = "https://lookaside.fbsbx.com" }: WhatsAppConfig): ChannelAdapter {
  const authorization = { Authorization: `Bearer ${accessToken}` };
  const expectedToken = digest(verifyToken);

  return {
    channel: "WHATSAPP",
    // Meta documents payloads of up to 3 MB.
    bodyLimit: 3 * 1024 * 1024,
    authentic(headers, raw) {
      const given = Buffer.from(String(headers["x-hub-signature-256"] ?? ""));
      const expected = Buffer.from(`sha256=${createHmac("sha256", appSecret).update(raw).digest("hex")}`);
      return given.length === expected.length && timingSafeEqual(given, expected);
    },
    challenge(query) {
      return query["hub.mode"] === "subscribe" && timingSafeEqual(digest(String(query["hub.verify_token"] ?? "")), expectedToken)
        ? String(query["hub.challenge"] ?? "") : undefined;
    },

    parse(body): Incoming[] {
      const found: Incoming[] = [];
      const entries = (body as { entry?: Array<{ changes?: Array<{ value?: {
        metadata?: { phone_number_id?: string }; messages?: WhatsAppMessage[] } }> }> } | null)?.entry;
      for (const change of (Array.isArray(entries) ? entries : []).flatMap((entry) => entry?.changes ?? [])) {
        // Statuses carry no messages; another number of the same app is not this one.
        if (change.value?.metadata?.phone_number_id !== phoneNumberId) continue;
        for (const message of change.value.messages ?? []) {
          if (!/^\d{5,20}$/.test(message.from ?? "") || !message.id) continue;
          const media = message.type === "image" ? message.image : message.type === "document" ? message.document : undefined;
          found.push({
            messageId: String(message.id), sender: message.from!, group: message.group_id !== undefined,
            text: String(message.text?.body ?? media?.caption ?? ""),
            file: media?.id ? { id: String(media.id), image: message.type === "image",
              name: String(message.document?.filename ?? (message.type === "image" ? "foto" : "archivo")) } : undefined
          });
        }
      }
      return found;
    },

    async send(to, text) {
      const response = await providerFetch(`${apiUrl}/${apiVersion}/${phoneNumberId}/messages`, {
        method: "POST", headers: { ...authorization, "Content-Type": "application/json" },
        body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to, type: "text",
          text: { preview_url: false, body: text } })
      });
      await response.body?.cancel();
    },

    async download(file, maxBytes) {
      if (!/^\d+$/.test(file.id)) throw new Error("CHANNEL_FILE_UNAVAILABLE");
      const found = await (await providerFetch(`${apiUrl}/${apiVersion}/${file.id}?phone_number_id=${encodeURIComponent(phoneNumberId)}`,
        { headers: authorization })).json() as { url?: string; file_size?: number | string };
      const url = URL.canParse(found.url ?? "") ? new URL(found.url!) : undefined;
      // The token travels with this request: only to Meta's media host.
      if (url?.origin !== mediaOrigin || Number(found.file_size ?? 0) > maxBytes) throw new Error("CHANNEL_FILE_UNAVAILABLE");
      return readCapped(await providerFetch(url.href, { headers: authorization }, 30_000), maxBytes);
    }
  };
}
