import { act } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";

import type { BackupProgress } from "@/lib/bindings";
import { useBackupRun } from "@/stores/backupRun";

function event(runId: string, done = 0): BackupProgress {
  return {
    runId,
    phase: "files",
    done,
    total: 10,
    bytesDone: done * 10,
    bytesTotal: 100,
    label: "正在打包书库文件…",
  };
}

beforeEach(() => {
  useBackupRun.setState({ progress: null, result: null, collapsed: false, ignoredRunIds: [] });
});

describe("备份进度", () => {
  it("结束后迟到的同一轮事件不会再让胶囊出现", () => {
    act(() => useBackupRun.getState().report(event("a")));
    expect(useBackupRun.getState().progress?.runId).toBe("a");

    act(() => useBackupRun.getState().clear());
    expect(useBackupRun.getState().progress).toBeNull();

    act(() => useBackupRun.getState().report(event("a", 10)));
    expect(useBackupRun.getState().progress).toBeNull();
  });

  it("新一轮的事件会顶掉上一轮，旧事件随后到也不能覆盖", () => {
    act(() => useBackupRun.getState().report(event("old")));
    act(() => useBackupRun.getState().clear());

    act(() => useBackupRun.getState().report(event("new", 2)));
    act(() => useBackupRun.getState().report(event("old", 10)));
    expect(useBackupRun.getState().progress?.runId).toBe("new");
    expect(useBackupRun.getState().progress?.done).toBe(2);
  });

  it("完成后留一条可关闭的结果，迟到事件不能把它换回进度条", () => {
    act(() => useBackupRun.getState().report(event("a", 8)));
    act(() =>
      useBackupRun
        .getState()
        .finish({ tone: "success", title: "备份完成", detail: "已备份 4 个文件" }),
    );
    act(() => useBackupRun.getState().clear());

    expect(useBackupRun.getState().result?.detail).toBe("已备份 4 个文件");
    act(() => useBackupRun.getState().report(event("a", 10)));
    expect(useBackupRun.getState().progress).toBeNull();
    expect(useBackupRun.getState().result?.title).toBe("备份完成");

    act(() => useBackupRun.getState().start());
    expect(useBackupRun.getState().result).toBeNull();
  });
});
