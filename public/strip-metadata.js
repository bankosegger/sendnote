// Removes metadata from JPEG, PNG, WebP and GIF images without re-encoding them:
// EXIF (on a phone photo that includes where it was taken, when, and with
// which device), XMP, IPTC, comments, text chunks and anything appended after
// the image itself, like a motion photo's video. Keeps what's needed to show
// the image as intended: its pixels, color profile, orientation and animation.
//
// Returns the cleaned-up bytes, or null for any other format or a file it
// can't parse, which callers then have to deal with some other way.

const stripImageMetadata = (() => {
  const startsWith = (b, offset, text) => [...text].every((char, i) => b[offset + i] === char.charCodeAt(0));

  function concat(parts) {
    const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }

  // Of the segments not needed for decoding, keeps only JFIF (APP0), the ICC
  // color profile (APP2) and Adobe's color transform flag (APP14). EXIF and
  // XMP (APP1), IPTC (APP13), maker data and the like go, and so do comments.
  function keepJpegSegment(marker, segment) {
    return (
      marker < 0xe0 ||
      (marker === 0xe0 && startsWith(segment, 4, 'JFIF\0')) ||
      (marker === 0xe2 && startsWith(segment, 4, 'ICC_PROFILE\0')) ||
      (marker === 0xee && startsWith(segment, 4, 'Adobe'))
    );
  }

  // JFIF can carry a thumbnail after its 18 bytes of header, which may still
  // show what was cropped out of the image itself.
  function withoutThumbnail(jfif) {
    const header = jfif.slice(0, 18);
    header.set([0, header.length - 2], 2); // the segment's length
    header.fill(0, 16); // the thumbnail's width and height
    return header;
  }

  // The one EXIF field worth keeping: phone cameras often store a photo
  // sideways and rely on it to be shown upright.
  function exifOrientation(tiff) {
    const littleEndian = tiff[0] === 0x49;
    const u16 = (o) => (littleEndian ? tiff[o] | (tiff[o + 1] << 8) : (tiff[o] << 8) | tiff[o + 1]);
    const u32 = (o) => (littleEndian ? u16(o) + u16(o + 2) * 0x10000 : u16(o) * 0x10000 + u16(o + 2));
    if (tiff.length < 8) return 1;
    const ifd = u32(4);
    if (ifd + 2 > tiff.length) return 1;
    for (let n = u16(ifd), entry = ifd + 2; n > 0 && entry + 12 <= tiff.length; n--, entry += 12) {
      if (u16(entry) === 0x0112) {
        const value = u16(entry + 8);
        return value >= 1 && value <= 8 ? value : 1;
      }
    }
    return 1;
  }

  // A minimal EXIF segment holding nothing but the orientation.
  const orientationSegment = (orientation) =>
    Uint8Array.of(
      0xff, 0xe1, 0x00, 0x22, // APP1, 34 bytes long
      0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
      0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // big-endian TIFF header, first IFD at 8
      0x00, 0x01, // one entry:
      0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00, // Orientation, SHORT
      0x00, 0x00, 0x00, 0x00 // no further IFD
    );

  function stripJpeg(b) {
    const out = [b.subarray(0, 2)];
    let orientation = 1;
    let i = 2;
    while (i + 1 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1];
      if (marker === 0xff) {
        i++; // fill byte
        continue;
      }
      if (marker === 0xd9) {
        // The image ends here: whatever is appended after it goes too.
        out.push(b.subarray(i, i + 2));
        if (orientation !== 1) out.splice(out[1]?.[1] === 0xe0 ? 2 : 1, 0, orientationSegment(orientation));
        return concat(out);
      }
      if (marker < 0xc0 && marker !== 0x01) return null; // not a marker: corrupt
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        out.push(b.subarray(i, i + 2)); // markers without a length
        i += 2;
        continue;
      }
      if (i + 4 > b.length) return null;
      const end = i + 2 + ((b[i + 2] << 8) | b[i + 3]);
      if (end < i + 4 || end > b.length) return null;
      const segment = b.subarray(i, end);
      if (marker === 0xe1 && startsWith(segment, 4, 'Exif\0\0') && orientation === 1) {
        orientation = exifOrientation(segment.subarray(10));
      }
      if (keepJpegSegment(marker, segment)) out.push(marker === 0xe0 ? withoutThumbnail(segment) : segment);
      i = end;
      if (marker === 0xda) {
        // Compressed data follows a scan header, up to the next marker that
        // isn't a stuffed 0xFF00 or a restart marker.
        const start = i;
        while (i + 1 < b.length && !(b[i] === 0xff && b[i + 1] !== 0x00 && (b[i + 1] < 0xd0 || b[i + 1] > 0xd7))) i++;
        out.push(b.subarray(start, i));
      }
    }
    return null;
  }

  // Chunks for decoding, color and APNG animation. Text (tEXt, zTXt, iTXt),
  // EXIF (eXIf), timestamps (tIME) and private chunks go.
  const PNG_CHUNKS = new Set([
    'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'cICP', 'mDCV', 'mDCv',
    'cLLI', 'cLLi', 'bKGD', 'hIST', 'pHYs', 'sPLT', 'acTL', 'fcTL', 'fdAT',
  ]);

  function stripPng(b) {
    const out = [b.subarray(0, 8)];
    for (let i = 8; i + 12 <= b.length; ) {
      const length = b[i] * 0x1000000 + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]);
      const end = i + 12 + length;
      if (end > b.length) return null;
      const type = String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7]);
      if (PNG_CHUNKS.has(type)) out.push(b.subarray(i, end));
      if (type === 'IEND') return concat(out);
      i = end;
    }
    return null;
  }

  // Chunks for decoding, color and animation. EXIF and XMP go, and so does
  // anything unknown.
  const WEBP_CHUNKS = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP']);

  function stripWebp(b) {
    const riffEnd = Math.min(b.length, 8 + (b[4] | (b[5] << 8) | (b[6] << 16)) + b[7] * 0x1000000);
    const chunks = [];
    for (let i = 12; i + 8 <= riffEnd; ) {
      const size = (b[i + 4] | (b[i + 5] << 8) | (b[i + 6] << 16)) + b[i + 7] * 0x1000000;
      if (i + 8 + size > riffEnd) return null;
      const end = Math.min(i + 8 + size + (size & 1), riffEnd);
      const fourcc = String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
      if (WEBP_CHUNKS.has(fourcc)) chunks.push(b.slice(i, end));
      if (fourcc === 'VP8X') chunks.at(-1)[8] &= ~0x0c; // clear the "has EXIF" and "has XMP" flags
      i = end;
    }
    if (!chunks.length) return null;
    const header = b.slice(0, 12);
    const riffSize = 4 + chunks.reduce((length, chunk) => length + chunk.length, 0);
    header.set([riffSize & 0xff, (riffSize >> 8) & 0xff, (riffSize >> 16) & 0xff, (riffSize >>> 24) & 0xff], 4);
    return concat([header, ...chunks]);
  }

  // Frames, their timing and looping stay; comments, XMP and any other
  // application data go.
  function stripGif(b) {
    if (b.length < 13) return null;
    const colorTable = (packed) => (packed & 0x80 ? 3 << ((packed & 7) + 1) : 0);
    const afterSubBlocks = (i) => {
      while (i < b.length && b[i] !== 0) i += b[i] + 1;
      return i < b.length ? i + 1 : -1;
    };
    let i = 13 + colorTable(b[10]);
    const out = [b.subarray(0, i)];
    while (i < b.length) {
      const start = i;
      if (b[i] === 0x3b) {
        out.push(b.subarray(i, i + 1)); // trailer: whatever is appended after it goes too
        return concat(out);
      }
      if (b[i] === 0x2c && i + 10 <= b.length) {
        i = afterSubBlocks(i + 10 + colorTable(b[i + 9]) + 1); // descriptor, color table, LZW code size
        if (i < 0) return null;
        out.push(b.subarray(start, i));
      } else if (b[i] === 0x21 && i + 2 <= b.length) {
        i = afterSubBlocks(i + 2);
        if (i < 0) return null;
        const app = String.fromCharCode(...b.subarray(start + 3, start + 14));
        const keep = b[start + 1] === 0xf9 || (b[start + 1] === 0xff && (app === 'NETSCAPE2.0' || app === 'ANIMEXTS1.0'));
        if (keep) out.push(b.subarray(start, i));
      } else {
        return null;
      }
    }
    return null;
  }

  return function stripImageMetadata(bytes) {
    // A plain view either way, so slice() copies even for a Node Buffer.
    const b = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return stripJpeg(b);
    if (startsWith(b, 0, '\x89PNG\r\n\x1a\n')) return stripPng(b);
    if (startsWith(b, 0, 'RIFF') && startsWith(b, 8, 'WEBP')) return stripWebp(b);
    if (startsWith(b, 0, 'GIF8')) return stripGif(b);
    return null;
  };
})();

// Lets the CLI (bin/sendnote.js) share this with the browser, like crypto.js.
if (typeof module !== 'undefined' && module.exports) module.exports = stripImageMetadata;
