import sharp from "sharp";

function readMp4Box(buffer, offset, parentEnd) {
  if (offset + 8 > parentEnd) return null;
  let size = buffer.readUInt32BE(offset);
  const type = buffer.toString("ascii", offset + 4, offset + 8);
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > parentEnd) return null;
    const extended = buffer.readBigUInt64BE(offset + 8);
    if (extended > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    size = Number(extended);
    headerSize = 16;
  } else if (size === 0) {
    size = parentEnd - offset;
  }
  if (size < headerSize || offset + size > parentEnd) return null;
  return { type, start: offset, dataStart: offset + headerSize, end: offset + size };
}

function mp4BoxDuration(buffer, box) {
  if (!box || box.end - box.dataStart < 20) return null;
  const version = buffer[box.dataStart];
  if (version !== 0 && version !== 1) return null;
  const timescaleOffset = box.dataStart + (version === 1 ? 20 : 12);
  const durationOffset = box.dataStart + (version === 1 ? 24 : 16);
  if (timescaleOffset + 4 > box.end) return null;
  const timescale = buffer.readUInt32BE(timescaleOffset);
  if (!timescale) return null;
  let duration;
  if (version === 1) {
    if (durationOffset + 8 > box.end) return null;
    const raw = buffer.readBigUInt64BE(durationOffset);
    if (raw === 0n || raw > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    duration = Number(raw);
  } else {
    if (durationOffset + 4 > box.end) return null;
    duration = buffer.readUInt32BE(durationOffset);
    if (duration === 0 || duration === 0xffffffff) return null;
  }
  const seconds = duration / timescale;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function mp4Children(buffer, parent) {
  const children = [];
  let offset = parent.dataStart;
  while (offset < parent.end) {
    const child = readMp4Box(buffer, offset, parent.end);
    if (!child) return null;
    children.push(child);
    offset = child.end;
  }
  return children;
}

function mp4Duration(buffer) {
  let movie = null;
  let hasMediaData = false;
  for (let offset = 0; offset < buffer.length;) {
    const box = readMp4Box(buffer, offset, buffer.length);
    if (!box) return null;
    if (box.type === "mdat" && box.end > box.dataStart) hasMediaData = true;
    if (box.type === "moov") {
      if (movie) return null;
      movie = box;
    }
    offset = box.end;
  }
  if (!movie || !hasMediaData) return null;
  const movieChildren = mp4Children(buffer, movie);
  if (!movieChildren) return null;
  const movieHeader = movieChildren.find((box) => box.type === "mvhd");
  const movieSeconds = mp4BoxDuration(buffer, movieHeader);
  if (!movieSeconds) return null;

  const videoDurations = [];
  for (const track of movieChildren.filter((box) => box.type === "trak")) {
    const trackChildren = mp4Children(buffer, track);
    if (!trackChildren) return null;
    const media = trackChildren.find((box) => box.type === "mdia");
    if (!media) continue;
    const mediaChildren = mp4Children(buffer, media);
    if (!mediaChildren) return null;
    const handler = mediaChildren.find((box) => box.type === "hdlr");
    const mediaHeader = mediaChildren.find((box) => box.type === "mdhd");
    if (!handler || handler.end - handler.dataStart < 12) continue;
    const handlerType = buffer.toString("ascii", handler.dataStart + 8, handler.dataStart + 12);
    if (handlerType !== "vide") continue;
    const trackSeconds = mp4BoxDuration(buffer, mediaHeader);
    if (!trackSeconds) return null;
    videoDurations.push(trackSeconds);
  }
  if (videoDurations.length === 0) return null;
  return Math.max(movieSeconds, ...videoDurations);
}

function readEbmlVint(buffer, offset, isId = false) {
  if (offset >= buffer.length) return null;
  const first = buffer[offset];
  let length = 1;
  let marker = 0x80;
  while (length <= 8 && !(first & marker)) { marker >>= 1; length += 1; }
  if (length > (isId ? 4 : 8) || offset + length > buffer.length) return null;
  let value = BigInt(isId ? first : first & (marker - 1));
  for (let index = 1; index < length; index += 1) value = (value << 8n) | BigInt(buffer[offset + index]);
  const unknown = !isId && value === (1n << BigInt(7 * length)) - 1n;
  return { length, value, unknown };
}

function ebmlElements(buffer, start, end) {
  const entries = [];
  let offset = start;
  while (offset < end) {
    const id = readEbmlVint(buffer, offset, true);
    if (!id) return null;
    const size = readEbmlVint(buffer, offset + id.length, false);
    if (!size) return null;
    const dataStart = offset + id.length + size.length;
    const dataEnd = size.unknown ? end : dataStart + Number(size.value);
    if (dataEnd < dataStart || dataEnd > end) return null;
    entries.push({ id: id.value, dataStart, dataEnd, unknownSize: size.unknown });
    if (size.unknown) break;
    offset = dataEnd;
  }
  return entries;
}

function ebmlUnsigned(buffer, start, end) {
  const length = end - start;
  if (length < 1 || length > 8) return null;
  let value = 0n;
  for (let offset = start; offset < end; offset += 1) value = (value << 8n) | BigInt(buffer[offset]);
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

function ebmlDuration(buffer) {
  const root = ebmlElements(buffer, 0, buffer.length);
  if (!root) return null;
  const segment = root.find((item) => item.id === 0x18538067n);
  if (!segment) return null;
  const children = ebmlElements(buffer, segment.dataStart, segment.dataEnd);
  if (!children) return null;
  const info = children.find((item) => item.id === 0x1549a966n);
  const tracks = children.find((item) => item.id === 0x1654ae6bn);
  if (!info || !tracks) return null;
  const fields = ebmlElements(buffer, info.dataStart, info.dataEnd);
  const trackEntries = ebmlElements(buffer, tracks.dataStart, tracks.dataEnd);
  if (!fields || !trackEntries) return null;
  const scaleField = fields.find((item) => item.id === 0x2ad7b1n);
  const durationField = fields.find((item) => item.id === 0x4489n);
  if (!durationField) return null;
  const scale = scaleField
    ? ebmlUnsigned(buffer, scaleField.dataStart, scaleField.dataEnd)
    : 1_000_000;
  if (!Number.isSafeInteger(scale) || scale <= 0) return null;
  const length = durationField.dataEnd - durationField.dataStart;
  let durationUnits;
  if (length === 4) durationUnits = buffer.readFloatBE(durationField.dataStart);
  else if (length === 8) durationUnits = buffer.readDoubleBE(durationField.dataStart);
  else return null;
  const declaredSeconds = durationUnits * scale / 1_000_000_000;
  if (!Number.isFinite(declaredSeconds) || declaredSeconds <= 0) return null;

  const videoTracks = new Set();
  const allTrackNumbers = new Set();
  for (const entry of trackEntries.filter((item) => item.id === 0xaen)) {
    const trackFields = ebmlElements(buffer, entry.dataStart, entry.dataEnd);
    if (!trackFields) return null;
    const numberField = trackFields.find((item) => item.id === 0xd7n);
    const typeField = trackFields.find((item) => item.id === 0x83n);
    if (!numberField || !typeField) return null;
    const number = ebmlUnsigned(buffer, numberField.dataStart, numberField.dataEnd);
    const type = ebmlUnsigned(buffer, typeField.dataStart, typeField.dataEnd);
    if (!Number.isSafeInteger(number) || number < 1 || !Number.isSafeInteger(type)) return null;
    if (allTrackNumbers.has(number)) return null;
    allTrackNumbers.add(number);
    if (type === 1) videoTracks.add(number);
  }
  if (videoTracks.size === 0) return null;

  let maxVideoTimecode = -1;
  let videoBlocks = 0;
  for (const cluster of children.filter((item) => item.id === 0x1f43b675n)) {
    if (cluster.unknownSize) return null;
    const clusterFields = ebmlElements(buffer, cluster.dataStart, cluster.dataEnd);
    if (!clusterFields) return null;
    const timecodeField = clusterFields.find((item) => item.id === 0xe7n);
    if (!timecodeField) return null;
    const clusterTimecode = ebmlUnsigned(buffer, timecodeField.dataStart, timecodeField.dataEnd);
    if (!Number.isSafeInteger(clusterTimecode)) return null;

    const inspectBlock = (block, durationUnits = 0) => {
      const track = readEbmlVint(buffer, block.dataStart, false);
      if (!track) return false;
      const timecodeOffset = block.dataStart + track.length;
      if (timecodeOffset + 3 > block.dataEnd) return false;
      if (!videoTracks.has(Number(track.value))) return true;
      const relativeTimecode = buffer.readInt16BE(timecodeOffset);
      const endTimecode = clusterTimecode + relativeTimecode + durationUnits;
      if (!Number.isSafeInteger(endTimecode) || endTimecode < 0) return false;
      maxVideoTimecode = Math.max(maxVideoTimecode, endTimecode);
      videoBlocks += 1;
      return true;
    };

    for (const field of clusterFields) {
      if (field.id === 0xa3n) {
        if (!inspectBlock(field)) return null;
      } else if (field.id === 0xa0n) {
        const groupFields = ebmlElements(buffer, field.dataStart, field.dataEnd);
        if (!groupFields) return null;
        const block = groupFields.find((item) => item.id === 0xa1n);
        if (!block) return null;
        const durationFieldForBlock = groupFields.find((item) => item.id === 0x9bn);
        const blockDuration = durationFieldForBlock
          ? ebmlUnsigned(buffer, durationFieldForBlock.dataStart, durationFieldForBlock.dataEnd)
          : 0;
        if (!Number.isSafeInteger(blockDuration) || !inspectBlock(block, blockDuration)) return null;
      }
    }
  }
  if (videoBlocks === 0 || maxVideoTimecode < 0) return null;
  const observedVideoSeconds = maxVideoTimecode * scale / 1_000_000_000;
  if (!Number.isFinite(observedVideoSeconds)) return null;
  return Math.max(declaredSeconds, observedVideoSeconds);
}

export function createMediaProcessor({ sharpFactory = sharp, maxPixels = 40_000_000 } = {}) {
  if (typeof sharpFactory !== "function") throw new TypeError("sharp_image_processor_required");
  if (!Number.isSafeInteger(maxPixels) || maxPixels < 1_000_000 || maxPixels > 100_000_000) throw new TypeError("invalid_media_pixel_limit");

  async function processImage({ body, mimeType }) {
    const input = sharpFactory(body, { failOn: "error", limitInputPixels: maxPixels, animated: false });
    const metadata = await input.metadata();
    if (!metadata.width || !metadata.height || metadata.width * metadata.height > maxPixels || (metadata.pages ?? 1) > 1) {
      throw new Error("image_dimensions_or_animation_unsupported");
    }
    const normalized = await sharpFactory(body, { failOn: "error", limitInputPixels: maxPixels, animated: false })
      .rotate()
      .resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 82, effort: 4 })
      .toBuffer();
    const thumbnail = await sharpFactory(body, { failOn: "error", limitInputPixels: maxPixels, animated: false })
      .rotate()
      .resize({ width: 480, height: 480, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 74, effort: 4 })
      .toBuffer();
    return {
      body: normalized,
      mimeType: "image/webp",
      derived: [{ body: thumbnail, mimeType: "image/webp", suffix: "thumbnail" }]
    };
  }

  async function inspectVideo({ body, mimeType, maxDurationSeconds = 120 }) {
    const durationSeconds = mimeType === "video/mp4" ? mp4Duration(body) : mimeType === "video/webm" ? ebmlDuration(body) : null;
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > maxDurationSeconds) {
      throw new Error("video_duration_invalid");
    }
    return { durationSeconds };
  }

  return Object.freeze({ processImage, inspectVideo });
}
