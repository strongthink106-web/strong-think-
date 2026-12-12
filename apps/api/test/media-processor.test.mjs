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
const webmFile = ({ durationUnits = 45_000, clusterTimecode = 0, trackType = 1, unknownCluster = false } = {}) => {
  const scale = Buffer.alloc(3);
  scale.writeUIntBE(1_000_000, 0, 3);
  const duration = Buffer.alloc(8);
  duration.writeDoubleBE(durationUnits, 0);
  const info = ebmlElement("1549a966", Buffer.concat([
    ebmlElement("2ad7b1", scale),
    ebmlElement("4489", duration)
  ]));
  const track = ebmlElement("ae", Buffer.concat([
    ebmlElement("d7", Buffer.from([1])),
    ebmlElement("83", Buffer.from([trackType]))
  ]));
  const tracks = ebmlElement("1654ae6b", track);
  const clusterTime = Buffer.alloc(clusterTimecode > 0xffff ? 3 : clusterTimecode > 0xff ? 2 : 1);
  clusterTime.writeUIntBE(clusterTimecode, 0, clusterTime.length);
  const block = Buffer.from([0x81, 0, 0, 0, 0x00]);
  const clusterPayload = Buffer.concat([
    ebmlElement("e7", clusterTime),
    ebmlElement("a3", block)
  ]);
  const cluster = unknownCluster
    ? Buffer.concat([Buffer.from("1f43b675", "hex"), Buffer.from([0xff]), clusterPayload])
    : ebmlElement("1f43b675", clusterPayload);
  return ebmlElement("18538067", Buffer.concat([info, tracks, cluster]));
};
const mp4File = ({ movieDuration = 90_000, trackDuration = movieDuration, handler = "vide", includeMdat = true } = {}) => {
  const durationHeader = (duration) => {
    const payload = Buffer.alloc(20);
    payload.writeUInt32BE(1000, 12);
    payload.writeUInt32BE(duration, 16);
    return payload;
  };
  const handlerPayload = Buffer.alloc(12);
  handlerPayload.write(handler, 8, 4, "ascii");
  const media = box("mdia", Buffer.concat([
    box("mdhd", durationHeader(trackDuration)),
    box("hdlr", handlerPayload)
  ]));
  const movie = box("moov", Buffer.concat([
    box("mvhd", durationHeader(movieDuration)),
    box("trak", media)
  ]));
  return Buffer.concat([
    box("ftyp", Buffer.from("isom0000")),
    movie,
    ...(includeMdat ? [box("mdat", Buffer.from("video-payload"))] : [])
  ]);
};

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

test("MP4 duration parser checks the movie and actual video-track headers", async () => {
  const result = await createMediaProcessor().inspectVideo({ body: mp4File(), mimeType: "video/mp4" });
  assert.equal(result.durationSeconds, 90);
});

test("MP4 duration parser rejects a long video track even when the movie header lies", async () => {
  await assert.rejects(
    createMediaProcessor().inspectVideo({
      body: mp4File({ movieDuration: 90_000, trackDuration: 180_001 }),
      mimeType: "video/mp4"
    }),
    /video_duration_invalid/
  );
});

test("MP4 duration parser rejects header-only and audio-only files", async () => {
  await assert.rejects(
    createMediaProcessor().inspectVideo({ body: mp4File({ includeMdat: false }), mimeType: "video/mp4" }),
    /video_duration_invalid/
  );
  await assert.rejects(
    createMediaProcessor().inspectVideo({ body: mp4File({ handler: "soun" }), mimeType: "video/mp4" }),
    /video_duration_invalid/
  );
});

test("WebM duration parser requires a video track and checks cluster timestamps", async () => {
  const result = await createMediaProcessor().inspectVideo({ body: webmFile(), mimeType: "video/webm" });
  assert.equal(result.durationSeconds, 45);
  await assert.rejects(
    createMediaProcessor().inspectVideo({
      body: webmFile({ durationUnits: 45_000, clusterTimecode: 130_000 }),
      mimeType: "video/webm"
    }),
    /video_duration_invalid/
  );
  await assert.rejects(
    createMediaProcessor().inspectVideo({
      body: webmFile({ trackType: 2 }),
      mimeType: "video/webm"
    }),
    /video_duration_invalid/
  );
  await assert.rejects(
    createMediaProcessor().inspectVideo({
      body: webmFile({ unknownCluster: true }),
      mimeType: "video/webm"
    }),
    /video_duration_invalid/
  );
});
