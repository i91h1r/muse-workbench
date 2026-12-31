/**
 * 轻量零依赖 Proto3 编解码器（对应 Muse Hatch Noise 隧道协议）。
 * 完整覆盖 NoiseTransportFrame / ServiceRequest / ServiceResponse /
 * ServiceFrame / ApplicationRequest / ApplicationResponse / BodyChunk / Reset。
 */

export const MAX_PLAINTEXT_FRAME = 65_489;
export const SERVICE_DAEMON = 0;
export const SERVICE_SENTINEL = 1;

export interface NoiseTransportFrame {
  chunkId: bigint;
  chunkIndex: number;
  totalChunks: number;
  payload: Buffer;
}

export interface ProtoHeader {
  key: string;
  value: string;
}

export interface ApplicationRequest {
  verb: string;
  path: string;
  headers: ProtoHeader[];
  body: Buffer;
  endBody: boolean;
}

export interface ApplicationResponse {
  status: number;
  headers: ProtoHeader[];
  body: Buffer;
  endBody: boolean;
}

export interface BodyChunk {
  data: Buffer;
  endBody: boolean;
}

export interface StreamReset {
  code: number;
  reason: string;
}

export type ServiceFrame =
  | { streamId: number; kind: 'request'; request: ApplicationRequest }
  | { streamId: number; kind: 'response'; response: ApplicationResponse }
  | { streamId: number; kind: 'body_chunk'; bodyChunk: BodyChunk }
  | { streamId: number; kind: 'reset'; reset: StreamReset }
  | { streamId: number; kind: 'unknown' };

function encodeVarintBigInt(value: bigint): Buffer {
  let u = BigInt.asUintN(64, value);
  const bytes: number[] = [];
  while (u >= 0x80n) {
    bytes.push(Number((u & 0x7fn) | 0x80n));
    u >>= 7n;
  }
  bytes.push(Number(u));
  return Buffer.from(bytes);
}

function encodeVarintNum(value: number): Buffer {
  return encodeVarintBigInt(BigInt(value));
}

function encodeTag(fieldNumber: number, wireType: number): Buffer {
  return encodeVarintNum((fieldNumber << 3) | wireType);
}

function encodeBytesField(fieldNumber: number, data: Buffer, emitEmpty = false): Buffer {
  if (!emitEmpty && data.length === 0) return Buffer.alloc(0);
  return Buffer.concat([encodeTag(fieldNumber, 2), encodeVarintNum(data.length), data]);
}

function encodeStringField(fieldNumber: number, text: string): Buffer {
  if (!text) return Buffer.alloc(0);
  return encodeBytesField(fieldNumber, Buffer.from(text, 'utf8'));
}

function encodeBoolField(fieldNumber: number, value: boolean): Buffer {
  if (!value) return Buffer.alloc(0);
  return Buffer.concat([encodeTag(fieldNumber, 0), Buffer.from([1])]);
}

class ProtoReader {
  private pos = 0;

  constructor(private readonly buf: Buffer) {}

  eof(): boolean {
    return this.pos >= this.buf.length;
  }

  readVarint(): bigint {
    let result = 0n;
    let shift = 0n;
    while (this.pos < this.buf.length) {
      const b = this.buf[this.pos++]!;
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 70n) throw new Error('Protobuf varint overflow');
    }
    throw new Error('Unexpected EOF reading protobuf varint');
  }

  readTag(): { fieldNumber: number; wireType: number } {
    const tag = Number(this.readVarint());
    return { fieldNumber: tag >>> 3, wireType: tag & 0x07 };
  }

  readBytes(): Buffer {
    const len = Number(this.readVarint());
    if (len < 0 || this.pos + len > this.buf.length) {
      throw new Error('Protobuf length-delimited field out of bounds');
    }
    const slice = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return Buffer.from(slice);
  }

  readString(): string {
    return this.readBytes().toString('utf8');
  }

  skip(wireType: number): void {
    if (wireType === 0) {
      this.readVarint();
    } else if (wireType === 1) {
      this.pos += 8;
    } else if (wireType === 2) {
      const len = Number(this.readVarint());
      this.pos += len;
    } else if (wireType === 5) {
      this.pos += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }
    if (this.pos > this.buf.length) {
      throw new Error('Protobuf skip out of bounds');
    }
  }
}

export function encodeNoiseTransportFrame(frame: NoiseTransportFrame): Buffer {
  return Buffer.concat([
    encodeTag(1, 0),
    encodeVarintBigInt(frame.chunkId),
    encodeTag(2, 0),
    encodeVarintNum(frame.chunkIndex >>> 0),
    encodeTag(3, 0),
    encodeVarintNum(frame.totalChunks >>> 0),
    encodeBytesField(4, frame.payload, true),
  ]);
}

export function decodeNoiseTransportFrame(raw: Buffer): NoiseTransportFrame {
  const reader = new ProtoReader(raw);
  let chunkId = 0n;
  let chunkIndex = 0;
  let totalChunks = 0;
  let payload: Buffer = Buffer.alloc(0);

  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 0) {
      chunkId = BigInt.asIntN(64, reader.readVarint());
    } else if (fieldNumber === 2 && wireType === 0) {
      chunkIndex = Number(BigInt.asUintN(32, reader.readVarint()));
    } else if (fieldNumber === 3 && wireType === 0) {
      totalChunks = Number(BigInt.asUintN(32, reader.readVarint()));
    } else if (fieldNumber === 4 && wireType === 2) {
      payload = reader.readBytes();
    } else {
      reader.skip(wireType);
    }
  }

  return { chunkId, chunkIndex, totalChunks, payload };
}

function encodeHeader(h: ProtoHeader): Buffer {
  return Buffer.concat([encodeStringField(1, h.key), encodeStringField(2, h.value)]);
}

function decodeHeader(raw: Buffer): ProtoHeader {
  const reader = new ProtoReader(raw);
  let key = '';
  let value = '';
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 2) key = reader.readString();
    else if (fieldNumber === 2 && wireType === 2) value = reader.readString();
    else reader.skip(wireType);
  }
  return { key, value };
}

function encodeApplicationRequest(req: ApplicationRequest): Buffer {
  const parts: Buffer[] = [
    encodeStringField(1, req.verb),
    encodeStringField(2, req.path),
    ...req.headers.map((h) => encodeBytesField(3, encodeHeader(h), true)),
    encodeBytesField(4, req.body),
    encodeBoolField(5, req.endBody),
  ];
  return Buffer.concat(parts);
}

function decodeApplicationRequest(raw: Buffer): ApplicationRequest {
  const reader = new ProtoReader(raw);
  let verb = '';
  let path = '';
  const headers: ProtoHeader[] = [];
  let body: Buffer = Buffer.alloc(0);
  let endBody = false;

  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 2) verb = reader.readString();
    else if (fieldNumber === 2 && wireType === 2) path = reader.readString();
    else if (fieldNumber === 3 && wireType === 2) headers.push(decodeHeader(reader.readBytes()));
    else if (fieldNumber === 4 && wireType === 2) body = reader.readBytes();
    else if (fieldNumber === 5 && wireType === 0) endBody = reader.readVarint() !== 0n;
    else reader.skip(wireType);
  }
  return { verb, path, headers, body, endBody };
}

function encodeApplicationResponse(res: ApplicationResponse): Buffer {
  const parts: Buffer[] = [];
  if (res.status !== 0) {
    parts.push(encodeTag(1, 0), encodeVarintNum(res.status));
  }
  for (const h of res.headers) {
    parts.push(encodeBytesField(2, encodeHeader(h), true));
  }
  parts.push(encodeBytesField(3, res.body));
  parts.push(encodeBoolField(4, res.endBody));
  return Buffer.concat(parts);
}

function decodeApplicationResponse(raw: Buffer): ApplicationResponse {
  const reader = new ProtoReader(raw);
  let status = 0;
  const headers: ProtoHeader[] = [];
  let body: Buffer = Buffer.alloc(0);
  let endBody = false;

  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 0) status = Number(BigInt.asIntN(32, reader.readVarint()));
    else if (fieldNumber === 2 && wireType === 2) headers.push(decodeHeader(reader.readBytes()));
    else if (fieldNumber === 3 && wireType === 2) body = reader.readBytes();
    else if (fieldNumber === 4 && wireType === 0) endBody = reader.readVarint() !== 0n;
    else reader.skip(wireType);
  }
  return { status, headers, body, endBody };
}

function encodeBodyChunk(chunk: BodyChunk): Buffer {
  return Buffer.concat([encodeBytesField(1, chunk.data), encodeBoolField(2, chunk.endBody)]);
}

function decodeBodyChunk(raw: Buffer): BodyChunk {
  const reader = new ProtoReader(raw);
  let data: Buffer = Buffer.alloc(0);
  let endBody = false;
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 2) data = reader.readBytes();
    else if (fieldNumber === 2 && wireType === 0) endBody = reader.readVarint() !== 0n;
    else reader.skip(wireType);
  }
  return { data, endBody };
}

function encodeReset(reset: StreamReset): Buffer {
  const parts: Buffer[] = [];
  if (reset.code !== 0) parts.push(encodeTag(1, 0), encodeVarintNum(reset.code));
  parts.push(encodeStringField(2, reset.reason));
  return Buffer.concat(parts);
}

function decodeReset(raw: Buffer): StreamReset {
  const reader = new ProtoReader(raw);
  let code = 0;
  let reason = '';
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 0) code = Number(BigInt.asIntN(32, reader.readVarint()));
    else if (fieldNumber === 2 && wireType === 2) reason = reader.readString();
    else reader.skip(wireType);
  }
  return { code, reason };
}

export function encodeServiceFrame(frame: Exclude<ServiceFrame, { kind: 'unknown' }>): Buffer {
  const parts: Buffer[] = [];
  if (frame.streamId !== 0) {
    parts.push(encodeTag(1, 0), encodeVarintBigInt(BigInt(frame.streamId)));
  }
  if (frame.kind === 'request') {
    parts.push(encodeBytesField(2, encodeApplicationRequest(frame.request), true));
  } else if (frame.kind === 'response') {
    parts.push(encodeBytesField(3, encodeApplicationResponse(frame.response), true));
  } else if (frame.kind === 'body_chunk') {
    parts.push(encodeBytesField(4, encodeBodyChunk(frame.bodyChunk), true));
  } else if (frame.kind === 'reset') {
    parts.push(encodeBytesField(5, encodeReset(frame.reset), true));
  }
  return Buffer.concat(parts);
}

export function decodeServiceFrame(raw: Buffer): ServiceFrame {
  const reader = new ProtoReader(raw);
  let streamId = 0;
  let result: ServiceFrame = { streamId: 0, kind: 'unknown' };

  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 0) {
      streamId = Number(BigInt.asIntN(64, reader.readVarint()));
    } else if (fieldNumber === 2 && wireType === 2) {
      result = { streamId, kind: 'request', request: decodeApplicationRequest(reader.readBytes()) };
    } else if (fieldNumber === 3 && wireType === 2) {
      result = { streamId, kind: 'response', response: decodeApplicationResponse(reader.readBytes()) };
    } else if (fieldNumber === 4 && wireType === 2) {
      result = { streamId, kind: 'body_chunk', bodyChunk: decodeBodyChunk(reader.readBytes()) };
    } else if (fieldNumber === 5 && wireType === 2) {
      result = { streamId, kind: 'reset', reset: decodeReset(reader.readBytes()) };
    } else {
      reader.skip(wireType);
    }
  }
  result.streamId = streamId;
  return result;
}

export function encodeServiceRequest(service: number, payload: Buffer): Buffer {
  const parts: Buffer[] = [];
  if (service !== 0) {
    parts.push(encodeTag(1, 0), encodeVarintNum(service));
  }
  parts.push(encodeBytesField(2, payload, true));
  return Buffer.concat(parts);
}

export function encodeServiceResponse(payload: Buffer): Buffer {
  return encodeBytesField(1, payload, true);
}

export function decodeServiceResponse(raw: Buffer): Buffer {
  const reader = new ProtoReader(raw);
  let payload: Buffer = Buffer.alloc(0);
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      payload = reader.readBytes();
    } else {
      reader.skip(wireType);
    }
  }
  return payload;
}

/**
 * 分片重组器：按 chunkId 聚合大帧，防御乱序、重复分片与超大负载。
 */
export class FrameReassembler {
  private readonly pending = new Map<bigint, { total: number; chunks: Map<number, Buffer> }>();

  push(frame: NoiseTransportFrame): Buffer | null {
    if (!Number.isInteger(frame.totalChunks) || frame.totalChunks < 1 || frame.totalChunks > 256) {
      throw new Error(`Invalid total_chunks: ${frame.totalChunks}`);
    }
    if (!Number.isInteger(frame.chunkIndex) || frame.chunkIndex < 0 || frame.chunkIndex >= frame.totalChunks) {
      throw new Error(`Invalid chunk_index: ${frame.chunkIndex}`);
    }
    if (frame.payload.length > MAX_PLAINTEXT_FRAME) {
      throw new Error(`Frame payload exceeds limit (${frame.payload.length})`);
    }
    if (frame.totalChunks === 1) {
      return frame.payload;
    }

    let entry = this.pending.get(frame.chunkId);
    if (!entry) {
      if (this.pending.size >= 64) {
        const oldestKey = this.pending.keys().next().value;
        if (oldestKey !== undefined) this.pending.delete(oldestKey);
      }
      entry = { total: frame.totalChunks, chunks: new Map() };
      this.pending.set(frame.chunkId, entry);
    }
    if (entry.total !== frame.totalChunks) {
      throw new Error('Inconsistent total_chunks for chunk_id');
    }
    if (entry.chunks.has(frame.chunkIndex)) {
      throw new Error('Duplicate chunk_index for chunk_id');
    }
    entry.chunks.set(frame.chunkIndex, frame.payload);
    if (entry.chunks.size < entry.total) {
      return null;
    }
    this.pending.delete(frame.chunkId);
    const ordered: Buffer[] = [];
    for (let i = 0; i < entry.total; i++) {
      ordered.push(entry.chunks.get(i)!);
    }
    return Buffer.concat(ordered);
  }
}
