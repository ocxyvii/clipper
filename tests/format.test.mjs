import assert from "node:assert/strict";
import test from "node:test";
import { outputFps, sharpenPlate } from "../src/render.ts";

test("keeps high-motion footage at its own rate, never above it", () => {
  assert.equal(outputFps(59.94), 60);
  assert.equal(outputFps(60), 60);
  assert.equal(outputFps(50), 50);
  assert.equal(outputFps(29.97), 30);
  assert.equal(outputFps(23.976), 24);
  // A 120 fps capture is capped at the highest platform-friendly rate.
  assert.equal(outputFps(120), 60);
  // Unknown metadata falls back to the long-standing default.
  assert.equal(outputFps(0), 30);
  assert.equal(outputFps(Number.NaN), 30);
});

test("sharpens only when the plate is genuinely scaled down", () => {
  // 1080p landscape into a 9:16 plate: the 1920px width is halved.
  assert.equal(sharpenPlate("9:16", "blur", null, 1920, 1080), true);
  // 4K into 1080x1920: a big reduction.
  assert.equal(sharpenPlate("9:16", "blur", null, 3840, 2160), true);
  // A vertical 1080x1920 source already matches the plate.
  assert.equal(sharpenPlate("9:16", "blur", null, 1080, 1920), false);
  // Cropped bars are removed before the scale, so measure the kept picture.
  assert.equal(
    sharpenPlate("9:16", "blur", { x: 0, y: 140, width: 1920, height: 800 }, 1920, 1080),
    true,
  );
});
