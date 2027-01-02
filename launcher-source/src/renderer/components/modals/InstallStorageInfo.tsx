import React from "react";

import type { ActiveGame, GameInstallPathDiagnostics, InstallStorage, ServiceChannel } from "../../../shared/types";

// "Storage: ... available space" in the official Steam Windows requirements
// (minimum and recommended are the same), checked 2027-01-02.
const REQUIRED_GB: Record<ActiveGame, number> = {
  // https://store.steampowered.com/app/238960/Path_of_Exile/
  POE1: 40,
  // https://store.steampowered.com/app/2694490/Path_of_Exile_2/
  POE2: 155,
};

// Round down so that a drive just below the requirement never looks sufficient.
function formatGB(bytes: number) {
  if (bytes > 0 && bytes < 1e8) return "0.1 GB 미만";
  return `${(Math.floor(bytes / 1e8) / 10).toLocaleString("ko-KR")} GB`;
}

/** Reads the drives again for every new path check, and starts over (see its key) for another game. */
export const InstallStorageInfo: React.FC<{
  serviceId: ServiceChannel;
  gameId: ActiveGame;
  diagnostics: GameInstallPathDiagnostics;
}> = ({ serviceId, gameId, diagnostics }) => {
  const [drives, setDrives] = React.useState<InstallStorage[] | null>();

  React.useEffect(() => {
    let current = true;
    // Only informational: a failed or slow reply must not hold up the install.
    void (async () => {
      let result: InstallStorage[] | null = null;
      try {
        const reply = await window.electronAPI?.getInstallStorage?.(serviceId, gameId);
        if (Array.isArray(reply) && reply.length) result = reply;
      } catch { /* shown as unavailable */ }
      if (current) setDrives(result);
    })();
    return () => { current = false; };
  }, [serviceId, gameId, diagnostics]);

  const required = REQUIRED_GB[gameId];
  return (
    <section className="game-path-storage" aria-label="설치 저장공간">
      <div className="game-path-storage-row">
        <div className="game-path-storage-required">
          <span>{gameId} 필요 여유 공간</span>
          <strong>{required} GB</strong>
        </div>
        <ul aria-label="사용 가능한 공간" aria-busy={drives === undefined}>
          {drives?.map(({ label, availableBytes }, index) => {
            const low = availableBytes !== null && availableBytes < required * 1e9;
            return (
              <li key={index} className={availableBytes === null ? "is-unknown" : low ? "is-low" : ""}>
                <span title={label}>{label}</span>
                <strong>
                  {availableBytes === null
                    ? "확인 불가"
                    : `${formatGB(availableBytes)} 사용 가능${low ? " · 부족" : ""}`}
                </strong>
              </li>
            );
          }) ?? (
            <li className="is-unknown">
              <span>기기 여유 공간</span>
              <strong>{drives === undefined ? "확인 중..." : "확인 불가"}</strong>
            </li>
          )}
        </ul>
      </div>
      <p>
        Steam 공식 안내 기준이며 실제 설치·패치 용량은 달라질 수 있습니다. 설치 위치는{" "}
        {serviceId === "GGG" ? "브라우저에서 받은 설치 프로그램" : "‘설치하기’로 열리는 설치 프로그램"}에서 정합니다.
      </p>
    </section>
  );
};
