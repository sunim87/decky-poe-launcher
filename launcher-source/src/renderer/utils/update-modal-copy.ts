import { UpdateStatus } from "../../shared/types";

export const getUpdateModalCopy = (status: UpdateStatus) => {
  if (status.state === "error") {
    return {
      title: "런처 업데이트를 완료하지 못했습니다",
      messageLines: [
        status.message?.replace(/^Error:\s*/, "") ||
          "인터넷 연결과 저장 공간을 확인한 뒤 다시 시도해 주세요.",
      ],
      primaryActionText: "다시 시도",
    };
  }

  if (status.state === "downloading") {
    return {
      title: "업데이트 다운로드 중...",
      messageLines: [
        "PoE Unofficial Launcher의 새 버전을 다운로드하고 있습니다.",
        "다운로드가 완료되면 설치를 진행할 수 있습니다.",
      ],
      primaryActionText: "다운로드 중...",
    };
  }

  if (status.state === "downloaded") {
    return {
      title: "업데이트 준비 완료!",
      messageLines: [
        "다운로드가 완료되었습니다.",
        "런처를 재시작하여 설치를 완료할까요?",
      ],
      primaryActionText: "재시작하여 설치",
    };
  }

  return {
    title: "새로운 업데이트가 있습니다!",
    messageLines: [
      "PoE Unofficial Launcher의 새로운 버전이 출시되었습니다.",
      "지금 다운로드하시겠습니까?",
    ],
    primaryActionText: "다운로드 시작",
  };
};
