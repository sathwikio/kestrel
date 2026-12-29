# Installing Kestrel v0.1.1 (public experimental release)

Kestrel is not published to npm. Install the verified package from this repository.

## 1. Build the package

```bash
git clone https://github.com/sathwikio/kestrel.git
cd kestrel
npm ci
npm run build
npm test                 # optional: 78 local checks
npm pack                 # produces kestrel-opencode-0.1.1.tgz
```

## 2. Add it to an OpenCode project

Create `.opencode/plugins/package.json` in the target project:

```json
{
  "name": "kestrel-plugins",
  "private": true,
  "type": "module",
  "dependencies": {
    "@kestrel/opencode": "file:/absolute/path/to/kestrel-opencode-0.1.1.tgz",
    "@opencode/plugin": "2.6.7"
  }
}
```

```bash
cd .opencode/plugins
npm install --no-audit --no-fund
printf 'export { default } from "@kestrel/opencode";\n' > kestrel.ts
```

OpenCode auto-loads `.opencode/plugins/kestrel.ts`.

## 3. Configure consent

```json
{
  "version": 1,
  "consent": { "granted": true, "originalOutput": false },
  "telemetry": { "mode": "metadata", "sink": { "type": "local" } },
  "decisions": { "mode": "off", "allowPruning": false },
  "relevance": { "mode": "off" }
}
```

Save as `<project>/.opencode/kestrel.json`. This is telemetry-only after consent: no prompt or tool text is stored and nothing leaves the machine. Enable decisions/relevance per project only after reviewing `docs/privacy-operations.md`.

Original-output storage is a separate grant. Add `"originalOutput": true` to `consent`, or run `/kestrel consent storage`, only if you intend to use relevance enforcement.

## 4. Verify

```bash
opencode run --standalone "Reply with exactly: PONG"
cat "${XDG_STATE_HOME:-$HOME/.local/state}/kestrel/events.jsonl"
```

Expected: a metadata-only JSONL record, no prompt text. Remove the plugin directory or the plugin entry to uninstall; no provider, model, or permission state is changed.

## Updates

Repeat step 1, replace the tarball, and rerun `npm install` in `.opencode/plugins`.
