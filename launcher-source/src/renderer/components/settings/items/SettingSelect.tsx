import React, { useState, useRef, useEffect } from "react";

import { SettingSelect } from "../../../settings/types";
import "../../../settings/Settings.css";

interface Props {
  item: SettingSelect;
  value: string;
  onChange: (id: string, value: string) => void;
}

export const SelectItem: React.FC<Props> = ({ item, value, onChange }) => {
  const [isOpen, setIsOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const dismiss = () => {
    setIsOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };

  // Close dropdown when clicking outside
  useEffect(() => {
    if (!isOpen) return;
    const handleClickOutside = (event: MouseEvent) => {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(event.target as Node)
      ) {
        setIsOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isOpen]);

  const selectedOption = item.options.find((opt) => opt.value === value);

  return (
    <div
      className={`custom-select-container ${isOpen ? "open" : ""}`}
      ref={dropdownRef}
      onKeyDown={(event) => {
        if (isOpen && event.key === "Escape") {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      <button type="button" className="custom-select-header" ref={trigger}
        disabled={item.disabled} aria-expanded={isOpen && !item.disabled}
        onClick={() => setIsOpen(!isOpen)}>
        <span className="selected-value-text">
          {selectedOption ? selectedOption.label : value}
        </span>
        <span className="material-symbols-outlined dropdown-chevron">
          {isOpen ? "expand_less" : "expand_more"}
        </span>
      </button>

      {isOpen && !item.disabled && (
        <div className="custom-select-list">
          {item.options.map((option, index) => (
            <button
              type="button"
              autoFocus={selectedOption ? selectedOption === option : index === 0}
              aria-pressed={value === option.value}
              key={option.value}
              className={`custom-select-option ${
                value === option.value ? "selected" : ""
              }`}
              onClick={() => {
                onChange(item.id, option.value);
                dismiss();
              }}
            >
              <span className="option-label">{option.label}</span>
              {value === option.value && (
                <span className="material-symbols-outlined check-icon">
                  check
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
