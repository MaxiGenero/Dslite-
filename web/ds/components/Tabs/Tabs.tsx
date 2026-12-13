import { useState, type ReactNode } from "react";
import "./Tabs.css";

export interface TabItem {
  id: string;
  label: string;
  content: ReactNode;
  disabled?: boolean;
}

export interface TabsProps {
  tabs: TabItem[];
  defaultTabId?: string;
  onChange?: (id: string) => void;
  ariaLabel?: string;
}

export function Tabs({ tabs, defaultTabId, onChange, ariaLabel = "Pestañas" }: TabsProps) {
  const [activeId, setActiveId] = useState(defaultTabId ?? tabs.find((t) => !t.disabled)?.id ?? tabs[0]?.id);
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0];

  function select(id: string) {
    setActiveId(id);
    onChange?.(id);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    const enabled = tabs.filter((t) => !t.disabled);
    const idx = enabled.findIndex((t) => t.id === activeId);
    if (e.key === "ArrowRight") select(enabled[(idx + 1) % enabled.length].id);
    if (e.key === "ArrowLeft") select(enabled[(idx - 1 + enabled.length) % enabled.length].id);
  }

  return (
    <div>
      <div className="ds-tabs" role="tablist" aria-label={ariaLabel} onKeyDown={onKeyDown}>
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`tab-${tab.id}`}
            aria-selected={tab.id === active?.id}
            aria-controls={`panel-${tab.id}`}
            disabled={tab.disabled}
            className={`ds-tabs__tab${tab.id === active?.id ? " ds-tabs__tab--active" : ""}`}
            onClick={() => select(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {active && (
        <div
          className="ds-tabs__panel"
          role="tabpanel"
          id={`panel-${active.id}`}
          aria-labelledby={`tab-${active.id}`}
        >
          {active.content}
        </div>
      )}
    </div>
  );
}
