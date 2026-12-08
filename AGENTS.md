# Miku Assistant

- Keep docs and plans concise, concrete, and free of filler words.
- Prefer integration and e2e tests (`*.integration.test.ts`) over unit tests.
- Never grant the LLM agent direct access to the host filesystem, host shell, or unrestricted network. All agent file/JS execution must go through `src/sandbox` (`just-bash` `InMemoryFs` + `js-exec`) and `@earendil-works/pi-codemode`.
- Never commit secrets, API keys, OAuth tokens, or private LAN/Tailscale IP addresses (this repository is public).
- Follow `SPEC.md` for architecture, wire protocols, and phased work packages.
