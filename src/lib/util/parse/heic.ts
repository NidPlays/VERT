import { zlibSync } from "fflate";

// TODO: handle multiple images in HEIC?
export async function renderHeicToPng(buffer: Uint8Array): Promise<Uint8Array> {
	const libheif = (await import("libheif-js/wasm-bundle")).default;
	const { encode } = await import("fast-png");

	const decoder = new libheif.HeifDecoder();
	const images = decoder.decode(buffer);
	if (!images || images.length === 0)
		throw new Error("No images found in HEIC file");

	const image = images[0];
	const width = image.get_width();
	const height = image.get_height();

	const imageData = new Uint8ClampedArray(width * height * 4);
	await new Promise<void>((resolve, reject) => {
		image.display({ data: imageData, width, height }, (displayData) => {
			if (!displayData) {
				reject(new Error("HEIF processing error"));
				return;
			}
			resolve();
		});
	});

	const png = encode({
		width,
		height,
		data: imageData,
		channels: 4,
	});

	// the decoder only hands over pixels, so copy the photo's metadata across as png chunks
	// the converters read those and keep or strip them based on the user's settings
	let metadata: HeicMetadata = {};
	try {
		metadata = readHeicMetadata(libheif, buffer);
	} catch (err) {
		console.warn("failed to read HEIC metadata:", err);
	}
	return addPngChunks(new Uint8Array(png), metadata);
}

type HeicMetadata = { exif?: Uint8Array; xmp?: Uint8Array; icc?: Uint8Array };

// libheif-js only wraps decoding, metadata has to go through the raw C API
// functions returning a heif_error take a pointer for it as their first argument
const readHeicMetadata = (
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	heif: any,
	file: Uint8Array,
): HeicMetadata => {
	const result: HeicMetadata = {};
	const allocations: number[] = [];
	const alloc = (size: number): number => {
		const ptr = heif._malloc(size) >>> 0;
		if (!ptr) throw new Error("out of memory");
		allocations.push(ptr);
		return ptr;
	};
	// views are recreated on every read as the wasm memory can grow
	const readU32 = (ptr: number): number =>
		new DataView(heif.HEAPU8.buffer).getUint32(ptr, true);
	const check = (error: number) => {
		if (readU32(error) !== 0)
			throw new Error(`libheif error ${readU32(error)}`);
	};
	const readBlock = (
		size: number,
		read: (error: number, out: number) => void,
	): Uint8Array => {
		const error = alloc(12);
		const out = alloc(size);
		read(error, out);
		check(error);
		return heif.HEAPU8.slice(out, out + size);
	};

	const context = heif._heif_context_alloc();
	let handle = 0;
	try {
		const error = alloc(12);
		const input = alloc(file.length);
		heif.HEAPU8.set(file, input);
		heif._heif_context_read_from_memory(
			error,
			context,
			input,
			file.length,
			0,
		);
		check(error);

		const handleOut = alloc(4);
		heif._heif_context_get_primary_image_handle(error, context, handleOut);
		check(error);
		handle = readU32(handleOut);

		const iccSize =
			heif._heif_image_handle_get_raw_color_profile_size(handle);
		if (iccSize > 0)
			result.icc = readBlock(iccSize, (error, out) =>
				heif._heif_image_handle_get_raw_color_profile(
					error,
					handle,
					out,
				),
			);

		const count = heif._heif_image_handle_get_number_of_metadata_blocks(
			handle,
			0,
		);
		if (count > 0) {
			const ids = alloc(count * 4);
			heif._heif_image_handle_get_list_of_metadata_block_IDs(
				handle,
				0,
				ids,
				count,
			);
			for (let i = 0; i < count; i++) {
				const id = readU32(ids + i * 4);
				const size = heif._heif_image_handle_get_metadata_size(
					handle,
					id,
				);
				if (size <= 0) continue;
				const block = readBlock(size, (error, out) =>
					heif._heif_image_handle_get_metadata(
						error,
						handle,
						id,
						out,
					),
				);
				const type = readCString(
					heif.HEAPU8,
					heif._heif_image_handle_get_metadata_type(handle, id),
				);
				const contentType = readCString(
					heif.HEAPU8,
					heif._heif_image_handle_get_metadata_content_type(
						handle,
						id,
					),
				);
				if (type === "Exif") result.exif ??= normaliseExif(block);
				else if (contentType === "application/rdf+xml")
					result.xmp ??= block;
			}
		}
	} finally {
		if (handle) heif._heif_image_handle_release(handle);
		heif._heif_context_free(context);
		for (const ptr of allocations) heif._free(ptr);
	}
	return result;
};

const readCString = (memory: Uint8Array, ptr: number): string => {
	if (!ptr) return "";
	return new TextDecoder().decode(memory.slice(ptr, memory.indexOf(0, ptr)));
};

// returns the tiff part of a HEIC exif block, which starts with a 4 byte offset to it
const normaliseExif = (block: Uint8Array): Uint8Array | undefined => {
	if (block.length < 12) return undefined;
	const start = 4 + new DataView(block.buffer, block.byteOffset).getUint32(0);
	const tiff = block.slice(start);
	if (tiff.length < 8) return undefined;

	const view = new DataView(tiff.buffer);
	const order = view.getUint16(0);
	if (order !== 0x4949 && order !== 0x4d4d) return undefined;
	const little = order === 0x4949;

	// libheif already rotated the pixels, so reset the orientation to not rotate them twice
	const ifd = view.getUint32(4, little);
	if (ifd + 2 <= tiff.length) {
		const entries = view.getUint16(ifd, little);
		for (let i = 0; i < entries; i++) {
			const entry = ifd + 2 + i * 12;
			if (entry + 12 > tiff.length) break;
			if (view.getUint16(entry, little) === 0x0112)
				view.setUint16(entry + 8, 1, little);
		}
	}
	return tiff;
};

const addPngChunks = (
	png: Uint8Array,
	{ exif, xmp, icc }: HeicMetadata,
): Uint8Array => {
	const text = (value: string) => new TextEncoder().encode(value);
	const chunks: Uint8Array[] = [];
	// name, null separator, compression method 0
	if (icc) chunks.push(pngChunk("iCCP", text("ICC\0\0"), zlibSync(icc)));
	if (exif) chunks.push(pngChunk("eXIf", exif));
	// keyword, no compression, no language or translated keyword
	if (xmp)
		chunks.push(pngChunk("iTXt", text("XML:com.adobe.xmp\0\0\0\0\0"), xmp));

	// right after the signature (8 bytes) and IHDR (25 bytes)
	return concat([png.subarray(0, 33), ...chunks, png.subarray(33)]);
};

const pngChunk = (type: string, ...data: Uint8Array[]): Uint8Array => {
	const body = concat([new TextEncoder().encode(type), ...data]);
	const chunk = new Uint8Array(body.length + 8);
	const view = new DataView(chunk.buffer);
	view.setUint32(0, body.length - 4);
	chunk.set(body, 4);
	view.setUint32(body.length + 4, crc32(body));
	return chunk;
};

const crc32 = (data: Uint8Array): number => {
	let crc = 0xffffffff;
	for (const byte of data) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++)
			crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
	}
	return (crc ^ 0xffffffff) >>> 0;
};

const concat = (parts: Uint8Array[]): Uint8Array => {
	const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
};
