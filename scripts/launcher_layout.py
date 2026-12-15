"""Build the Deck release with page-aligned sections for Wine's file mappings.

This is only for the project's known, unsigned Electron distribution. A new
Electron build needs a fresh review of its layout before opting it in.
"""
import hashlib
import struct


LAUNCHER = "POE2 Unofficial Launcher.exe"
SOURCE_SHA256 = "51235433d547ccc8e9403164d2332fe3586c26387253df9b8fc3ba670c7b830e"
PAGE = 4096


def page_aligned_launcher(source):
    if hashlib.sha256(source).hexdigest() != SOURCE_SHA256:
        return source
    data = memoryview(source)
    pe, = struct.unpack_from("<I", data, 60)
    optional = pe + 24
    count, = struct.unpack_from("<H", data, pe + 6)
    optional_size, = struct.unpack_from("<H", data, pe + 20)
    table = optional + optional_size
    headers, = struct.unpack_from("<I", data, optional + 60)
    directories = optional + 112
    if (data[pe:pe + 4] != b"PE\0\0" or data[optional:optional + 2] != b"\x0b\x02"
            or struct.unpack_from("<II", data, optional + 32) != (PAGE, 512)
            or any(data[directories + 32:directories + 40]) or headers > PAGE):
        raise ValueError("Unexpected Electron headers or signed build")

    # Retain all virtual addresses, section contents and access flags. Only
    # file offsets, alignment padding and the corresponding size fields change.
    result = bytearray(PAGE)
    result[:headers] = data[:headers]
    struct.pack_into("<I", result, optional + 36, PAGE)
    struct.pack_into("<I", result, optional + 60, PAGE)
    cursor = headers
    extents = []
    code = initialized = 0
    for i in range(count):
        section = table + 40 * i
        rva, size, offset = struct.unpack_from("<III", data, section + 12)
        flags, = struct.unpack_from("<I", data, section + 36)
        padded = (size + PAGE - 1) // PAGE * PAGE
        if offset != cursor or not size or rva % PAGE or any(data[section + 24:section + 36]):
            raise ValueError("Unexpected Electron section")
        if flags & 0x20:
            code += padded
        if flags & 0x40:
            initialized += padded
        extents.append((rva, size, offset, len(result)))
        struct.pack_into("<II", result, section + 16, padded, len(result))
        result.extend(data[offset:offset + size])
        result.extend(bytes(padded - size))
        cursor += size
    if cursor != len(data):
        raise ValueError("Unexpected Electron overlay")
    struct.pack_into("<II", result, optional + 4, code, initialized)

    # The CodeView debug entry contains an absolute file offset in addition
    # to the RVA. Keep both pointing to the original debug record.
    def position(rva, length):
        for start, size, old, new in extents:
            if start <= rva and rva + length <= start + size:
                return old + rva - start, new + rva - start
        raise ValueError("Unmapped debug data")

    debug, length = struct.unpack_from("<II", data, directories + 48)
    if length != 28:
        raise ValueError("Unexpected debug directory")
    old, new = position(debug, length)
    size, address, raw = struct.unpack_from("<III", data, old + 16)
    original, updated = position(address, size)
    if original != raw:
        raise ValueError("Mismatched debug pointer")
    struct.pack_into("<I", result, new + 24, updated)
    return result
