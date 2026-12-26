import { timingSafeEqual, createHash } from "node:crypto";
import { providerFetch, readCapped, type ChannelAdapter, type Incoming } from "./channels.js";

// PLT-026. Telegram Bot API (https://core.telegram.org/bots/api). The token is part of every URL, so no URL
// of this file may reach a log or an error: providerFetch reports codes only.

export interface TelegramConfig {
  botToken: string; webhookSecret: string;
  /** Tests only: a local fake. Never read from the environment. */
  apiUrl?: string;
}

const digest = (text: string) => createHash("sha256").update(text).digest();

export function telegramAdapter({ botToken, webhookSecret, apiUrl = "https://api.telegram.org" }: TelegramConfig): ChannelAdapter {
  const expected = digest(webhookSecret);
  const call = async (method: string, body: object) => (await (await providerFetch(`${apiUrl}/bot${botToken}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  })).json() as { result?: Record<string, unknown> }).result;

  return {
    channel: "TELEGRAM",
    bodyLimit: 256 * 1024,
    authentic: (headers) => timingSafeEqual(digest(String(headers["x-telegram-bot-api-secret-token"] ?? "")), expected),

    // Only new messages: edits, channel posts and button callbacks do nothing.
    parse(body): Incoming[] {
      const update = body as { update_id?: number; message?: {
        chat?: { id?: number; type?: string }; from?: { id?: number; is_bot?: boolean }; text?: string; caption?: string;
        photo?: Array<{ file_id: string; file_size?: number }>;
        document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
      } } | null;
      const message = update?.message;
      if (!Number.isInteger(update?.update_id) || !message?.from?.id || message.from.is_bot) return [];
      // Sizes of one photo, smallest first: the last one is the original.
      const photo = message.photo?.at(-1);
      const document = message.document;
      return [{
        messageId: String(update!.update_id), sender: String(message.from.id),
        group: message.chat?.type !== "private" || message.chat.id !== message.from.id,
        text: String(message.text ?? message.caption ?? ""),
        file: photo ? { id: String(photo.file_id), name: "foto", image: true, size: photo.file_size }
          : document ? { id: String(document.file_id), name: String(document.file_name ?? "archivo"), image: false,
            size: document.file_size }
            : undefined
      }];
    },

    async send(to, text) {
      // No parse_mode: what people and repositories wrote is shown as it is.
      await call("sendMessage", { chat_id: to, text, link_preview_options: { is_disabled: true } });
    },

    async download(file, maxBytes) {
      const path = String((await call("getFile", { file_id: file.id }))?.file_path ?? "");
      if (!/^[\w\-. /]+$/.test(path) || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
        throw new Error("CHANNEL_FILE_UNAVAILABLE");
      }
      return readCapped(await providerFetch(`${apiUrl}/file/bot${botToken}/${encodeURI(path)}`, {}, 30_000), maxBytes);
    }
  };
}
