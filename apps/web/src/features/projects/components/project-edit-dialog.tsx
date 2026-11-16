"use client";
import { useFormDraft } from "@/lib/hooks/use-form-draft";
import { useWorkspaceReadOnly } from "@/features/workspaces/lib/use-workspaces";

/**
 * 产品编辑对话框组件
 */

import { useState, useEffect } from "react";
import { FolderOpen } from "lucide-react";
import type { Product } from "@x-cartographer/shared";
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
 * 产品编辑表单数据
 */
interface EditFormData {
  name: string;
  description: string;
  workspace_dir: string;
}

/**
 * 从产品数据初始化表单
 */
function projectToFormData(project: Product): EditFormData {
  return {
    name: project.name,
    description: project.description || "",
    // 技术栈不再由此处维护：权威来源是 ADR current（架构页）。
    // 既废弃的 metadata.tech_stack 既不读也不写，避免与 ADR 形成第二个事实源。
    workspace_dir: project.settings?.workspace_dir || "",
  };
}

/**
 * 产品编辑对话框
 */
export function ProjectEditDialog({
  project,
  open,
  onOpenChange,
  onSuccess,
}: {
  project: Product;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess?: (product: Product) => void;
}) {
  const { updateProject } = useProjectActions();

  const [isLoading, setIsLoading] = useState(false);
  const [formData, setFormData] = useState<EditFormData>(projectToFormData(project));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const formDraft = useFormDraft({
    open,
    scope: `product:${project.id}`,
    values: { formData },
    restore: (v) => setFormData(v.formData),
    close: () => onOpenChange(false),
    saving: isLoading,
    version: project.updated_at,
  });

  // 当产品数据变化时重置表单
  useEffect(() => {
    if (open) {
      setFormData(projectToFormData(project));
      setErrors({});
    }
  }, [open, project]);

  /**
   * 验证表单
   */
  const validateForm = (): boolean => {
    const newErrors: Record<string, string> = {};

    const nameValidation = validateProjectName(formData.name);
    if (!nameValidation.valid) {
      newErrors.name = nameValidation.errors[0];
    }

    if (formData.description.length > 1000) {
      newErrors.description = "描述不能超过 1000 个字符";
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  /**
   * 处理表单提交
   */
  /** 归档空间整域只读：保存停用（服务端仍会 403 workspace_archived） */
  const { readOnly } = useWorkspaceReadOnly();

  const handleSubmit = async () => {
    if (!validateForm()) {
      return;
    }

    setIsLoading(true);
    try {
      await updateProject(project.id, {
        name: formData.name.trim(),
        description: formData.description.trim() || undefined,
        // 不发送 metadata：profile 三键与 tags 都由各自入口维护，
        // 这里整体省略可确保编辑名称/描述/路径不会改写它们
        settings: {
          workspace_dir: formData.workspace_dir.trim() || undefined,
        },
      });

      toast.success("产品已更新", { description: `产品 "${formData.name.trim()}" 已保存` });
      formDraft.clear();
      onOpenChange(false);
      onSuccess?.({
        ...project,
        name: formData.name.trim(),
        description: formData.description.trim() || undefined,
      });
    } catch (error) {
      toast.error("更新失败", { description: error instanceof Error ? error.message : "未知错误" });
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) formDraft.requestClose();
      }}
    >
      <DialogContent className="sm:max-w-lg">
        {formDraft.protection}
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FolderOpen className="h-5 w-5" />
            编辑产品
          </DialogTitle>
          <DialogDescription>修改产品名称、描述和工作空间路径</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 pt-4">
          <div className="space-y-2">
            <Label htmlFor="edit-name">产品名称 *</Label>
            <Input
              id="edit-name"
              placeholder="输入产品名称"
              value={formData.name}
              onChange={(e) => setFormData((prev) => ({ ...prev, name: e.target.value }))}
              className={errors.name ? "border-destructive" : ""}
            />
            {errors.name && <p className="text-sm text-destructive">{errors.name}</p>}
          </div>

          <div className="space-y-2">
            <Label htmlFor="edit-description">产品描述</Label>
            <Textarea
              id="edit-description"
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
              技术栈在架构页维护（来自该产品 ADR 的生效设置），此处只读。
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="edit-workspace-dir">源代码工作空间</Label>
            <Input
              id="edit-workspace-dir"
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
            <p className="text-xs text-muted-foreground">AI 编码代理执行任务时的工作目录（可选）</p>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={formDraft.requestClose} disabled={isLoading}>
            取消
          </Button>
          <Button
            onClick={handleSubmit}
            disabled={isLoading || readOnly}
            title={readOnly ? "当前工作空间已归档（只读），不能保存" : undefined}
          >
            {isLoading ? "保存中..." : "保存"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
