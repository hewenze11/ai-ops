import { describe, expect, it } from "vitest";

import type { RunPreview, RunStep } from "@/lib/service";
import {
  approvalBody,
  checkVerifiedPatch,
  isFullSha256,
  isVerifiedPatch,
  VERIFIED_PATCH_PROGRAM,
} from "@/lib/verified-patch";

const PAYLOAD = "a".repeat(64);
const RESULT = "b".repeat(64);

const verifiedSteps = (over: Partial<RunStep> = {}): RunStep[] => [
  { action: "file.patch", program: VERIFIED_PATCH_PROGRAM, args: ["/bin/patch"], ...over },
];

const preview = (over: Partial<RunPreview> = {}): RunPreview => ({
  step_index: 1,
  path: "/etc/nginx/nginx.conf",
  base_sha256: "c".repeat(64),
  result_sha256: RESULT,
  diff: "@@ -1 +1 @@\n-a\n+b\n",
  added: 1,
  removed: 1,
  file_mode: "0644",
  file_size: 1024,
  truncated: false,
  ...over,
});

describe("verified patch binding", () => {
  it("recognises the backend program marker and leaves ordinary steps alone", () => {
    expect(isVerifiedPatch([{ program: "/usr/bin/patch" }])).toBe(false);
    expect(isVerifiedPatch(verifiedSteps())).toBe(true);
    expect(isVerifiedPatch([{ program: "/usr/bin/patch" }])).toBe(false);
    expect(isVerifiedPatch([{}])).toBe(false);
    expect(isVerifiedPatch(null)).toBe(false);
  });

  it("accepts only a complete lowercase sha256", () => {
    expect(isFullSha256(PAYLOAD)).toBe(true);
    expect(isFullSha256(PAYLOAD.slice(0, 12))).toBe(false);
    expect(isFullSha256("A".repeat(64))).toBe(false);
    expect(isFullSha256(null)).toBe(false);
  });

  it("returns both exact hashes for a clean, single-step verified patch", () => {
    const check = checkVerifiedPatch({
      steps: verifiedSteps(),
      payloadSha256: PAYLOAD,
      previews: [preview()],
      previewEnabled: true,
    });
    expect(check).toMatchObject({
      verified: true,
      ok: true,
      payloadSha256: PAYLOAD,
      resultSha256: RESULT,
    });
  });

  it("does not classify ordinary change sets as verified", () => {
    const check = checkVerifiedPatch({
      steps: [{ program: "/usr/bin/patch" }],
      payloadSha256: PAYLOAD,
      previews: [preview()],
    });
    expect(check).toEqual({ verified: false });
    expect(approvalBody(check)).toEqual({});
    expect(approvalBody(check, "  已核对  ")).toEqual({ reason: "已核对" });
  });

  it("fails closed when payload_sha256 is missing or truncated", () => {
    for (const payloadSha256 of [undefined, null, "", PAYLOAD.slice(0, 8), PAYLOAD.slice(0, 63)]) {
      const check = checkVerifiedPatch({
        steps: verifiedSteps(),
        payloadSha256,
        previews: [preview()],
        previewEnabled: true,
      });
      expect(check).toMatchObject({ verified: true, ok: false });
      expect(approvalBody(check)).toBeNull();
    }
  });

  it("fails closed when the preview is missing, multiple, or marked truncated", () => {
    for (const previews of [[], [preview(), preview({ step_index: 2 })], null, undefined]) {
      const check = checkVerifiedPatch({
        steps: verifiedSteps(),
        payloadSha256: PAYLOAD,
        previews,
        previewEnabled: true,
      });
      expect(check).toMatchObject({ ok: false });
    }

    const truncated = checkVerifiedPatch({
      steps: verifiedSteps(),
      payloadSha256: PAYLOAD,
      previews: [preview({ truncated: true })],
      previewEnabled: true,
    });
    expect(truncated).toMatchObject({ ok: false });
    expect(approvalBody(truncated)).toBeNull();
  });

  it("fails closed when result_sha256 is missing or shortened", () => {
    for (const result_sha256 of [null, "", RESULT.slice(0, 8), RESULT.slice(0, 63)]) {
      const check = checkVerifiedPatch({
        steps: verifiedSteps(),
        payloadSha256: PAYLOAD,
        previews: [preview({ result_sha256 })],
        previewEnabled: true,
      });
      expect(check).toMatchObject({ ok: false });
    }
  });

  it("fails closed for multi-step verified sets and when the detail preview flag is not true", () => {
    const multi = checkVerifiedPatch({
      steps: [...verifiedSteps(), { action: "service.restart", program: "/usr/bin/systemctl" }],
      payloadSha256: PAYLOAD,
      previews: [preview()],
      previewEnabled: true,
    });
    expect(multi).toMatchObject({ ok: false });

    const noFlag = checkVerifiedPatch({
      steps: verifiedSteps(),
      payloadSha256: PAYLOAD,
      previews: [preview()],
      previewEnabled: undefined,
    });
    expect(noFlag).toMatchObject({ ok: false });
  });

  it("builds the verified body with exact hashes and optional reason, never a guessed value", () => {
    const check = checkVerifiedPatch({
      steps: verifiedSteps(),
      payloadSha256: PAYLOAD,
      previews: [preview()],
      previewEnabled: true,
    });
    expect(approvalBody(check)).toEqual({
      payload_sha256: PAYLOAD,
      result_sha256: RESULT,
    });
    expect(approvalBody(check, "  ok  ")).toEqual({
      reason: "ok",
      payload_sha256: PAYLOAD,
      result_sha256: RESULT,
    });
  });

  it("checks the preview flag in the inbox card only when the key is supplied", () => {
    // The inbox payload has no `preview` flag; omitting the key must not block.
    const inbox = checkVerifiedPatch({
      steps: verifiedSteps(),
      payloadSha256: PAYLOAD,
      previews: [preview()],
    });
    expect(inbox).toMatchObject({ ok: true });
  });
});
