// Ctx REST route —— 任务上下文切片（P2：Agent 的实际输入面）
// 纯读、零裁决（§3.5）。

import { Hono } from 'hono';
import { buildTaskContext } from '../lib/ctx';
import { workspaceOfTask } from '@x-cartographer/db';
import { requireWorkspace, scopeOf, workspaceError, type ScopeEnv } from '../middleware/workspace-scope';
import { WORKSPACE_ERROR_CODES } from '@x-cartographer/shared';

export const ctxRoutes = new Hono<ScopeEnv>()
  .use('*', requireWorkspace())
  // GET /api/ctx/:taskId —— 任务视角的上下文切片（只含本空间内容）
  .get('/:taskId', async (c) => {
    const workspaceId = scopeOf(c);
    const taskId = c.req.param('taskId');
    const scope = await workspaceOfTask(taskId);
    if (scope.conflict) {
      return workspaceError(
        c,
        WORKSPACE_ERROR_CODES.ANCHOR_CONFLICT,
        '任务双锚定指向不同工作空间，拒绝推断上下文',
        409,
      );
    }
    if (scope.workspaceId !== workspaceId) {
      return c.json({ error: `任务不存在: ${taskId}` }, 404);
    }
    const result = await buildTaskContext(taskId);
    if (!result) return c.json({ error: `任务不存在: ${taskId}` }, 404);
    return c.json(result);
  });
