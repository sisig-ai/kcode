import { assert, it } from "@effect/vitest";

import { isRefusal, judgeRemoval, strictest, type RemovalVerdict } from "./contradictions.ts";
import type { ClaimMeta } from "./types.ts";

const claim = (overrides: Partial<ClaimMeta> = {}): ClaimMeta => ({
  claimId: "claim-1",
  sourceKind: "memory",
  sourceRef: "memory:owner",
  sourceVersion: "v1",
  sourceOrigin: "member",
  sourceAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

it("refuses a removal with no replacement", () => {
  assert.equal(judgeRemoval(claim(), []), "refused_no_replacement");
});

it("lets a newer claim from the same source win", () => {
  assert.equal(
    judgeRemoval(claim({ sourceRef: "report:a" }), [
      claim({ sourceRef: "report:a", sourceAt: "2026-02-01T00:00:00.000Z" }),
    ]),
    "same_source_newer",
  );
});

it("protects an owner claim from a non-owner overwrite", () => {
  assert.equal(
    judgeRemoval(claim({ sourceOrigin: "owner" }), [
      claim({
        sourceOrigin: "member",
        sourceRef: "report:b",
        sourceAt: "2026-03-01T00:00:00.000Z",
      }),
    ]),
    "refused_owner",
  );
});

it("protects an owner claim from an older owner claim", () => {
  assert.equal(
    judgeRemoval(claim({ sourceOrigin: "owner", sourceAt: "2026-03-01T00:00:00.000Z" }), [
      claim({
        sourceOrigin: "owner",
        sourceRef: "memory:older",
        sourceAt: "2026-01-01T00:00:00.000Z",
      }),
    ]),
    "refused_owner",
  );
});

it("records an owner claim replaced by a newer owner claim as earlier", () => {
  assert.equal(
    judgeRemoval(claim({ sourceOrigin: "owner" }), [
      claim({
        sourceOrigin: "owner",
        sourceRef: "artifact:new",
        sourceAt: "2026-03-01T00:00:00.000Z",
      }),
    ]),
    "earlier_owner_newer",
  );
});

it("lets an owner claim override a non-owner claim", () => {
  assert.equal(
    judgeRemoval(claim({ sourceOrigin: "member" }), [claim({ sourceOrigin: "owner" })]),
    "earlier_owner_override",
  );
});

it("blocks a member claim replaced by a different member source", () => {
  assert.equal(
    judgeRemoval(claim({ sourceRef: "report:a" }), [claim({ sourceRef: "report:b" })]),
    "conflict_block",
  );
});

it("protects an owner claim from a newer member claim on the same memory key", () => {
  assert.equal(
    judgeRemoval(
      claim({ sourceKind: "memory", sourceRef: "merge-policy", sourceOrigin: "owner" }),
      [
        claim({
          sourceKind: "memory",
          sourceRef: "merge-policy",
          sourceOrigin: "member",
          sourceAt: "2026-02-01T00:00:00.000Z",
        }),
      ],
    ),
    "refused_owner",
  );
});

it("orders verdicts from most to least severe", () => {
  const order: RemovalVerdict[] = [
    "refused_owner",
    "refused_no_replacement",
    "conflict_block",
    "earlier_owner_newer",
    "earlier_owner_override",
    "same_source_newer",
  ];
  for (let index = 0; index < order.length; index += 1) {
    assert.equal(strictest([order[index]!, order[order.length - 1]!]), order[index]);
    assert.equal(strictest(order.slice(index)), order[index]);
  }
  assert.equal(strictest([]), "same_source_newer");
});

it("marks only the two refused verdicts as refusals", () => {
  assert.isTrue(isRefusal("refused_owner"));
  assert.isTrue(isRefusal("refused_no_replacement"));
  assert.isFalse(isRefusal("conflict_block"));
  assert.isFalse(isRefusal("same_source_newer"));
});
