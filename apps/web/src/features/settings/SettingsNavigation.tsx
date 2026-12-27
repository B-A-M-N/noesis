import { useState } from "react";
import { SETTINGS_GROUPS, SETTINGS_SECTIONS, searchSections, type SettingsSection } from "./types.js";

interface SettingsNavigationProps {
  active: SettingsSection;
  onSelect: (id: SettingsSection) => void;
}

/**
 * Grouped left navigation (audit phase 1). Search results navigate directly
 * to a section; an empty query shows the grouped section list.
 */
export function SettingsNavigation({ active, onSelect }: SettingsNavigationProps) {
  const [navQuery, setNavQuery] = useState("");
  const results = searchSections(navQuery);
  return (
    <nav className="settings-nav" aria-label="Settings sections">
      <input
        type="search"
        className="settings-nav-search"
        placeholder="Search settings…"
        value={navQuery}
        onChange={(e) => setNavQuery(e.target.value)}
        aria-label="Search settings"
      />
      {results.length > 0 ? (
        <ul className="settings-nav-list" aria-label="Search results">
          {results.map((s) => (
            <li key={s.id}>
              <button
                className={`settings-nav-item ${active === s.id ? "active" : ""}`}
                onClick={() => onSelect(s.id)}
                title={s.description}
              >
                <span className="settings-nav-label">{s.label}</span>
                <span className="settings-nav-group">{s.group}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        SETTINGS_GROUPS.map((group) => {
          const sections = SETTINGS_SECTIONS.filter((s) => s.group === group);
          if (sections.length === 0) return null;
          return (
            <div key={group} className="settings-nav-group">
              <div className="settings-nav-group-label">{group}</div>
              <ul className="settings-nav-list">
                {sections.map((s) => (
                  <li key={s.id}>
                    <button
                      className={`settings-nav-item ${active === s.id ? "active" : ""}`}
                      onClick={() => onSelect(s.id)}
                      title={s.description}
                    >
                      {s.label}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          );
        })
      )}
    </nav>
  );
}
