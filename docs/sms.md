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
