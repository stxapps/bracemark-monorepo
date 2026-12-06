import { SETTINGS_LAYOUT_PATH, type SettingsLayout } from '@stxapps/shared';

// The display options the render leg measures the layouts under (docs/e2e.md,
// _the render leg_, **the options presets**). Until these existed every reading
// was taken at the defaults (title lines 2, tag lines 1, card medium, image tall)
// and nothing else in the option space was ever measured.
//
//   default  no `layout.enc` at all: what an account that never opened View
//            options renders, and the only preset readings before 2026-12-06 used.
//   max      every option that adds height or cells at its most: titles and tags
//            capped at 3 lines, the list name on, small cards (the most columns,
//            so the most cells a grid row and a commit hold), the tall banner, and
//            the card's info line on with a date. The heaviest a user can make it.
//   min      the cheapest: one title line, one tag line, no preview image, large
//            cards (the fewest columns).
//
// They ride in the restored backup as `settings/layout.enc` rather than being set
// through Settings → Appearance, so both runners get them with no UI driven: web
// restores the file, and a device pulls it. The layout pick the runners make
// afterwards writes only `linksLayout` and merges the rest (`writeSettingsLayout`,
// docs/link-layouts.md, _the settings model_), so the preset survives it. Fields
// left out of a preset fall back to the layout's own defaults at the read edge
// (`coerceLayoutOptions`), as any partial file does.
export const OPTION_PRESETS = ['default', 'max', 'min'] as const;
export type OptionPreset = (typeof OPTION_PRESETS)[number];

export function parseOptionPreset(raw: string): OptionPreset {
  if (!(OPTION_PRESETS as readonly string[]).includes(raw)) {
    throw new Error(`--options takes ${OPTION_PRESETS.join(', ')}, not ${raw}`);
  }
  return raw as OptionPreset;
}

type PresetOptions = Pick<SettingsLayout, 'card' | 'list'>;

const PRESETS: Record<Exclude<OptionPreset, 'default'>, PresetOptions> = {
  max: {
    list: { titleLines: 3, tagLines: 3, fields: { listName: true } },
    card: {
      titleLines: 3,
      tagLines: 3,
      size: 'small',
      imageHeight: 'tall',
      fields: { listName: true, date: 'createdAt' },
    },
  },
  min: {
    list: { titleLines: 1, tagLines: 1, fields: { image: false } },
    card: { titleLines: 1, tagLines: 1, size: 'large', fields: { image: false } },
  },
};

// The title-lines value the preset puts in force — the runners' positive control
// reads it back off Settings → Appearance (`Max title lines`), so a preset the
// restore dropped fails the run instead of being reported as measured.
export const PRESET_TITLE_LINES: Record<OptionPreset, 1 | 2 | 3> = {
  default: 2,
  max: 3,
  min: 1,
};

// The backup line that carries PRESET, or none for `default`.
export function presetLayoutItem(
  preset: OptionPreset,
  now: number,
): { path: string; data: SettingsLayout } | undefined {
  if (preset === 'default') return undefined;
  return {
    path: SETTINGS_LAYOUT_PATH,
    data: { ...PRESETS[preset], createdAt: now, updatedAt: now },
  };
}
