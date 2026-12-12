import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { createMediaProcessor } from "../src/media/processor.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
const box = (type, payload) => {
  const result = Buffer.alloc(8 + payload.length);
  result.writeUInt32BE(result.length, 0);
  result.write(type, 4, 4, "ascii");
  payload.copy(result, 8);
  return result;
};
const ebmlElement = (idHex, payload) => Buffer.concat([Buffer.from(idHex, "hex"), Buffer.from([0x80 | payload.length]), payload]);

test("Sharp processor converts uploaded images to bounded WebP and creates a thumbnail", async () => {
  const processor = createMediaProcessor();
  const result = await processor.processImage({ body: png, mimeType: "image/png" });
  assert.equal(result.mimeType, "image/webp");
  assert.equal(result.derived.length, 1);
  assert.equal(result.derived[0].suffix, "thumbnail");
  assert.equal(result.derived[0].mimeType, "image/webp");
  assert.equal(result.body.toString("ascii", 0, 4), "RIFF");
  assert.equal(result.body.toString("ascii", 8, 12), "WEBP");
  assert.equal(result.derived[0].body.toString("ascii", 8, 12), "WEBP");
  assert.equal((await sharp(result.body).metadata()).format, "webp");
});

test("Sharp processor rejects corrupt images instead of storing original bytes", async () => {
  const processor = createMediaProcessor();
  await assert.rejects(processor.processImage({ body: Buffer.from("not-an-image"), mimeType: "image/png" }));
});

test("MP4 duration parser reads the movie header and accepts durations within 120 seconds", async () => {
  const payload = Buffer.alloc(20);
  payload.writeUInt32BE(1000, 12);
  payload.writeUInt32BE(90_000, 16);
  const mp4 = Buffer.concat([
    box("ftyp", Buffer.from("isom0000")),
    box("moov", box("mvhd", payload))
  ]);
  const result = await createMediaProcessor().inspectVideo({ body: mp4, mimeType: "video/mp4" });
  assert.equal(result.durationSeconds, 90);
});

test("MP4 duration parser rejects videos longer than two minutes", async () => {
  const payload = Buffer.alloc(20);
  payload.writeUInt32BE(1000, 12);
  payload.writeUInt32BE(120_001, 16);
  const mp4 = Buffer.concat([
    box("ftyp", Buffer.from("isom0000")),
    box("moov", box("mvhd", payload))
  ]);
  await assert.rejects(
    createMediaProcessor().inspectVideo({ body: mp4, mimeType: "video/mp4" }),
    /video_duration_invalid/
  );
});

test("WebM duration parser reads Segment Info duration and timecode scale", async () => {
  const scale = Buffer.alloc(3);
  scale.writeUIntBE(1_000_000, 0, 3);
  const duration = Buffer.alloc(8);
  duration.writeDoubleBE(45_000, 0);
  const info = Buffer.concat([
    ebmlElement("2ad7b1", scale),
    ebmlElement("4489", duration)
  ]);
  const webm = ebmlElement("18538067", ebmlElement("1549a966", info));
  const result = await createMediaProcessor().inspectVideo({ body: webm, mimeType: "video/webm" });
  assert.equal(result.durationSeconds, 45);
});
