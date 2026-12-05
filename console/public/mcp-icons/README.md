# MCP preset icons

Brand icons for the built-in MCP presets in `mcp/presets.ts`. Each preset's `icon`
field points at one file here; the preset tests fail if a file is missing, unused,
or unsafe (scripts, event handlers, or remote references inside an SVG).

## Sources

- **SVG files with a single `fill` colour** come from [Simple Icons](https://simpleicons.org)
  (CC0 1.0) and are recoloured with the brand hex Simple Icons lists for them.
- **exa, granola, productboard, tavily (SVG) and amplitude, axiom, context7,
  firecrawl, fireflies, launchdarkly, monday (PNG)** are the vendors' own site icons.
- **honeycomb, jam (PNG) and canva (JPG)** are the vendors' favicons as served by
  Google's favicon service, because their sites didn't serve a usable icon.

All logos are trademarks of their owners and are shown only to identify each service.
To add a preset, drop its icon here and reference it as `/mcp-icons/<id>.<ext>`.
