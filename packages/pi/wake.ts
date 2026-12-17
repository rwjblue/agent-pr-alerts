import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

export const WAKE_NOTICE_TYPE = "agent-wake:notice";

export interface WakeTarget {
  binary: string;
  state_dir?: string;
  profile: string;
}

export interface SessionRef {
  harness: "pi";
  host_profile: string;
  session_id: string;
}

export type LocalReadiness =
  | "unknown"
  | "ready"
  | "busy"
  | "draft"
  | "waiting_approval"
  | "ui_prompt"
  | "queued_input"
  | "preflight"
  | "staged_revert"
  | "host_reserved"
  | "cooldown"
  | "draft_unknown";

export type ObservedEvidence =
  | "host_enqueue_accepted"
  | "host_turn_started"
  | "payload_marker_observed"
  | "provider_response_observed";

export type TurnOutcome = "completed" | "failed" | "aborted" | "unknown";

export interface WakeNoticeDetails {
  version: 1;
  attemptId: string;
  consumerId: string;
  sessionId: string;
  deliveryIds: number[];
}

export interface WakeErrorBody {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export class WakeWireError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(body: WakeErrorBody) {
    super(body.message);
    this.name = "WakeWireError";
    this.code = body.code;
    this.retryable = body.retryable;
    this.details = body.details;
  }
}

export interface ConsumerBaseline {
  cursor: number;
  unread_count: number;
  new_unread_count: number;
  wake_baseline_id: number;
}

export interface SessionAttachResponse {
  protocol_version: number;
  ok: true;
  store_incarnation_id: string;
  attachment_id: string;
  binding_revision: number;
  owner_epoch: number;
  session_lease: "owner" | "standby";
  continuity_token: string;
  lease_expires_at: string;
  session_stopped: boolean;
  requires_reopen: boolean;
  baselines: Record<string, ConsumerBaseline>;
}

export interface SessionHeartbeatResponse {
  protocol_version: number;
  ok: true;
  attachment_id: string;
  binding_revision: number;
  owner_epoch: number;
  session_lease: "owner" | "standby";
  lease_expires_at: string;
  local_readiness: LocalReadiness;
  session_stopped: boolean;
}

export interface SessionDetachResponse {
  protocol_version: number;
  ok: true;
  session_lease_released: boolean;
}

export interface SessionStopResponse {
  protocol_version: number;
  ok: true;
  session_ref: SessionRef;
  session_stopped: boolean;
  stopped_at?: string;
  stopped_reason?: string;
}

export interface WakeSnapshotResponse {
  protocol_version: number;
  ok: true;
  store_health: string;
  daemon_phase: string;
  store_incarnation_id?: string | null;
  cursor?: number;
  unread_count?: number;
  new_unread_count?: number;
  active_timers?: number;
  retry_after_ms?: number;
}

export interface WakeDeliveryDetail {
  delivery_id: number;
  event_id: string;
  consumer_id: string;
  producer_namespace: string;
  requested_policy: string;
  effective_policy: string;
  kind: string;
  subject_ref: string;
  summary: string;
  details: Record<string, unknown>;
  acked_at?: string | null;
}

export interface WakeShowResponse {
  protocol_version: number;
  ok: true;
  store_health?: string;
  daemon_phase?: string;
  store_incarnation_id?: string | null;
  delivery?: WakeDeliveryDetail | null;
}

export interface WakeAckResponse {
  protocol_version: number;
  ok: true;
  store_incarnation_id: string;
  acknowledged: number[];
  already_acked: number[];
  not_found: number[];
}

export interface WakeClaimResponse {
  protocol_version: number;
  ok: true;
  claimed: boolean;
  deferred?: boolean;
  defer_reason?: string;
  attempt_id?: string;
  state?: string;
  wake_nonce?: string;
  delivery_ids: number[];
  notice_text?: string;
}

export interface WakeDeferResponse {
  protocol_version: number;
  ok: true;
  deferred: boolean;
  consumer_id: string;
  reason: string;
  pending_count: number;
}

export interface WakeMarkDispatchingResponse {
  protocol_version: number;
  ok: true;
  attempt_id: string;
  state: string;
  reason?: string;
}

export interface WakeReleaseUnsentResponse {
  protocol_version: number;
  ok: true;
  attempt_id: string;
  state: string;
  released_delivery_ids: number[];
}

export interface WakeReportResponse {
  protocol_version: number;
  ok: true;
  attempt_id: string;
  state: string;
  released_delivery_ids?: number[];
  suppressed_delivery_ids?: number[];
  unread_count?: number;
}

export interface WakeConfirmResponse {
  protocol_version: number;
  ok: true;
  attempt_id: string;
  state: string;
  confirmed_delivery_ids: number[];
}

export interface WakeTurnSettledResponse {
  protocol_version: number;
  ok: true;
  attempt_id: string;
  state: string;
  turn_outcome: TurnOutcome;
}

export interface WakeRecoverResponse {
  protocol_version: number;
  ok: true;
  attempt_id: string;
  state: string;
  suppressed_delivery_ids?: number[];
  requeued_delivery_ids?: number[];
}

export function isWakeTarget(value: unknown): value is WakeTarget {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<WakeTarget>;
  if (typeof candidate.binary !== "string" || !candidate.binary.trim()) return false;
  if (typeof candidate.profile !== "string" || !candidate.profile.trim()) return false;
  if (candidate.state_dir !== undefined && (typeof candidate.state_dir !== "string" || !isAbsolute(candidate.state_dir))) {
    return false;
  }
  return true;
}

export function wakeTargetKey(target: WakeTarget): string {
  return `${target.binary}\0${target.state_dir ?? ""}\0${target.profile}`;
}

export function hostProfileForSessionFile(sessionFile: string): string {
  const override = process.env.AGENT_WAKE_PI_HOST_PROFILE?.trim();
  if (override && override.length <= 256 && !/[\u0000-\u001f\u007f]/.test(override)) {
    return override;
  }
  const parent = dirname(resolve(sessionFile));
  let canonicalParent = parent;
  try {
    canonicalParent = realpathSync(parent);
  } catch {
    // Parent directory may not exist yet for an unsaved path.
  }
  const digest = createHash("sha256").update(canonicalParent).digest("hex").slice(0, 24);
  return `pi-dir:${digest}`;
}

export function leaseTtlSecondsFromEnv(): number {
  const raw = process.env.AGENT_WAKE_PI_LEASE_TTL_SECONDS;
  if (!raw) return 15;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 5 || parsed > 600) return 15;
  return parsed;
}

export function payloadContainsWakeNonce(payload: unknown, wakeNonce: string): boolean {
  if (!wakeNonce) return false;
  let remaining = 4_096;
  let characters = 256_000;
  const field = (value: unknown, name: PropertyKey): unknown =>
    value && typeof value === "object" ? Object.getOwnPropertyDescriptor(value, name)?.value : undefined;
  const includesNonce = (text: unknown) => {
    if (typeof text !== "string" || text.length > characters) return false;
    characters -= text.length;
    return text.includes(wakeNonce);
  };
  try {
    for (const messages of [
      field(payload, "messages"),
      field(payload, "input"),
      field(payload, "contents"),
      field(field(payload, "context"), "messages"),
    ]) {
      if (!Array.isArray(messages)) continue;
      for (let i = messages.length - 1; i >= 0 && remaining-- > 0; i--) {
        const message = field(messages, i);
        for (const content of [field(message, "content"), field(message, "parts")]) {
          if (includesNonce(content)) return true;
          if (!Array.isArray(content)) continue;
          for (let j = content.length - 1; j >= 0 && remaining-- > 0; j--) {
            if (includesNonce(field(field(content, j), "text"))) return true;
          }
        }
      }
    }
  } catch {
    // Opaque or unexpected payload is not confirmation.
  }
  return false;
}

function buildSanitizedWakeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "TMPDIR", "USER", "LANG", "LC_ALL"]) {
    const val = process.env[name];
    if (val !== undefined) env[name] = val;
  }
  return env;
}

export class AgentWakeWireClient {
  readonly target: WakeTarget;

  constructor(target: WakeTarget) {
    this.target = {
      binary: target.binary,
      state_dir: target.state_dir ? resolve(target.state_dir) : undefined,
      profile: target.profile,
    };
  }

  private wire<T>(op: string, fields: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    if (this.target.binary !== "agent-wake" && !isAbsolute(this.target.binary)) {
      return Promise.reject(
        new WakeWireError({
          code: "invalid_config",
          message: `Agent Wake binary must be 'agent-wake' or an absolute path (got '${this.target.binary}').`,
          retryable: false,
        }),
      );
    }
    const args: string[] = [];
    if (this.target.state_dir) args.push("--state-dir", this.target.state_dir);
    args.push("--profile", this.target.profile, "wire");
    const frame = JSON.stringify({
      protocol_version: 1,
      op,
      wake_profile: this.target.profile,
      ...fields,
    });
    return new Promise((resolvePromise, reject) => {
      const child = execFile(
        this.target.binary,
        args,
        {
          cwd: "/",
          env: buildSanitizedWakeEnv(),
          encoding: "utf8",
          maxBuffer: 4 * 1024 * 1024,
          timeout: 10_000,
          signal,
        },
        (error, stdout, stderr) => {
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          const raw = stdout.trim();
          if (raw) {
            try {
              const parsed = JSON.parse(raw) as Record<string, unknown>;
              if (parsed.protocol_version !== 1) {
                reject(
                  new WakeWireError({
                    code: "unsupported_protocol_version",
                    message: `Agent Wake replied with unsupported protocol_version ${String(parsed.protocol_version)}`,
                    retryable: true,
                  }),
                );
                return;
              }
              if (parsed.ok === false && parsed.error && typeof parsed.error === "object") {
                const err = parsed.error as Partial<WakeErrorBody>;
                reject(
                  new WakeWireError({
                    code: typeof err.code === "string" ? err.code : "unknown_error",
                    message: typeof err.message === "string" ? err.message : "Agent Wake wire error",
                    retryable: Boolean(err.retryable),
                    details:
                      err.details && typeof err.details === "object"
                        ? (err.details as Record<string, unknown>)
                        : undefined,
                  }),
                );
                return;
              }
              if (!error && parsed.ok === true) {
                resolvePromise(parsed as T);
                return;
              }
            } catch {
              // Fall through to error handling below.
            }
          }
          const detail = stderr.trim() || error?.message || "empty or non-JSON reply";
          reject(
            new WakeWireError({
              code: "cli_exec_failed",
              message: `Agent Wake unavailable (${this.target.binary}): ${detail}`,
              retryable: true,
            }),
          );
        },
      );
      if (child.stdin) {
        child.stdin.on("error", () => {});
        child.stdin.end(`${frame}\n`);
      }
    });
  }

  sessionAttach(
    params: {
      session_ref: SessionRef;
      consumer_ids: string[];
      attach_mode: "ordinary_reopen" | "reconnect";
      continuity_token?: string;
      expected_store_incarnation_id?: string;
      surface_mode: string;
      local_readiness: LocalReadiness;
      guard_reason?: string;
      lease_ttl_seconds: number;
    },
    signal?: AbortSignal,
  ): Promise<SessionAttachResponse> {
    const fields: Record<string, unknown> = {
      session_ref: params.session_ref,
      consumer_ids: params.consumer_ids,
      attach_mode: params.attach_mode,
      surface_mode: params.surface_mode,
      surface_visibility: "active_view",
      capabilities: {
        pull: true,
        notify_passive: true,
        notify_next_turn: false,
        same_chat_wake: true,
        closed_session_resume: false,
        draft_detection: true,
        confirmation_threshold: "payload_marker_observed",
      },
      local_readiness: params.local_readiness,
      lease_ttl_seconds: params.lease_ttl_seconds,
    };
    if (params.continuity_token) fields.continuity_token = params.continuity_token;
    if (params.expected_store_incarnation_id) {
      fields.expected_store_incarnation_id = params.expected_store_incarnation_id;
    }
    if (params.guard_reason) fields.guard_reason = params.guard_reason;
    return this.wire<SessionAttachResponse>("session.attach", fields, signal);
  }

  sessionHeartbeat(
    params: {
      expected_store_incarnation_id: string;
      attachment_id: string;
      binding_revision: number;
      owner_epoch: number;
      request_ownership?: boolean;
      local_readiness: LocalReadiness;
      guard_reason?: string;
      lease_ttl_seconds: number;
    },
    signal?: AbortSignal,
  ): Promise<SessionHeartbeatResponse> {
    const fields: Record<string, unknown> = {
      expected_store_incarnation_id: params.expected_store_incarnation_id,
      attachment_id: params.attachment_id,
      binding_revision: params.binding_revision,
      owner_epoch: params.owner_epoch,
      request_ownership: Boolean(params.request_ownership),
      local_readiness: params.local_readiness,
      surface_visibility: "active_view",
      lease_ttl_seconds: params.lease_ttl_seconds,
    };
    if (params.guard_reason) fields.guard_reason = params.guard_reason;
    return this.wire<SessionHeartbeatResponse>("session.heartbeat", fields, signal);
  }

  sessionDetach(
    params: {
      expected_store_incarnation_id: string;
      attachment_id: string;
      binding_revision: number;
      owner_epoch: number;
      reason?: string;
    },
    signal?: AbortSignal,
  ): Promise<SessionDetachResponse> {
    const fields: Record<string, unknown> = {
      expected_store_incarnation_id: params.expected_store_incarnation_id,
      attachment_id: params.attachment_id,
      binding_revision: params.binding_revision,
      owner_epoch: params.owner_epoch,
    };
    if (params.reason) fields.reason = params.reason;
    return this.wire<SessionDetachResponse>("session.detach", fields, signal);
  }

  sessionStop(
    params: {
      expected_store_incarnation_id: string;
      session_ref: SessionRef;
      reason?: string;
    },
    signal?: AbortSignal,
  ): Promise<SessionStopResponse> {
    const fields: Record<string, unknown> = {
      expected_store_incarnation_id: params.expected_store_incarnation_id,
      session_ref: params.session_ref,
    };
    if (params.reason) fields.reason = params.reason;
    return this.wire<SessionStopResponse>("session.stop", fields, signal);
  }

  sessionClearStop(
    params: {
      expected_store_incarnation_id: string;
      session_ref: SessionRef;
      source: "human_turn" | "operator_clear";
    },
    signal?: AbortSignal,
  ): Promise<SessionStopResponse> {
    return this.wire<SessionStopResponse>("session.clear_stop", params, signal);
  }

  snapshot(consumerId: string, afterCursor?: number, signal?: AbortSignal): Promise<WakeSnapshotResponse> {
    const fields: Record<string, unknown> = { consumer_id: consumerId };
    if (afterCursor !== undefined) fields.after_cursor = afterCursor;
    return this.wire<WakeSnapshotResponse>("events.snapshot", fields, signal);
  }

  inboxShow(consumerId: string, deliveryId: number, signal?: AbortSignal): Promise<WakeShowResponse> {
    return this.wire<WakeShowResponse>(
      "events.show",
      { consumer_id: consumerId, delivery_id: deliveryId },
      signal,
    );
  }

  inboxAck(
    params: {
      expected_store_incarnation_id: string;
      consumer_id: string;
      delivery_ids: number[];
    },
    signal?: AbortSignal,
  ): Promise<WakeAckResponse> {
    return this.wire<WakeAckResponse>("events.ack", params, signal);
  }

  wakeClaim(
    params: {
      expected_store_incarnation_id: string;
      attachment_id: string;
      binding_revision: number;
      owner_epoch: number;
      consumer_id: string;
      local_readiness: LocalReadiness;
      guard_reason?: string;
    },
    signal?: AbortSignal,
  ): Promise<WakeClaimResponse> {
    const fields: Record<string, unknown> = {
      expected_store_incarnation_id: params.expected_store_incarnation_id,
      attachment_id: params.attachment_id,
      binding_revision: params.binding_revision,
      owner_epoch: params.owner_epoch,
      consumer_id: params.consumer_id,
      local_readiness: params.local_readiness,
    };
    if (params.guard_reason) fields.guard_reason = params.guard_reason;
    return this.wire<WakeClaimResponse>("wake.claim", fields, signal);
  }

  wakeDefer(
    params: {
      expected_store_incarnation_id: string;
      attachment_id: string;
      binding_revision: number;
      owner_epoch: number;
      consumer_id: string;
      reason: string;
    },
    signal?: AbortSignal,
  ): Promise<WakeDeferResponse> {
    return this.wire<WakeDeferResponse>("wake.defer", params, signal);
  }

  wakeMarkDispatching(
    params: {
      expected_store_incarnation_id: string;
      attempt_id: string;
      attachment_id: string;
      binding_revision: number;
      owner_epoch: number;
    },
    signal?: AbortSignal,
  ): Promise<WakeMarkDispatchingResponse> {
    return this.wire<WakeMarkDispatchingResponse>("wake.mark_dispatching", params, signal);
  }

  wakeReleaseUnsent(
    params: {
      expected_store_incarnation_id: string;
      attempt_id: string;
      attachment_id: string;
      binding_revision: number;
      owner_epoch: number;
      reason: string;
    },
    signal?: AbortSignal,
  ): Promise<WakeReleaseUnsentResponse> {
    return this.wire<WakeReleaseUnsentResponse>("wake.release_unsent", params, signal);
  }

  wakeReport(
    params: {
      expected_store_incarnation_id: string;
      attempt_id: string;
      attachment_id: string;
      binding_revision: number;
      owner_epoch: number;
      outcome: "admitted" | "dropped" | "failed" | "unconfirmed";
      observed_evidence?: ObservedEvidence;
      reason?: string;
      error_code?: string;
      stop_session?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<WakeReportResponse> {
    const fields: Record<string, unknown> = {
      expected_store_incarnation_id: params.expected_store_incarnation_id,
      attempt_id: params.attempt_id,
      attachment_id: params.attachment_id,
      binding_revision: params.binding_revision,
      owner_epoch: params.owner_epoch,
      outcome: params.outcome,
    };
    if (params.observed_evidence) fields.observed_evidence = params.observed_evidence;
    if (params.reason) fields.reason = params.reason;
    if (params.error_code) fields.error_code = params.error_code;
    if (params.stop_session !== undefined) fields.stop_session = params.stop_session;
    return this.wire<WakeReportResponse>("wake.report", fields, signal);
  }

  wakeConfirm(
    params: {
      expected_store_incarnation_id: string;
      attempt_id: string;
      attachment_id: string;
      binding_revision: number;
      owner_epoch: number;
      observed_evidence: ObservedEvidence;
      correlation: {
        session_id: string;
        wake_nonce?: string;
      };
    },
    signal?: AbortSignal,
  ): Promise<WakeConfirmResponse> {
    return this.wire<WakeConfirmResponse>("wake.confirm", params, signal);
  }

  wakeTurnSettled(
    params: {
      expected_store_incarnation_id: string;
      attempt_id: string;
      attachment_id: string;
      binding_revision: number;
      owner_epoch: number;
      turn_outcome: TurnOutcome;
      reason?: string;
    },
    signal?: AbortSignal,
  ): Promise<WakeTurnSettledResponse> {
    const fields: Record<string, unknown> = {
      expected_store_incarnation_id: params.expected_store_incarnation_id,
      attempt_id: params.attempt_id,
      attachment_id: params.attachment_id,
      binding_revision: params.binding_revision,
      owner_epoch: params.owner_epoch,
      turn_outcome: params.turn_outcome,
    };
    if (params.reason) fields.reason = params.reason;
    return this.wire<WakeTurnSettledResponse>("wake.turn_settled", fields, signal);
  }

  wakeRecover(
    params: {
      expected_store_incarnation_id: string;
      consumer_id: string;
      attempt_id: string;
      disposition: "dismiss" | "retry";
      verified_old_sender_stopped?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<WakeRecoverResponse> {
    const fields: Record<string, unknown> = {
      expected_store_incarnation_id: params.expected_store_incarnation_id,
      consumer_id: params.consumer_id,
      attempt_id: params.attempt_id,
      disposition: params.disposition,
    };
    if (params.verified_old_sender_stopped !== undefined) {
      fields.verified_old_sender_stopped = params.verified_old_sender_stopped;
    }
    return this.wire<WakeRecoverResponse>("wake.recover", fields, signal);
  }
}
