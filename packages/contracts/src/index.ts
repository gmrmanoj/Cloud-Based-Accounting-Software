/** Transport contracts are data-only and contain no domain implementation logic. */
export interface ApiError { code: string; message: string; correlationId: string; retryable: boolean; fieldErrors?: Record<string, string>; }
export interface EventEnvelope { eventId: string; eventType: string; schemaVersion: number; occurredAt: string; producer: string; organizationId: string; aggregateType: string; aggregateId: string; correlationId: string; payload: Record<string, unknown>; }

export * from "./common-api.ts";
export * from "./common-api-validation.ts";
