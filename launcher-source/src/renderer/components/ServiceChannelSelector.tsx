import React, { useEffect, useRef, useState } from "react";

import { AppConfig } from "../../shared/types";
import { SERVICE_CHANNEL_ASSETS } from "../utils/service-channel-assets";
import "./ServiceChannelSelector.css";

type ServiceChannel = AppConfig["serviceChannel"];

interface ServiceChannelSelectorProps {
  channel: ServiceChannel;
  disabled?: boolean;
  onChannelChange: (channel: ServiceChannel) => void;
  onSettingsClick: () => void;
}

const ServiceChannelSelector: React.FC<ServiceChannelSelectorProps> = ({
  channel,
  disabled = false,
  onChannelChange,
  onSettingsClick,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dismiss = () => {
    setIsOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  // Close dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setIsOpen(false);
      }
    };

    if (isOpen) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isOpen]);

  const activeInfo = SERVICE_CHANNEL_ASSETS[channel];

  return (
    <div className="service-channel-container">
      <div className="service-channel-label">서비스 채널</div>
      <div className="service-channel-controls">
        {/* Dropdown Wrapper (Trigger + List) */}
        <div className="dropdown-wrapper" ref={containerRef}
          onKeyDown={(event) => {
            if (isOpen && event.key === "Escape") {
              event.preventDefault();
              dismiss();
            }
          }}
        >
          <button
            type="button"
            ref={triggerRef}
            disabled={disabled}
            aria-expanded={isOpen && !disabled}
            className={`custom-dropdown-trigger ${isOpen && !disabled ? "active" : ""}`}
            aria-disabled={disabled}
            onClick={() => !disabled && setIsOpen(!isOpen)}
          >
            <img
              src={activeInfo.logo}
              alt={activeInfo.alt}
              className="channel-logo"
            />
          </button>

          {/* Dropdown List (Automatic based on shared channel assets) */}
          {isOpen && !disabled && (
            <div className="custom-dropdown-list">
              {(Object.keys(SERVICE_CHANNEL_ASSETS) as ServiceChannel[]).map(
                (key) => {
                  const info = SERVICE_CHANNEL_ASSETS[key];

                  return (
                    <button
                      type="button"
                      autoFocus={channel === key}
                      aria-pressed={channel === key}
                      key={key}
                      className={`custom-dropdown-item ${
                        channel === key ? "selected" : ""
                      }`}
                      onClick={() => {
                        onChannelChange(key);
                        dismiss();
                      }}
                    >
                      <img
                        src={info.logo}
                        alt={info.alt}
                        className="channel-logo"
                      />
                    </button>
                  );
                },
              )}
            </div>
          )}
        </div>

        {/* Settings Button */}
        <button
          className="settings-button"
          onClick={onSettingsClick}
          aria-label="Settings"
          title="설정 (Settings)"
        >
          <span
            className="material-symbols-outlined"
            style={{ fontSize: "20px" }}
          >
            settings
          </span>
        </button>
      </div>
    </div>
  );
};

export default ServiceChannelSelector;
