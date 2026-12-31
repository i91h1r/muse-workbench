import { describe, expect, it } from 'vitest';
import {
  decodeNoiseTransportFrame,
  decodeServiceFrame,
  decodeServiceResponse,
  encodeNoiseTransportFrame,
  encodeServiceFrame,
  encodeServiceRequest,
  encodeServiceResponse,
  FrameReassembler,
  MAX_PLAINTEXT_FRAME,
  SERVICE_DAEMON,
} from '../../src/main/protocol/hatchProto';

describe('hatchProto zero-dependency protobuf codec and reassembler', () => {
  it('round-trips NoiseTransportFrame including negative int64 chunkId and empty payload', () => {
    const raw = encodeNoiseTransportFrame({
      chunkId: -4294967299n,
      chunkIndex: 2,
      totalChunks: 5,
      payload: Buffer.from('hello-noise-frame'),
    });
    const decoded = decodeNoiseTransportFrame(raw);
    expect(decoded.chunkId).toBe(-4294967299n);
    expect(decoded.chunkIndex).toBe(2);
    expect(decoded.totalChunks).toBe(5);
    expect(decoded.payload.toString('utf8')).toBe('hello-noise-frame');

    const empty = decodeNoiseTransportFrame(
      encodeNoiseTransportFrame({ chunkId: 0n, chunkIndex: 0, totalChunks: 1, payload: Buffer.alloc(0) }),
    );
    expect(empty.chunkId).toBe(0n);
    expect(empty.totalChunks).toBe(1);
    expect(empty.payload.length).toBe(0);
  });

  it('encodes ServiceRequest(ServiceFrame.request) and decodes ServiceResponse(response / body_chunk / reset)', () => {
    const reqFrame = encodeServiceFrame({
      streamId: 7,
      kind: 'request',
      request: {
        verb: 'POST',
        path: '/chat/stream',
        headers: [
          { key: 'Content-Type', value: 'application/json' },
          { key: 'x-app-id', value: 'hatch-web' },
        ],
        body: Buffer.from('{"items":[{"type":"text","text":"hi"}]}'),
        endBody: true,
      },
    });
    const wrapped = encodeServiceRequest(SERVICE_DAEMON, reqFrame);
    expect(wrapped.length).toBeGreaterThan(reqFrame.length);

    // Decode back via ServiceFrame decoder
    const parsedReq = decodeServiceFrame(reqFrame);
    expect(parsedReq.streamId).toBe(7);
    expect(parsedReq.kind).toBe('request');
    if (parsedReq.kind === 'request') {
      expect(parsedReq.request.verb).toBe('POST');
      expect(parsedReq.request.path).toBe('/chat/stream');
      expect(parsedReq.request.headers).toEqual([
        { key: 'Content-Type', value: 'application/json' },
        { key: 'x-app-id', value: 'hatch-web' },
      ]);
      expect(parsedReq.request.body.toString('utf8')).toContain('"hi"');
      expect(parsedReq.request.endBody).toBe(true);
    }

    // Response frame wrapped inside ServiceResponse
    const respFrame = encodeServiceFrame({
      streamId: 7,
      kind: 'response',
      response: {
        status: 200,
        headers: [{ key: 'content-type', value: 'application/x-ndjson' }],
        body: Buffer.from('{"status":"ok"}\n'),
        endBody: false,
      },
    });
    const serviceRespRaw = encodeServiceResponse(respFrame);
    const parsedResp = decodeServiceFrame(decodeServiceResponse(serviceRespRaw));
    expect(parsedResp.streamId).toBe(7);
    expect(parsedResp.kind).toBe('response');
    if (parsedResp.kind === 'response') {
      expect(parsedResp.response.status).toBe(200);
      expect(parsedResp.response.headers[0]).toEqual({ key: 'content-type', value: 'application/x-ndjson' });
      expect(parsedResp.response.body.toString('utf8')).toBe('{"status":"ok"}\n');
      expect(parsedResp.response.endBody).toBe(false);
    }

    // BodyChunk
    const chunkParsed = decodeServiceFrame(
      encodeServiceFrame({
        streamId: 7,
        kind: 'body_chunk',
        bodyChunk: { data: Buffer.from('{"event":"delta"}\n'), endBody: true },
      }),
    );
    expect(chunkParsed.kind).toBe('body_chunk');
    if (chunkParsed.kind === 'body_chunk') {
      expect(chunkParsed.bodyChunk.data.toString('utf8')).toBe('{"event":"delta"}\n');
      expect(chunkParsed.bodyChunk.endBody).toBe(true);
    }

    // Reset
    const resetParsed = decodeServiceFrame(
      encodeServiceFrame({
        streamId: 7,
        kind: 'reset',
        reset: { code: 6, reason: 'overloaded' },
      }),
    );
    expect(resetParsed.kind).toBe('reset');
    if (resetParsed.kind === 'reset') {
      expect(resetParsed.reset).toEqual({ code: 6, reason: 'overloaded' });
    }
  });

  it('reassembles out-of-order chunks and rejects malformed or oversized frames', () => {
    const reassembler = new FrameReassembler();
    expect(
      reassembler.push({ chunkId: 99n, chunkIndex: 1, totalChunks: 2, payload: Buffer.from('world') }),
    ).toBeNull();
    const combined = reassembler.push({
      chunkId: 99n,
      chunkIndex: 0,
      totalChunks: 2,
      payload: Buffer.from('hello '),
    });
    expect(combined?.toString('utf8')).toBe('hello world');

    // Oversized / invalid bounds
    expect(() =>
      reassembler.push({ chunkId: 1n, chunkIndex: 0, totalChunks: 0, payload: Buffer.alloc(1) }),
    ).toThrow();
    expect(() =>
      reassembler.push({ chunkId: 1n, chunkIndex: 2, totalChunks: 2, payload: Buffer.alloc(1) }),
    ).toThrow();
    expect(() =>
      reassembler.push({
        chunkId: 1n,
        chunkIndex: 0,
        totalChunks: 1,
        payload: Buffer.alloc(MAX_PLAINTEXT_FRAME + 1),
      }),
    ).toThrow();
  });
});
