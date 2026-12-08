# Miku Assistant — Architecture & Implementation Spec

Voice assistant ("Miku") running on NixOS desktop (`interplanetary`), connected over LAN to a custom-firmware Yandex Station Mini 1st gen (`YNDX-0004`).

---

## 1. Architecture

```
┌─────────────────────────────────┐        TCP :7800 (binary frames)        ┌─────────────────────────────────────┐
│  Station Mini (aarch64-musl)    │ ◄─────────────────────────────────────► │  miku-assistant (Bun / TypeScript)  │
│  mini-voice (C daemon)          │  0x01: 16 kHz mono s16le mic PCM        │  - MiniClient (reconnect + stream)  │
│  - mic_pdm (dsnoop, HPF + 8x)   │  0x02: JSON events (hello/mute/done)    │  - VoicePipeline (echo/barge-in)    │
│  - speaker (dmix + softvol)     │  0x10-13: 24 kHz mono s16le TTS PCM     │  - pi-durable + pi-codemode agent   │
│  - SN3236 6-RGB LED ring        │  0x14: LED state (Miku teal #39C5BB)    │  - PersistentSandbox (just-bash)    │
│  - ToF volume + mute button     │  0x15: synth chimes (wake/done/error)   │  - ReminderScheduler (once + cron)  │
│  - USB-C UAC2 + BT A2DP + WebUI │                                         │  - SQLite WAL (FS/transcript/rem)   │
└─────────────────────────────────┘                                         └──────────────────┬──────────────────┘
                                                                                               │ HTTP + WS (127.0.0.1:7810)
                                                                            ┌──────────────────▼──────────────────┐
                                                                            │  voice-sidecar (Python / ROCm)      │
                                                                            │  - KWS "Miku" / "Мику" + Silero VAD │
                                                                            │  - Bilingual EN+RU STT (Whisper)    │
                                                                            │  - Hatsune Miku TTS (24 kHz stream) │
                                                                            └─────────────────────────────────────┘
```

### Hard Security Boundaries
1. **No host OS or direct network access for the agent.** The LLM executes only inside `@earendil-works/pi-codemode` (`16 MiB` RAM cap, `30s` timeout, max `8` tool calls/script) and `PersistentSandbox` (`just-bash` `InMemoryFs` + `js-exec`, persisted as gzipped JSON in SQLite).
2. **All network egress is mediated by explicit host tools:** `web_search` (Exa or Radius) and SSRF-checked `read_url` (public IPs only, blocking RFC1918/loopback/link-local/CGNAT).
3. **Never commit secrets, API keys, tokens, or private LAN/Tailscale IPs** to this public repository.

---

## 2. Target Hardware & Station Mini Operations

### Desktop Host (`interplanetary`, NixOS `x86_64-linux`)
- **CPU:** AMD Ryzen 5 7600X (6c / 12t)
- **RAM:** 30 GiB
- **GPU:** AMD Radeon RX 7800 XT (`1002:747E`, Navi 32, 16 GiB VRAM), `amdgpu` driver, `/dev/kfd` (ROCm) and `/dev/dri/renderD128` (Vulkan/RADV) available.

### Station Mini (`YNDX-0004`, Amlogic A113X `aarch64`)
Custom 100% Yandex-free Nix-built firmware lives in `dotfiles/packages/station-mini/`:
- **Kernel:** Stock 64-bit Linux `4.9.68` (`mtd2` is Secure Boot signed; **never flash `mtd0`–`mtd2`**). Only `mtd3` (`system`, 80 MiB UBI/UBIFS) is flashed.
- **Persistent partition:** `mtd5` (`/bkupgrade` → `/data`) holds Wi-Fi creds, SSH keys, Bluetooth pairings (`/data/bluetooth`), and vendor firmware blobs (`/data/vendor`). Never erased on reflash.
- **Shared ALSA plumbing (`/etc/asound.conf`):**
  - `speaker`: `plug:softvol_spk` → `dmix_spk` (48 kHz). USB-C UAC2, Bluetooth A2DP (`bluealsa-aplay`), and `mini-voice` mix concurrently and all obey the `Master` softvol mixer (hand-wave ToF volume + mute button + Web UI).
  - `mic_pdm`: `dsnoop` on `hw:0,2` (48 kHz stereo). Shared concurrently between `usb-audio-bridge mic` and `mini-voice`. Respects `/run/mic-muted` (silences audio to zeros when muted via button long-press or Web UI).
- **LED ring:** SN3236 6-RGB LEDs on `/dev/i2c-0` `0x3c` (BGR channel order, physical zone map `{0,5,4,3,2,1}`).
- **Running daemons:** `wpa_supplicant`, `dropbear` (key-only SSH), `usb-audio-bridge` (speaker + mic), `bluetoothd` + `bt-agent` + `bluealsa` + `bluealsa-aplay`, `mini-controls` (VL53L0X ToF + keypad), `mini-voice` (TCP `:7800`), `mini-web` (HTTP `:80`).

### Building & Flashing Station Mini Firmware
Build **only on a Linux host** (`interplanetary`), never on Darwin:

```bash
# 1. Build 80 MiB verified UBI image and USB TPL flasher (from dotfiles checkout on Linux)
nix build .#station-mini-ubi -o /tmp/station-mini-ubi -L
nix build .#station-mini-flash -o /tmp/station-mini-flash

# 2. Flash hands-free over USB-C (triggers Amlogic TPL 1B8E:C003, writes 80 MiB, verifies SHA-256 read-back)
ssh root@<MINI_HOST> 'sh -c "sleep 2; reboot-update" </dev/null >/dev/null 2>&1 &'
/tmp/station-mini-flash/bin/station-mini-flash flash /tmp/station-mini-ubi/system.ubi
```

### `mini-voice` Wire Protocol (TCP `:7800`, Already Live & Verified)
Every frame has a 5-byte header: `[u8 type][u32le length][payload]` (`length <= 65536`).

| Type | Dir | Payload | Behavior |
| --- | --- | --- | --- |
| `0x00` `PING` | Bi | empty | Keepalive echo |
| `0x01` `MIC_PCM` | Mini → Host | 1024 B (512 samples) | 16 kHz mono s16le PCM (32 ms/frame, HPF + 8× gain; zeros when muted) |
| `0x02` `EVENT` | Mini → Host | UTF-8 JSON | `hello`, `mic_mute`, `playback_done` (`{id}`), `playback_stopped` |
| `0x10` `SPK_PCM` | Host → Mini | s16le mono PCM | Queued into 256 KiB ring buffer → ALSA `speaker` |
| `0x11` `SPK_START` | Host → Mini | `[u32le id][u32le rate]` | Opens playback (`rate`: `16000`/`22050`/`24000`/`48000`, default `24000`) |
| `0x12` `SPK_END` | Host → Mini | `[u32le id]` | Drains ALSA, closes handle, emits `{"event":"playback_done","id":...}` |
| `0x13` `SPK_STOP` | Host → Mini | empty | Immediate `snd_pcm_drop` (barge-in), emits `playback_stopped` |
| `0x14` `LED_STATE` | Host → Mini | UTF-8 string | `idle`, `listening`, `thinking`, `speaking`, `alert`, `error` |
| `0x15` `CHIME` | Host → Mini | UTF-8 string | `wake`, `done`, `error` (local low-latency synth chime) |

Verify hardware connectivity at any time:
```bash
MINI_HOST=<mini-ip-or-host> bun run probe:mini
```

---

## 3. Base Already Built & Verified

The following modules exist, typecheck (`bun run check`), lint cleanly (`bun run lint`), and pass integration tests (`bun test`):

- `src/config.ts` — Zod env loader (`mini`, `paths`, `llm`, `context`, `search`, `voiceSidecarUrl`, `timezone`).
- `src/prompt.ts` — `MIKU_SYSTEM_PROMPT` & `buildSystemPrompt` (adapted from Slusha's live DB prompt for Miku, bilingual EN default + RU, spoken prose rules, persistent memory & proactive reminder rules).
- `src/db/index.ts` — SQLite WAL (`workspace_snapshots`, `transcript_events`, `reminders`, `kv_state`).
- `src/sandbox/index.ts` — `PersistentSandbox` (`just-bash` `InMemoryFs` + `js-exec`, gzipped SQLite persistence, `~/agent.md` extraction, serialized queue).
- `src/mini/protocol.ts`, `src/mini/client.ts` — `MiniClient` (auto-reconnecting TCP client, backpressured streaming `playPcmStream`, `stopPlayback`, `setLed`, `playChime`). Live-tested against hardware (`probe:mini`).
- `src/tools/search.ts` — `createWebSearch` supporting Exa (`api.exa.ai`) and Radius (`radius.pi.dev`).
- `src/tools/reminders-store.ts` — `createReminderStore` supporting one-shot ISO-8601 and recurring `cron` expressions via `cron-parser` + timezone-aware `claimDue`.
- `src/voice/types.ts` — TypeScript contracts for `voice-sidecar`.
- `flake.nix` — `devShells.default` and `nixosModules.default` skeleton.

---

## 4. Implementation Plan (Work Packages)

Implement in order (WP1–WP5). Keep modules focused, avoid speculative abstractions, and add integration tests (`*.integration.test.ts`) for each work package.

### WP1 — Agent Core, Codemode & Context Rotation (`src/agent/`)
Reference implementation: `~/develop/slusha/src/agent/{index.ts,codemode.ts,models.ts}`.

1. **Provider setup (`src/agent/models.ts`):**
   - Wire `@earendil-works/pi-ai` providers:
     - `opencode-go` (default, with cached model catalog refresh from `https://opencode.ai/inference/go/openai/v1/models` using `OPENCODE_API_KEY`).
     - `opencode` (OpenCode Zen via `@earendil-works/pi-ai/providers/opencode`).
     - `openai-codex` (ChatGPT subscription OAuth via `@earendil-works/pi-ai/providers/openai-codex`, reading credentials from `OPENAI_CODEX_AUTH_PATH`).
   - Expose helper `resolveModel(provider, modelId)` returning `Model<Api>` with accurate `contextWindow` and supported `thinkingLevel`s.
2. **Codemode sandbox (`src/agent/codemode.ts`):**
   - Subclass `CodemodeSandbox` from `@earendil-works/pi-codemode` with hard limits: `memoryLimitBytes: 16 * 1024 * 1024`, `maxRuntimeMs: 30_000`, `maxCalls: 8`, `maxInputChars: 8_192`, `maxWorkers: 4`.
   - Wrap with `createCodemodeExtension({ sandbox, models: false })`.
3. **Durable conversation & tools (`src/agent/index.ts`):**
   - Open `@earendil-works/pi-durable/storage/sqlite/node` (`openNodeSqliteStorage(config.paths.durableDb)`).
   - Single durable conversation lane (serialized queue so voice turns and scheduled triggers never interleave).
   - Register all tools with `callers: ['tools']`:
     - `speak({ text, language? })`: calls injected `onSpeak(text, language, signal)` hook (which streams TTS to `MiniClient`), records spoken text into `transcript_events`.
     - `shell({ command })`: runs `sandbox.execute(command)` and formats `stdout`/`stderr`/`exitCode` (truncate at `20_000` chars).
     - `web_search({ query })`: calls `createWebSearch` when configured.
     - `read_url({ url, offset?, maxChars? })`: validates URL scheme (`http`/`https`), resolves DNS and rejects private/loopback/link-local/CGNAT IPs (SSRF guard), fetches with 15s timeout and 5 MB body cap, extracts clean text via `defuddle`, paginates via `offset`/`maxChars`.
     - `schedule_reminder({ prompt, dueAt?, cron? })`: exactly one of `dueAt` (ISO-8601 with offset) or `cron` (5-field cron in local timezone). Calls `ReminderStore.scheduleOnce` or `scheduleRecurring`.
     - `list_reminders()`: returns `{ nowIso, timezone, reminders }`.
     - `cancel_reminder({ id })`: cancels reminder by ID.
     - `search_history({ query?, limit? })`: searches `transcript_events` in SQLite.
4. **Context rotation (70% + 30 min cache drop):**
   - Before each run, inspect the latest non-error `AssistantMessage` in the durable conversation:
     - Rotate if `Date.now() - latest.timestamp >= config.context.cacheTtlMs` (default 30 min)
     - OR if `usage.input + usage.cacheRead + usage.cacheWrite + usage.output >= model.contextWindow * (config.context.rotationPercent / 100)` (default 70%).
   - On rotation: `conversation.reset()`, then reseed newest `transcript_events` fitting within `Math.floor(model.contextWindow * config.context.seedRatio)` bytes/chars (default 40%).
   - Fake-FS files (`~/memory.md`, `~/agent.md`, etc.) are stored in `workspace_snapshots` and never cleared on rotation.
5. **Delivery guard hook:**
   - For **voice user turns**: if the model yields text without calling `tools.speak`, inject a single continuation (`Your reply was not spoken aloud. Call tools.speak({ text }) if you want to answer.`).
   - For **scheduled trigger turns**: do NOT force speech — allow silent completion (the model decides whether to call `tools.speak`).
6. **Acceptance tests (`src/agent/agent.integration.test.ts`):**
   - Mock provider test verifying: codemode tool chaining (`shell` + `speak`), context rotation on both `>= 70%` usage and `>= 30m` idle age while preserving `~/memory.md`, and silent completion on scheduled triggers.

### WP2 — Reminder & Recurring Self-Prompt Scheduler (`src/scheduler/index.ts`)
1. Poll `reminders.claimDue(Date.now())` every 5 seconds (also run immediately on startup to catch missed reminders while offline).
2. For each claimed reminder, enqueue a turn on the agent lane:
   ```text
   [Scheduled trigger: id=<id>, schedule=<once|cron expr>]
   <reminder.prompt>
   ```
3. Before starting the turn, do not light LEDs or chime; only if/when Miku actually calls `tools.speak`, switch LED to `alert` (500ms) → `speaking` → `idle`. Silent background self-prompts stay completely invisible and quiet.
4. Integration test (`src/scheduler/scheduler.integration.test.ts`): verifies a due cron self-prompt invokes the agent, writes to `~/memory.md`, and optionally stays silent or invokes `speak`.

### WP3 — Local Voice Sidecar (`voice-sidecar/`)
Standalone Python service listening on `127.0.0.1:7810` (managed by systemd on `desktop`, accelerated via RX 7800 XT ROCm/Vulkan or CPU ONNX).

1. **HTTP + WebSocket API:**
   - `GET /health` → `SidecarHealth` JSON (`ok`, `wakeWord`, `sttModel`, `ttsEngine`, `sampleRateIn: 16000`, `sampleRateOut: 24000`).
   - `WS /ws/listen`:
     - Client sends binary frames (16 kHz mono s16le PCM from `MiniClient`) and JSON control frames (`{"type":"gate","paused":true|false}` for echo suppression, `{"type":"reset"}`).
     - Server runs streaming wake-word detection + Silero VAD:
       - On wake word **"Miku"** / **"Мику"**: immediately emits `{"type":"wake","keyword":"miku","score":<float>}` and begins recording speech (including 300ms pre-roll ring buffer).
       - On end-of-speech (700ms post-speech silence, min speech 250ms, max utterance 20s): emits `{"type":"utterance","pcm_b64":"...","duration_ms":<int>}`.
   - `POST /v1/transcribe`: body = raw 16 kHz mono s16le PCM → returns `{"text","language","durationMs"}`.
   - `POST /v1/tts`: JSON `{"text","language":"en"|"ru"|"auto"}` → streams raw 24 kHz mono s16le PCM (`Transfer-Encoding: chunked`). Split input by sentence so the first audio chunk streams out in <600ms.
2. **Model choices (optimized for Ryzen 5 7600X + RX 7800 XT 16 GB):**
   - **Wake word ("Miku" / "Мику"):** `sherpa-onnx` streaming Keyword Spotter (`sherpa-onnx-kws-zipformer-gigaspeech` + multilingual / Cyrillic-phoneme keyword entries for `MIKU` / `MEE KOO` / `МИКУ`), tuned so false activations are near zero and CPU stays <5%. (Keep detector behind a thin class so `openWakeWord` custom `.onnx` can be swapped in later if desired.)
   - **VAD:** `silero-vad` ONNX (16 kHz, 512-sample = 32 ms chunks — matches `mini-voice` `MIC_OUT_FRAMES = 512` 1:1!).
   - **STT (EN + RU):** `whisper.cpp` (Vulkan backend on RX 7800 XT) or `faster-whisper` with `large-v3-turbo`, auto language detection, initial prompt hinting `"Miku, Мику, sleroq"`.
   - **Miku Voice TTS (EN + RU, 24 kHz):**
     - **Option A (Recommended — sharpest EN + RU pronunciation + unmistakable Miku timbre):** Fast base TTS (**Kokoro-82M** for English + **Silero v4/v5 RU** or **Piper RU** for Russian, auto-selected per sentence by script/language) piped through **RVC v2** Hatsune Miku voice conversion model on RX 7800 XT (ROCm PyTorch or ONNX).
     - **Option B (Zero-shot single model):** **Qwen3-TTS** or **Chatterbox Multilingual** cloned from clean Hatsune Miku voice reference clips (`voice-sidecar/models/miku_ref.wav`).
     - Benchmark latency + EN/RU quality on `desktop` and document exact model download commands in `voice-sidecar/README.md` (do NOT commit weights or copyrighted audio to git).

### WP4 — Voice Pipeline, Barge-In & Local Control Panel (`src/voice/`)
1. **`src/voice/sidecar-client.ts`:** Implements `VoiceSidecarClient` + reconnecting `/ws/listen` client.
2. **`src/voice/pipeline.ts`:**
   - Connects `MiniClient.onMicFrame` → `sidecar /ws/listen`.
   - State machine:
     - `idle` → on `wake`: play `mini.playChime('wake')`, `mini.setLed('listening')`.
     - on `utterance`: `mini.setLed('thinking')` → `sidecar.transcribe(pcm)` → ignore empty/noise transcripts → enqueue voice turn on agent.
     - on `speak(text, lang)`: gate mic (`paused: true`), `mini.setLed('speaking')`, stream `sidecar.synthesizeStream(...)` directly into `mini.playPcmStream(..., 24000, abortSignal)`.
     - on turn completion (after `playback_done` + 350ms echo tail): ungate mic (`paused: false`), `mini.setLed('idle')`.
     - on error: `mini.playChime('error')`, `mini.setLed('error')` for 1.5s, then `idle`.
   - **Barge-in:** If `mic_mute` flips to `true` during playback/thinking, abort active `AbortController` and call `mini.stopPlayback()`.
3. **Local debug/control UI (`src/web/server.ts`, `127.0.0.1:7811`):**
   - Minimal HTML + JSON API on loopback only: live connection/sidecar status, recent transcript, text-chat box (injects a turn without needing mic), active reminders (list/add/cancel), and sandbox file viewer (`~/memory.md`, `~/agent.md`).

### WP5 — NixOS Deployment on `desktop` (`nix/` + `dotfiles`)
1. Complete `flake.nix` (`packages.x86_64-linux.default` bundling `bun` + locked `node_modules` like `slusha/nix/package.nix`, plus `nixosModules.default` with both `miku-assistant.service` and `miku-voice-sidecar.service`).
2. `miku-voice-sidecar.service` needs `SupplementaryGroups = [ "render" "video" ]` and `DeviceAllow = [ "/dev/kfd rw" "/dev/dri/renderD128 rw" ]` for RX 7800 XT ROCm/Vulkan acceleration, with model cache in `/var/lib/miku-voice-sidecar`.
3. Wire into `dotfiles`:
   - Add `miku-assistant.url = "github:sleroq/miku-assistant";` to `dotfiles/flake.nix`.
   - Add `hosts/interplanetary/miku.nix` importing `inputs.miku-assistant.nixosModules.default` and agenix secret `mikuAssistantEnv`.
   - Deploy locally on `desktop`: `nixos-rebuild switch --flake .#interplanetary`.

---

## 5. Review & Verification Checklist

Before declaring implementation complete, verify all items:
- [ ] `bun run check`, `bun run lint`, and `bun test` pass with zero warnings/errors.
- [ ] `ast-grep` scan passes cleanly.
- [ ] No secrets, API keys, OAuth tokens, model weights, or private IPs committed to git.
- [ ] Agent cannot read host `/etc/passwd`, `~`, or make raw `fetch()` calls from `tools.shell` or codemode.
- [ ] Saying `"Miku, ..."` in English or Russian triggers chime + teal LED, transcribes accurately, runs tools/reasoning, and replies in Miku's voice with <2s time-to-first-audio (after LLM first sentence).
- [ ] Context rotates cleanly at `>= 70%` window or `>= 30 min` idle while `~/memory.md` and `~/agent.md` survive forever.
- [ ] One-shot and recurring cron self-prompts fire on schedule, execute tools, and speak only when Miku decides to.
- [ ] USB-C UAC2 speaker/mic and Bluetooth A2DP playback continue working alongside `mini-voice`.
