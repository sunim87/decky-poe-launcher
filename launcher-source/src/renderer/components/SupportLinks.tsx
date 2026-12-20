import React, { useMemo, useState, useEffect } from "react";

import "./SupportLinks.css";

import { AppConfig } from "../../shared/types";
import { SUPPORT_URLS } from "../../shared/urls";
import iconDiscord from "../assets/icon-discord.svg?raw";
import { VersionService, RemoteVersions } from "../services/VersionService";

interface SupportLinkItemDef {
  id: string;
  type: "link" | "separator";
  defaultLabel?: string;
  icon?: string;
  defaultDisabled?: boolean;
  onClick?: () => void;
}

const SupportLinkItemRenderer: React.FC<{
  item: SupportLinkItemDef;
}> = ({ item }) => {
  if (item.type === "separator") {
    return <div className="support-separator" />;
  }
  const { defaultDisabled: disabled, defaultLabel: label } = item;

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={item.onClick}
      className={`support-link ${disabled ? "disabled" : ""}`}
      style={
        disabled
          ? { opacity: 0.5, cursor: "not-allowed" }
          : { cursor: "pointer" }
      }
    >
      {item.icon && (
        <span
          className="support-link-icon-wrapper"
          style={{
            width: "20px",
            height: "20px",
            marginRight: "10px",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {item.icon.includes("<svg") ? (
            <span
              className="support-link-icon"
              style={{
                width: "100%",
                height: "100%",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "currentColor",
              }}
              dangerouslySetInnerHTML={{ __html: item.icon }}
            />
          ) : (
            <span
              className="material-symbols-outlined support-link-icon"
              style={{ fontSize: "20px" }}
            >
              {item.icon}
            </span>
          )}
        </span>
      )}
      {label}
    </button>
  );
};

interface SupportLinksProps {
  config?: Pick<AppConfig, "serviceChannel" | "activeGame" | "knownGameVersions">;
  repairDisabled: boolean;
  remoteVersions?: RemoteVersions | null;
  onForcedRepairRequest?: (versionInfo: {
    version: string;
    webRoot: string;
    timestamp: string | number;
  }) => void;
  onPatchReservationRequest?: () => void;
  onFontManagerSettingsRequest?: () => void;
}

const SupportLinks: React.FC<SupportLinksProps> = ({
  config,
  repairDisabled,
  remoteVersions,
  onForcedRepairRequest,
  onPatchReservationRequest,
  onFontManagerSettingsRequest,
}) => {
  // [SteamDeck] 시스템 폰트 설치가 PowerShell/Win32 API 의존이라 덱에서는
  // 동작하지 않으므로 폰트 메뉴를 숨긴다
  const [isSteamDeck, setIsSteamDeck] = useState(false);
  useEffect(() => {
    window.electronAPI
      ?.isSteamDeck?.()
      .then((value) => setIsSteamDeck(Boolean(value)))
      .catch(() => setIsSteamDeck(false));
  }, []);

  // Resolve the version from the very same selection the repair modal uses.
  // A delayed second config fetch could supply the previous game's web root.
  const repair = useMemo(() => {
    if (!config) return null;
    const { activeGame, serviceChannel, knownGameVersions } = config;
    const local = knownGameVersions?.[`${activeGame}_${serviceChannel}`];
    const remote = VersionService.getRemoteVersionForGame(remoteVersions ?? null, activeGame);
    const latest = local && remote
      ? VersionService.compareVersions(remote.version, local.version) >= 0 ? remote : local
      : local || remote;
    return latest?.webRoot ? latest : null;
  }, [config, remoteVersions]);

  const linkDefinitions = useMemo<SupportLinkItemDef[]>(
    () => [
      {
        id: "patch_reservation",
        type: "link",
        icon: "schedule",
        defaultLabel: "게임 패치 예약",
        onClick: () => {
          if (onPatchReservationRequest) {
            onPatchReservationRequest();
          }
        },
      },
      ...(isSteamDeck
        ? []
        : [
            {
              id: "font_manager",
              type: "link",
              icon: "font_download",
              defaultLabel: "커스텀 폰트 설정",
              onClick: () => {
                if (onFontManagerSettingsRequest) {
                  onFontManagerSettingsRequest();
                }
              },
            } as SupportLinkItemDef,
          ]),
      {
        id: "force_restore",
        type: "link",
        icon: "build",
        defaultLabel: `실행 파일 강제 복구 ( ${!config ? "확인 불가" : repair?.version || "알 수 없음"} )`,
        defaultDisabled: !config || repairDisabled,
        onClick: () => onForcedRepairRequest?.({
          version: repair?.version ?? "",
          webRoot: repair?.webRoot ?? "",
          timestamp: repair?.timestamp ?? 0,
        }),
      },
      { id: "sep_1", type: "separator" },
      {
        id: "patch_notes",
        type: "link",
        defaultLabel: "패치 노트",
        icon: "history",
        onClick: () => window.dispatchEvent(new CustomEvent("SHOW_CHANGELOGS")),
      },
      {
        id: "bug_report",
        type: "link",
        defaultLabel: "버그 제보",
        icon: "bug_report",
        onClick: () => {
          window.dispatchEvent(new CustomEvent("SHOW_REPORT_MODAL", { detail: {
            type:"bug",errorDetails:"",errorSummary:""
          }}));
        },
      },
      { id: "sep_2", type: "separator" },
      {
        id: "discord_invite",
        type: "link",
        defaultLabel: "공식 디스코드",
        icon: iconDiscord,
        onClick: () => {
          window.open(SUPPORT_URLS.DISCORD_INVITE, "_blank");
        },
      },
      { id: "sep_3", type: "separator" },
      {
        id: "donation",
        type: "link",
        defaultLabel: "후원하기",
        icon: "local_cafe",
        onClick: () => {
          window.open(SUPPORT_URLS.DONATION, "_blank");
        },
      },
    ],
    [
      onFontManagerSettingsRequest,
      onForcedRepairRequest,
      onPatchReservationRequest,
      config,
      repair,
      repairDisabled,
      isSteamDeck,
    ],
  );

  return (
    <div className="support-links-wrapper">
      {linkDefinitions.map((def) => (
        <SupportLinkItemRenderer key={def.id} item={def} />
      ))}
    </div>
  );
};

export default SupportLinks;
