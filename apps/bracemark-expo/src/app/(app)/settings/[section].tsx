import { SafeAreaView } from 'react-native-safe-area-context';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { withUniwind } from 'uniwind';

import { DataMoveNotice } from '../../../components/data-move-notice';
import { RenderMeasureControls, SETTINGS_WINDOWS } from '../../../components/measure-probe';
import { SettingsScrollHost } from '../../../features/settings/scroll-host';
import { SectionContent } from '../../../features/settings/section-content';
import { DEFAULT_SECTION_ID, isSettingsSectionId } from '../../../features/settings/sections';
import { Topbar } from '../../../features/settings/topbar';

// Composites (not core hosts) need Uniwind's HOC to accept `className` — the
// auth-screen's pattern.
const StyledSafeAreaView = withUniwind(SafeAreaView);

// One settings section, addressed by its id in the path (`/settings/lists`, …)
// — the expo port of bracemark-web's `(app)/settings/[section]/page.tsx`. The id
// is user-supplied (a deep link can carry anything), so validate it against
// the known sections — anything else lands on the default section (the
// Redirect stands in for web's notFound()). The shared frame is split per the
// platform: the section menu is the Drawer (this group's _layout), the topbar
// renders here above the scrolling content. Thin by convention — the UI is in
// src/features/settings/.
export default function SettingsSectionScreen() {
  const { section } = useLocalSearchParams<{ section: string }>();
  if (!section || !isSettingsSectionId(section)) {
    return <Redirect href={`/settings/${DEFAULT_SECTION_ID}`} />;
  }

  return (
    <StyledSafeAreaView className="flex-1 bg-background">
      <Topbar section={section} />
      {/* A key change that isn't finished, over every section: it is what holds sync up, and
          the change starts here. */}
      <DataMoveNotice />
      {/* The scrolling frame lives in the feature (scroll-host.tsx): the Lists
          and Tags tables drag rows INSIDE it, so the scroll view is part of that
          machinery (scroll offset, auto-scroll, locking) rather than page
          furniture. It still does the keyboard-aware job it always did.
          `resetKey` is what puts the new section at the top: this screen is
          re-rendered, not remounted, when the section param moves (the drawer
          reuses its route key), so the scroller has to be told — see its
          effect. */}
      <SettingsScrollHost resetKey={section}>
        <SectionContent section={section} />
      </SettingsScrollHost>
      {/* Measurement bundles only, null in every other build: the render leg's
          section-switch windows (components/measure-probe.tsx), opened here
          because the switch happens on this screen. ⚠ Not on Data: no window
          opens there (the data leg's are the import and export hooks', and the
          view draws its own readout), and on the iPhone Duo's outer screen
          (678 pt) the Export view scrolled its submit button under these
          controls, so the data leg's tap opened `settings-about` and the export
          never started (2026-12-18). */}
      {section !== 'data' && <RenderMeasureControls windows={SETTINGS_WINDOWS} />}
    </StyledSafeAreaView>
  );
}
