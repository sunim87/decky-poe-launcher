import React from "react";

import ConfigViewer, { ConfigViewerProps } from "./ConfigViewer";
import LogViewer, { LogViewerProps } from "./LogViewer";
import { DebugModule } from "./types";
import { maskSharedText } from "../../../shared/report-description";

// Exported files get shared. The console itself still shows the full text.
const exportLogs = (logs: LogViewerProps["logState"]["all"]) =>
  logs
    .map(
      (l) =>
        `[${new Date(l.timestamp).toLocaleTimeString()}] [${l.type}] ${maskSharedText(l.content)}${
          l.count && l.count > 1 ? ` (x${l.count})` : ""
        }`,
    )
    .join("\n");

export const LogModule: DebugModule<
  { logState: LogViewerProps["logState"] },
  LogViewerProps
> = {
  id: "log-module",
  order: 1,
  position: "left",
  getTabs: ({ logState }) => {
    const types = Object.keys(logState.byType).sort((a, b) => {
      const pA = logState.byType[a][0]?.priority ?? 9999;
      const pB = logState.byType[b][0]?.priority ?? 9999;
      if (pA !== pB) return pA - pB;
      return a.localeCompare(b);
    });

    return [
      { id: "ALL", label: "ALL", color: "#969696" },
      ...types.map((type) => ({
        id: type,
        label: type.toUpperCase(),
        color: logState.byType[type][0]?.typeColor || "#ce9178",
      })),
    ];
  },
  renderPanel: (activeTabId, props) => (
    <LogViewer {...props} filter={activeTabId} />
  ),
  getExportSources: ({ logState }) => {
    const types = Object.keys(logState.byType).sort((a, b) => {
      const pA = logState.byType[a][0]?.priority ?? 9999;
      const pB = logState.byType[b][0]?.priority ?? 9999;
      if (pA !== pB) return pA - pB;
      return a.localeCompare(b);
    });

    const sources = [
      {
        id: "log-all",
        label: "📄 ALL LOGS",
        getFiles: () => [
          {
            name: "all.log",
            content: exportLogs(logState.all),
          },
        ],
      },
      ...types.map((type) => ({
        id: `log-${type}`,
        label: `📝 ${type.toUpperCase()} LOGS`,
        getFiles: () => [
          {
            name: `${type.toLowerCase()}.log`,
            content: exportLogs(logState.byType[type]),
          },
        ],
      })),
    ];
    return sources;
  },
};

// Exported files get shared. The console itself still shows these values.
const ACCOUNT_KEYS = new Set(["kakaoAccountId", "gggAccountId"]);

export const ConfigModule: DebugModule<
  { currentConfig: ConfigViewerProps["currentConfig"] },
  ConfigViewerProps
> = {
  id: "config-module",
  order: 100,
  position: "right",
  getTabs: () => [
    { id: "RAW CONFIGS", label: "⚙️ RAW CONFIGS", color: "#007acc" },
  ],
  renderPanel: (_activeTabId, props) => <ConfigViewer {...props} />,
  getExportSources: ({ currentConfig }) => [
    {
      id: "raw-configs",
      label: "⚙️ RAW CONFIGS",
      optional: true,
      getFiles: () => [
        {
          name: "raw_config.json",
          content: JSON.stringify(
            Object.fromEntries(
              Object.entries(currentConfig).filter(
                ([key]) => !ACCOUNT_KEYS.has(key),
              ),
            ),
            null,
            2,
          ),
        },
      ],
    },
  ],
};
