// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Product, ProductRelationshipView } from "@x-cartographer/shared";
import { RelationshipSheet } from "../relationship-sheet";

afterEach(cleanup);

const products = [
  { id: "PROD-1", name: "x-scryer" },
  { id: "PROD-2", name: "x-courier" },
] as Product[];

const existing: ProductRelationshipView = {
  id: "REL-001",
  consumer_product_id: "PROD-1",
  provider_product_id: "PROD-2",
  kind: "consumes_data",
  name: "频道实时消息",
  description: "原有用途说明",
  status: "active",
  provenance: "human_asserted",
  basis: "原依据",
  revision: 3,
  created_at: "2026-10-30T00:00:00.000Z",
  updated_at: "2026-10-30T00:00:00.000Z",
  consumer: { id: "PROD-1", name: "x-scryer" },
  provider: { id: "PROD-2", name: "x-courier" },
};

type CreateInput = { payload: Record<string, unknown>; idempotencyKey: string };
type UpdateInput = { id: string; expectedRevision: number; payload: Record<string, unknown>; idempotencyKey: string };
type RetireInput = { id: string; expectedRevision: number; reason: string; idempotencyKey: string };

type CreateFailure = { kind: "unknown"; message: string } | null;
type UpdateFailure = { kind: "conflict"; message: string; current: ProductRelationshipView } | null;

function renderSheet(overrides: {
  editing?: ProductRelationshipView | null;
  onCreate?: (input: CreateInput) => Promise<CreateFailure>;
  onUpdate?: (input: UpdateInput) => Promise<UpdateFailure>;
  onRetire?: (input: RetireInput) => Promise<null>;
  onOpenChange?: (open: boolean) => void;
}) {
  // 显式标注实现签名：否则 vi.fn 推断出无参元组，mock.calls[0][0] 取不到输入
  const onCreate = vi.fn(
    overrides.onCreate ?? (async (_input: CreateInput): Promise<CreateFailure> => null),
  );
  const onUpdate = vi.fn(
    overrides.onUpdate ?? (async (_input: UpdateInput): Promise<UpdateFailure> => null),
  );
  const onRetire = vi.fn(
    overrides.onRetire ?? (async (_input: RetireInput): Promise<null> => null),
  );
  const onOpenChange = vi.fn(overrides.onOpenChange ?? ((_open: boolean) => {}));
  render(
    <RelationshipSheet
      open
      onOpenChange={onOpenChange}
      products={products}
      editing={overrides.editing ?? null}
      onCreate={onCreate}
      onUpdate={onUpdate}
      onRetire={onRetire}
    />,
  );
  return { onCreate, onUpdate, onRetire, onOpenChange };
}

describe("登记关系", () => {
  it("句子预览跟着方向与名称变化，缺必填不发请求", async () => {
    const { onCreate } = renderSheet({});
    expect(screen.getByText(/（使用方）/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/使用方/), { target: { value: "PROD-1" } });
    fireEvent.change(screen.getByLabelText(/提供方/), { target: { value: "PROD-2" } });
    fireEvent.change(screen.getByLabelText(/协作名称/), { target: { value: "频道实时消息" } });
    await waitFor(() =>
      expect(screen.getByText("x-scryer 消费 x-courier 提供的「频道实时消息」")).toBeTruthy(),
    );

    fireEvent.click(screen.getByRole("button", { name: "登记关系" }));
    await waitFor(() => expect(screen.getAllByRole("alert").length).toBeGreaterThan(0));
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("缺省提交 planned 与 agent_inferred，不因填写依据推断 active", async () => {
    const { onCreate } = renderSheet({});
    fireEvent.change(screen.getByLabelText(/使用方/), { target: { value: "PROD-1" } });
    fireEvent.change(screen.getByLabelText(/提供方/), { target: { value: "PROD-2" } });
    fireEvent.change(screen.getByLabelText(/协作名称/), { target: { value: "共享库" } });
    fireEvent.change(screen.getByLabelText(/依据/), { target: { value: "已在生产调用" } });
    fireEvent.change(screen.getByLabelText(/变更理由/), { target: { value: "登记" } });
    fireEvent.click(screen.getByRole("button", { name: "登记关系" }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    const input = onCreate.mock.calls[0]![0] as CreateInput;
    expect(input.payload).toMatchObject({
      consumerProductId: "PROD-1",
      providerProductId: "PROD-2",
      status: "planned",
      provenance: "agent_inferred",
    });
    expect(input.idempotencyKey).toMatch(/^web-/);
  });

  it("结果未知时复用同一幂等键与同一 payload 重试", async () => {
    const onCreate = vi.fn(async (_input: CreateInput) => ({ kind: "unknown" as const, message: "响应丢失" }));
    renderSheet({ onCreate });
    fireEvent.change(screen.getByLabelText(/使用方/), { target: { value: "PROD-1" } });
    fireEvent.change(screen.getByLabelText(/提供方/), { target: { value: "PROD-2" } });
    fireEvent.change(screen.getByLabelText(/协作名称/), { target: { value: "共享库" } });
    fireEvent.change(screen.getByLabelText(/依据/), { target: { value: "b" } });
    fireEvent.change(screen.getByLabelText(/变更理由/), { target: { value: "r" } });

    fireEvent.click(screen.getByRole("button", { name: "登记关系" }));
    await waitFor(() => expect(screen.getByText(/请求结果未知/)).toBeTruthy());
    // 不能宣称已回滚：文案说明可能已写入
    expect(screen.getByText(/可能已写入/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "登记关系" }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2));
    const first = onCreate.mock.calls[0]![0] as CreateInput;
    const second = onCreate.mock.calls[1]![0] as CreateInput;
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(second.payload).toEqual(first.payload);
  });

  it("改动内容后重试使用新幂等键", async () => {
    const onCreate = vi.fn(async (_input: CreateInput) => ({ kind: "unknown" as const, message: "响应丢失" }));
    renderSheet({ onCreate });
    fireEvent.change(screen.getByLabelText(/使用方/), { target: { value: "PROD-1" } });
    fireEvent.change(screen.getByLabelText(/提供方/), { target: { value: "PROD-2" } });
    fireEvent.change(screen.getByLabelText(/协作名称/), { target: { value: "共享库" } });
    fireEvent.change(screen.getByLabelText(/依据/), { target: { value: "b" } });
    fireEvent.change(screen.getByLabelText(/变更理由/), { target: { value: "r" } });
    fireEvent.click(screen.getByRole("button", { name: "登记关系" }));
    await waitFor(() => expect(screen.getByText(/请求结果未知/)).toBeTruthy());

    fireEvent.change(screen.getByLabelText(/协作名称/), { target: { value: "共享库（改）" } });
    fireEvent.click(screen.getByRole("button", { name: "登记关系" }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2));
    expect((onCreate.mock.calls[1]![0] as CreateInput).idempotencyKey).not.toBe(
      (onCreate.mock.calls[0]![0] as CreateInput).idempotencyKey,
    );
  });
});

describe("修改与撤销", () => {
  it("编辑提交带提交时的 revision，清空的描述以空串发送", async () => {
    const { onUpdate } = renderSheet({ editing: existing });
    fireEvent.change(screen.getByLabelText(/用途说明/), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText(/变更理由/), { target: { value: "清空用途" } });
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    const input = onUpdate.mock.calls[0]![0] as UpdateInput;
    expect(input.expectedRevision).toBe(3);
    // 清空描述必须真的发送空串，否则旧内容留在库里
    expect(input.payload).toHaveProperty("description", "");
  });

  it("身份字段在编辑态不可改（只读展示）", () => {
    renderSheet({ editing: existing });
    expect(screen.queryByLabelText(/使用方/)).toBeNull();
    expect(screen.queryByLabelText(/协作名称/)).toBeNull();
    expect(screen.getByText(/创建后不可修改/)).toBeTruthy();
  });

  it("冲突时展示服务端当前内容并保留本地输入，不自动重试", async () => {
    const current = { ...existing, revision: 5, basis: "服务端新依据", status: "planned" as const };
    const onUpdate = vi.fn(async (_input: UpdateInput) => ({
      kind: "conflict" as const,
      message: "关系已更新到 revision 5",
      current,
    }));
    renderSheet({ editing: existing, onUpdate });
    fireEvent.change(screen.getByLabelText(/依据/), { target: { value: "本地新依据" } });
    fireEvent.change(screen.getByLabelText(/变更理由/), { target: { value: "尝试更新" } });
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));

    await waitFor(() => expect(screen.getByText(/与服务端当前内容冲突/)).toBeTruthy());
    expect(screen.getByText(/服务端当前内容（修订 5）/)).toBeTruthy();
    expect(screen.getByText("依据：服务端新依据")).toBeTruthy();
    // 本地输入保留
    expect((screen.getByLabelText(/依据/) as HTMLTextAreaElement).value).toBe("本地新依据");
    // 未自动重试
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it("撤销必须填理由；撤销有独立请求且带当前 revision", async () => {
    const { onRetire } = renderSheet({ editing: existing });
    fireEvent.click(screen.getByRole("button", { name: "撤销关系" }));
    await waitFor(() => expect(screen.getByText("请填写撤销理由")).toBeTruthy());
    expect(onRetire).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("撤销理由"), { target: { value: "停止使用" } });
    fireEvent.click(screen.getByRole("button", { name: "撤销关系" }));
    await waitFor(() => expect(onRetire).toHaveBeenCalledTimes(1));
    const input = onRetire.mock.calls[0]![0] as RetireInput;
    expect(input).toMatchObject({ id: "REL-001", expectedRevision: 3, reason: "停止使用" });
  });

  it("已撤销关系只读：没有保存/撤销入口", () => {
    renderSheet({ editing: { ...existing, status: "retired" } });
    expect(screen.queryByRole("button", { name: "保存修改" })).toBeNull();
    expect(screen.queryByLabelText("撤销理由")).toBeNull();
    expect(screen.getByText(/该关系已撤销，只读/)).toBeTruthy();
  });

  it("脏表单关闭需要确认，不直接丢弃", async () => {
    const onOpenChange = vi.fn();
    renderSheet({ onOpenChange });
    fireEvent.change(screen.getByLabelText(/协作名称/), { target: { value: "未保存名称" } });
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.getByText(/有未保存的修改/)).toBeTruthy());
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "放弃修改" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });
});
