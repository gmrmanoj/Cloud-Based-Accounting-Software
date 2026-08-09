/** Shared platform primitives only; no domain imports are permitted. */
export type OpaqueId = string & { readonly __opaqueId: unique symbol };
export type UtcTimestamp = string;
export interface RequestContext { actorUserId: OpaqueId; activeOrganizationId: OpaqueId; correlationId: string; }

