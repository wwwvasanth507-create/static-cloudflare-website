interface StoredItem {
  body: Uint8Array;
  contentType: string;
}

export class MemoryR2Bucket {
  private store = new Map<string, StoredItem>();

  async put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
    options?: R2PutOptions
  ): Promise<R2Object> {
    let bytes: Uint8Array;
    if (value === null) {
      bytes = new Uint8Array(0);
    } else if (typeof value === 'string') {
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value);
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    } else if (value instanceof Blob) {
      bytes = new Uint8Array(await value.arrayBuffer());
    } else {
      bytes = new Uint8Array(await new Response(value).arrayBuffer());
    }

    const meta = options?.httpMetadata as R2HTTPMetadata | undefined;
    const contentType = meta?.contentType || 'application/octet-stream';
    this.store.set(key, { body: bytes, contentType });

    return {
      key,
      size: bytes.byteLength,
      httpMetadata: { contentType },
    } as unknown as R2Object;
  }

  async get(key: string): Promise<R2ObjectBody | null> {
    const item = this.store.get(key);
    if (!item) return null;
    const copy = new Uint8Array(item.body);
    return {
      key,
      size: copy.byteLength,
      httpMetadata: { contentType: item.contentType },
      async arrayBuffer() {
        return copy.buffer;
      },
      async text() {
        return new TextDecoder().decode(copy);
      },
    } as unknown as R2ObjectBody;
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const k of list) this.store.delete(k);
  }

  async list(options?: R2ListOptions): Promise<R2Objects> {
    const prefix = options?.prefix ?? '';
    const objects: R2Object[] = [];
    for (const [key, item] of this.store.entries()) {
      if (key.startsWith(prefix)) {
        objects.push({
          key,
          size: item.body.byteLength,
          httpMetadata: { contentType: item.contentType },
        } as unknown as R2Object);
      }
    }
    return {
      objects,
      truncated: false,
      delimitedPrefixes: [],
    } as unknown as R2Objects;
  }
}
