import { createChatChannelPlugin, createChannelPluginBase } from "openclaw/plugin-sdk/channel-core";
import { createTopLevelChannelConfigBase } from "openclaw/plugin-sdk/channel-config-helpers";
import { sendSms, sendMms, hasLocalTsmsSend, resolveChannelTransport } from "./outbound.js";
import { sendMediaWithCaption } from "./reply-delivery.js";
import { getSmsRuntimeOptional } from "./runtime-setter.js";

const smsConfig = createTopLevelChannelConfigBase({
  sectionKey: "termux-sms-channel",
  resolveAccount: (cfg) => cfg?.channels?.["termux-sms-channel"] ?? {},
  deleteMode: "clear-fields",
  clearBaseFields: [
    "transport",
    "sshTarget",
    "sshPort",
    "inboundSecret",
    "eavesdropToken",
    "paused",
    "myNumber",
    "allowFrom",
    "secondaryFrom",
    "secondaryWarning",
    "rejectMessage",
    "hookScript",
    "instanceName",
    "pollIntervalMs",
    "mediaDir",
  ],
});

const smsBase = createChannelPluginBase({
  id: "termux-sms-channel",
  meta: {
    label: "SMS/MMS",
    selectionLabel: "SMS/MMS (Termux)",
    detailLabel: "Termux SMS/MMS",
    docsPath: "/channels/termux-sms",
    blurb: "Send and receive native Android SIM SMS/MMS via Termux (local or over SSH).",
    markdownCapable: false,
  },
  agentPrompt: {
    messageToolHints: () => [
      "- SMS/MMS channel: plain text replies only. Avoid markdown (*, **, #, backticks, tables).",
      "- Keep SMS replies concise (160-char carrier segment boundary).",
      "- Inbound MMS lists saved media file paths and MIME types.",
      "- To send an outbound MMS attachment (image, audio, video): use standard media replies (sendMedia/mediaUrl) or call the termux_mms_send tool with to and filePath.",
      "- To send a proactive plain-text SMS: use the message tool with channel='termux-sms-channel'.",
      "- Plain-text replies in an active SMS conversation are delivered automatically.",
    ],
  },
  config: smsConfig,
  configSchema: {
    accountFields: [
      { key: "transport", label: "Transport", description: "'local' (on Termux phone) or 'ssh' (remote Gateway).", type: "string", required: false },
      { key: "sshTarget", label: "SSH target", description: "When transport='ssh', user@host for the Termux phone.", type: "string", required: false },
      { key: "sshPort", label: "SSH port", description: "When transport='ssh', SSH port (default: 8022).", type: "number", required: false },
      { key: "inboundSecret", label: "Inbound webhook secret", description: "Shared secret the handler sends to /termux-sms-channel/inbound. Required: without it every inbound message is refused. 'openclaw termux sms setup' creates one.", type: "string", required: false },
      { key: "eavesdropToken", label: "Viewer access token", description: "Turns on the /eavesdrop viewer and is required to open it. 'openclaw termux sms setup --viewer' creates one.", type: "string", required: false },
      { key: "myNumber", label: "SIM phone number", description: "Your SIM E.164 number (e.g. +15550000000).", type: "string", required: false },
      { key: "allowFrom", label: "Allowed senders", description: "Comma-separated E.164 allowlist. Empty refuses every sender.", type: "string", required: false },
      { key: "secondaryFrom", label: "Secondary owner numbers", description: "Comma-separated E.164 numbers treated as owner; replies go to primary allowFrom.", type: "string", required: false },
      { key: "secondaryWarning", label: "Secondary sender notice", description: "Optional notice sent back to secondaryFrom.", type: "string", required: false },
      { key: "rejectMessage", label: "Rejection message", description: "Optional reply sent to unlisted numbers (empty = silent drop).", type: "string", required: false },
      { key: "hookScript", label: "MMS media hook script", description: "Optional script run per saved MMS part: <script> <mime> <saved_path>.", type: "string", required: false },
      { key: "instanceName", label: "Instance name", description: "Name reported by /status.", type: "string", required: false },
    ],
  },
  setup: undefined,
  doctor: {
    collectPreviewWarnings: (ctx) => {
      const cfg = ctx?.cfg ?? ctx?.config ?? {};
      const ch = cfg?.channels?.["termux-sms-channel"];
      if (!ch?.enabled) return [];
      const warnings = [];
      if (!String(ch.inboundSecret ?? "").trim()) {
        warnings.push("termux-sms-channel: inboundSecret is not set, so every inbound message is refused. Run 'openclaw termux sms setup'.");
      }
      if (!String(ch.allowFrom ?? "").trim()) {
        warnings.push("termux-sms-channel: allowFrom is empty, so every sender is refused. Set it with 'openclaw termux sms setup --allow-from <e164,...>'.");
      }
      const t = resolveChannelTransport(ch);
      if (t.mode === "ssh") {
        if (!t.sshTarget) warnings.push("termux-sms-channel: transport='ssh' is set, but sshTarget is empty.");
      } else if (!hasLocalTsmsSend()) {
        warnings.push("termux-sms-channel: ~/.local/bin/tsms-send not found — install termux-sms on this Termux device or set transport='ssh'.");
      }
      return warnings;
    },
  },
});

export const smsPlugin = createChatChannelPlugin({
  base: {
    ...smsBase,
    outbound: {
      deliveryMode: "direct",
      sendText: async ({ to, text, cfg }) => {
        const target = String(to ?? "").trim();
        if (!target) throw new Error("termux-sms-channel: no recipient number");
        const activeCfg = cfg ?? getSmsRuntimeOptional()?.config?.current?.() ?? {};
        const smsCfg = activeCfg?.channels?.["termux-sms-channel"] ?? {};
        await sendSms(target, String(text ?? ""), { tag: "message-tool", smsCfg });
        return { messageId: "sms-" + Date.now(), chatId: target };
      },
      sendMedia: async ({ to, text, mediaUrl, cfg }) => {
        const target = String(to ?? "").trim();
        if (!target) throw new Error("termux-sms-channel: no recipient number");
        const activeCfg = cfg ?? getSmsRuntimeOptional()?.config?.current?.() ?? {};
        const smsCfg = activeCfg?.channels?.["termux-sms-channel"] ?? {};
        const pluginCfg = activeCfg?.plugins?.entries?.["openclaw-termux-integration"]?.config ?? {};
        const { captionFailure } = await sendMediaWithCaption({
          to: target,
          mediaUrl,
          caption: text,
          smsCfg,
          pluginCfg,
          sendSmsFn: sendSms,
          sendMmsFn: sendMms,
        });
        return {
          messageId: "mms-" + Date.now(),
          chatId: target,
          ...(captionFailure ? { meta: { captionFailed: true } } : {}),
        };
      },
    },
    gateway: {
      startAccount: async ({ abortSignal }) => {
        await new Promise((resolve) => {
          abortSignal.addEventListener("abort", resolve, { once: true });
        });
      },
    },
  },
});
