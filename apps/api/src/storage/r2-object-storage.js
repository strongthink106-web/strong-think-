import { createHash, createHmac } from "node:crypto";
import { Readable } from "node:stream";

const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const hmac = (key, value, encoding) => createHmac("sha256", key).update(value).digest(encoding);

function encodeSegment(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => "%" + character.charCodeAt(0).toString(16).toUpperCase());
}

function decodeXml(value) {
  return value.replaceAll("&amp;", "&").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'");
}

function xmlValues(xml, tag) {
  return [...xml.matchAll(new RegExp("<" + tag + ">([\\s\\S]*?)</" + tag + ">", "g"))].map((match) => decodeXml(match[1]));
}

function signingKey(secret, dateStamp, region) {
  const dateKey = hmac("AWS4" + secret, dateStamp);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, "s3");
  return hmac(serviceKey, "aws4_request");
}

export function createR2ObjectStorage({ accountId, bucket, accessKeyId, secretAccessKey, fetchImpl = fetch, region = "auto", clock = () => new Date() }) {
  if (typeof accountId !== "string" || !/^[a-f0-9]{32}$/i.test(accountId)) throw new TypeError("Invalid R2 account ID");
  if (typeof bucket !== "string" || !/^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$/.test(bucket)) throw new TypeError("Invalid R2 bucket name");
  if (typeof accessKeyId !== "string" || accessKeyId.length < 8 || accessKeyId.length > 128) throw new TypeError("Invalid R2 access key");
  if (typeof secretAccessKey !== "string" || secretAccessKey.length < 16 || secretAccessKey.length > 256) throw new TypeError("Invalid R2 secret key");
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl must be a function");
  const host = accountId.toLowerCase() + ".r2.cloudflarestorage.com";

  function objectPath(key = "") {
    if (key === "") return "/" + bucket;
    if (typeof key !== "string" || key.length > 1024 || key.startsWith("/") || key.split("/").some((part) => !part || part === "." || part === ".." || part.includes("\\"))) {
      throw new TypeError("Invalid R2 object key");
    }
    return "/" + bucket + "/" + key.split("/").map(encodeSegment).join("/");
  }

  function signedHeaders(method, key, query, payloadHash, extraHeaders) {
    const now = clock();
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new TypeError("R2 clock must return a valid Date");
    const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const dateStamp = amzDate.slice(0, 8);
    const headers = { host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate, ...extraHeaders };
    const names = Object.keys(headers).map((name) => name.toLowerCase()).sort();
    const canonicalHeaders = names.map((name) => name + ":" + String(headers[name]).trim().replace(/\s+/g, " ") + "\n").join("");
    const signedNames = names.join(";");
    const canonicalRequest = [method, objectPath(key), query, canonicalHeaders, signedNames, payloadHash].join("\n");
    const scope = dateStamp + "/" + region + "/s3/aws4_request";
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, digest(canonicalRequest)].join("\n");
    const signature = hmac(signingKey(secretAccessKey, dateStamp, region), stringToSign, "hex");
    return {
      ...headers,
      authorization: "AWS4-HMAC-SHA256 Credential=" + accessKeyId + "/" + scope + ", SignedHeaders=" + signedNames + ", Signature=" + signature
    };
  }

  async function request(method, key, options = {}) {
    const { body, contentLength, contentType, sha256, metadata = {}, queryParams = {}, ifMatch, ifNoneMatch } = options;
    const query = Object.entries(queryParams)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([name, value]) => [encodeSegment(name), encodeSegment(String(value))])
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) => name + "=" + value)
      .join("&");
    const extraHeaders = {};
    for (const [name, value] of Object.entries(metadata)) {
      if (!/^[a-z0-9-]{1,64}$/i.test(name) || typeof value !== "string" || value.length > 1024) throw new TypeError("Invalid R2 metadata");
      extraHeaders["x-amz-meta-" + name.toLowerCase()] = value;
    }
    if (contentType) extraHeaders["content-type"] = contentType;
    if (ifMatch !== undefined) {
      if (typeof ifMatch !== "string" || ifMatch.length < 1 || ifMatch.length > 512) throw new TypeError("Invalid R2 If-Match condition");
      extraHeaders["if-match"] = ifMatch;
    }
    if (ifNoneMatch !== undefined) {
      if (typeof ifNoneMatch !== "string" || ifNoneMatch.length < 1 || ifNoneMatch.length > 512) throw new TypeError("Invalid R2 If-None-Match condition");
      extraHeaders["if-none-match"] = ifNoneMatch;
    }
    if (ifMatch !== undefined && ifNoneMatch !== undefined) throw new TypeError("R2 conditional writes must use only one condition");
    if (contentLength !== undefined && (!Number.isSafeInteger(contentLength) || contentLength < 0)) throw new TypeError("Invalid R2 content length");
    const payloadHash = sha256 ?? (body === undefined ? EMPTY_SHA256 : Buffer.isBuffer(body) || typeof body === "string" ? digest(body) : null);
    if (!payloadHash || !/^[a-f0-9]{64}$/i.test(payloadHash)) throw new TypeError("A SHA-256 payload digest is required");
    const headers = signedHeaders(method, key, query, payloadHash, extraHeaders);
    delete headers.host; // Fetch supplies Host from the signed URL; do not set a forbidden header manually.
    if (contentLength !== undefined) headers["content-length"] = String(contentLength);
    const url = "https://" + host + objectPath(key) + (query ? "?" + query : "");
    const init = { method, headers, body };
    if (body && typeof body.pipe === "function") init.duplex = "half";
    try { return await fetchImpl(url, init); }
    catch { throw new Error("r2_network_request_failed"); }
  }

  async function putObject({ key, body, contentLength, contentType = "application/octet-stream", sha256, metadata = {}, ifMatch, ifNoneMatch }) {
    const response = await request("PUT", key, { body, contentLength, contentType, sha256, metadata, ifMatch, ifNoneMatch });
    if (response.status === 412) throw new Error("r2_conditional_write_conflict");
    if (!response.ok) throw new Error("r2_put_object_failed");
    return { etag: response.headers.get("etag") ?? null, versionId: response.headers.get("x-amz-version-id") ?? null };
  }

  async function getObject({ key }) {
    const response = await request("GET", key);
    if (response.status === 404) return { found: false, body: null };
    if (!response.ok || !response.body) throw new Error("r2_get_object_failed");
    return { found: true, body: Readable.fromWeb(response.body), contentLength: Number(response.headers.get("content-length") ?? 0), etag: response.headers.get("etag") ?? null };
  }

  async function headObject({ key }) {
    const response = await request("HEAD", key);
    if (response.status === 404) return { found: false };
    if (!response.ok) throw new Error("r2_head_object_failed");
    return {
      found: true,
      etag: response.headers.get("etag") ?? null,
      contentLength: Number(response.headers.get("content-length") ?? 0),
      metadata: {
        sha256: response.headers.get("x-amz-meta-sha256") ?? null,
        backupRef: response.headers.get("x-amz-meta-backup-ref") ?? null,
        databaseName: response.headers.get("x-amz-meta-database-name") ?? null
      }
    };
  }

  async function deleteObject({ key }) {
    const response = await request("DELETE", key);
    if (response.status === 404) return { deleted: false, alreadyAbsent: true };
    if (!response.ok) throw new Error("r2_delete_object_failed");
    return { deleted: true, alreadyAbsent: false };
  }

  async function listObjects({ prefix = "", continuationToken } = {}) {
    if (typeof prefix !== "string" || prefix.length > 512 || prefix.startsWith("/")) throw new TypeError("Invalid R2 prefix");
    const response = await request("GET", "", { queryParams: { "list-type": "2", prefix, "continuation-token": continuationToken } });
    if (!response.ok) throw new Error("r2_list_objects_failed");
    const xml = await response.text();
    const keys = xmlValues(xml, "Key");
    const next = xmlValues(xml, "NextContinuationToken")[0] ?? null;
    const truncated = xmlValues(xml, "IsTruncated")[0] === "true";
    return { keys, nextContinuationToken: truncated ? next : null };
  }

  return Object.freeze({ putObject, getObject, headObject, deleteObject, listObjects });
}
