// Zero-dependency Protobuf wire decoder tailored for Antigravity SQLite blobs.

const textDecoder = new TextDecoder("utf-8", { fatal: false });

export function readVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  const len = buf.length;
  while (pos < len) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      const value = result <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(result) : result;
      return { value, offset: pos };
    }
    shift += 7n;
    if (shift > 70n) {
      throw new RangeError("Varint overflow");
    }
  }
  throw new RangeError("Truncated varint");
}

/**
 * Iterate over top-level protobuf fields in a buffer without recursive decoding.
 * Yields `{ field: number, wireType: number, value: number | bigint | Uint8Array }`.
 */
export function parseFields(bytes) {
  if (!bytes || bytes.length === 0) return [];
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const fields = [];
  let pos = 0;
  const len = buf.length;

  while (pos < len) {
    const tag = readVarint(buf, pos);
    pos = tag.offset;
    const tagNum = typeof tag.value === "bigint" ? Number(tag.value) : tag.value;
    const field = tagNum >>> 3;
    const wireType = tagNum & 7;
    if (field === 0) break;

    if (wireType === 0) {
      const v = readVarint(buf, pos);
      pos = v.offset;
      fields.push({ field, wireType, value: v.value });
    } else if (wireType === 1) {
      if (pos + 8 > len) break;
      fields.push({ field, wireType, value: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wireType === 2) {
      const l = readVarint(buf, pos);
      pos = l.offset;
      const byteLen = Number(l.value);
      if (byteLen < 0 || pos + byteLen > len) break;
      fields.push({ field, wireType, value: buf.subarray(pos, pos + byteLen) });
      pos += byteLen;
    } else if (wireType === 5) {
      if (pos + 4 > len) break;
      fields.push({ field, wireType, value: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      break;
    }
  }
  return fields;
}

export function decodeString(bytes) {
  if (!(bytes instanceof Uint8Array)) return "";
  return textDecoder.decode(bytes);
}

export function decodePackedVarints(bytes) {
  if (!(bytes instanceof Uint8Array)) return [];
  const values = [];
  let pos = 0;
  while (pos < bytes.length) {
    try {
      const v = readVarint(bytes, pos);
      pos = v.offset;
      values.push(Number(v.value));
    } catch {
      break;
    }
  }
  return values;
}

export function decodeDurationMs(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return 0;
  let seconds = 0;
  let nanos = 0;
  for (const f of parseFields(bytes)) {
    if (f.field === 1 && f.wireType === 0) seconds = Number(f.value);
    else if (f.field === 2 && f.wireType === 0) nanos = Number(f.value);
  }
  if (!Number.isFinite(seconds) || !Number.isFinite(nanos)) return 0;
  const ms = seconds * 1000 + nanos / 1e6;
  return ms >= 0 ? ms : 0;
}

export function decodeTimestampMs(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return null;
  let seconds = 0;
  let nanos = 0;
  for (const f of parseFields(bytes)) {
    if (f.field === 1 && f.wireType === 0) seconds = Number(f.value);
    else if (f.field === 2 && f.wireType === 0) nanos = Number(f.value);
  }
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.round(seconds * 1000 + nanos / 1e6);
}

function parseUsageBlock(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return null;
  const usage = {
    modelEnumInt: null,
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    providerEnum: null,
    responseId: "",
    sessionId: "",
    thinkingTokens: 0,
    textTokens: 0
  };
  let hasAny = false;
  for (const f of parseFields(bytes)) {
    if (f.field === 1 && f.wireType === 0) {
      usage.modelEnumInt = Number(f.value);
    } else if (f.field === 2 && f.wireType === 0) {
      usage.inputTokens = Number(f.value);
      hasAny = true;
    } else if (f.field === 3 && f.wireType === 0) {
      usage.outputTokens = Number(f.value);
      hasAny = true;
    } else if (f.field === 4 && f.wireType === 0) {
      usage.cacheWriteTokens = Number(f.value);
      hasAny = true;
    } else if (f.field === 5 && f.wireType === 0) {
      usage.cacheReadTokens = Number(f.value);
      hasAny = true;
    } else if (f.field === 6 && f.wireType === 0) {
      usage.providerEnum = Number(f.value);
    } else if (f.field === 7 && f.wireType === 2) {
      usage.responseId = decodeString(f.value);
    } else if (f.field === 8 && f.wireType === 2) {
      const kv = parseKv(f.value);
      if (kv.key === "sessionID") usage.sessionId = kv.value;
    } else if (f.field === 9 && f.wireType === 0) {
      usage.thinkingTokens = Number(f.value);
      hasAny = true;
    } else if (f.field === 10 && f.wireType === 0) {
      usage.textTokens = Number(f.value);
      hasAny = true;
    } else if ((f.field === 11 || f.field === 12) && f.wireType === 2 && !usage.responseId) {
      usage.responseId = decodeString(f.value);
    }
  }
  if (!usage.outputTokens && (usage.thinkingTokens || usage.textTokens)) {
    usage.outputTokens = usage.thinkingTokens + usage.textTokens;
  }
  return hasAny || usage.responseId || usage.providerEnum !== null ? usage : null;
}

function parseKv(bytes) {
  let key = "";
  let value = "";
  for (const f of parseFields(bytes)) {
    if (f.field === 1 && f.wireType === 2) key = decodeString(f.value);
    else if (f.field === 2 && f.wireType === 2) value = decodeString(f.value);
  }
  return { key, value };
}

/**
 * Decode one row from Antigravity's `gen_metadata.data` protobuf blob.
 */
export function parseGenMetadata(bytes) {
  if (!bytes || bytes.length === 0) return null;
  let stepIndices = [];
  let traceUuid = "";
  let innerBytes = null;

  for (const f of parseFields(bytes)) {
    if (f.field === 1 && f.wireType === 2) {
      innerBytes = f.value;
    } else if (f.field === 2) {
      if (f.wireType === 2) stepIndices = stepIndices.concat(decodePackedVarints(f.value));
      else if (f.wireType === 0) stepIndices.push(Number(f.value));
    } else if (f.field === 4 && f.wireType === 2) {
      traceUuid = decodeString(f.value);
    }
  }

  if (!innerBytes) return null;

  const result = {
    stepIndices,
    traceUuid,
    modelEnumInt: null,
    requestedModel: "",
    actualModel: "",
    ttftMs: 0,
    streamMs: 0,
    usage: null,
    contextUsed: 0,
    contextLimit: 0,
    attrs: {}
  };

  let fallbackUsage = null;

  for (const f of parseFields(innerBytes)) {
    if (f.field === 3 && f.wireType === 0) {
      result.modelEnumInt = Number(f.value);
    } else if (f.field === 4 && f.wireType === 2) {
      result.usage = parseUsageBlock(f.value);
    } else if (f.field === 9 && f.wireType === 2) {
      for (const sub of parseFields(f.value)) {
        if (sub.field === 10 && sub.wireType === 2) {
          for (const c of parseFields(sub.value)) {
            if (c.field === 1 && c.wireType === 0) result.contextUsed = Number(c.value);
            else if (c.field === 4 && c.wireType === 0) result.contextLimit = Number(c.value);
          }
        }
      }
    } else if (f.field === 11 && f.wireType === 2) {
      result.ttftMs = decodeDurationMs(f.value);
    } else if (f.field === 12 && f.wireType === 2) {
      result.streamMs = decodeDurationMs(f.value);
    } else if (f.field === 17 && f.wireType === 2) {
      for (const sub of parseFields(f.value)) {
        if (sub.field === 2 && sub.wireType === 2 && !fallbackUsage) {
          fallbackUsage = parseUsageBlock(sub.value);
        }
      }
    } else if (f.field === 19 && f.wireType === 2) {
      result.actualModel = decodeString(f.value);
    } else if (f.field === 20 && f.wireType === 2) {
      const { key, value } = parseKv(f.value);
      if (key) result.attrs[key] = value;
    } else if (f.field === 21 && f.wireType === 2) {
      result.requestedModel = decodeString(f.value);
    }
  }

  if (!result.usage && fallbackUsage) {
    result.usage = fallbackUsage;
  }

  return result;
}

/**
 * Decode timestamps & fallback usage from `steps.metadata` protobuf blob.
 */
export function parseStepMetadata(bytes) {
  if (!bytes || bytes.length === 0) return null;
  const meta = {
    createdAtMs: null,
    firstTokenAtMs: null,
    completedAtMs: null,
    finishedAtMs: null,
    usage: null
  };
  for (const f of parseFields(bytes)) {
    if (f.field === 1 && f.wireType === 2) meta.createdAtMs = decodeTimestampMs(f.value);
    else if (f.field === 6 && f.wireType === 2) meta.firstTokenAtMs = decodeTimestampMs(f.value);
    else if (f.field === 7 && f.wireType === 2) meta.completedAtMs = decodeTimestampMs(f.value);
    else if (f.field === 8 && f.wireType === 2) meta.finishedAtMs = decodeTimestampMs(f.value);
    else if (f.field === 9 && f.wireType === 2) meta.usage = parseUsageBlock(f.value);
  }
  return meta;
}

/**
 * Extract human-readable error message from `steps.error_details` protobuf blob.
 */
export function parseErrorDetails(bytes) {
  if (!bytes || bytes.length === 0) return "";
  let best = "";
  for (const f of parseFields(bytes)) {
    if (f.wireType === 2) {
      const s = decodeString(f.value).trim();
      if (s && isMostlyPrintable(s) && s.length > best.length) {
        best = s;
      }
    }
  }
  if (!best) {
    const raw = decodeString(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).trim();
    if (isMostlyPrintable(raw)) best = raw;
  }
  return best.slice(0, 300);
}

function isMostlyPrintable(str) {
  if (!str) return false;
  let bad = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 9 || (code > 13 && code < 32) || code === 0xfffd) bad++;
  }
  return bad / str.length < 0.15;
}
