import { useTranslation } from 'react-i18next';

import { ACCENT_THEMES } from '@/shared/constants';
import { useTheme } from '@/shared/context/ThemeContext';
import { useSetUiPreference, useUiPreferences } from '@/shared/context/UiPreferencesContext';
import { DarkModeToggle } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { AccentTheme, CodeEditorSettingsState, ProjectSortOrder } from '@/shared/types';
import { LanguageSelector } from '@/modules/i18n';
import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';

type AppearanceSettingsTabProps = {
  projectSortOrder: ProjectSortOrder;
  onProjectSortOrderChange: (value: ProjectSortOrder) => void;
  codeEditorSettings: CodeEditorSettingsState;
  onCodeEditorWordWrapChange: (value: boolean) => void;
  onCodeEditorShowMinimapChange: (value: boolean) => void;
  onCodeEditorLineNumbersChange: (value: boolean) => void;
  onCodeEditorFontSizeChange: (value: string) => void;
};

/** Rendered by Settings for the "appearance" tab, covering theme, project sorting and code editor preferences. */
export default function AppearanceSettingsTab({
  projectSortOrder,
  onProjectSortOrderChange,
  codeEditorSettings,
  onCodeEditorWordWrapChange,
  onCodeEditorShowMinimapChange,
  onCodeEditorLineNumbersChange,
  onCodeEditorFontSizeChange,
}: AppearanceSettingsTabProps) {
  const { t } = useTranslation('settings');
  const { accentTheme, setAccentTheme } = useTheme();
  const { showMascot } = useUiPreferences();
  const setUiPreference = useSetUiPreference();
  // 'default' is the unset choice; it is previewed with its own swatch but stored as null.
  const swatches: Array<AccentTheme | 'default'> = ['default', ...ACCENT_THEMES];

  return (
    <div className="space-y-8">
      <SettingsSection title={t('appearanceSettings.darkMode.label')}>
        <SettingsCard>
          <SettingsRow
            label={t('appearanceSettings.darkMode.label')}
            description={t('appearanceSettings.darkMode.description')}
          >
            <DarkModeToggle ariaLabel={t('appearanceSettings.darkMode.label')} />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t('appearanceSettings.accent.label')}>
        <SettingsCard>
          {/* A full-width block rather than a SettingsRow: seven swatches do not fit beside a label. */}
          <div className="space-y-3 p-4">
            <div>
              <div className="text-sm font-medium text-foreground">{t('appearanceSettings.accent.label')}</div>
              <div className="text-sm text-muted-foreground">{t('appearanceSettings.accent.description')}</div>
            </div>
            <div role="radiogroup" aria-label={t('appearanceSettings.accent.label')} className="flex flex-wrap gap-2">
              {swatches.map((swatch) => {
                const isSelected = (accentTheme ?? 'default') === swatch;
                const name = t(`appearanceSettings.accent.options.${swatch}`);
                return (
                  <button
                    key={swatch}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    aria-label={name}
                    title={name}
                    data-accent={swatch}
                    onClick={() => setAccentTheme(swatch === 'default' ? null : swatch)}
                    className={cn(
                      'flex touch-manipulation flex-col items-center gap-1.5 rounded-lg border p-2 transition-colors',
                      isSelected ? 'border-primary bg-accent' : 'border-border hover:bg-accent',
                    )}
                  >
                    {/* The swatch carries its own data-accent, so these colours preview that palette in the active light/dark mode. */}
                    <span className="flex h-7 w-12 overflow-hidden rounded-md border border-border">
                      <span className="w-2/3 bg-primary" />
                      <span className="w-1/3 bg-accent" />
                    </span>
                    <span className="text-xs text-foreground">{name}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t('appearanceSettings.mascot.label', { defaultValue: 'Show the mascot' })}>
        <SettingsCard>
          <SettingsRow
            label={t('appearanceSettings.mascot.label', { defaultValue: 'Show the mascot' })}
            description={t('appearanceSettings.mascot.description', { defaultValue: 'A floating companion that sums up the board and chats with you about the project.' })}
          >
            <SettingsToggle
              checked={showMascot}
              onChange={(value) => setUiPreference('showMascot', value)}
              ariaLabel={t('appearanceSettings.mascot.label', { defaultValue: 'Show the mascot' })}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t('mainTabs.appearance')}>
        <SettingsCard>
          <LanguageSelector />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t('appearanceSettings.projectSorting.label')}>
        <SettingsCard>
          <SettingsRow
            label={t('appearanceSettings.projectSorting.label')}
            description={t('appearanceSettings.projectSorting.description')}
          >
            <select
              value={projectSortOrder}
              onChange={(event) => onProjectSortOrderChange(event.target.value as ProjectSortOrder)}
              className="w-full touch-manipulation rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary sm:w-36"
            >
              <option value="name">{t('appearanceSettings.projectSorting.alphabetical')}</option>
              <option value="date">{t('appearanceSettings.projectSorting.recentActivity')}</option>
            </select>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t('appearanceSettings.codeEditor.title')}>
        <SettingsCard divided>
          <SettingsRow
            label={t('appearanceSettings.codeEditor.wordWrap.label')}
            description={t('appearanceSettings.codeEditor.wordWrap.description')}
          >
            <SettingsToggle
              checked={codeEditorSettings.wordWrap}
              onChange={onCodeEditorWordWrapChange}
              ariaLabel={t('appearanceSettings.codeEditor.wordWrap.label')}
            />
          </SettingsRow>

          <SettingsRow
            label={t('appearanceSettings.codeEditor.showMinimap.label')}
            description={t('appearanceSettings.codeEditor.showMinimap.description')}
          >
            <SettingsToggle
              checked={codeEditorSettings.showMinimap}
              onChange={onCodeEditorShowMinimapChange}
              ariaLabel={t('appearanceSettings.codeEditor.showMinimap.label')}
            />
          </SettingsRow>

          <SettingsRow
            label={t('appearanceSettings.codeEditor.lineNumbers.label')}
            description={t('appearanceSettings.codeEditor.lineNumbers.description')}
          >
            <SettingsToggle
              checked={codeEditorSettings.lineNumbers}
              onChange={onCodeEditorLineNumbersChange}
              ariaLabel={t('appearanceSettings.codeEditor.lineNumbers.label')}
            />
          </SettingsRow>

          <SettingsRow
            label={t('appearanceSettings.codeEditor.fontSize.label')}
            description={t('appearanceSettings.codeEditor.fontSize.description')}
          >
            <select
              value={codeEditorSettings.fontSize}
              onChange={(event) => onCodeEditorFontSizeChange(event.target.value)}
              className="w-full touch-manipulation rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary sm:w-28"
            >
              <option value="10">10px</option>
              <option value="11">11px</option>
              <option value="12">12px</option>
              <option value="13">13px</option>
              <option value="14">14px</option>
              <option value="15">15px</option>
              <option value="16">16px</option>
              <option value="18">18px</option>
              <option value="20">20px</option>
            </select>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}
