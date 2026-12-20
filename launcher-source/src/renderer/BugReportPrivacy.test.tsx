import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import FatalErrorModal from "./components/modals/FatalErrorModal";

it("keeps the description and retries failed collection without copying a placeholder or sending", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const sendReport = vi.fn();
  const writeText = vi.fn();
  const previewReport = vi.fn()
    .mockRejectedValueOnce(new Error("stale game"))
    .mockResolvedValueOnce({ summary: "POE1 새 진단", enabled: true });
  vi.stubGlobal("electronAPI", { previewReport, sendReport });
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const button = (label: string) =>
    Array.from(document.querySelectorAll("button")).find((item) =>
      item.textContent?.includes(label),
    )!;
  try {
    await act(async () => root.render(<FatalErrorModal type="bug" errorDetails="private" />));
    expect(button("보고서 복사").disabled).toBe(true);
    expect(button("디스코드 전송 확인").disabled).toBe(true);
    const input = document.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "로그인 지연");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.body.textContent).toContain("수집 실패");
    await act(async () => button("다시 수집").click());
    expect(previewReport).toHaveBeenCalledTimes(2);
    expect(input.value).toBe("로그인 지연");
    expect(document.body.textContent).toContain("POE1 새 진단");
    expect(button("디스코드 전송 확인").disabled).toBe(false);
    expect(button("보고서 복사").disabled).toBe(false);
    expect(sendReport).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  }
});

it("keeps a stale report blocked after edits until recollection, then traps cancel in the discard dialog", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const sendReport = vi.fn().mockResolvedValueOnce("전송 불가");
  const previewReport = vi.fn().mockResolvedValue({ summary: "POE1", enabled: true });
  vi.stubGlobal("electronAPI", { previewReport, sendReport });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const button = (label: string) =>
    Array.from(document.querySelectorAll("button")).find((item) =>
      item.textContent?.includes(label),
    )!;
  const close = vi.fn();
  try {
    await act(async () => root.render(<FatalErrorModal type="bug" errorDetails="" onClose={close} />));
    await act(async () => button("디스코드 전송 확인").click());
    const input = document.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "증상 변경");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(button("디스코드 전송 확인").disabled).toBe(true);
    await act(async () => button("다시 수집").click());
    expect(previewReport).toHaveBeenCalledTimes(2);
    expect(input.value).toBe("증상 변경");
    expect(button("디스코드 전송 확인").disabled).toBe(false);
    await act(async () => button("닫기").click());
    const cancel = document.querySelector<HTMLButtonElement>('[aria-modal="true"] [data-gamepad-cancel]')!;
    expect(cancel?.textContent).toContain("취소");
    await act(async () => cancel.click());
    expect(input.value).toBe("증상 변경");
    expect(close).not.toHaveBeenCalled();
    expect(sendReport).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  }
});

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
