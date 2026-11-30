const encoder = new TextEncoder();
const utf8 = 0x0800;
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

async function checksum(blob) {
  let crc = 0xffffffff;
  for await (const bytes of blob.stream()) {
    for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// JPEG is already compressed. Store each numbered image in one download.
export async function archiveImages(images) {
  if (images.length > 0xffff) throw new Error("Too many JPG pages");
  const files = [];
  const directory = [];
  let offset = 0;
  let directorySize = 0;
  for (const { filename, blob } of images) {
    const name = encoder.encode(filename);
    const crc = await checksum(blob);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, utf8, true);
    local.setUint16(12, 0x21, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, blob.size, true);
    local.setUint32(22, blob.size, true);
    local.setUint16(26, name.length, true);
    files.push(local.buffer, name, blob);

    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    new Uint8Array(entry.buffer).set(new Uint8Array(local.buffer, 4, 26), 6);
    entry.setUint32(42, offset, true);
    directory.push(entry.buffer, name);
    offset += local.byteLength + name.length + blob.size;
    directorySize += entry.byteLength + name.length;
    if (offset + directorySize >= 0xffffffff) throw new Error("JPG archive is too large");
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, images.length, true);
  end.setUint16(10, images.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);
  return new Blob([...files, ...directory, end.buffer], { type: "application/zip" });
}
