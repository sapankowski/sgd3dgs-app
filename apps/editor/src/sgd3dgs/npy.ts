// Minimal reader for the canonical SGD3DGS label array: a 1-D uint16 .npy file
// (see docs/DATA_FORMAT.md, section 3). It deliberately supports nothing else.
//
// .npy layout (https://numpy.org/doc/stable/reference/generated/numpy.lib.format.html):
//   bytes 0-5   magic string "\x93NUMPY"
//   byte  6     major format version (1, 2 or 3)
//   byte  7     minor format version
//   next 2 or 4 bytes   header length, little-endian (2 bytes for v1, 4 for v2/v3)
//   header      ASCII text of a Python dict, e.g. {'descr': '<u2', 'fortran_order': False, 'shape': (1234,), }
//   data        the raw array values, immediately after the header

// the 6 bytes every .npy file starts with (0x93 followed by the letters "NUMPY")
const MAGIC = [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59];

// parse an object_id.npy file's bytes into a Uint16Array of length N
const readUint16Npy = (buffer: ArrayBuffer): Uint16Array => {
    // a byte-level view so we can read individual header bytes
    const bytes = new Uint8Array(buffer);

    // reject anything that does not start with the .npy magic string
    for (let i = 0; i < MAGIC.length; i++) {
        if (bytes[i] !== MAGIC[i]) {
            throw new Error('not a .npy file (bad magic string)');
        }
    }

    // byte 6 is the major version; it decides how wide the header-length field is
    const major = bytes[6];

    // DataView reads multi-byte numbers with an explicit endianness
    const view = new DataView(buffer);

    // v1: 2-byte header length at offset 8; v2/v3: 4-byte header length at offset 8
    const headerLength = major === 1 ? view.getUint16(8, true) : view.getUint32(8, true);

    // where the header text begins: 10 bytes of preamble for v1, 12 for v2/v3
    const headerStart = major === 1 ? 10 : 12;

    // decode the header bytes into a string such as "{'descr': '<u2', ...}"
    const header = new TextDecoder('latin1').decode(bytes.subarray(headerStart, headerStart + headerLength));

    // pull out the dtype; '<u2' means little-endian unsigned 16-bit integer
    const descr = /'descr':\s*'([^']+)'/.exec(header)?.[1];
    if (descr !== '<u2') {
        throw new Error(`expected dtype '<u2' (uint16), got '${descr}'`);
    }

    // fortran_order only matters for multi-dimensional arrays, but reject it to be safe
    if (/'fortran_order':\s*True/.test(header)) {
        throw new Error('fortran_order arrays are not supported');
    }

    // pull out the shape tuple text, e.g. "1234," from "(1234,)"
    const shapeText = /'shape':\s*\(([^)]*)\)/.exec(header)?.[1] ?? '';

    // split "1234," into ["1234"], dropping the empty piece after the trailing comma
    const dims = shapeText
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

    // the contract is a flat array [N]; anything else is a converter bug
    if (dims.length !== 1) {
        throw new Error(`expected a 1-D array, got shape (${shapeText})`);
    }

    // N = number of Gaussians the labels describe
    const count = Number(dims[0]);

    // the array values start right after the header
    const dataOffset = headerStart + headerLength;

    // guard against truncated downloads / partial copies
    if (dataOffset + count * 2 > buffer.byteLength) {
        throw new Error('file is shorter than its header claims');
    }

    // numpy pads the header so dataOffset is a multiple of 64, which keeps this
    // view 2-byte aligned; slice() copies only the label bytes (2 bytes per
    // Gaussian), never the Gaussian data itself
    return new Uint16Array(buffer.slice(dataOffset, dataOffset + count * 2));
};

export { readUint16Npy };
