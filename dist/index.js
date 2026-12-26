import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { TERMUX_CLI_DESCRIPTOR } from "./cli-descriptor.js";
import { smsPlugin } from "./channel-plugin.js";
import { setSmsRuntime, getSmsRuntimeOptional } from "./runtime-setter.js";
import { sendMms } from "./outbound.js";

export default defineChannelPluginEntry({
  id: "openclaw-termux-integration",
  name: "Termux Supervisor & SMS/MMS",
  description:
    "Termux runit external supervisor ('openclaw termux ...'), native Android SIM SMS/MMS channel (local or SSH transport), /eavesdrop viewer, and termux_mms_send tool.",
  plugin: smsPlugin,
  setRuntime: setSmsRuntime,
  registerCliMetadata(api) {
    api.registerCli(
      async ({ program }) => {
        const { registerTermuxCli } = await import("./cli.js");
        registerTermuxCli({ program });
      },
      {
        descriptors: [TERMUX_CLI_DESCRIPTOR],
      }
    );
  },
  registerFull(api) {
    const pluginCfg = api.pluginConfig ?? {};
    api.registerTool({
      name: "termux_mms_send",
      label: "Send MMS (Termux)",
      description:
        "Send an outbound MMS attachment (image, audio, or video) through the configured Termux SIM via tsms-send (local or over SSH).",
      parameters: {
        type: "object",
        required: ["to", "filePath"],
        additionalProperties: false,
        properties: {
          to: {
            type: "string",
            description: "Recipient phone number in E.164 format (must match allowFrom/secondaryFrom if configured).",
          },
          filePath: {
            type: "string",
            description: "Local file path inside the workspace or ~/.termux-sms/media to send as MMS.",
          },
          tag: {
            type: "string",
            description: "Optional tag recorded in ~/.termux-sms/messages.jsonl (default: mms-tool).",
          },
        },
      },
      async execute(_id, params) {
        const activeCfg = getSmsRuntimeOptional()?.config?.current?.() ?? api.config ?? {};
        const smsCfg = activeCfg?.channels?.["termux-sms-channel"] ?? {};
        await sendMms(params.to, params.filePath, {
          tag: params.tag || "mms-tool",
          smsCfg,
          pluginCfg,
        });
        return {
          content: [
            {
              type: "text",
              text: "Sent MMS attachment " + params.filePath + " to " + params.to,
            },
          ],
          details: { to: params.to, filePath: params.filePath },
        };
      },
    });
  },
});
