"use client";
import { useFormDraft } from "@/lib/hooks/use-form-draft";
import { useWorkspaceReadOnly } from "@/features/workspaces/lib/use-workspaces";

/**
 * 产品创建对话框组件
 */

import { useState } from "react";
import { FolderOpen } from "lucide-react";
import { validateProjectName } from "@/features/projects/api";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Textarea,
} from "@x-cartographer/ui";
import { useProjectActions } from "../hooks";
import { toast } from "sonner";

/**
 * 产品创建表单数据
 */
interface CreateFormData {
  name: string;
  description: string;
  workspace_dir: string;
}

/**
 * 产品创建对话框
 */
export function ProjectCreateDialog({
  open,
  onOpenChange,
  onSuccess,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess: (projectId: string) => void;
}) {
  const { createProject } = useProjectActions();
  /**
   * 只读防御（归档空间整域只读）。
   *
   * 页头已禁用入口，但对话框自身也判断一次：`open` 可以由 URL 状态、测试或未来其它
   * 入口触发，把「是否可写」只放在调用方，等于给每条新入口留一个缺口。
   * 服务端最终仍会 403 workspace_archived；这里禁止的是让用户白填一遍表单。
   */
  const { readOnly } = useWorkspaceReadOnly();

  const [isLoading, setIsLoading] = useState(false);

  // 创建表单状态
  const [formData, setFormData] = useState<CreateFormData>({
    name: "",
    description: "",
    workspace_dir: "",
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const formDraft = useFormDraft({
    open,
    scope: "product:new",
    values: { formData },
    restore: (v) => setFormData(v.formData),
    close: () => onOpenChange(false),
    saving: isLoading,
  });

  /**
   * 验证表单
   */
  const validateForm = (): boolean => {
    const newErrors: Record<string, string> = {};

    // 验证名称
    const nameValidation = validateProjectName(formData.name);
    if (!nameValidation.valid) {
      newErrors.name = nameValidation.errors[0];
    }

    // 验证描述
    if (formData.description.length > 1000) {
      newErrors.description = "描述不能超过 1000 个字符";
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  /**
   * 处理表单提交
   */
  const handleSubmit = async () => {
    if (readOnly) {
      // 不在只读空间发起写请求：给出可读原因而不是等 403
      setErrors((prev) => ({
        ...prev,
        submit: "当前工作空间已归档（只读），不能创建产品；请先在「工作空间」页解除归档。",
      }));
      return;
    }
    if (!validateForm()) {
      return;
    }

    setIsLoading(true);
    try {
      const project = await createProject({
        name: formData.name.trim(),
        description: formData.description.trim() || undefined,
        workspace_dir: formData.workspace_dir.trim() || undefined,
      });

      toast.success("产品创建成功", { description: `已创建产品 "${formData.name.trim()}"` });

      formDraft.clear();
      onSuccess(project.id);
      resetForm();
    } catch (error) {
      toast.error("创建失败", { description: error instanceof Error ? error.message : "未知错误" });
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * 重置表单
   */
  const resetForm = () => {
    setFormData({
      name: "",
      description: "",
      workspace_dir: "",
    });
    setErrors({});
  };

  /**
   * 处理关闭
   */
  const handleClose = () => {
    formDraft.requestClose();
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-lg">
        {formDraft.protection}
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FolderOpen className="h-5 w-5" />
            创建新产品
          </DialogTitle>
          <DialogDescription>创建新的产品来管理您的产品路线图和用户故事地图</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 pt-4">
          <div className="space-y-2">
            <Label htmlFor="name">产品名称 *</Label>
            <Input
              id="name"
              placeholder="输入产品名称"
              value={formData.name}
              onChange={(e) => setFormData((prev) => ({ ...prev, name: e.target.value }))}
              className={errors.name ? "border-destructive" : ""}
            />
            {errors.name && <p className="text-sm text-destructive">{errors.name}</p>}
          </div>

          <div className="space-y-2">
            <Label htmlFor="description">产品描述</Label>
            <Textarea
              id="description"
              placeholder="输入产品描述（可选）"
              value={formData.description}
              onChange={(e) =>
                setFormData((prev) => ({
                  ...prev,
                  description: e.target.value,
                }))
              }
              rows={3}
            />
            {errors.description && <p className="text-sm text-destructive">{errors.description}</p>}
          </div>

          <div className="space-y-2">
            <Label>技术栈</Label>
            <p className="text-xs text-muted-foreground">
              技术栈在架构页维护（来自该产品 ADR 的生效设置）。创建后到该产品架构页登记。
            </p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="workspace-dir">源代码工作空间</Label>
            <Input
              id="workspace-dir"
              placeholder="/path/to/your/project"
              value={formData.workspace_dir}
              onChange={(e) =>
                setFormData((prev) => ({
                  ...prev,
                  workspace_dir: e.target.value,
                }))
              }
              className="font-mono text-sm"
            />
            <p className="text-xs text-muted-foreground">
              AI 编码代理执行任务时的工作目录（可选，支持后续修改）
            </p>
          </div>
        </div>

        {readOnly && (
          <p role="alert" className="text-sm text-destructive">
            当前工作空间已归档（只读），不能创建产品；请先在「工作空间」页解除归档。
          </p>
        )}
        {errors.submit && (
          <p role="alert" className="text-sm text-destructive">
            {errors.submit}
          </p>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={handleClose} disabled={isLoading}>
            取消
          </Button>
          <Button onClick={handleSubmit} disabled={isLoading || readOnly}>
            {isLoading ? "创建中..." : "创建"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
