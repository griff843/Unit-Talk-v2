# Unit Talk Logo Assets

The approved Unit Talk identity is the **two-path UT emblem** used by Smart Form
(`apps/smart-form/app/submit/components/BrandLogo.tsx`, viewBox `0 0 740 500`),
with **"UNIT TALK" set in type** beside it (weight 600, tracking .19em).

Approved by Griff (owner) on 2026-12-12: "the correct one is the one being used for
the smart form". The earlier Concept 06 monogram, its outlined wordmark, its
horizontal and stacked lockups, and the older logo reference and concept images
were removed from the repository at the same time (WORK-2026121204) so the
unapproved mark cannot be reused.

## Generated assets

Every file in [assets/](assets/) is generated from the emblem paths in the Smart
Form source. Never edit the files by hand:

```bash
npx tsx scripts/brand/generate-brand-assets.ts          # regenerate assets/ and brand-assets.json
npx tsx scripts/brand/generate-brand-assets.ts --check  # exit 1 if a committed SVG has drifted
```

- Emblem SVGs: [black](assets/unit-talk-mark.svg), [white](assets/unit-talk-mark-white.svg).
- Icon SVGs: [dark app icon](assets/unit-talk-icon-dark.svg) (rounded) and [Discord icon](assets/unit-talk-discord.svg) (square; Discord crops it).
- Transparent emblem PNGs: `unit-talk-mark-2048.png`, `unit-talk-mark-white-2048.png`.
- App icons: `unit-talk-icon-{1024,512,256,128,64,32}.png`.
- Discord server icon: `unit-talk-discord-1024.png`.
- Favicons: `favicon-32.png`, `favicon-64.png`.

[brand-assets.json](assets/brand-assets.json) records the emblem source, the
geometry SHA-256, the approval and a SHA-256 for every generated file.

The public website serves byte-identical copies of the files it needs from
`apps/web/public/brand/`, which `apps/web/src/lib/site-config.test.ts` checks.

## Reuse rules

- Use the emblem geometry exactly. Do not redraw, reinterpret or replace it.
  Products embed the exact paths, as Smart Form and the website do, or use the
  generated SVGs.
- The wordmark is live type ("UNIT TALK", weight 600, tracking .19em) beside the
  emblem, not an outlined master.
- Use white on dark backgrounds and black on light ones. Preserve the aspect ratio.
- Use the emblem alone for compact navigation, icons and avatars.

## Not yet changed (reported only)

- The Discord bot avatar is set in Discord, not in this repository.
- `apps/smart-form/app/icon.svg` and `apps/command-center/src/app/icon.svg` are
  generic placeholders, not the emblem.
