// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { useFormDraft } from "./use-form-draft";
import { useWorkspaceScope } from "@/lib/api/workspace-scope";

/**
 * 这些既有用例断言「同一表单在同一空间内的持久化语义」。
 * 草稿键现在带工作空间（US-479：A 的草稿不能落到 B），
 * 因此给它们一个固定空间，把原有语义（脏校验/恢复/丢弃/坏数据）隔离出来验证。
 */
const TEST_WS = "WS-DRAFT";
beforeEach(() => {
  useWorkspaceScope.getState().setWorkspaceId(TEST_WS);
});
function Form({ version = "1" }: { version?: string }) {
  const [open, setOpen] = useState(true);
  const [title, setTitle] = useState("");
  const draft = useFormDraft({
    open,
    scope: "test:product:entity",
    values: { title },
    restore: (v) => setTitle(v.title),
    close: () => setOpen(false),
    version,
  });
  return open ? (
    <div>
      {draft.protection}
      <input aria-label="标题" value={title} onChange={(e) => setTitle(e.target.value)} />
      <button onClick={draft.requestClose}>关闭</button>
      <button
        onClick={() => {
          draft.clear();
          setOpen(false);
        }}
      >
        保存成功
      </button>
    </div>
  ) : (
    <p>已关闭</p>
  );
}
afterEach(() => {
  cleanup();
  localStorage.clear();
  useWorkspaceScope.getState().setWorkspaceId(null);
});

/**
 * 回归（US-479 AC4）：草稿 scope 里的 id 在不同工作空间之间不唯一
 * （`product:new` 每个空间都有）。键里不带 workspace 时，A 空间未保存的内容
 * 会在切到 B 后被当作 B 的草稿恢复——等于把 A 的草稿写进 B。
 *
 * 这里用「预置持久化草稿」验证同一件事，不依赖持久化防抖的时序：
 * 草稿只应出现在它自己的空间里。
 */
it("never restores one workspace's draft inside another workspace", async () => {
  localStorage.setItem(
    `xcart-form:${location.origin}:WS-A::product:new`,
    JSON.stringify({ values: { title: "A 空间草稿" } }),
  );

  function WorkspaceForm() {
    const workspaceId = useWorkspaceScope((state) => state.workspaceId);
    const [title, setTitle] = useState("");
    const draft = useFormDraft({
      open: true,
      scope: "product:new",
      values: { title },
      restore: (v) => setTitle(v.title),
      close: () => {},
    });
    return (
      <div>
        <output data-testid="ws">{workspaceId}</output>
        {draft.protection}
        <input aria-label="标题" value={title} onChange={(e) => setTitle(e.target.value)} />
      </div>
    );
  }

  useWorkspaceScope.getState().setWorkspaceId("WS-A");
  render(<WorkspaceForm />);
  // A 空间：自己的草稿可见（恢复按钮出现）
  await waitFor(() => expect(screen.getByText("发现未保存的草稿。")).toBeTruthy());

  // 切到 B：不得出现 A 的草稿（既不恢复内容，也不提示有草稿）
  useWorkspaceScope.getState().setWorkspaceId("WS-B");
  await waitFor(() => expect(screen.getByTestId("ws").textContent).toBe("WS-B"));
  expect(screen.queryByText("发现未保存的草稿。")).toBeNull();
  expect((screen.getByLabelText("标题") as HTMLInputElement).value).toBe("");

  // 切回 A：草稿仍在
  useWorkspaceScope.getState().setWorkspaceId("WS-A");
  await waitFor(() => expect(screen.getByText("发现未保存的草稿。")).toBeTruthy());
});

it("protects dirty dismissal and restores the complete retained draft after remount", async () => {
  const view = render(<Form />);
  await new Promise((r) => setTimeout(r, 20));
  fireEvent.change(screen.getByLabelText("标题"), { target: { value: "完整内容" } });
  fireEvent.click(screen.getByText("关闭"));
  expect(screen.getByText("保留未保存的修改？")).toBeTruthy();
  fireEvent.click(screen.getByText("继续编辑"));
  expect((screen.getByLabelText("标题") as HTMLInputElement).value).toBe("完整内容");
  fireEvent.click(screen.getByText("关闭"));
  fireEvent.click(screen.getByText("保留草稿并关闭"));
  expect(screen.getByText("已关闭")).toBeTruthy();
  view.unmount();
  render(<Form version="2" />);
  await waitFor(() => expect(screen.getByText(/服务端内容已更新/)).toBeTruthy());
  expect((screen.getByLabelText("标题") as HTMLInputElement).value).toBe("");
  fireEvent.click(screen.getByText("恢复草稿"));
  expect((screen.getByLabelText("标题") as HTMLInputElement).value).toBe("完整内容");
  fireEvent.click(screen.getByText("保存成功"));
  // 草稿已被清理（localStorage 里还有工作空间 store，不能断言整库为空）
  expect(Object.keys(localStorage).filter((key) => key.startsWith("xcart-form:"))).toEqual([]);
});
it("explicit discard removes the persisted draft", async () => {
  render(<Form />);
  await new Promise((r) => setTimeout(r, 20));
  fireEvent.change(screen.getByLabelText("标题"), { target: { value: "放弃内容" } });
  fireEvent.click(screen.getByText("关闭"));
  fireEvent.click(screen.getByText("放弃修改"));
  expect(screen.getByText("已关闭")).toBeTruthy();
  // 草稿已被清理（localStorage 里还有工作空间 store，不能断言整库为空）
  expect(Object.keys(localStorage).filter((key) => key.startsWith("xcart-form:"))).toEqual([]);
});
it("does not overwrite the form with a malformed persisted draft", async () => {
  localStorage.setItem(
    `xcart-form:${location.origin}:${TEST_WS}::test:product:entity`,
    JSON.stringify({ values: { title: 123 } }),
  );
  render(<Form />);
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("草稿无法读取"));
  expect((screen.getByLabelText("标题") as HTMLInputElement).value).toBe("");
});
