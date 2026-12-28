# Optional Native SIM SMS/MMS Activation & Re-Hardening (`sms`)

> **Tested environment & carrier caveat:** `termux-sms` was developed and tested on **Termux + LineageOS (Android 17, rooted)** on **AT&T US**. MMS is the most carrier- and ROM-sensitive part: AT&T uses an MMS proxy (`proxy.mobile.att.net:80`), while T-Mobile US and Verizon US typically leave the proxy blank, and MVNOs vary further. Adjust `MMSC`, `PROXY_IP`, `PROXY_PORT`, and (if needed) `INTERFACE` in `~/.config/termux-sms/config` for your carrier.

Core OpenClaw supervision and hardening are SIM-independent. When you want native SMS/MMS on a phone with an active SIM:

1. Install the standalone `termux-sms` companion (pure shell + `jq` + `curl` + `termux-api` + `su`, no Python) so `tsms-send` and `termux-sms-poll` are available in `~/.local/bin/` and under `runsv`.
2. Verify Termux:API runtime permissions (`READ_SMS`, `SEND_SMS`, `READ_PHONE_STATE`, `READ_CONTACTS`) and mobile data (needed for MMS).
3. Configure outbound SIM settings locally on the device (mode `0600`):
   ```bash
   cp ~/.config/termux-sms/config.example ~/.config/termux-sms/config
   chmod 600 ~/.config/termux-sms/config
   # set FROM_NUMBER = +1XXXXXXXXXX (and carrier MMSC/proxy if not AT&T US)
   ```
4. Configure OpenClaw routing, allowlist, generated `inboundSecret`, and un-pruned durable handler symlink (`--my-number` defaults from `FROM_NUMBER` in `~/.config/termux-sms/config` if omitted):
   ```bash
   openclaw termux sms setup --allow-from +1YYYYYYYYYY --enable
   # Optional:
   #   --secondary-from +1ZZZZZZZZZZ
   #   --secondary-warning "Reply sent to primary number"
   #   --reject-message "Not authorized"
   #   --viewer      (enables token/cookie-gated /eavesdrop; default off = 404)
   openclaw termux restart
   ```
5. Test live two-way SMS and two-way MMS, then re-run hardening:
   ```bash
   openclaw-termux harden --check
   ```
   - `runtime-setter.js` stages inbound MMS images under `~/.openclaw/media/inbound-termux-sms/` (`0700` dir / `0600` file) so OpenClaw's native image loader accepts them without `path-not-allowed`.
   - `harden.js` audits `inboundSecret`, E.164 `allowFrom` / `secondaryFrom`, default-off/strong `eavesdropToken`, scoped `sendRoots`, `~/.config/termux-sms/` + `~/.termux-sms/` modes, durable `handlers.d` symlinks, root-owned `mms-receive` files (without crashing or leaking sender folder names), and live `termux-sms-poll` status.

## Queueing, Replay-on-Resume & Outbound Media/Failure Behavior

- **Paused / offline backlog policy (replay on resume):**
  - When SMS is paused (`paused: true` or `enabled: false`), `/termux-sms-channel/inbound` returns `503`.
  - `termux-sms-channel-handler` spools those messages in order to `~/.local/state/openclaw-termux/sms-handler-queue/` (`0700` dir / `0600` files).
  - Once you re-enable (`openclaw termux sms on && openclaw termux restart`), Gateway startup drains `~/.openclaw/termux-sms-pending/` and runs `termux-sms-channel-handler --replay`, replaying the queued backlog in numeric message-ID order.
  - To *discard* a paused backlog instead of replaying it, inspect and remove the `*.json` files in `~/.local/state/openclaw-termux/sms-handler-queue/` (and `~/.openclaw/termux-sms-pending/` if any) before resuming.
- **Outbound reply failures (no silent drop, no duplicate agent runs):**
  - If `sendSms` or `sendMms` fails after an agent turn finishes, the inbound queue item is **still completed** (so side-effecting agent turns are never re-run).
  - The failed outbound text or media part is persisted atomically (`0700` dir / `0600` file) under `~/.openclaw/termux-sms-outbound-failed/`, logged to stderr with its path, and emitted as an `outbound_failed` event for `/eavesdrop`.
  - If that record cannot be saved (for example, the disk is full), stderr says the part is lost, and the remaining parts are still sent.
  - stderr and `/eavesdrop` show only a short reason such as `ssh timed out`, and remote media links are cut down to their host. A reply's text (including slash-command replies such as `/status`) appears in `/eavesdrop` only once it has been sent. The private record keeps the text or media reference, the same short reason, and up to 2,000 characters of the send command's stderr.
  - Note: `/eavesdrop` is intended for agentic and human monitoring of `termux-sms-channel` (default off / `404`, token- and cookie-gated when enabled).
  - When `sendMedia` sends an attachment but its caption SMS fails, the caption is saved the same way and the attachment is reported as sent, so a retry cannot send it twice.
- **Standard outbound media replies (`sendMedia` / `mediaUrl` / `mediaUrls`):**
  - Both standard OpenClaw media replies and `termux_mms_send` route through `sendMms()`, enforcing `allowFrom` / `secondaryFrom` and `sendRoots` containment. Local paths and `file://` URLs are supported; remote `http://`/`https://` URLs are rejected unless downloaded locally inside `sendRoots` first.
