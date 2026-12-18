import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import FatalErrorModal from "./components/modals/FatalErrorModal";

it("uses the masked preview for both clipboard copy and the consent request", async () => {
  const summary = "[카카오 인증 정보 전달] 수신 미확인";
  const sendReport = vi.fn(async () => "취소");
  const writeText = vi.fn(async (_text: string) => undefined);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("electronAPI", {
    previewReport: async () => ({ summary, enabled: true }),
    sendReport,
  });
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  vi.useFakeTimers();
  const root = createRoot(
    document.body.appendChild(document.createElement("div")),
  );
  const button = (label: string) =>
    Array.from(document.querySelectorAll("button")).find((item) =>
      item.textContent?.includes(label),
    )!;
  try {
    await act(async () =>
      root.render(<FatalErrorModal type="bug" errorDetails="privateError" />),
    );
    const input = document.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(
        input,
        "게임 실행 후 접속 해제\n--kakao\nprivateToken\nprivateCode",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const masked = "게임 실행 후 접속 해제\n[카카오 실행 정보 제외]";
    expect(document.body.textContent).toContain(
      summary + "\n\n증상\n" + masked,
    );
    await act(async () => button("보고서 복사").click());
    expect(writeText).toHaveBeenCalledOnce();
    expect(writeText.mock.calls[0][0]).toContain(masked);
    expect(writeText.mock.calls[0][0]).not.toMatch(/private|--kakao/);
    expect(sendReport).not.toHaveBeenCalled();
    await act(async () => button("디스코드 전송 확인").click());
    expect(sendReport).toHaveBeenCalledExactlyOnceWith(summary, masked);
    await act(async () => vi.advanceTimersByTimeAsync(2100));
    const pasted = "가".repeat(994) + " Cedar@example.org 로그인 오류";
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(input, pasted.slice(0, input.maxLength));
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const expected = "가".repeat(994) + " […] 로";
    expect(document.body.textContent).toContain(
      summary + "\n\n증상\n" + expected,
    );
    await act(async () => button("보고서 복사").click());
    expect(writeText.mock.calls[1][0]).not.toContain("Cedar");
    await act(async () => button("디스코드 전송 확인").click());
    expect(sendReport).toHaveBeenLastCalledWith(summary, expected);
  } finally {
    await act(async () => root.unmount());
    document.body.replaceChildren();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
