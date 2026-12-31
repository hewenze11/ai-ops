// Verified file patches (`__verified_patch_v1__`) are bound to two exact
// digests, and the service refuses the approval unless BOTH arrive in the POST
// body:
//
//   payload_sha256 -- the digest the service stored on `payload.approval`
//                     (the inbox card exposes the same value at top level)
//   result_sha256  -- the digest of the previewed result file, from the one
//                     and only non-truncated preview
//
// Everything here fails closed: a missing, shortened or truncated digest never
// turns into a guessed or reconstructed one, and the approval is not sent at
// all. Ordinary approvals (no verified-patch step) keep their old request
// shape: `{}` or `{ reason }`.

import type { ApproveTaskBody, RunPreview } from "./service";

/** Backend marker for the single-step, byte-verified file patch program. */
export const VERIFIED_PATCH_PROGRAM = "__verified_patch_v1__";

const FULL_SHA256 = /^[0-9a-f]{64}$/;

export type VerifiedPatchCheck =
  | { verified: false }
  | { verified: true; ok: true; payloadSha256: string; resultSha256: string }
  | { verified: true; ok: false; problem: string };

export type VerifiedPatchStep = { program?: string | null | undefined };

export type VerifiedPatchInput = {
  steps?: readonly VerifiedPatchStep[] | null | undefined;
  payloadSha256?: unknown;
  previews?: readonly RunPreview[] | null | undefined;
  /**
   * `payload.preview` when the caller has the task detail. The inbox card does
   * not carry this flag, so it omits the key entirely. When the key is present
   * anything other than `true` fails closed.
   */
  previewEnabled?: unknown;
};

/** True when any step is the backend's verified-patch program. */
export function isVerifiedPatch(steps: readonly VerifiedPatchStep[] | null | undefined): boolean {
  return Array.isArray(steps) && steps.some((step) => step?.program === VERIFIED_PATCH_PROGRAM);
}

/** A digest is usable only at its exact, complete length. */
export function isFullSha256(value: unknown): value is string {
  return typeof value === "string" && FULL_SHA256.test(value);
}

/**
 * Decides whether a change set is a verified patch and, if so, whether both
 * exact hashes are present and untruncated. Never invents a value.
 */
export function checkVerifiedPatch(input: VerifiedPatchInput): VerifiedPatchCheck {
  if (!isVerifiedPatch(input.steps)) return { verified: false };

  const steps = input.steps ?? [];
  if (steps.length !== 1) {
    return {
      verified: true,
      ok: false,
      problem: "校验补丁只允许单步变更集；服务端会拒绝多步批准，已停止提交。",
    };
  }

  if ("previewEnabled" in input && input.previewEnabled !== true) {
    return {
      verified: true,
      ok: false,
      problem: "任务没有标记预览（payload.preview 不是 true），不能提交校验补丁批准。",
    };
  }

  if (!isFullSha256(input.payloadSha256)) {
    return {
      verified: true,
      ok: false,
      problem: "缺少完整的 payload_sha256（必须是 64 位小写十六进制），已拒绝提交批准。",
    };
  }

  const previews = Array.isArray(input.previews) ? input.previews : [];
  if (previews.length !== 1) {
    return {
      verified: true,
      ok: false,
      problem:
        previews.length === 0
          ? "服务没有返回文件预览，无法取得 result_sha256，已拒绝提交批准。"
          : "校验补丁只接受单个文件预览，当前预览数量不匹配，已拒绝提交批准。",
    };
  }

  const preview = previews[0];
  if (!preview || preview.truncated !== false) {
    return {
      verified: true,
      ok: false,
      problem: "预览已被截断，无法给出完整的 result_sha256，已拒绝提交批准。",
    };
  }

  if (!isFullSha256(preview.result_sha256)) {
    return {
      verified: true,
      ok: false,
      problem: "预览缺少完整的 result_sha256（必须是 64 位小写十六进制），已拒绝提交批准。",
    };
  }

  return {
    verified: true,
    ok: true,
    payloadSha256: input.payloadSha256,
    resultSha256: preview.result_sha256,
  };
}

/**
 * Builds the approve request body. Returns null for a verified patch that did
 * not pass `checkVerifiedPatch` so callers can fail closed without sending.
 * Ordinary approvals keep the historical `{}` / `{ reason }` body.
 */
export function approvalBody(check: VerifiedPatchCheck, reason = ""): ApproveTaskBody | null {
  const note = reason.trim();
  if (!check.verified) return note ? { reason: note } : {};
  if (!check.ok) return null;
  return {
    ...(note ? { reason: note } : {}),
    payload_sha256: check.payloadSha256,
    result_sha256: check.resultSha256,
  };
}
