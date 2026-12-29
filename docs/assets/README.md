# Visualization assets

The SVG charts in this directory are generated from the sanitized evaluation JSON files:

- `nexus-auto-pilot-light.svg` and `nexus-auto-pilot-dark.svg` from `docs/evaluations/nexus-auto-pilot-results.json`
- `deepseek-fixed-light.svg` and `deepseek-fixed-dark.svg` from `docs/evaluations/deepseek-fixed-eval-results.json`

Regenerate from the repository root:

```bash
node docs/assets/generate-charts.mjs
```

Each chart has a light and a dark variant. The README selects the variant with a `<picture>` element and `prefers-color-scheme`.
