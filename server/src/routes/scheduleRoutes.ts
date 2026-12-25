import type { FastifyInstance, RouteShorthandOptions } from "fastify";
import type { AuthenticatedRequest } from "../auth/requestAuthentication.js";
import { apiErrorResponse } from "../http/errors.js";
import { validateOperationId, validateScheduleId } from "../http/validation.js";
import type { ManagedServer, Permission, ScheduledActiveRun, ScheduledExecution, ScheduledRun } from "../types.js";

type ScheduleBody = {
  name?: string;
  cron?: string;
  steps?: unknown;
  onlyWhenNoPlayers?: boolean;
  waitForPlayersToLeave?: boolean;
  enabled?: boolean;
};

type ScheduleRoutesContext = {
  destructiveRateLimit: RouteShorthandOptions;
  requireRequestPermission(request: AuthenticatedRequest, permission: Permission): Promise<unknown>;
  getServer(serverId: string): Promise<ManagedServer>;
  parseSchedule(body: ScheduleBody, existing?: ScheduledExecution): ScheduledExecution;
  publicSchedule(serverId: string, schedule: ScheduledExecution): ScheduledExecution;
  findScheduledRun(server: ManagedServer, scheduleId: string, runId: string): ScheduledRun | undefined;
  createSchedule(serverId: string, schedule: ScheduledExecution, serverUpdatedAt: string): void;
  updateSchedule(serverId: string, schedule: ScheduledExecution, serverUpdatedAt: string): void;
  deleteSchedule(serverId: string, scheduleId: string, serverUpdatedAt: string): void;
  startScheduleExecution(server: ManagedServer, schedule: ScheduledExecution): ScheduledActiveRun | undefined;
  cancelActiveScheduleRun(serverId: string, scheduleId: string, runId: string): ScheduledActiveRun | null | undefined;
  cancelActiveScheduleRunsForSchedule(serverId: string, scheduleId: string): boolean;
  serverLogFields(server: ManagedServer): Record<string, unknown>;
  logInfo(fields: Record<string, unknown>, message: string): void;
  withServerMutation?<T>(serverId: string, action: () => Promise<T>): Promise<T>;
};

export function registerScheduleRoutes(app: FastifyInstance, context: ScheduleRoutesContext) {
  const withServerMutation = <T>(serverId: string, action: () => Promise<T>) => context.withServerMutation?.(serverId, action) ?? action();
  app.get<{ Params: { id: string } }>("/api/servers/:id/schedules", async (request) => {
    await context.requireRequestPermission(request, "schedules.view");
    const server = await context.getServer(request.params.id);
    return { schedules: (server.schedules ?? []).map((schedule) => context.publicSchedule(server.id, schedule)) };
  });

  app.post<{ Params: { id: string }; Body: ScheduleBody }>("/api/servers/:id/schedules", context.destructiveRateLimit, async (request) => {
    await context.requireRequestPermission(request, "schedules.manage");
    const server = await context.getServer(request.params.id);
    const createdSchedule = context.parseSchedule(request.body);
    await withServerMutation(server.id, async () => { context.createSchedule(server.id, createdSchedule, createdSchedule.updatedAt); });
    context.logInfo({ ...context.serverLogFields(server), scheduleId: createdSchedule.id, enabled: createdSchedule.enabled, action: "create_schedule" }, "Schedule created");
    return context.publicSchedule(server.id, createdSchedule);
  });

  app.put<{ Params: { id: string; scheduleId: string }; Body: ScheduleBody }>("/api/servers/:id/schedules/:scheduleId", context.destructiveRateLimit, async (request, reply) => {
    await context.requireRequestPermission(request, "schedules.manage");
    const server = await context.getServer(request.params.id);
    const scheduleId = validateScheduleId(request.params.scheduleId);
    const existing = server.schedules?.find((candidate) => candidate.id === scheduleId);
    if (!existing) {
      return reply.code(404).send(apiErrorResponse("SCHEDULE_NOT_FOUND", "Schedule not found"));
    }
    const updatedSchedule = context.parseSchedule(request.body, existing);
    await withServerMutation(server.id, async () => { context.updateSchedule(server.id, updatedSchedule, updatedSchedule.updatedAt); });
    context.logInfo({ ...context.serverLogFields(server), scheduleId: updatedSchedule.id, enabled: updatedSchedule.enabled, action: "update_schedule" }, "Schedule updated");
    return context.publicSchedule(server.id, updatedSchedule);
  });

  app.delete<{ Params: { id: string; scheduleId: string } }>("/api/servers/:id/schedules/:scheduleId", context.destructiveRateLimit, async (request, reply) => {
    await context.requireRequestPermission(request, "schedules.manage");
    const server = await context.getServer(request.params.id);
    const scheduleId = validateScheduleId(request.params.scheduleId);
    const existing = server.schedules?.find((candidate) => candidate.id === scheduleId);
    if (!existing) {
      return reply.code(404).send(apiErrorResponse("SCHEDULE_NOT_FOUND", "Schedule not found"));
    }
    // Cancel the active run first; nothing else could stop it afterwards.
    const deleted = await withServerMutation(server.id, async () => {
      if (!context.cancelActiveScheduleRunsForSchedule(server.id, scheduleId)) return false;
      context.deleteSchedule(server.id, scheduleId, new Date().toISOString());
      return true;
    });
    if (!deleted) {
      return reply.code(409).send(apiErrorResponse("SCHEDULE_RUN_NOT_CANCELLABLE", "A lifecycle step has started and must finish before this schedule can be deleted"));
    }
    context.logInfo({ ...context.serverLogFields(server), scheduleId, action: "delete_schedule" }, "Schedule deleted");
    return { ok: true };
  });

  app.get<{ Params: { id: string; scheduleId: string; runId: string } }>("/api/servers/:id/schedules/:scheduleId/runs/:runId", async (request, reply) => {
    await context.requireRequestPermission(request, "schedules.view");
    await context.requireRequestPermission(request, "console.view");
    const server = await context.getServer(request.params.id);
    const scheduleId = validateScheduleId(request.params.scheduleId);
    const runId = validateOperationId(request.params.runId);
    const run = context.findScheduledRun(server, scheduleId, runId);
    if (!run) {
      return reply.code(404).send(apiErrorResponse("SCHEDULE_RUN_NOT_FOUND", "Schedule run not found"));
    }
    return { run };
  });

  app.post<{ Params: { id: string; scheduleId: string } }>("/api/servers/:id/schedules/:scheduleId/run", context.destructiveRateLimit, async (request, reply) => {
    await context.requireRequestPermission(request, "schedules.manage");
    const server = await context.getServer(request.params.id);
    const scheduleId = validateScheduleId(request.params.scheduleId);
    const schedule = server.schedules?.find((candidate) => candidate.id === scheduleId);
    if (!schedule) {
      return reply.code(404).send(apiErrorResponse("SCHEDULE_NOT_FOUND", "Schedule not found"));
    }
    const run = context.startScheduleExecution(server, schedule);
    if (!run) {
      return reply.code(409).send(apiErrorResponse("SCHEDULE_ALREADY_RUNNING", "Schedule is already running"));
    }
    context.logInfo({ ...context.serverLogFields(server), scheduleId, runId: run.id, action: "run_schedule_now" }, "Schedule test run started");
    return reply.code(202).send({ run });
  });

  app.post<{ Params: { id: string; scheduleId: string; runId: string } }>("/api/servers/:id/schedules/:scheduleId/runs/:runId/cancel", context.destructiveRateLimit, async (request, reply) => {
    await context.requireRequestPermission(request, "schedules.manage");
    const server = await context.getServer(request.params.id);
    const scheduleId = validateScheduleId(request.params.scheduleId);
    const runId = validateOperationId(request.params.runId);
    const cancelled = context.cancelActiveScheduleRun(server.id, scheduleId, runId);
    if (cancelled === null) {
      return reply.code(409).send(apiErrorResponse("SCHEDULE_RUN_NOT_CANCELLABLE", "A lifecycle step has started and must finish before this run can end"));
    }
    if (!cancelled) {
      return reply.code(404).send(apiErrorResponse("SCHEDULE_RUN_NOT_FOUND", "Active schedule run not found"));
    }
    context.logInfo({ ...context.serverLogFields(server), scheduleId, runId, action: "cancel_schedule_run" }, "Schedule run cancellation requested");
    return { run: cancelled };
  });
}
